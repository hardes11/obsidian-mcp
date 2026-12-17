import { App, Notice, PluginSettingTab, Setting } from "obsidian";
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

  constructor(app: App, plugin: McpBridgePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    this.displayServerStatus(containerEl);

    new Setting(containerEl).setName("Server configuration").setHeading();

    new Setting(containerEl)
      .setName("HTTP server port")
      .setDesc("Port for the loopback HTTP/SSE MCP server (default: 22360). Restarts on blur if changed.")
      .addText((text) => {
        text
          .setPlaceholder("22360")
          .setValue(this.plugin.settings.mcpHttpPort.toString())
          .onChange(async (value) => {
            const port = parseInt(value, 10);
            if (isNaN(port) || port < 1024 || port > 65535) return;
            this.plugin.settings.mcpHttpPort = port;
            await this.plugin.saveSettings();
          });

        text.inputEl.addEventListener("blur", async () => {
          const value = text.getValue();
          const port = parseInt(value, 10);
          if (isNaN(port) || port < 1024 || port > 65535) {
            text.setValue(this.plugin.settings.mcpHttpPort.toString());
            return;
          }
          if (port !== this.plugin.httpServer?.serverPort) {
            await this.plugin.restartServer();
            this.display();
          }
        });
      });

    const token = this.plugin.getAuthToken();
    const tokenPreview = token
      ? `${token.slice(0, 8)}...${token.slice(-4)}`
      : "(not generated)";

    new Setting(containerEl)
      .setName("Bearer auth token")
      .setDesc(
        `Required in Authorization: Bearer <token> for all endpoints. Stored only in ~/.config/obsidian-mcp/tokens.json (0600), not inside the vault. Current: ${tokenPreview}`
      )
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
          this.display();
        });
      });

    new Setting(containerEl).setName("Agent behavior").setHeading();

    new Setting(containerEl)
      .setName("Allow agents to foreground notes")
      .setDesc(
        "When off (default), MCP agents cannot steal focus or raise the Obsidian window: openInObsidian is ignored and open_note opens in a background tab."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.autoOpenNotes)
          .onChange(async (v) => {
            this.plugin.settings.autoOpenNotes = v;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl).setName("Token counting").setHeading();

    new Setting(containerEl)
      .setName("Default model")
      .setDesc("Tokenizer used by vault_count_tokens when no model argument is passed.")
      .addDropdown((dd) => {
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

    const configDir = this.app.vault.configDir || ".obsidian";
    new Setting(containerEl)
      .setName("Token cache directory")
      .setDesc(
        `Where HuggingFace tokenizer files are cached locally. Empty uses ${configDir}/plugins/mcp-bridge/tokenizers/.`
      )
      .addText((text) => {
        text
          .setPlaceholder(`Default: ${configDir}/plugins/mcp-bridge/tokenizers/`)
          .setValue(this.plugin.settings.tokenCacheDir)
          .onChange(async (value) => {
            this.plugin.settings.tokenCacheDir = value;
            await this.plugin.saveSettings();
          });
      });
  }

  private displayServerStatus(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Server status").setHeading();

    const port = this.plugin.httpServer?.serverPort;
    const clients = this.plugin.httpServer?.clientCount ?? 0;

    const statusEl = containerEl.createDiv();
    const summaryLine = statusEl.createDiv();

    if (port) {
      summaryLine.createSpan({ text: "Running", cls: "mod-success" }).style.fontWeight = "600";
      summaryLine.createSpan({
        text: ` on 127.0.0.1:${port} (${clients} active SSE ${clients === 1 ? "client" : "clients"})`,
      });

      const endpointsEl = statusEl.createDiv();
      endpointsEl.style.fontSize = "0.9em";
      endpointsEl.style.color = "var(--text-muted)";
      endpointsEl.createSpan({ text: "SSE: " });
      endpointsEl.createEl("code", { text: `http://127.0.0.1:${port}/sse` });
      endpointsEl.createSpan({ text: "  |  Streamable POST: " });
      endpointsEl.createEl("code", { text: `http://127.0.0.1:${port}/mcp` });
    } else {
      summaryLine.createSpan({ text: "Not running", cls: "mod-warning" }).style.fontWeight = "600";
    }
  }
}
