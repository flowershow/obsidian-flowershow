import { type App, Modal, Notice, setIcon, TFile } from "obsidian";

import type Publisher from "../Publisher";
import type { PublishStatus } from "../Publisher";
import { API_URL } from "../settings";
import { createSiteNotice, FlowershowError } from "../utils";

interface PublishStatusModalProps {
  app: App;
  publisher: Publisher;
}

type SectionKey = "changed" | "new" | "deleted" | "unchanged";
type Operation = "publish" | "unpublish";

interface SectionSpec {
  key: SectionKey;
  title: string;
  buttonText: string;
  operation: Operation;
  items: (status: PublishStatus) => Array<TFile | string>;
  collapsedByDefault?: boolean;
}

const SECTIONS: SectionSpec[] = [
  {
    key: "changed",
    title: "Changed",
    buttonText: "Update selected files",
    operation: "publish",
    items: (s) => s.changedFiles,
  },
  {
    key: "new",
    title: "New",
    buttonText: "Publish selected files",
    operation: "publish",
    items: (s) => s.newFiles,
  },
  {
    key: "deleted",
    title: "Deleted",
    buttonText: "Unpublish selected files",
    operation: "unpublish",
    items: (s) => s.deletedFiles,
  },
  {
    key: "unchanged",
    title: "Unchanged (select to unpublish)",
    buttonText: "Unpublish selected files",
    operation: "unpublish",
    items: (s) => s.unchangedFiles,
    collapsedByDefault: true,
  },
];

const pathOf = (item: TFile | string): string =>
  item instanceof TFile ? item.path : item;

interface FileNode {
  name: string;
  path: string;
}

interface FolderNode extends FileNode {
  children: TreeNode[];
  /** Paths of every file below this folder, for whole-folder selection. */
  files: string[];
}

type TreeNode = FileNode | FolderNode;

const isFolder = (node: TreeNode): node is FolderNode => "children" in node;

function buildFileTree(paths: string[]): TreeNode[] {
  const root: FolderNode = { name: "", path: "", children: [], files: [] };
  const folders = new Map<string, FolderNode>();

  for (const path of paths) {
    const parts = path.split("/");
    let parent = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const folderPath = parent === root ? parts[i] : `${parent.path}/${parts[i]}`;
      let folder = folders.get(folderPath);
      if (!folder) {
        folder = { name: parts[i], path: folderPath, children: [], files: [] };
        folders.set(folderPath, folder);
        parent.children.push(folder);
      }
      folder.files.push(path);
      parent = folder;
    }
    parent.children.push({ name: parts[parts.length - 1], path });
  }

  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name));
    for (const node of nodes) if (isFolder(node)) sort(node.children);
  };
  sort(root.children);
  return root.children;
}

/**
 * Renders a checkbox tree of files. Checking a folder selects every file
 * below it. Folders render their children on first expand.
 */
function renderFileTree(
  container: HTMLElement,
  nodes: TreeNode[],
  selected: Set<string>,
  expanded: Set<string>,
  onSelectionChange: () => void,
) {
  const boxes = new Map<HTMLInputElement, TreeNode>();

  const syncBoxes = () => {
    for (const [box, node] of boxes) {
      if (isFolder(node)) {
        const count = node.files.filter((p) => selected.has(p)).length;
        box.checked = count > 0 && count === node.files.length;
        box.indeterminate = count > 0 && count < node.files.length;
      } else {
        box.checked = selected.has(node.path);
      }
    }
  };

  const renderLevel = (parentEl: HTMLElement, levelNodes: TreeNode[]) => {
    const list = parentEl.createDiv({ cls: "flowershow-tree-children" });
    for (const node of levelNodes) {
      const item = list.createDiv({ cls: "flowershow-tree-item" });
      const row = item.createDiv({ cls: "flowershow-tree-row" });
      const toggle = row.createSpan({ cls: "flowershow-tree-toggle" });
      const box = row.createEl("input", { type: "checkbox" });
      boxes.set(box, node);
      setIcon(
        row.createSpan({ cls: "flowershow-tree-icon" }),
        isFolder(node) ? "folder" : "file",
      );
      row.createSpan({ cls: "flowershow-tree-label", text: node.name });

      box.addEventListener("change", () => {
        const paths = isFolder(node) ? node.files : [node.path];
        for (const p of paths) {
          if (box.checked) selected.add(p);
          else selected.delete(p);
        }
        syncBoxes();
        onSelectionChange();
      });

      if (!isFolder(node)) {
        row.addEventListener("click", (evt) => {
          if (evt.target !== box) box.click();
        });
        continue;
      }

      let childrenEl: HTMLElement | null = null;
      const setExpanded = (open: boolean) => {
        setIcon(toggle, open ? "chevron-down" : "chevron-right");
        if (open && !childrenEl) {
          childrenEl = renderLevel(item, node.children);
          syncBoxes();
        }
        childrenEl?.toggle(open);
      };
      setExpanded(expanded.has(node.path));
      row.addEventListener("click", (evt) => {
        if (evt.target === box) return;
        const open = !expanded.has(node.path);
        if (open) expanded.add(node.path);
        else expanded.delete(node.path);
        setExpanded(open);
      });
    }
    return list;
  };

  renderLevel(container, nodes);
  syncBoxes();
}

export class PublishStatusModal extends Modal {
  private publisher: Publisher;

  // Cache publish status across modal open/close cycles
  private static cachedStatus: PublishStatus | null = null;
  private static cachedSiteId: string | null = null;

  private status: PublishStatus | null = null;
  private siteId: string | null = null;
  private statusError: string | null = null;
  private loading = false;
  private fetchGen = 0;
  private publishing = false;
  private selected = {} as Record<SectionKey, Set<string>>;
  private expanded = {} as Record<SectionKey, Set<string>>;
  private collapsed = {} as Record<SectionKey, boolean>;

  constructor(props: PublishStatusModalProps) {
    super(props.app);
    this.publisher = props.publisher;
  }

  static updateCache(status: PublishStatus | null, siteId: string | null) {
    PublishStatusModal.cachedStatus = status;
    PublishStatusModal.cachedSiteId = siteId;
  }

  static clearCache() {
    PublishStatusModal.updateCache(null, null);
  }

  onOpen() {
    this.contentEl.addClass("flowershow-publish-status");
    this.status = PublishStatusModal.cachedStatus;
    this.siteId = PublishStatusModal.cachedSiteId;
    this.statusError = null;
    for (const { key, collapsedByDefault } of SECTIONS) {
      this.selected[key] = new Set();
      this.expanded[key] = new Set();
      this.collapsed[key] = collapsedByDefault ?? false;
    }
    // Show cached data right away, but always fetch fresh status.
    this.render();
    void this.fetchStatus();
  }

  onClose() {
    this.contentEl.empty();
  }

  private get busy() {
    return this.loading || this.publishing;
  }

  private async fetchStatus() {
    // The modal instance is reused across opens; only the latest fetch may
    // update it.
    const gen = ++this.fetchGen;
    this.loading = true;
    this.statusError = null;
    this.render();
    try {
      // Fetch site ID for the settings link
      const siteId = await this.publisher.getSiteId();
      const status = await this.publisher.getPublishStatus();
      if (gen !== this.fetchGen) return;
      this.siteId = siteId;
      this.status = status;
      // Keep only selections that still exist in their section
      for (const spec of SECTIONS) {
        const present = new Set(spec.items(status).map(pathOf));
        for (const p of this.selected[spec.key]) {
          if (!present.has(p)) this.selected[spec.key].delete(p);
        }
      }
      PublishStatusModal.updateCache(status, this.siteId);
    } catch (e) {
      if (gen !== this.fetchGen) return;
      // Drop stale status so nothing (e.g. Publish all) acts on it
      this.status = null;
      PublishStatusModal.updateCache(null, this.siteId);
      this.statusError =
        e instanceof FlowershowError
          ? e.message
          : "Couldn't check what changed. See console errors for more info.";
      console.error("Failed to fetch publish status", e);
    } finally {
      if (gen === this.fetchGen) {
        this.loading = false;
        this.render();
      }
    }
  }

  private async runOperation(
    operation: Operation,
    action: () => Promise<{ siteUrl: string; filesPublished: number }>,
  ) {
    this.publishing = true;
    this.render();
    try {
      const result = await action();
      const verb = operation === "publish" ? "Published" : "Unpublished";
      new Notice(
        createSiteNotice(`${verb} ${result.filesPublished} files.`, result.siteUrl),
        8000,
      );
    } catch (e) {
      new Notice(
        e instanceof FlowershowError
          ? `❌ Couldn't ${operation} files: ${e.message}`
          : `❌ Couldn't ${operation} files. See console errors for more info.`,
      );
      console.error(e);
    } finally {
      this.publishing = false;
    }
    await this.fetchStatus();
  }

  private async publishAll() {
    if (!this.status) return;
    const { changedFiles, newFiles, deletedFiles } = this.status;
    const filesToPublish = [...changedFiles, ...newFiles];
    if (!deletedFiles.length && !filesToPublish.length) {
      new Notice("❌ Nothing new to publish or delete.");
      return;
    }
    await this.runOperation("publish", () =>
      this.publisher.publishBatch({ filesToPublish, filesToDelete: deletedFiles }),
    );
  }

  private async runSection(spec: SectionSpec) {
    if (!this.status) return;
    const selected = this.selected[spec.key];
    const items = spec.items(this.status).filter((i) => selected.has(pathOf(i)));
    if (spec.operation === "publish") {
      const filesToPublish = items.filter((i): i is TFile => i instanceof TFile);
      await this.runOperation("publish", () =>
        this.publisher.publishBatch({ filesToPublish }),
      );
    } else {
      const filesToDelete = items.map(pathOf);
      await this.runOperation("unpublish", () =>
        this.publisher.publishBatch({ filesToDelete }),
      );
    }
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();
    this.renderHeader(contentEl);

    if (this.statusError) {
      contentEl.createEl("p", {
        cls: "flowershow-error",
        text: `❌ ${this.statusError}`,
      });
      return;
    }

    const sections = contentEl.createDiv({ cls: "flowershow-sections" });
    sections.toggleClass("is-loading", !this.status);
    for (const spec of SECTIONS) this.renderSection(sections, spec);
  }

  private renderHeader(parent: HTMLElement) {
    const header = parent.createDiv({ cls: "flowershow-publish-header" });
    const target = header.createEl("p", {
      cls: "flowershow-publish-target",
      text: "Publishing to ",
    });
    target.createEl("a", {
      text: this.publisher.getSiteName(),
      href: this.siteId
        ? `${API_URL}/site/${this.siteId}/settings`
        : `${API_URL}/`,
    });

    const actions = header.createDiv({ cls: "flowershow-publish-actions" });
    const publishAll = actions.createEl("button", { text: "Publish all" });
    publishAll.disabled = this.busy || !this.status;
    publishAll.addEventListener("click", () => void this.publishAll());

    const refresh = actions.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "Refresh" },
    });
    setIcon(refresh, "refresh-cw");
    refresh.toggleClass("flowershow-spin", this.busy);
    refresh.disabled = this.busy;
    refresh.addEventListener("click", () => void this.fetchStatus());
  }

  private renderSection(parent: HTMLElement, spec: SectionSpec) {
    const items = this.status ? spec.items(this.status) : [];
    const selected = this.selected[spec.key];

    const section = parent.createDiv({ cls: "flowershow-section" });
    const head = section.createDiv({ cls: "flowershow-section-header" });
    const title = head.createEl("h3");
    const chevron = title.createSpan({ cls: "flowershow-section-chevron" });
    title.appendText(spec.title);
    title.createSpan({
      cls: "flowershow-count",
      text: `(${items.length} files)`,
    });

    const button = head.createEl("button");
    const updateButton = () => {
      button.setText(`${spec.buttonText} (${selected.size})`);
      button.disabled = this.busy || selected.size === 0;
    };
    updateButton();
    button.addEventListener("click", (evt) => {
      evt.stopPropagation();
      void this.runSection(spec);
    });

    const body = section.createDiv({ cls: "flowershow-section-body" });
    if (!this.status) {
      body.createDiv({ cls: "flowershow-muted", text: "Loading..." });
    } else {
      renderFileTree(
        body,
        buildFileTree(items.map(pathOf)),
        selected,
        this.expanded[spec.key],
        updateButton,
      );
    }

    const applyCollapsed = () => {
      const collapsed = this.collapsed[spec.key];
      setIcon(chevron, collapsed ? "chevron-right" : "chevron-down");
      body.toggle(!collapsed);
    };
    applyCollapsed();
    head.addEventListener("click", () => {
      this.collapsed[spec.key] = !this.collapsed[spec.key];
      applyCollapsed();
    });
  }
}
