import { App, Notice, TFile } from "obsidian";
import { IFlowershowSettings, API_URL } from "./settings";
import {
  FlowershowError,
  calculateFileSha,
  calculateTextSha,
  isPlainTextExtension,
} from "./utils";
import {
  FlowershowClient,
  FileMetadata,
  SiteNotFoundError,
  SyncFilesResponse,
} from "./FlowershowClient";
import {
  batchForRequests,
  MAX_FILE_SIZE,
  normalizePath,
  shouldSkipFile,
  validatePublishFrontmatter,
  rewriteRootDirPaths,
  rewriteCanvasPaths,
} from "./utils/publisherHelpers";

export interface PublishStatus {
  unchangedFiles: Array<TFile>;
  changedFiles: Array<TFile>;
  newFiles: Array<TFile>;
  deletedFiles: Array<string>;
}

export type PathToHashDict = { [key: string]: string };

export interface GithubSyncInfo {
  repository: string;
  branch: string | null;
}

export interface PublisherOptions {
  /**
   * Asked before publishing to a site that syncs from GitHub: the next
   * GitHub sync overwrites what the plugin publishes. Resolve true to
   * publish anyway. Asked once per Publisher (i.e. per settings save).
   */
  confirmGithubSync?: (info: GithubSyncInfo) => Promise<boolean>;
}

export default class Publisher {
  private app: App;
  private settings: IFlowershowSettings;
  private client: FlowershowClient;
  private siteId: string | null = null;
  private username: string | null = null;
  private githubSyncConfirmed = false;
  private options: PublisherOptions;

  constructor(
    app: App,
    settings: IFlowershowSettings,
    options: PublisherOptions = {},
  ) {
    this.app = app;
    this.settings = settings;
    this.options = options;
    this.client = new FlowershowClient(API_URL, this.settings.flowershowToken);
  }

  /**
   * A site that syncs from GitHub is overwritten by the next sync, so ask
   * before publishing to it. The site is looked up afresh each time, so a
   * GitHub connection made since the last publish is noticed.
   */
  private async confirmGithubSyncIfNeeded(): Promise<void> {
    if (this.githubSyncConfirmed) return;
    const username = await this.getUsername();
    const lookup = await this.client.getSiteByName(
      username,
      this.getSiteName(),
    );
    const repository = lookup?.site.ghRepository;
    if (!repository) return;
    const confirm = this.options.confirmGithubSync;
    const info = { repository, branch: lookup.site.ghBranch ?? null };
    if (confirm && !(await confirm(info))) {
      throw new FlowershowError(
        `Publish cancelled. Site "${this.getSiteName()}" syncs from GitHub (${repository}), which would overwrite these changes.`,
      );
    }
    this.client.allowGithubSyncOverwrite();
    this.githubSyncConfirmed = true;
  }

  /** Get the explicitly configured site name */
  getSiteName(): string {
    return this.settings.siteName;
  }

  /** Get username */
  private async getUsername(): Promise<string> {
    // (cached)
    if (this.username) {
      return this.username;
    }
    const userInfo = await this.client.getUserInfo();
    this.username = userInfo.username!;
    return this.username;
  }

  /** Get site ID (may return null if site hasn't been created yet) */
  async getSiteId(): Promise<string | null> {
    // (cached)
    if (this.siteId) {
      return this.siteId;
    }

    // Try to get existing site
    const username = await this.getUsername();
    const existingSite = await this.client.getSiteByName(
      username,
      this.getSiteName(),
    );

    if (existingSite) {
      this.siteId = existingSite.site.id;
      return this.siteId;
    }

    return null;
  }

  /**
   * Resolve the existing site. The plugin never creates sites — the site must
   * already exist on Flowershow with the exact same name as `siteName`.
   */
  private async ensureSite(): Promise<string> {
    const existingSiteId = await this.getSiteId();
    if (existingSiteId) {
      return existingSiteId;
    }

    throw new FlowershowError(
      `Site "${this.getSiteName()}" was not found. Create it on Flowershow first, then set "Site Name" to the exact same name.`,
    );
  }

  /**
   * Files whose contents we read, rewrite, and upload as UTF-8 text (rather than
   * raw bytes). Beyond the plain-text formats, `.canvas` files are JSON that we
   * must rewrite so their internal `file`/`text` references drop the rootDir
   * prefix — otherwise the published canvas points at blob keys that don't exist.
   */
  private isTextFile(file: TFile): boolean {
    return isPlainTextExtension(file.extension) || file.extension === "canvas";
  }

  private async getTextContent(file: TFile): Promise<string> {
    const text = await this.app.vault.cachedRead(file);
    if (file.extension === "canvas") {
      return rewriteCanvasPaths(text, this.settings.rootDir);
    }
    return rewriteRootDirPaths(text, this.settings.rootDir);
  }

  /**
   * Poll the server until it has finished processing the latest publish.
   *
   * Uploading a file to R2 only stages it; the server's finalizer workflow
   * then processes the blob asynchronously. Until it finishes, a dry-run sync
   * still reports the file as new/changed. Waiting here keeps the publish
   * status accurate once we return.
   */
  private async waitForProcessing(siteId: string): Promise<void> {
    const maxAttempts = 60; // ~60s max
    const pollInterval = 1000; // 1s

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let status;
      try {
        status = await this.client.getSiteStatus(siteId);
      } catch (error) {
        // Transient status error shouldn't fail the whole publish; stop waiting.
        console.error("Error polling site status:", error);
        return;
      }

      // Stop once nothing is pending (complete, or errored/canceled files).
      if (status.status !== "pending" && status.files.pending === 0) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
    // Timed out: return anyway; the follow-up status refresh will reconcile.
  }

  /**
   * Poll the server until the given paths have been removed from the site.
   *
   * Unpublishing deletes the R2 object synchronously, but the blob record is
   * removed asynchronously (via an R2 event). Unlike a publish, this path has
   * no Publish record to poll, so we detect completion by listing the site's
   * remaining blobs (a dry-run sync with an empty file list reports every
   * existing blob under `deleted`) and waiting until none of ours remain.
   */
  private async waitForDeletion(
    siteId: string,
    paths: string[],
  ): Promise<void> {
    const maxAttempts = 60; // ~60s max
    const pollInterval = 1000; // 1s
    const pending = new Set(paths);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let remainingBlobs: Set<string>;
      try {
        const sync = await this.client.syncFiles(siteId, [], true);
        remainingBlobs = new Set(sync.deleted);
      } catch (error) {
        // Transient error shouldn't fail the whole operation; stop waiting.
        console.error("Error polling deletion status:", error);
        return;
      }

      // Done once none of our paths are still present on the server.
      if (![...pending].some((path) => remainingBlobs.has(path))) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
    // Timed out: return anyway; the follow-up status refresh will reconcile.
  }

  /**
   * Publish note and optionally its embeds
   * @returns Site URL and publish status
   */
  async publishSingleNoteWithEmbeds(
    file: TFile,
    withEmbeds = true,
  ): Promise<{
    siteUrl: string;
    filesPublished: number;
  }> {
    const cachedFile = this.app.metadataCache.getCache(file.path);
    if (!cachedFile) {
      throw new FlowershowError(`Note file ${file.path} not found!`);
    }

    const frontmatter = cachedFile.frontmatter;

    if (frontmatter && !validatePublishFrontmatter(frontmatter)) {
      throw new FlowershowError("Can't publish note with `publish: false`");
    }

    const filesToPublish: TFile[] = [file];

    if (withEmbeds) {
      // Track unique embeds
      const uniqueEmbeds = new Map<string, TFile>();

      const markdown = await this.app.vault.read(file);
      cachedFile.embeds?.forEach((embed) => {
        const embedTFile = this.app.metadataCache.getFirstLinkpathDest(
          embed.link,
          markdown,
        );
        if (embedTFile && !uniqueEmbeds.has(embedTFile.path)) {
          uniqueEmbeds.set(embedTFile.path, embedTFile);
        }
      });

      filesToPublish.push(...uniqueEmbeds.values());
    }

    return await this.publishBatch({
      filesToPublish,
    });
  }

  /**
   * Publish multiple files
   */
  async publishBatch(opts: {
    filesToPublish?: TFile[];
    filesToDelete?: string[];
  }): Promise<{
    siteUrl: string;
    filesPublished: number;
  }> {
    try {
      return await this.publishBatchOnce(opts);
    } catch (error) {
      if (!(error instanceof SiteNotFoundError)) throw error;
      // The cached site id is stale (the site was deleted, maybe recreated
      // under the same name). Forget it and resolve it by name once more.
      this.siteId = null;
      return await this.publishBatchOnce(opts);
    }
  }

  private async publishBatchOnce(opts: {
    filesToPublish?: TFile[];
    filesToDelete?: string[];
  }): Promise<{
    siteUrl: string;
    filesPublished: number;
  }> {
    if (!opts.filesToPublish?.length && !opts.filesToDelete?.length) {
      throw new FlowershowError("No files to delete or publish provided");
    }

    // Reject oversize files before any request, so a publish never stops
    // half-way on a batch the server refuses
    const tooLarge = (opts.filesToPublish ?? []).filter(
      (file) => file.stat.size > MAX_FILE_SIZE,
    );
    if (tooLarge.length > 0) {
      throw new FlowershowError(
        `Files over the ${MAX_FILE_SIZE / 1024 / 1024} MB limit can't be published: ${tooLarge
          .map((file) => file.path)
          .join(", ")}. Exclude them and try again.`,
      );
    }

    const totalPublish = opts.filesToPublish?.length ?? 0;
    const totalDelete = opts.filesToDelete?.length ?? 0;
    const total = totalPublish + totalDelete;
    let done = 0;
    let published = 0;

    await this.confirmGithubSyncIfNeeded();

    const label = totalPublish > 0 ? "Publishing" : "Unpublishing";
    const progress = new Notice(`⌛ ${label} (0/${total})...`, 0);

    try {
      // Ensure site exists
      const siteId = await this.ensureSite();

      // Track normalized paths that were unpublished so we can wait for the
      // server to finish removing them below.
      let deletedPaths: string[] = [];

      // Handle file deletions first if any
      if (opts.filesToDelete && opts.filesToDelete.length > 0) {
        // Normalize paths before deletion
        deletedPaths = opts.filesToDelete.map((path) =>
          normalizePath(path, this.settings.rootDir),
        );

        const notFound: string[] = [];
        for (const batch of batchForRequests(deletedPaths)) {
          const deleteResult = await this.client.deleteFiles(siteId, batch);
          notFound.push(...deleteResult.notFound);
          done += batch.length;
          progress.setMessage(`⌛ ${label} (${done}/${total})...`);
        }

        if (notFound.length > 0) {
          throw new FlowershowError(
            `Failed to delete ${notFound.length} file(s): ${notFound.join(
              ", ",
            )}. Files not found on server.`,
          );
        }
      }

      // Handle file publishing, in batches that fit the server's per-request
      // caps (file count and total bytes)
      const publishBatches = batchForRequests(
        opts.filesToPublish ?? [],
        (file) => file.stat.size,
      );
      for (const batch of publishBatches) {
        const fileMetadata: FileMetadata[] = [];
        const fileByPath = new Map<string, TFile>();

        for (const file of batch) {
          const normalizedPath = normalizePath(
            file.path,
            this.settings.rootDir,
          );
          fileByPath.set(normalizedPath, file);

          // Calculate SHA
          let sha: string;
          if (this.isTextFile(file)) {
            const text = await this.getTextContent(file);
            sha = await calculateTextSha(text);
          } else {
            const bytes = await this.app.vault.readBinary(file);
            sha = await calculateFileSha(bytes);
          }

          fileMetadata.push({
            path: normalizedPath,
            size: file.stat.size,
            sha,
          });
        }

        // Publish specific files (doesn't affect other files)
        const publishResult = await this.client.publishFiles(
          siteId,
          fileMetadata,
        );

        // Upload files to R2
        for (const uploadInfo of publishResult.files) {
          const file = fileByPath.get(uploadInfo.path);
          if (!file) continue;

          let content: ArrayBuffer | Uint8Array;
          if (this.isTextFile(file)) {
            const text = await this.getTextContent(file);
            content = new TextEncoder().encode(text);
          } else {
            const bytes = await this.app.vault.readBinary(file);
            content = bytes;
          }

          await this.client.uploadToR2(
            uploadInfo.uploadUrl,
            content,
            uploadInfo.contentType,
            publishResult.publishId,
          );

          done++;
          published++;
          progress.setMessage(`⌛ ${label} (${done}/${total})...`);
        }
      }

      // Wait for the server to finish processing so the publish status is
      // accurate once this returns. Uploads and deletes are finalized
      // asynchronously, each tracked via a different signal.
      if (
        (opts.filesToPublish && opts.filesToPublish.length > 0) ||
        deletedPaths.length > 0
      ) {
        progress.setMessage("⌛ Finalizing processing...");
        if (opts.filesToPublish && opts.filesToPublish.length > 0) {
          await this.waitForProcessing(siteId);
        }
        if (deletedPaths.length > 0) {
          await this.waitForDeletion(siteId, deletedPaths);
        }
      }

      progress.hide();

      // Get site info to return URL
      const username = await this.getUsername();
      const site = await this.client.getSiteByName(
        username,
        this.getSiteName(),
      );
      const siteUrl = site?.site.url || "";

      return {
        siteUrl,
        filesPublished:
          (opts.filesToPublish?.length || 0) +
          (opts.filesToDelete?.length || 0),
      };
    } catch (error) {
      progress.hide();
      // Earlier batches are already live: say how far the publish got
      if (published > 0 && published < totalPublish) {
        throw new FlowershowError(
          `Published ${published} of ${totalPublish} files, then: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      throw error;
    }
  }

  /** Get publish status */
  async getPublishStatus(): Promise<PublishStatus> {
    const unchangedFiles: Array<TFile> = [];
    const changedFiles: Array<TFile> = [];
    const deletedFiles: Array<string> = [];
    const newFiles: Array<TFile> = [];

    // Check if site exists without creating it
    const username = await this.getUsername();
    const existingSite = await this.client.getSiteByName(
      username,
      this.getSiteName(),
    );

    // If site doesn't exist, all local files are new
    if (!existingSite) {
      const localFiles = this.app.vault.getFiles();
      for (const file of localFiles) {
        if (
          !shouldSkipFile(
            file,
            this.app,
            this.settings.rootDir,
            this.settings.excludePatterns,
          )
        ) {
          newFiles.push(file);
        }
      }
      return { unchangedFiles, changedFiles, deletedFiles, newFiles };
    }

    // Site exists, get status from server using dry-run mode
    const siteId = existingSite.site.id;
    this.siteId = siteId; // Cache it

    const localFiles = this.app.vault
      .getFiles()
      .filter(
        (file) =>
          !shouldSkipFile(
            file,
            this.app,
            this.settings.rootDir,
            this.settings.excludePatterns,
          ),
      );
    const fileMetadata: FileMetadata[] = [];

    for (const file of localFiles) {
      let sha: string;
      if (this.isTextFile(file)) {
        const text = await this.getTextContent(file);
        sha = await calculateTextSha(text);
      } else {
        const bytes = await this.app.vault.readBinary(file);
        sha = await calculateFileSha(bytes);
      }

      fileMetadata.push({
        path: normalizePath(file.path, this.settings.rootDir),
        size: file.stat.size,
        sha,
      });
    }

    // Use dry-run mode to see what would change without making any changes.
    // A failure must surface: guessing "everything is new" would offer to
    // re-upload the whole vault.
    let syncResult: SyncFilesResponse;
    try {
      syncResult = await this.client.syncFiles(siteId, fileMetadata, true);
    } catch (error) {
      console.error("Error getting publish status:", error);
      if (error instanceof SiteNotFoundError) this.siteId = null;
      throw new FlowershowError(
        `Couldn't check what changed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // Categorize files (Sets: vaults can have thousands of files)
    const unchanged = new Set(syncResult.unchanged);
    const toUpdate = new Set(syncResult.toUpdate.map((u) => u.path));
    const toUpload = new Set(syncResult.toUpload.map((u) => u.path));
    localFiles.forEach((file, i) => {
      const { path } = fileMetadata[i];
      if (unchanged.has(path)) {
        unchangedFiles.push(file);
      } else if (toUpdate.has(path)) {
        changedFiles.push(file);
      } else if (toUpload.has(path)) {
        newFiles.push(file);
      }
    });

    deletedFiles.push(...syncResult.deleted);

    return { unchangedFiles, changedFiles, deletedFiles, newFiles };
  }
}
