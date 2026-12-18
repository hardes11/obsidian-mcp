import { Plugin, Notice } from "obsidian";
import { McpHttpServer, McpHttpServerConfig } from "./src/mcp/http-server";
import { McpRequest, McpReplyFunction } from "./src/mcp/types";
import { ToolDefinition, ToolImplementation, ToolRegistry } from "./src/shared/tool-registry";
import { PathScope } from "./src/shared/path-scope";
import { getErrorMessage, isRecord, ObsidianAppExt } from "./src/shared/tool-helpers";
import { GeneralTools, GENERAL_TOOL_DEFINITIONS } from "./src/tools/general-tools";
import {
  FilesystemTools,
  FILESYSTEM_TOOL_DEFINITIONS,
  setFilesystemToolsUnloaded,
} from "./src/tools/filesystem-tools";
import { RuntimeTools, RUNTIME_TOOL_DEFINITIONS } from "./src/tools/runtime-tools";
import { RagTools, RAG_TOOL_DEFINITIONS } from "./src/tools/rag-tools";
import { TokenTools, TOKEN_TOOL_DEFINITIONS } from "./src/tools/token-tools";
import {
  McpBridgeSettings,
  DEFAULT_SETTINGS,
  McpBridgeSettingTab,
} from "./src/settings";
import {
  generateAuthToken,
  readPortToken,
  writePortToken,
} from "./src/shared/token-store";

export default class McpBridgePlugin extends Plugin {
  public httpServer!: McpHttpServer;
  public settings!: McpBridgeSettings;
  public toolRegistry!: ToolRegistry;
  private authToken = "";
  private migratedLegacyToken = "";

  async onload(): Promise<void> {
    setFilesystemToolsUnloaded(false);
    await this.loadSettings();
    this.addSettingTab(new McpBridgeSettingTab(this.app, this));

    this.toolRegistry = new ToolRegistry();
    this.registerTools();
    await this.startHttpServer();
  }

  onunload(): void {
    setFilesystemToolsUnloaded(true);
    void this.httpServer?.stop();
  }

  getAuthToken(): string {
    return this.authToken;
  }

  private ensureAuthTokenForPort(port: number): string {
    const existing = readPortToken(port);
    if (existing && existing.length >= 16) {
      this.authToken = existing;
      return existing;
    }

    const token =
      this.authToken.length >= 16
        ? this.authToken
        : this.migratedLegacyToken.length >= 16
          ? this.migratedLegacyToken
          : generateAuthToken();
    this.authToken = token;
    this.migratedLegacyToken = "";

    try {
      writePortToken(port, token);
    } catch (err: unknown) {
      console.error("[MCP Bridge] Failed to write token file:", err);
    }
    return token;
  }

  private registerToolClass(
    definitions: ToolDefinition[],
    implementations: ToolImplementation[]
  ): void {
    if (definitions.length !== implementations.length) {
      throw new Error(
        `Tool definition/implementation count mismatch (${definitions.length} vs ${implementations.length})`
      );
    }
    for (let i = 0; i < definitions.length; i++) {
      const def = definitions[i];
      const impl = implementations[i];
      if (!impl || def.name !== impl.name) {
        throw new Error(`Tool definition/implementation mismatch for ${def.name}`);
      }
      this.toolRegistry.register(def, impl);
    }
  }

  private registerTools(): void {
    const generalTools = new GeneralTools(this.app);
    this.registerToolClass(GENERAL_TOOL_DEFINITIONS, generalTools.createImplementations());

    const fsTools = new FilesystemTools(this.app, () => this.settings);
    this.registerToolClass(FILESYSTEM_TOOL_DEFINITIONS, fsTools.createImplementations());

    const rtTools = new RuntimeTools(this.app, () => this.settings);
    this.registerToolClass(RUNTIME_TOOL_DEFINITIONS, rtTools.createImplementations());

    const ragTools = new RagTools(this.app);
    this.registerToolClass(RAG_TOOL_DEFINITIONS, ragTools.createImplementations());

    const tokenTools = new TokenTools(this.app, () => this.settings);
    this.registerToolClass(TOKEN_TOOL_DEFINITIONS, tokenTools.createImplementations());
  }

  private async startHttpServer(): Promise<void> {
    try {
      const vaultName = this.app.vault.getName();
      this.ensureAuthTokenForPort(this.settings.mcpHttpPort);

      const config: McpHttpServerConfig = {
        onMessage: (request: McpRequest, reply: McpReplyFunction, scope?: PathScope) => {
          void this.toolRegistry.handleToolCall(request, reply, scope);
        },
        onReload: async () => {
          const plugins = (this.app as ObsidianAppExt).plugins;
          const id = this.manifest.id;
          if (plugins?.disablePlugin && plugins?.enablePlugin) {
            await plugins.disablePlugin(id);
            await plugins.enablePlugin(id);
          }
        },
        serverInfo: {
          name: `${this.manifest.id} (${vaultName})`,
          version: this.manifest.version,
        },
        getToolDefinitions: (scope?: PathScope) =>
          this.toolRegistry.getToolDefinitions(undefined, scope),
        getAuthToken: () => this.authToken,
      };

      this.httpServer = new McpHttpServer(config);
      const port = await this.httpServer.start(this.settings.mcpHttpPort);
      this.ensureAuthTokenForPort(port);

      new Notice(`MCP Bridge (${vaultName}) running on port ${port}`, 5000);
    } catch (error: unknown) {
      const msg = getErrorMessage(error);
      console.error("[MCP Bridge] Failed to start HTTP server:", msg);
      new Notice(`MCP Bridge failed to start: ${msg}`, 8000);
    }
  }

  async restartServer(): Promise<void> {
    await this.httpServer?.stop();
    await this.startHttpServer();
  }

  async loadSettings(): Promise<void> {
    const loaded: unknown = await this.loadData();
    const raw = isRecord(loaded) ? loaded : {};
    const migratedToken = typeof raw.authToken === "string" ? raw.authToken : "";

    this.settings = {
      mcpHttpPort:
        typeof raw.mcpHttpPort === "number" ? raw.mcpHttpPort : DEFAULT_SETTINGS.mcpHttpPort,
      defaultModel:
        typeof raw.defaultModel === "string" ? raw.defaultModel : DEFAULT_SETTINGS.defaultModel,
      tokenCacheDir:
        typeof raw.tokenCacheDir === "string" ? raw.tokenCacheDir : DEFAULT_SETTINGS.tokenCacheDir,
      autoOpenNotes:
        typeof raw.autoOpenNotes === "boolean" ? raw.autoOpenNotes : DEFAULT_SETTINGS.autoOpenNotes,
    };

    if (migratedToken) {
      this.migratedLegacyToken = migratedToken;
      // Strip legacy authToken from vault data.json so tokens live only in 0600 tokens.json.
      await this.saveSettings();
    }
  }

  async regenerateAuthToken(): Promise<void> {
    this.authToken = generateAuthToken();
    const port = this.httpServer?.serverPort || this.settings.mcpHttpPort;
    try {
      writePortToken(port, this.authToken);
    } catch (err: unknown) {
      console.error("[MCP Bridge] Failed to write token file:", err);
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
