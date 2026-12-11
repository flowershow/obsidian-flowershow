import {
	type App,
	addIcon,
	Notice,
	Platform,
	Plugin,
	type PluginManifest,
} from "obsidian";
import { confirmGithubSync } from "src/components/GithubSyncConfirmModal";
import { PublishStatusModal } from "src/components/PublishStatusModal";
import { flowershowIcon } from "src/constants";
import Publisher from "src/Publisher";
import { FlowershowSettingTab } from "src/SettingsTab";
import { DEFAULT_SETTINGS, type IFlowershowSettings } from "src/settings";
import { createSiteNotice, FlowershowError } from "src/utils";
import { validateSettings } from "src/utils/publisherHelpers";

export default class Flowershow extends Plugin {
	private startupAnalytics: string[] = [];
	private lastLogTimestamp: number;
	private loadTimestamp: number;
	private publishStatusModal: PublishStatusModal | null = null;
	private statusBarItem: HTMLElement;

	public settings: IFlowershowSettings;
	public publisher: Publisher;

	constructor(app: App, manifest: PluginManifest) {
		super(app, manifest);
		this.loadTimestamp = Date.now();
		this.lastLogTimestamp = this.loadTimestamp;
		this.startupAnalytics = [];
	}

	async onload() {
		this.logStartupEvent("Plugin Constructor ready, starting onload()");

		await this.loadSettings();

		if (Platform.isDesktop) {
			this.statusBarItem = this.addStatusBarItem();
			this.statusBarItem.addClass("mod-clickable");
			this.statusBarItem.createSpan({ text: "💐" });
			this.statusBarItem.addEventListener("click", () => {
				this.openPublishStatusModal();
			});
		}

		this.publisher = this.createPublisher();

		this.addSettingTab(new FlowershowSettingTab(this.app, this));
		this.addCommands();

		addIcon("flowershow-icon", flowershowIcon);
		this.addRibbonIcon("flowershow-icon", "Publish with Flowershow", () => {
			this.openPublishStatusModal();
		});
	}

	onunload() {
		if (this.statusBarItem) {
			this.statusBarItem.remove();
		}
	}

	private createPublisher(): Publisher {
		return new Publisher(this.app, this.settings, {
			confirmGithubSync: (info) =>
				confirmGithubSync(this.app, this.settings.siteName, info),
		});
	}

	async loadSettings() {
		const saved = (await this.loadData()) as Partial<IFlowershowSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		// Recreate publisher with updated settings
		this.publisher = this.createPublisher();
		// Clear cached modal so it picks up new publisher
		this.publishStatusModal = null;
	}

	addCommands() {
		this.addCommand({
			id: "publish-single-note",
			name: "Publish single note (with embeds)",
			checkCallback: (checking) => {
				if (checking) {
					const currentFile = this.app.workspace.getActiveFile();
					return !!currentFile && currentFile.extension === "md";
				}
				void this.publishSingleNote();
			},
		});

		this.addCommand({
			id: "publish-all-files",
			name: "Publish all",
			checkCallback: (checking: boolean) => {
				if (checking) {
					return true;
				}
				void this.publishAllFiles();
			},
		});
	}

	/** Publish single note and its embeds */
	// TODO make sure that embeds in frontmatter are published too!
	async publishSingleNote() {
		try {
			const currentFile = this.app.workspace.getActiveFile();
			if (!currentFile) {
				new Notice("No file is open. Open a note and try again.");
				return;
			}
			if (currentFile.extension !== "md") {
				new Notice(
					"This isn't a Markdown file. Open a .md note and try again."
				);
				return;
			}
			if (!validateSettings(this.settings)) {
				return;
			}
			new Notice("⌛ Publishing note...");
			const result = await this.publisher.publishSingleNoteWithEmbeds(
				currentFile
			);
			const frag = createSiteNotice(
				`Published ${result.filesPublished} file(s).`,
				result.siteUrl
			);
			new Notice(frag, 8000);
		} catch (e) {
			console.error(e);
			if (e instanceof FlowershowError) {
				new Notice(`❌ Can't publish note: ${e.message}`);
			} else {
				new Notice(`❌ Can't publish note.`);
			}
		}
	}

	// Publish new or changed files, and unpublish deleted files
	async publishAllFiles() {
		try {
			if (!validateSettings(this.settings)) {
				return;
			}
			const { changedFiles, deletedFiles, newFiles } =
				await this.publisher.getPublishStatus();
			// console.log({ changedFiles, deletedFiles, newFiles })

			const filesToDelete = deletedFiles;
			const filesToPublish = changedFiles.concat(newFiles);

			if (!filesToDelete.length && !filesToPublish.length) {
				new Notice("❌ Nothing new to publish or delete.");
				return;
			}

			const result = await this.publisher.publishBatch({
				filesToPublish,
				filesToDelete,
			});

			const frag = createSiteNotice(
				`Published ${result.filesPublished} file(s).`,
				result.siteUrl
			);
			new Notice(frag, 8000);
		} catch (e) {
			console.error(e);
			if (e instanceof FlowershowError) {
				new Notice(`❌ Can't publish notes: ${e.message}`);
			} else {
				new Notice(
					"❌ Can't publish notes. Check console errors for more info."
				);
			}
		}
	}

	openPublishStatusModal() {
		if (!validateSettings(this.settings)) {
			return;
		}
		if (!this.publishStatusModal) {
			this.publishStatusModal = new PublishStatusModal({
				app: this.app,
				publisher: this.publisher,
			});
		}
		this.publishStatusModal.open();
	}

	public logStartupEvent(message: string) {
		const timestamp = Date.now();
		this.startupAnalytics.push(
			`${message}\nTotal: ${timestamp - this.loadTimestamp}ms Delta: ${
				timestamp - this.lastLogTimestamp
			}ms\n`
		);
		this.lastLogTimestamp = timestamp;
	}
}
