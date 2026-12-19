import { App, Notice, PluginSettingTab, Setting, SettingDefinitionItem } from "obsidian";
import { listSupportedModels } from "tokenizer-core";
import type McpBridgePlugin from "../main";

export interface McpBridgeSettings {
  mcpHttpPort: number;
  defaultModel: string;
  tokenCacheDir: string;
  autoOpenNotes: boolean;
}

export const DEFAULT_SETTINGS: McpBridgeSettings = {
  mcpHttpPort: 22360,
  defaultModel: "glm-5.2",
  tokenCacheDir: "",
  autoOpenNotes: false,
};

export class McpBridgeSettingTab extends PluginSettingTab {
  plugin: McpBridgePlugin;
  private statusSetting: Setting | null = null;

  constructor(app: App, plugin: McpBridgePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private buildTokenDesc(): string {
    const token = this.plugin.getAuthToken();
    const tokenPreview = token
      ? `${token.slice(0, 8)}...${token.slice(-4)}`
      : "(not generated)";
    return `Required in Authorization: Bearer <token> for all endpoints. Stored only in ~/.config/obsidian-mcp/tokens.json (0600), not inside the vault. Current: ${tokenPreview}`;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const configDir = this.app.vault.configDir;
    return [
      {
        type: "group",
        heading: "Server status",
        items: [
          {
            name: "MCP server status",
            render: (setting) => this.populateStatusSetting(setting),
          },
        ],
      },
      {
        type: "group",
        heading: "Server configuration",
        items: [
          {
            name: "HTTP server port",
            desc: "Port for the loopback HTTP/SSE MCP server (default: 22360). Restarts on blur if changed.",
            render: (setting) => this.populatePortSetting(setting),
          },
          {
            name: "Bearer auth token",
            desc: "Required in Authorization: Bearer <token> for all endpoints.",
            render: (setting) => this.populateTokenSetting(setting),
          },
        ],
      },
      {
        type: "group",
        heading: "Agent behavior",
        items: [
          {
            name: "Allow agents to foreground notes",
            desc: "When off (default), MCP agents open notes in background tabs without raising the window.",
            render: (setting) => this.populateForegroundSetting(setting),
          },
        ],
      },
      {
        type: "group",
        heading: "Token counting",
        items: [
          {
            name: "Default model",
            desc: "Tokenizer used by vault_count_tokens when no model argument is passed.",
            render: (setting) => this.populateDefaultModelSetting(setting),
          },
          {
            name: "Token cache directory",
            desc: `Local HuggingFace cache directory (empty uses ${configDir}/plugins/mcp-bridge/tokenizers/).`,
            render: (setting) => this.populateTokenCacheSetting(setting),
          },
        ],
      },
    ];
  }

  display(): void {
    this.renderLegacy();
  }

  private renderLegacy(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Server status").setHeading();
    this.populateStatusSetting(new Setting(containerEl));

    new Setting(containerEl).setName("Server configuration").setHeading();
    this.populatePortSetting(
      new Setting(containerEl)
        .setName("HTTP server port")
        .setDesc("Port for the loopback HTTP/SSE MCP server (default: 22360). Restarts on blur if changed.")
    );
    this.populateTokenSetting(new Setting(containerEl).setName("Bearer auth token"));

    new Setting(containerEl).setName("Agent behavior").setHeading();
    this.populateForegroundSetting(
      new Setting(containerEl)
        .setName("Allow agents to foreground notes")
        .setDesc(
          "When off (default), MCP agents cannot steal focus or raise the Obsidian window: openInObsidian is ignored and open_note opens in a background tab."
        )
    );

    new Setting(containerEl).setName("Token counting").setHeading();
    this.populateDefaultModelSetting(
      new Setting(containerEl)
        .setName("Default model")
        .setDesc("Tokenizer used by vault_count_tokens when no model argument is passed.")
    );
    const configDir = this.app.vault.configDir;
    this.populateTokenCacheSetting(
      new Setting(containerEl)
        .setName("Token cache directory")
        .setDesc(
          `Where HuggingFace tokenizer files are cached locally. Empty uses ${configDir}/plugins/mcp-bridge/tokenizers/.`
        )
    );
  }

  private populateStatusSetting(setting: Setting): void {
    this.statusSetting = setting;
    const port = this.plugin.httpServer?.serverPort;
    const clients = this.plugin.httpServer?.clientCount ?? 0;

    if (port) {
      setting.setName(`Running on 127.0.0.1:${port}`);
      const frag = createFragment();
      frag.createSpan({
        text: `${clients} active SSE ${clients === 1 ? "client" : "clients"}. `,
        cls: "mcp-bridge-status-running",
      });
      const endpoints = frag.createDiv({ cls: "mcp-bridge-endpoints" });
      endpoints.createSpan({ text: "SSE: " });
      endpoints.createEl("code", { text: `http://127.0.0.1:${port}/sse` });
      endpoints.createSpan({ text: " | Streamable POST: " });
      endpoints.createEl("code", { text: `http://127.0.0.1:${port}/mcp` });
      setting.setDesc(frag);
    } else {
      setting.setName("Not running");
      setting.setDesc("HTTP server is stopped.");
    }
  }

  private populatePortSetting(setting: Setting): void {
    setting.addText((text) => {
      text
        .setPlaceholder("22360")
        .setValue(this.plugin.settings.mcpHttpPort.toString())
        .onChange(async (value) => {
          const port = parseInt(value, 10);
          if (isNaN(port) || port < 1024 || port > 65535) return;
          this.plugin.settings.mcpHttpPort = port;
          await this.plugin.saveSettings();
        });

      text.inputEl.addEventListener("blur", () => {
        void (async () => {
          const value = text.getValue();
          const port = parseInt(value, 10);
          if (isNaN(port) || port < 1024 || port > 65535) {
            text.setValue(this.plugin.settings.mcpHttpPort.toString());
            return;
          }
          if (port !== this.plugin.httpServer?.serverPort) {
            await this.plugin.restartServer();
            if (this.statusSetting?.settingEl.isConnected) {
              this.populateStatusSetting(this.statusSetting);
            }
          }
        })();
      });
    });
  }

  private populateTokenSetting(setting: Setting): void {
    setting
      .setDesc(this.buildTokenDesc())
      .addButton((btn) => {
        btn.setButtonText("Copy token").onClick(async () => {
          const currentToken = this.plugin.getAuthToken();
          if (!currentToken) return;
          await navigator.clipboard.writeText(currentToken);
          new Notice("MCP auth token copied to clipboard");
        });
      })
      .addButton((btn) => {
        btn.setButtonText("Regenerate").onClick(async () => {
          await this.plugin.regenerateAuthToken();
          new Notice("MCP auth token regenerated");
          setting.setDesc(this.buildTokenDesc());
        });
      });
  }

  private populateForegroundSetting(setting: Setting): void {
    setting.addToggle((toggle) => {
      toggle
        .setValue(this.plugin.settings.autoOpenNotes)
        .onChange(async (v) => {
          this.plugin.settings.autoOpenNotes = v;
          await this.plugin.saveSettings();
        });
    });
  }

  private populateDefaultModelSetting(setting: Setting): void {
    setting.addDropdown((dd) => {
      const models = listSupportedModels();
      dd.addOptions(Object.fromEntries(models.map((m) => [m, m])));
      if (models.includes(this.plugin.settings.defaultModel)) {
        dd.setValue(this.plugin.settings.defaultModel);
      }
      dd.onChange(async (v) => {
        this.plugin.settings.defaultModel = v;
        await this.plugin.saveSettings();
      });
    });
  }

  private populateTokenCacheSetting(setting: Setting): void {
    const configDir = this.app.vault.configDir;
    setting.addText((text) => {
      text
        .setPlaceholder(`Default: ${configDir}/plugins/mcp-bridge/tokenizers/`)
        .setValue(this.plugin.settings.tokenCacheDir)
        .onChange(async (value) => {
          this.plugin.settings.tokenCacheDir = value;
          await this.plugin.saveSettings();
        });
    });
  }
}
