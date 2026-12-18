import { App } from "obsidian";
import { ToolImplementation, ToolDefinition } from "../shared/tool-registry";
import { McpReplyFunction } from "../mcp/types";
import { normalizePathPrefix } from "../obsidian/utils";
import { PathScope, UNRESTRICTED_SCOPE } from "../shared/path-scope";
import { matchesPathPrefix } from "../shared/vault-path";
import { errorReply, getErrorMessage } from "../shared/tool-helpers";

const MAX_REGEX_LENGTH = 500;

export const GENERAL_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "get_current_file",
    description: "Get the currently active file in Obsidian",
    category: "workspace",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_workspace_files",
    description: "List all files in the Obsidian vault",
    category: "workspace",
    inputSchema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Optional regex pattern to filter files",
        },
        path: {
          type: "string",
          description:
            "Optional vault-relative path prefix — only files under it are listed (e.g. \"Projects\" or \"Projects/\"). Case-sensitive; trailing slash ignored. Default: whole vault.",
        },
      },
    },
  },
];

export class GeneralTools {
  constructor(private app: App) {}

  createImplementations(): ToolImplementation[] {
    return [
      {
        name: "get_current_file",
        handler: async (
          _args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          const activeFile = this.app.workspace.getActiveFile();
          if (activeFile && scope.isRestricted && !scope.isPathAllowed(activeFile.path)) {
            reply({
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ blocked: true, reason: "Active file is outside MCP scope" }),
                  },
                ],
              },
            });
            return;
          }
          reply({
            result: {
              content: [
                {
                  type: "text",
                  text: activeFile
                    ? JSON.stringify({ path: activeFile.path, name: activeFile.name })
                    : "{}",
                },
              ],
            },
          });
        },
      },
      {
        name: "get_workspace_files",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          const { pattern, path } = args;
          const pathPrefix = normalizePathPrefix(path);
          const allFiles = this.app.vault.getFiles();
          let paths = allFiles.map((f) => f.path);

          if (scope.isRestricted) {
            paths = paths.filter((p) => scope.isPathAllowed(p));
          }

          if (pathPrefix) {
            paths = paths.filter((p) => matchesPathPrefix(p, pathPrefix));
          }

          if (pattern !== undefined && pattern !== null) {
            if (typeof pattern !== "string") {
              errorReply(reply, "pattern must be a string", -32602);
              return;
            }
            if (pattern.length > MAX_REGEX_LENGTH) {
              errorReply(reply, `pattern exceeds maximum length (${MAX_REGEX_LENGTH})`, -32602);
              return;
            }
            if (pattern.length > 0) {
              let regex: RegExp;
              try {
                regex = new RegExp(pattern);
              } catch (err: unknown) {
                errorReply(reply, `Invalid regex pattern: ${getErrorMessage(err)}`, -32602);
                return;
              }
              paths = paths.filter((p) => regex.test(p));
            }
          }

          reply({
            result: {
              content: [{ type: "text", text: JSON.stringify(paths) }],
            },
          });
        },
      },
    ];
  }
}
