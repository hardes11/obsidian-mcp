import * as nodePath from "node:path";
import { App, FileSystemAdapter, TFile } from "obsidian";
import { ToolImplementation, ToolDefinition } from "../shared/tool-registry";
import { McpReplyFunction } from "../mcp/types";
import { countTokens } from "tokenizer-core";
import type { McpBridgeSettings } from "../settings";
import { PathScope, UNRESTRICTED_SCOPE } from "../shared/path-scope";
import { normalizeVaultRelPath, assertRealPathInsideVault } from "../shared/vault-path";
import { textReply, errorReply, getErrorMessage } from "../shared/tool-helpers";

export const TOKEN_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "vault_count_tokens",
    description:
      "Count LLM tokens for a Markdown note. Returns { tokens, model, source, bytes, chars }. " +
      'source is "exact" for GLM/GPT/Qwen/DeepSeek (real HuggingFace/tiktoken tokenizers) and "approx" for Claude/Gemini. ' +
      "First call per HuggingFace-source model downloads the tokenizer from HuggingFace and caches it under the plugin's tokenizers/ directory (subsequent calls are offline).",
    category: "workspace",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the Markdown note to count.",
        },
        model: {
          type: "string",
          description:
            'Model whose tokenizer to use (e.g. "glm-5.2", "gpt-4o", "claude"). Defaults to the plugin\'s configured default model.',
        },
      },
      required: ["path"],
    },
  },
];

export class TokenTools {
  constructor(
    private app: App,
    private getSettings: () => McpBridgeSettings
  ) {}

  private getFile(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : null;
  }

  private resolveCacheDir(): string {
    const configured = this.getSettings().tokenCacheDir;
    if (configured && configured.trim().length > 0) return configured.trim();
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      throw new Error("Local FileSystemAdapter is required to resolve tokenizer cache directory");
    }
    const configDir = this.app.vault.configDir;
    return nodePath.join(adapter.getBasePath(), configDir, "plugins", "mcp-bridge", "tokenizers");
  }

  createImplementations(): ToolImplementation[] {
    return [
      {
        name: "vault_count_tokens",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const path = typeof args.path === "string" ? args.path : "";
            const model = typeof args.model === "string" ? args.model : undefined;
            if (!path) return errorReply(reply, "path is required");

            const configDir = this.app.vault.configDir;
            const rel = normalizeVaultRelPath(path, { configDir });
            if (scope.isRestricted && !scope.isPathAllowed(rel)) {
              return errorReply(reply, "Access denied by MCP scope");
            }
            const adapter = this.app.vault.adapter;
            const safePath =
              adapter instanceof FileSystemAdapter
                ? assertRealPathInsideVault(adapter.getBasePath(), rel, { scope })
                : rel;

            const file = this.getFile(safePath);
            if (!file) return errorReply(reply, `File not found: ${path}`);
            if (scope.isRestricted && !scope.isPathAllowed(file.path)) {
              return errorReply(reply, "Access denied by MCP scope");
            }
            if (file.extension !== "md") {
              return errorReply(reply, "path is not a markdown file");
            }

            const settings = this.getSettings();
            const resolvedModel = model || settings.defaultModel;
            const cacheDir = this.resolveCacheDir();

            const text = await this.app.vault.read(file);
            const result = await countTokens(text, resolvedModel, cacheDir);

            textReply(reply, JSON.stringify(result, null, 2));
          } catch (err: unknown) {
            errorReply(reply, `token count failed: ${getErrorMessage(err)}`);
          }
        },
      },
    ];
  }
}
