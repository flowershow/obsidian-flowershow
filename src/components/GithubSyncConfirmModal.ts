import { type App, Modal } from "obsidian";
import type { GithubSyncInfo } from "../Publisher";

const DOCS_URL =
  "https://flowershow.app/docs/guides/publish-obsidian-vault#if-your-site-already-syncs-from-github";

/**
 * Warns that the site syncs from GitHub before publishing to it from Obsidian.
 * Resolves true only if the user clicks "Publish anyway".
 */
export class GithubSyncConfirmModal extends Modal {
  private resolve: (confirmed: boolean) => void;
  private confirmed = false;

  constructor(
    app: App,
    private siteName: string,
    private info: GithubSyncInfo,
    resolve: (confirmed: boolean) => void,
  ) {
    super(app);
    this.resolve = resolve;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "This site syncs from GitHub" });

    const branch = this.info.branch ? ` (branch ${this.info.branch})` : "";
    contentEl.createEl("p", {
      text: `Site "${this.siteName}" is connected to the GitHub repository ${this.info.repository}${branch}. Each push to that repository replaces the site's files with the repository's files, so what you publish from Obsidian is overwritten or removed on the next push. This plugin doesn't write to GitHub.`,
    });

    const tip = contentEl.createEl("p", {
      text: "Use one way to publish each site: commit your notes to the repository, or disconnect GitHub in the site's settings on Flowershow and publish only from Obsidian. ",
    });
    tip.createEl("a", { text: "Learn more", href: DOCS_URL });

    const buttons = contentEl.createDiv({ cls: "modal-button-container" });
    const cancel = buttons.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());
    const publish = buttons.createEl("button", {
      text: "Publish anyway",
      cls: "mod-warning",
    });
    publish.addEventListener("click", () => {
      this.confirmed = true;
      this.close();
    });
    cancel.focus();
  }

  onClose() {
    this.contentEl.empty();
    this.resolve(this.confirmed);
  }
}

export function confirmGithubSync(
  app: App,
  siteName: string,
  info: GithubSyncInfo,
): Promise<boolean> {
  return new Promise((resolve) => {
    new GithubSyncConfirmModal(app, siteName, info, resolve).open();
  });
}
