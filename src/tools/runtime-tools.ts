import { App, FileSystemAdapter, TFile } from "obsidian";
import { ToolImplementation, ToolDefinition } from "../shared/tool-registry";
import { McpReplyFunction } from "../mcp/types";
import { withMutationLock, waitForCacheResolve } from "../shared/mutation-queue";
import type { McpBridgeSettings } from "../settings";
import { PathScope, UNRESTRICTED_SCOPE, tryNormalizeScopePath } from "../shared/path-scope";
import { normalizeVaultRelPath, assertRealPathInsideVault } from "../shared/vault-path";
import {
  textReply,
  errorReply,
  getErrorMessage,
  MarkdownViewExt,
  ObsidianAppExt,
} from "../shared/tool-helpers";

interface DataviewPluginExt {
  api?: {
    queryMarkdown(query: string): Promise<unknown>;
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const RUNTIME_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "rename_file",
    description:
      "Rename or move any vault file (notes, images, PDFs). Automatically updates [[wikilinks]] and embeds pointing to it. This is the only rename/move tool.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Current vault-relative path" },
        to: { type: "string", description: "New vault-relative path" },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "get_backlinks",
    description:
      "Get all notes that link to the given note (real backlink graph, not regex). Requires Obsidian running.",
    category: "workspace",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path of the target note" },
      },
      required: ["path"],
    },
  },
  {
    name: "get_metadata",
    description:
      "Get frontmatter, tags, headings (with 1-indexed line numbers), links, and backlinks from Obsidian's indexed metadata cache. Requires Obsidian running.",
    category: "workspace",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path of the note" },
      },
      required: ["path"],
    },
  },
  {
    name: "query_dataview",
    description:
      "Execute a Dataview query (DQL) and return results. Requires Obsidian + Dataview plugin running.",
    category: "workspace",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Dataview query (DQL), e.g. 'LIST FROM #tag'" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_open_tabs",
    description:
      "List all currently open tabs/panes in Obsidian with their file paths and active status.",
    category: "workspace",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "open_note",
    description:
      "Open a note in Obsidian's UI. Background by default: opens/reuses a tab WITHOUT activating it or raising the Obsidian window. background:false (foreground) is blocked unless the vault owner enabled 'Allow agents to foreground notes' in plugin settings (degrades to background otherwise). Optionally jumps to a specific line.",
    category: "workspace",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path of the note to open" },
        newLeaf: { type: "boolean", description: "Open in a new split/tab (default: false)" },
        line: { type: "integer", description: "Line number to jump to after opening (1-indexed, optional)" },
        background: {
          type: "boolean",
          description:
            "Open/reuse a tab WITHOUT activating it or raising the window (default: true). Setting false requires 'Allow agents to foreground notes' in settings.",
        },
      },
      required: ["path"],
    },
  },
];

export class RuntimeTools {
  constructor(private app: App, private getSettings?: () => McpBridgeSettings) {}

  private foregroundAllowed(): boolean {
    return !!this.getSettings?.()?.autoOpenNotes;
  }

  private resolveSafePath(
    rawPath: unknown,
    scope: PathScope,
    opts: { allowNonExistent?: boolean } = {}
  ): string {
    const configDir = this.app.vault.configDir;
    const rel = normalizeVaultRelPath(rawPath, { configDir });
    if (scope.isRestricted && !scope.isPathAllowed(rel)) {
      throw new Error("Access denied by MCP scope");
    }
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return assertRealPathInsideVault(adapter.getBasePath(), rel, {
        allowNonExistent: opts.allowNonExistent,
        scope,
      });
    }
    return rel;
  }

  private getFile(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : null;
  }

  private collectBacklinks(targetPath: string, scope: PathScope): string[] {
    const resolvedLinks = this.app.metadataCache.resolvedLinks || {};
    const backlinks: string[] = [];
    for (const [source, links] of Object.entries(resolvedLinks)) {
      if (scope.isRestricted && !scope.isPathAllowed(source)) continue;
      if (links[targetPath]) {
        backlinks.push(`${source} (${links[targetPath]} link${links[targetPath] !== 1 ? "s" : ""})`);
      }
    }
    return backlinks;
  }

  createImplementations(): ToolImplementation[] {
    return [
      // --- rename_file ---
      {
        name: "rename_file",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            await withMutationLock(async () => {
              const from = typeof args.from === "string" ? args.from : "";
              const to = typeof args.to === "string" ? args.to : "";
              if (!from || !to) return errorReply(reply, "from and to are required");

              const safeFrom = this.resolveSafePath(from, scope);
              const safeTo = this.resolveSafePath(to, scope, { allowNonExistent: true });

              const file = this.getFile(safeFrom);
              if (!file) return errorReply(reply, `File not found: ${from}`);
              if (scope.isRestricted && !scope.isPathAllowed(file.path)) {
                return errorReply(reply, "Access denied by MCP scope");
              }

              if (!scope.isRestricted) {
                await this.app.fileManager.renameFile(file, safeTo);
                await waitForCacheResolve(this.app, [safeTo]);
                textReply(reply, `Renamed: ${safeFrom} → ${safeTo}`);
                return;
              }

              const oldName = file.basename;
              const newName = (safeTo.split("/").pop() || safeTo).replace(/\.[^/.]+$/, "");
              const oldNameExt = file.name;
              const newNameExt = safeTo.split("/").pop() || safeTo;
              const oldPath = file.path;

              const resolvedLinks = this.app.metadataCache.resolvedLinks || {};
              const affectedFiles = new Set<string>();
              for (const [sourcePath, links] of Object.entries(resolvedLinks)) {
                if (links[oldPath]) affectedFiles.add(sourcePath);
              }

              for (const f of this.app.vault.getMarkdownFiles()) {
                const cache = this.app.metadataCache.getFileCache(f);
                const allRefs = [...(cache?.embeds ?? []), ...(cache?.links ?? [])];
                for (const ref of allRefs) {
                  if (
                    ref.link === oldPath ||
                    ref.link === oldName ||
                    ref.link === oldNameExt ||
                    ref.link === oldPath.split("/").pop()
                  ) {
                    affectedFiles.add(f.path);
                    break;
                  }
                }
              }

              await this.app.fileManager.renameFile(file, safeTo);

              let updatedCount = 0;
              const writtenPaths: string[] = [];
              const bareLinkRegex = new RegExp(`\\[\\[${escapeRegex(oldName)}\\]\\]`, "g");
              const suffixedLinkRegex = new RegExp(
                `\\[\\[${escapeRegex(oldName)}((?:\\||#)[^\\]]*)\\]\\]`,
                "g"
              );
              const embedExtRegex = new RegExp(
                `!\\[\\[${escapeRegex(oldNameExt)}((?:\\||#)[^\\]]*)?\\]\\]`,
                "g"
              );
              const embedBareRegex = new RegExp(`!\\[\\[${escapeRegex(oldName)}\\]\\]`, "g");

              for (const rawSourcePath of affectedFiles) {
                if (!scope.isPathAllowed(rawSourcePath)) continue;
                const readPath = rawSourcePath === oldPath ? safeTo : rawSourcePath;
                const content = await this.app.vault.adapter.read(readPath);

                let newContent = content.replace(bareLinkRegex, () => `[[${newName}]]`);
                newContent = newContent.replace(
                  suffixedLinkRegex,
                  (_m, suffix: string) => `[[${newName}${suffix}]]`
                );
                newContent = newContent.replace(
                  embedExtRegex,
                  (_m, suffix?: string) => `![[${newNameExt}${suffix || ""}]]`
                );
                if (file.extension !== "md") {
                  newContent = newContent.replace(embedBareRegex, () => `![[${newNameExt}]]`);
                }

                if (newContent !== content) {
                  await this.app.vault.adapter.write(readPath, newContent);
                  writtenPaths.push(readPath);
                  updatedCount++;
                }
              }

              await waitForCacheResolve(this.app, [safeTo, ...writtenPaths]);
              textReply(reply, `Renamed (${updatedCount} links updated): ${safeFrom} → ${safeTo}`);
            });
          } catch (err: unknown) {
            errorReply(reply, `rename_file failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- get_backlinks ---
      {
        name: "get_backlinks",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const path = typeof args.path === "string" ? args.path : "";
            if (!path) return errorReply(reply, "path is required");

            const safePath = this.resolveSafePath(path, scope);
            const file = this.getFile(safePath);
            if (!file) return errorReply(reply, `File not found: ${path}`);
            if (scope.isRestricted && !scope.isPathAllowed(file.path)) {
              return errorReply(reply, "Access denied by MCP scope");
            }

            const backlinks = this.collectBacklinks(file.path, scope);
            textReply(reply, backlinks.length ? backlinks.join("\n") : "No backlinks found");
          } catch (err: unknown) {
            errorReply(reply, `get_backlinks failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- get_metadata ---
      {
        name: "get_metadata",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const path = typeof args.path === "string" ? args.path : "";
            if (!path) return errorReply(reply, "path is required");

            const safePath = this.resolveSafePath(path, scope);
            const file = this.getFile(safePath);
            if (!file) return errorReply(reply, `File not found: ${path}`);
            if (scope.isRestricted && !scope.isPathAllowed(file.path)) {
              return errorReply(reply, "Access denied by MCP scope");
            }

            const cache = this.app.metadataCache.getFileCache(file);
            const backlinks = this.collectBacklinks(file.path, scope);
            if (!cache) {
              return textReply(reply, JSON.stringify({ note: file.path, metadata: null, backlinks }, null, 2));
            }

            const frontmatter = cache.frontmatter ?? {};
            const tags = (cache.tags ?? []).map((t) => t.tag);
            const headings = (cache.headings ?? []).map((h) => ({
              level: h.level,
              text: h.heading,
              line: h.position?.start?.line != null ? h.position.start.line + 1 : null,
            }));

            const srcDir = file.path.includes("/")
              ? file.path.slice(0, file.path.lastIndexOf("/"))
              : "";
            const rawLinks = (cache.links ?? []).map((l) => l.link);
            const links = scope.isRestricted
              ? rawLinks.filter((linkTarget) => {
                  const baseTarget = (linkTarget || "").split("#")[0].split("^")[0].trim();
                  const dest = this.app.metadataCache.getFirstLinkpathDest(linkTarget, file.path);
                  if (dest) {
                    return scope.isPathAllowed(dest.path);
                  }
                  if (!baseTarget) return true;
                  const normBase = tryNormalizeScopePath(baseTarget);
                  const relCandidate = srcDir && normBase ? `${srcDir}/${normBase}` : normBase;
                  return Boolean(
                    (normBase && scope.isPathAllowed(normBase)) ||
                      (relCandidate && scope.isPathAllowed(relCandidate))
                  );
                })
              : rawLinks;

            textReply(
              reply,
              JSON.stringify({ note: file.path, frontmatter, tags, headings, links, backlinks }, null, 2)
            );
          } catch (err: unknown) {
            errorReply(reply, `get_metadata failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- query_dataview ---
      {
        name: "query_dataview",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            if (scope.isRestricted && !scope.isToolAllowed("query_dataview")) {
              return errorReply(reply, "Access denied by MCP scope");
            }
            const query = args.query;
            if (!query || typeof query !== "string") return errorReply(reply, "query is required");

            const dvPlugin = (this.app as ObsidianAppExt).plugins?.plugins?.dataview as
              | DataviewPluginExt
              | undefined;
            if (!dvPlugin) return errorReply(reply, "Dataview plugin is not installed or not enabled");

            const api = dvPlugin.api;
            if (!api) return errorReply(reply, "Dataview API not available");

            const result = await api.queryMarkdown(query);
            const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
            textReply(reply, text);
          } catch (err: unknown) {
            errorReply(reply, `query_dataview failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- get_open_tabs ---
      {
        name: "get_open_tabs",
        handler: async (
          _args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const leaves = this.app.workspace.getLeavesOfType("markdown");
            const activeLeaf = this.app.workspace.getMostRecentLeaf();

            const tabs = leaves
              .map((leaf) => {
                const viewFile = (leaf.view as MarkdownViewExt).file;
                const safeFile = viewFile instanceof TFile ? viewFile : null;
                return {
                  path: safeFile?.path ?? null,
                  name: safeFile?.name ?? null,
                  active: leaf === activeLeaf,
                  pinned: leaf.getViewState().pinned ?? false,
                };
              })
              .filter((tab) => !scope.isRestricted || !tab.path || scope.isPathAllowed(tab.path));

            textReply(reply, JSON.stringify(tabs, null, 2));
          } catch (err: unknown) {
            errorReply(reply, `get_open_tabs failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- open_note ---
      {
        name: "open_note",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const path = typeof args.path === "string" ? args.path : "";
            const newLeaf = Boolean(args.newLeaf);
            const line = typeof args.line === "number" ? args.line : undefined;
            const background = args.background === undefined ? true : Boolean(args.background);
            if (!path) return errorReply(reply, "path is required");

            const safePath = this.resolveSafePath(path, scope);
            const file = this.getFile(safePath);
            if (!file) return errorReply(reply, `File not found: ${path}`);
            if (scope.isRestricted && !scope.isPathAllowed(file.path)) {
              return errorReply(reply, "Access denied by MCP scope");
            }

            let foregroundRequested = !background;
            let foregroundBlocked = false;
            if (foregroundRequested && !this.foregroundAllowed()) {
              foregroundRequested = false;
              foregroundBlocked = true;
            }

            if (!foregroundRequested) {
              const leaves = this.app.workspace.getLeavesOfType("markdown");
              const existingLeaf = newLeaf
                ? null
                : leaves.find((l) => (l.view as MarkdownViewExt).file?.path === file.path);
              let target = existingLeaf ?? null;
              let created = false;
              let prevActive = this.app.workspace.getMostRecentLeaf();
              if (!target) {
                const inactiveTab = newLeaf
                  ? null
                  : leaves.find((l) => l !== prevActive && !l.getViewState().pinned);
                if (inactiveTab) {
                  target = inactiveTab;
                } else {
                  target = this.app.workspace.getLeaf("tab");
                  created = true;
                }
              }
              await target.openFile(file, { active: false });
              if (created && prevActive) {
                try {
                  this.app.workspace.setActiveLeaf(prevActive, { focus: false });
                } catch {
                  // best-effort focus restore only
                }
              }
              if (line !== undefined) {
                const view = target.view as MarkdownViewExt;
                if (view.editor) {
                  const pos = { line: Math.max(0, line - 1), ch: 0 };
                  view.editor.setCursor(pos);
                  view.editor.scrollIntoView({ from: pos, to: pos }, true);
                }
              }
              textReply(
                reply,
                `Opened (background${foregroundBlocked ? ", foreground blocked by setting" : ""}): ${file.path}${line !== undefined ? ` at line ${line}` : ""}`
              );
              return;
            }

            await this.app.workspace.openLinkText(file.path, "", newLeaf);
            if (line !== undefined) {
              const leaf = this.app.workspace.getMostRecentLeaf();
              const view = leaf ? (leaf.view as MarkdownViewExt) : null;
              if (view?.editor) {
                const pos = { line: Math.max(0, line - 1), ch: 0 };
                view.editor.setCursor(pos);
                view.editor.scrollIntoView({ from: pos, to: pos }, true);
              }
            }
            textReply(
              reply,
              `Opened: ${file.path}${newLeaf ? " (new split)" : ""}${line !== undefined ? ` at line ${line}` : ""}`
            );
          } catch (err: unknown) {
            errorReply(reply, `open_note failed: ${getErrorMessage(err)}`);
          }
        },
      },
    ];
  }
}
