import {
  type App,
  PluginSettingTab,
  Setting,
  type SettingDefinitionItem,
  type SettingTextAreaControl,
  type SettingTextControl,
} from "obsidian";
import type FlowershowPlugin from "../main";

type SettingKey = "flowershowToken" | "siteName" | "rootDir" | "excludePatterns";

interface FieldDefinition {
  name: string;
  desc: string | DocumentFragment;
  control: SettingTextControl<SettingKey> | SettingTextAreaControl<SettingKey>;
}

interface GroupDefinition {
  heading: string;
  items: FieldDefinition[];
}

/** Built on every call: a DocumentFragment can be inserted only once. */
function groups(): GroupDefinition[] {
  return [
    {
      heading: "Authentication",
      items: [
        {
          name: "Personal access token",
          desc: createFragment((f) => {
            f.appendText("Your Flowershow personal access token. ");
            f.createEl("a", {
              text: "Generate one here",
              href: "https://cloud.flowershow.app/tokens?utm_source=obsidian&utm_medium=referral",
            });
            f.appendText(". It starts with ");
            f.createEl("code", { text: "fs_pat_" });
            f.appendText(". No account yet? ");
            f.createEl("a", {
              text: "Sign up for Flowershow",
              href: "https://cloud.flowershow.app/login?utm_source=obsidian&utm_medium=referral",
            });
            f.appendText(".");
          }),
          control: { type: "text", key: "flowershowToken", placeholder: "fs_pat_..." },
        },
        {
          name: "Site name",
          desc: "Name of an existing Flowershow site. Create the site on Flowershow first, then enter its exact name here.",
          control: { type: "text", key: "siteName", placeholder: "my-notes" },
        },
      ],
    },
    {
      heading: "Publishing",
      items: [
        {
          name: "Root directory",
          desc: "Publish only files within this folder. Leave empty to publish entire vault.",
          control: { type: "text", key: "rootDir", placeholder: "my-folder" },
        },
        {
          name: "Exclude patterns",
          desc: createFragment((f) => {
            f.appendText(
              "Regex patterns to exclude files and folders from publishing, one per line. Patterns match against the full path from vault root. Examples:",
            );
            const examples: Array<[string, string]> = [
              ["^private/", 'the "private" folder at vault root'],
              ["^blog/drafts/", 'the "drafts" folder inside "blog"'],
              ["\\.excalidraw\\.md$", "all Excalidraw files"],
              ["\\.tmp$", "all .tmp files anywhere in the vault"],
            ];
            const list = f.createEl("ul");
            for (const [pattern, meaning] of examples) {
              const li = list.createEl("li");
              li.createEl("code", { text: pattern });
              li.appendText(` excludes ${meaning}`);
            }
          }),
          control: {
            type: "textarea",
            key: "excludePatterns",
            placeholder: "^\\.git/\n^node_modules/\n\\.DS_Store$",
            rows: 4,
          },
        },
      ],
    },
  ];
}

export class FlowershowSettingTab extends PluginSettingTab {
  private plugin: FlowershowPlugin;

  constructor(app: App, plugin: FlowershowPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return groups().map((group) => ({ type: "group", ...group }));
  }

  getControlValue(key: string): unknown {
    const { settings } = this.plugin;
    switch (key as SettingKey) {
      case "excludePatterns":
        return settings.excludePatterns.join("\n");
      default:
        return settings[key as Exclude<SettingKey, "excludePatterns">];
    }
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const { settings } = this.plugin;
    const text = String(value);
    switch (key as SettingKey) {
      case "flowershowToken":
        settings.flowershowToken = text;
        break;
      case "siteName":
        settings.siteName = text;
        break;
      case "rootDir":
        // Remove leading/trailing slashes
        settings.rootDir = text.trim().replace(/^\/+|\/+$/g, "");
        break;
      case "excludePatterns":
        settings.excludePatterns = text.split("\n").filter((p) => p.trim() !== "");
        break;
    }
    await this.plugin.saveSettings();
  }

  /**
   * Obsidian 1.13+ renders getSettingDefinitions() and never calls this.
   * Older versions render the same definitions here.
   */
  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    for (const group of groups()) {
      new Setting(containerEl).setName(group.heading).setHeading();
      for (const { name, desc, control } of group.items) {
        const setting = new Setting(containerEl).setName(name).setDesc(desc);
        const value = String(this.getControlValue(control.key));
        const onChange = (v: string) => void this.setControlValue(control.key, v);
        if (control.type === "textarea") {
          setting.addTextArea((t) => {
            t.setPlaceholder(control.placeholder ?? "").setValue(value).onChange(onChange);
            t.inputEl.rows = control.rows ?? 4;
          });
        } else {
          setting.addText((t) =>
            t.setPlaceholder(control.placeholder ?? "").setValue(value).onChange(onChange),
          );
        }
      }
    }
  }
}
