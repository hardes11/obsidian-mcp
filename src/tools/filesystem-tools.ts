import { App, EventRef, FileSystemAdapter, TAbstractFile } from "obsidian";
import { ToolImplementation, ToolDefinition } from "../shared/tool-registry";
import { McpReplyFunction, McpTextContent } from "../mcp/types";
import { McpBridgeSettings } from "../settings";
import { withMutationLock } from "../shared/mutation-queue";
import { normalizePathPrefix } from "../obsidian/utils";
import { PathScope, UNRESTRICTED_SCOPE, tryNormalizeScopePath } from "../shared/path-scope";
import {
  normalizeVaultRelPath,
  assertRealPathInsideVault,
  matchesPathPrefix,
} from "../shared/vault-path";
import {
  textReply,
  errorReply,
  getErrorMessage,
  MarkdownViewExt,
} from "../shared/tool-helpers";

// --- Broken Link Auto-Lint ---
let filesystemUnloadEpoch = 0;
export function setFilesystemToolsUnloaded(v: boolean): void {
  if (v) filesystemUnloadEpoch++;
}

const LINK_MARKER = /\[\[|\]\(/;
const MAX_REPORTED_TARGETS = 20;
const MAX_TARGET_CHARS = 100;
const MAX_REGEX_LENGTH = 500;
const MAX_FILE_INFO_LINE_BYTES = 10 * 1024 * 1024;

export const FILESYSTEM_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "vault_read",
    description:
      "Read a file from the vault with 1-indexed line numbers. Use vault_list_dir to list directories.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path to the file" },
        filePath: { type: "string", description: "Alias for path (camelCase compatibility)" },
        offset: { type: "integer", description: "Line number to start reading from (1-indexed)" },
        limit: { type: "integer", description: "Maximum lines to read (default 2000, max 10000)" },
      },
    },
  },
  {
    name: "vault_write",
    description:
      "Create or overwrite a file in the vault. Content containing link syntax ([[ or ]() triggers a broken-link lint check while the metadata cache re-resolves.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path" },
        filePath: { type: "string", description: "Alias for path (camelCase compatibility)" },
        content: { type: "string", description: "Full file content to write" },
        openInObsidian: { type: "boolean", description: "Open the file in Obsidian after writing (default: false)" },
      },
      required: ["content"],
    },
  },
  {
    name: "vault_edit",
    description:
      "Find and replace an exact string in a vault file. Resulting content containing link syntax ([[ or ]() triggers a broken-link lint check.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path" },
        filePath: { type: "string", description: "Alias for path (camelCase compatibility)" },
        old_string: { type: "string", description: "Exact non-empty text to find and replace" },
        oldString: { type: "string", description: "Alias for old_string (camelCase compatibility)" },
        new_string: { type: "string", description: "Replacement text (empty string deletes the match)" },
        newString: { type: "string", description: "Alias for new_string (camelCase compatibility)" },
        openInObsidian: { type: "boolean", description: "Open the file in Obsidian after editing (default: false)" },
      },
    },
  },
  {
    name: "vault_search",
    description:
      "Search vault files for a regex pattern. Returns matching file paths and line numbers (bounded by default to avoid flooding context).",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex pattern to search for" },
        extensions: {
          type: "array",
          items: { type: "string" },
          description:
            'File extensions to search (e.g. ["md","log"]). Default: text files (md/txt/sh/py/mjs/json/csv/yml/yaml). Use ["*"] to scan every file (size-capped).',
        },
        path: {
          type: "string",
          description:
            'Optional vault-relative path prefix — only files under it are searched (e.g. "Projects" or "Projects/"). Case-sensitive; trailing slash ignored. Default: whole vault.',
        },
        max_results: {
          type: "number",
          description: "Max matching lines (or files when files_only=true) to return (default: 50, max: 500).",
        },
        max_chars: {
          type: "number",
          description: "Max total response characters before truncating (default: 8000, max: 40000).",
        },
        files_only: {
          type: "boolean",
          description: "If true, return only matching file paths with per-file match counts instead of individual lines (default: false).",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "vault_find",
    description: "Find files in the vault matching a glob pattern.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern (e.g. **/*.md)" },
        path: {
          type: "string",
          description:
            'Optional vault-relative path prefix — only files under it are considered (e.g. "Projects" or "Projects/"). Case-sensitive; trailing slash ignored. Default: whole vault.',
        },
      },
    },
  },
  {
    name: "vault_recent",
    description: "List recently modified files in the vault, newest first.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", description: "Look back N days (default 5)" },
        limit: { type: "integer", description: "Maximum results to return (default 100, max 500)" },
      },
    },
  },
  {
    name: "vault_delete",
    description: "Delete a file or directory from the vault.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path to delete" },
        recursive: { type: "boolean", description: "Recursively delete a directory and its contents (default: false)" },
      },
      required: ["path"],
    },
  },
  {
    name: "vault_create_dir",
    description: "Create a directory in the vault.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative directory path" },
      },
      required: ["path"],
    },
  },
  {
    name: "vault_file_info",
    description: "Get file metadata: size, line count, last modified time.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path" },
      },
      required: ["path"],
    },
  },
  {
    name: "vault_list_dir",
    description: "List files and directories in a vault directory. Append /*/ for subdirs only.",
    category: "file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative directory path (default: root)" },
      },
    },
  },
  {
    name: "vault_get_date",
    description: "Get today's date in YYYY-MM-DD format.",
    category: "workspace",
    inputSchema: { type: "object", properties: {} },
  },
];

export class FilesystemTools {
  constructor(
    private app: App,
    private getSettings?: () => McpBridgeSettings
  ) {}

  private autoOpenAllowed(): boolean {
    return !!this.getSettings?.()?.autoOpenNotes;
  }

  private resolveSafePath(
    rawPath: unknown,
    scope: PathScope,
    opts: { allowRoot?: boolean; allowNonExistent?: boolean; isDir?: boolean } = {}
  ): string {
    const configDir = this.app.vault.configDir;
    const rel = normalizeVaultRelPath(rawPath, {
      allowRoot: opts.allowRoot,
      configDir,
    });

    if (scope.isRestricted) {
      const allowed = opts.isDir
        ? scope.isDirBrowsable(rel)
        : rel.length > 0 && scope.isPathAllowed(rel);
      if (!allowed) {
        throw new Error("Access denied by MCP scope");
      }
    }

    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return assertRealPathInsideVault(adapter.getBasePath(), rel, {
        allowNonExistent: opts.allowNonExistent,
        scope,
        isDir: opts.isDir,
      });
    }

    return rel;
  }

  private isConfigPath(p: string): boolean {
    const cfg = this.app.vault.configDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
    if (!cfg) return false;
    const lower = p.toLowerCase();
    return lower === cfg || lower.startsWith(cfg + "/");
  }

  private async verifyRecursiveDeleteScope(rootDir: string, scope: PathScope): Promise<void> {
    if (!scope.isRestricted) return;
    const queue = [rootDir];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const listed = await this.app.vault.adapter.list(current);
      for (const f of listed.files) {
        this.resolveSafePath(f, scope, { isDir: false });
      }
      for (const sub of listed.folders) {
        const safeSub = this.resolveSafePath(sub, scope, { isDir: true });
        queue.push(safeSub);
      }
    }
  }

  private async checkBrokenLinks(
    normalizedPath: string,
    scope: PathScope = UNRESTRICTED_SCOPE
  ): Promise<{ count: number; lines: string[] }> {
    try {
      const epochAtStart = filesystemUnloadEpoch;
      const cache = this.app.metadataCache;
      const hasKey = () =>
        Object.prototype.hasOwnProperty.call(cache.unresolvedLinks, normalizedPath);

      let sawOwnResolve = false;
      await new Promise<void>((resolve) => {
        let settled = false;
        let resolveRef: EventRef | null = null;
        let timer: number | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer !== null) window.clearTimeout(timer);
          if (resolveRef) cache.offref(resolveRef);
          resolve();
        };
        resolveRef = cache.on("resolve", (f: TAbstractFile | null) => {
          if (!f || f.path === normalizedPath) {
            sawOwnResolve = true;
            finish();
          }
        });
        timer = window.setTimeout(finish, 500);
      });
      if (filesystemUnloadEpoch !== epochAtStart) return { count: 0, lines: [] };

      const deadline = Date.now() + 1500;
      while (
        !hasKey() &&
        !cache.getCache(normalizedPath) &&
        Date.now() < deadline &&
        filesystemUnloadEpoch === epochAtStart
      ) {
        await new Promise<void>((r) => window.setTimeout(r, 100));
      }

      if (filesystemUnloadEpoch === epochAtStart && !sawOwnResolve) {
        await new Promise<void>((resolve) => {
          let settled = false;
          let resolveRef: EventRef | null = null;
          let timer: number | null = null;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (timer !== null) window.clearTimeout(timer);
            if (resolveRef) cache.offref(resolveRef);
            resolve();
          };
          resolveRef = cache.on("resolve", (f: TAbstractFile | null) => {
            if (!f || f.path === normalizedPath) finish();
          });
          timer = window.setTimeout(finish, 500);
        });
      }
      if (filesystemUnloadEpoch !== epochAtStart) return { count: 0, lines: [] };

      const links = hasKey() ? cache.unresolvedLinks[normalizedPath] : undefined;
      if (!links) return { count: 0, lines: [] };

      const srcDir = normalizedPath.includes("/") ? normalizedPath.slice(0, normalizedPath.lastIndexOf("/")) : "";
      const existsOnDisk = async (candidate: string): Promise<boolean> => {
        try {
          const safe = normalizeVaultRelPath(candidate, { configDir: this.app.vault.configDir });
          return await this.app.vault.adapter.exists(safe);
        } catch {
          return false;
        }
      };

      const alive: string[] = [];
      for (const raw of Object.keys(links)) {
        const base = raw.split("|")[0].split("#")[0].split("^")[0].trim();
        if (!base) continue;

        const baseNorm = tryNormalizeScopePath(base);
        const relCandidate = srcDir && baseNorm ? `${srcDir}/${baseNorm}` : baseNorm;
        if (scope.isRestricted) {
          const baseAllowed = baseNorm ? scope.isPathAllowed(baseNorm) : false;
          const relAllowed = relCandidate ? scope.isPathAllowed(relCandidate) : false;
          if (!baseAllowed && !relAllowed) continue;
        }

        const cands = [base, base + ".md"];
        if (srcDir) {
          cands.push(srcDir + "/" + base);
          cands.push(srcDir + "/" + base + ".md");
        }
        let found = false;
        for (const c of cands) {
          if (await existsOnDisk(c)) {
            found = true;
            break;
          }
        }
        if (found) continue;
        alive.push(raw);
      }

      const targets = alive;
      const lines = targets.slice(0, MAX_REPORTED_TARGETS).map((t) => {
        const shown = t.length > MAX_TARGET_CHARS ? t.slice(0, MAX_TARGET_CHARS) + "..." : t;
        const n = links[t];
        return `- [[${shown}]]${n > 1 ? ` (x${n})` : ""} — target does not exist`;
      });
      if (targets.length > MAX_REPORTED_TARGETS) {
        lines.push(`- ... and ${targets.length - MAX_REPORTED_TARGETS} more unresolved link targets`);
      }
      return { count: targets.length, lines };
    } catch {
      return { count: 0, lines: [] };
    }
  }

  createImplementations(): ToolImplementation[] {
    return [
      // --- vault_read ---
      {
        name: "vault_read",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const actualPath = args.path ?? args.filePath;
            const offset = typeof args.offset === "number" ? args.offset : 1;
            const limit = typeof args.limit === "number" ? args.limit : 2000;
            if (!actualPath || typeof actualPath !== "string") {
              return errorReply(reply, "path is required");
            }

            const normalized = this.resolveSafePath(actualPath, scope);
            const maxLimit = Math.min(Math.max(1, Math.floor(limit || 2000)), 10000);
            const safeOffset = Math.max(1, Math.floor(offset || 1));

            const stat = await this.app.vault.adapter.stat(normalized);
            if (!stat) {
              return errorReply(reply, `Path not found: ${actualPath}`);
            }
            if (stat.type === "folder") {
              return errorReply(reply, "Path is a directory; use vault_list_dir instead");
            }

            const content = await this.app.vault.adapter.read(normalized);
            const lines = content.split("\n");
            const start = Math.max(0, safeOffset - 1);
            const end = Math.min(lines.length, start + maxLimit);
            const displayed = lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join("\n");

            textReply(reply, displayed);
          } catch (err: unknown) {
            errorReply(reply, `vault_read failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- vault_write ---
      {
        name: "vault_write",
        handler: (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) =>
          withMutationLock(async () => {
            try {
              const actualPath = args.path ?? args.filePath;
              const content = args.content;
              const openInObsidian = Boolean(args.openInObsidian);
              if (!actualPath || typeof actualPath !== "string") {
                return errorReply(reply, "path is required");
              }
              if (typeof content !== "string") {
                return errorReply(reply, "content is required");
              }

              const normalized = this.resolveSafePath(actualPath, scope, { allowNonExistent: true });
              await this.app.vault.adapter.write(normalized, content);

              let suppressed = "";
              if (openInObsidian && !this.autoOpenAllowed()) {
                suppressed = " (openInObsidian ignored: autoOpenNotes is off)";
              } else if (openInObsidian) {
                const file = this.app.vault.getAbstractFileByPath(normalized);
                if (file) await this.app.workspace.openLinkText(file.path, "", true);
              }

              const blocks: McpTextContent[] = [{ type: "text", text: `Written: ${normalized}${suppressed}` }];
              if (LINK_MARKER.test(content)) {
                const broken = await this.checkBrokenLinks(normalized, scope);
                if (broken.count > 0) {
                  blocks.push({
                    type: "text",
                    text: `Broken links (${broken.count}) — target does not exist:\n${broken.lines.join("\n")}`,
                  });
                }
              }
              reply({ result: { content: blocks } });
            } catch (err: unknown) {
              errorReply(reply, `vault_write failed: ${getErrorMessage(err)}`);
            }
          }),
      },
      // --- vault_edit ---
      {
        name: "vault_edit",
        handler: (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) =>
          withMutationLock(async () => {
            try {
              const actualPath = args.path ?? args.filePath;
              const actualOld = args.old_string ?? args.oldString;
              const actualNew = args.new_string ?? args.newString;
              const openInObsidian = Boolean(args.openInObsidian);
              if (!actualPath || typeof actualPath !== "string") {
                return errorReply(reply, "path is required");
              }
              if (typeof actualOld !== "string" || actualOld.length === 0) {
                return errorReply(reply, "old_string must be a non-empty string");
              }
              if (typeof actualNew !== "string") {
                return errorReply(reply, "new_string is required");
              }

              const normalized = this.resolveSafePath(actualPath, scope);
              const content = await this.app.vault.adapter.read(normalized);

              if (!content.includes(actualOld)) {
                return errorReply(reply, "old_string not found in content");
              }

              const matches = content.split(actualOld).length - 1;
              if (matches > 1) {
                return errorReply(reply, `Found ${matches} matches. Provide more context to identify a unique match.`);
              }

              const newContent = content.replace(actualOld, () => actualNew);
              await this.app.vault.adapter.write(normalized, newContent);

              let editLine = 0;
              let suppressed = "";
              if (openInObsidian && !this.autoOpenAllowed()) {
                suppressed = " (openInObsidian ignored: autoOpenNotes is off)";
              } else if (openInObsidian && this.autoOpenAllowed()) {
                const file = this.app.vault.getAbstractFileByPath(normalized);
                if (file) {
                  const before = content.substring(0, content.indexOf(actualOld));
                  editLine = before.split("\n").length;

                  const existingLeaf = this.app.workspace.getLeavesOfType("markdown").find(
                    (l) => (l.view as MarkdownViewExt).file?.path === file.path
                  );

                  if (existingLeaf) {
                    const view = existingLeaf.view as MarkdownViewExt;
                    if (view.editor) {
                      const pos = { line: Math.max(0, editLine - 1), ch: 0 };
                      view.editor.setCursor(pos);
                      view.editor.scrollIntoView({ from: pos, to: pos }, true);
                    }
                  } else {
                    await this.app.workspace.openLinkText(file.path, "", true);
                    const leaf = this.app.workspace.getMostRecentLeaf();
                    const view = leaf ? (leaf.view as MarkdownViewExt) : null;
                    if (view?.editor) {
                      const pos = { line: Math.max(0, editLine - 1), ch: 0 };
                      view.editor.setCursor(pos);
                      view.editor.scrollIntoView({ from: pos, to: pos }, true);
                    }
                  }
                }
              }

              const blocks: McpTextContent[] = [
                { type: "text", text: `Edited: ${normalized}${editLine ? ` (line ${editLine})` : ""}${suppressed}` },
              ];
              if (LINK_MARKER.test(newContent)) {
                const broken = await this.checkBrokenLinks(normalized, scope);
                if (broken.count > 0) {
                  blocks.push({
                    type: "text",
                    text: `Broken links (${broken.count}) — target does not exist:\n${broken.lines.join("\n")}`,
                  });
                }
              }
              reply({ result: { content: blocks } });
            } catch (err: unknown) {
              errorReply(reply, `vault_edit failed: ${getErrorMessage(err)}`);
            }
          }),
      },
      // --- vault_search ---
      {
        name: "vault_search",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const { pattern, extensions, path, max_results, max_chars, files_only } = args;
            if (!pattern || typeof pattern !== "string") {
              return errorReply(reply, "pattern is required");
            }
            if (pattern.length > MAX_REGEX_LENGTH) {
              return errorReply(reply, `pattern exceeds maximum length (${MAX_REGEX_LENGTH})`);
            }

            let regex: RegExp;
            try {
              regex = new RegExp(pattern, "m");
            } catch (err: unknown) {
              return errorReply(reply, `Invalid regex pattern: ${getErrorMessage(err)}`);
            }

            const TEXT_EXTENSIONS = new Set(["md", "txt", "sh", "py", "mjs", "json", "csv", "yml", "yaml"]);
            const MAX_SEARCH_BYTES = 5 * 1024 * 1024;
            const maxResults = Math.min(Math.max(1, Math.floor(Number(max_results) || 50)), 500);
            const maxChars = Math.min(Math.max(500, Math.floor(Number(max_chars) || 8000)), 40000);
            const filesOnly = Boolean(files_only);
            const COUNT_CEILING = 2000;

            const extList = Array.isArray(extensions)
              ? extensions
                  .filter((e): e is string => typeof e === "string")
                  .map((e) => e.trim())
                  .filter((e) => e.length > 0)
              : [];
            const extSet =
              extList.length === 0
                ? TEXT_EXTENSIONS
                : extList.includes("*")
                  ? null
                  : new Set(extList.map((e) => e.replace(/^\.+/, "").toLowerCase()).filter(Boolean));
            const pathPrefix = normalizePathPrefix(path);

            const files = this.app.vault
              .getFiles()
              .filter(
                (f) =>
                  !this.isConfigPath(f.path) &&
                  (!scope.isRestricted || scope.isPathAllowed(f.path)) &&
                  (extSet === null || extSet.has(f.extension.toLowerCase())) &&
                  f.stat.size <= MAX_SEARCH_BYTES &&
                  matchesPathPrefix(f.path, pathPrefix)
              );

            const results: string[] = [];
            let usedChars = 0;
            let totalMatches = 0;
            let matchedFiles = 0;
            let truncated = false;
            let cappedCount = false;

            for (const file of files) {
              let content: string;
              try {
                content = await this.app.vault.cachedRead(file);
              } catch {
                continue;
              }
              const lines = content.split("\n");
              let fileMatchCount = 0;

              for (let i = 0; i < lines.length; i++) {
                if (regex.test(lines[i])) {
                  fileMatchCount++;
                  totalMatches++;

                  if (!filesOnly && !truncated) {
                    const entry = `${file.path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`;
                    const nextChars = usedChars + (results.length > 0 ? 1 : 0) + entry.length;
                    if (results.length >= maxResults || nextChars > maxChars) {
                      truncated = true;
                    } else {
                      results.push(entry);
                      usedChars = nextChars;
                    }
                  }

                  if (totalMatches >= COUNT_CEILING) {
                    cappedCount = true;
                    break;
                  }
                }
              }

              if (fileMatchCount > 0) {
                matchedFiles++;
                if (filesOnly && !truncated) {
                  const entry = `${file.path} (${fileMatchCount} ${fileMatchCount === 1 ? "match" : "matches"})`;
                  const nextChars = usedChars + (results.length > 0 ? 1 : 0) + entry.length;
                  if (results.length >= maxResults || nextChars > maxChars) {
                    truncated = true;
                  } else {
                    results.push(entry);
                    usedChars = nextChars;
                  }
                }
              }

              if (cappedCount) break;
            }

            if (results.length === 0) {
              return textReply(reply, "No matches found");
            }

            let body = results.join("\n");
            if (truncated) {
              const unit = filesOnly ? "file(s)" : "matches";
              const totalShown = filesOnly ? matchedFiles : totalMatches;
              body += `\n\n[truncated: showed ${results.length} of ${totalShown}${cappedCount ? "+" : ""} ${unit} across ${matchedFiles} file(s); narrow path/pattern, use files_only: true, or pass max_results/max_chars]`;
            }

            textReply(reply, body);
          } catch (err: unknown) {
            errorReply(reply, `vault_search failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- vault_find ---
      {
        name: "vault_find",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const pattern = args.pattern === undefined ? "**/*" : args.pattern;
            const path = args.path;
            if (typeof pattern !== "string") {
              return errorReply(reply, "pattern must be a string");
            }
            if (pattern.length > MAX_REGEX_LENGTH) {
              return errorReply(reply, `pattern exceeds maximum length (${MAX_REGEX_LENGTH})`);
            }

            const pathPrefix = normalizePathPrefix(path);
            const globRegex = pattern
              .replace(/\*\*\//g, "\0GLOBSTAR_SLASH\0")
              .replace(/\*\*/g, "\0GLOBSTAR\0")
              .replace(/\*/g, "\0STAR\0")
              .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
              .replace(/\0GLOBSTAR_SLASH\0/g, "(?:.*/)?")
              .replace(/\0GLOBSTAR\0/g, ".*")
              .replace(/\0STAR\0/g, "[^/]*");

            const regex = new RegExp(`^${globRegex}$`);
            const files = this.app.vault.getFiles();
            const matched = files
              .filter(
                (f) =>
                  !this.isConfigPath(f.path) &&
                  (!scope.isRestricted || scope.isPathAllowed(f.path)) &&
                  regex.test(f.path) &&
                  matchesPathPrefix(f.path, pathPrefix)
              )
              .map((f) => f.path);

            textReply(reply, matched.length ? matched.join("\n") : "No files found");
          } catch (err: unknown) {
            errorReply(reply, `vault_find failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- vault_recent ---
      {
        name: "vault_recent",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const rawDays = Number(args.days ?? 5);
            const rawLimit = Number(args.limit ?? 100);
            const safeDays = Math.max(0.01, Math.min(Number.isFinite(rawDays) ? rawDays : 5, 3650));
            const safeLimit = Math.min(Math.max(1, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 100)), 500);
            const cutoff = Date.now() - safeDays * 86400000;
            const files = this.app.vault.getFiles();
            const recent = files
              .filter(
                (f) =>
                  !this.isConfigPath(f.path) &&
                  (!scope.isRestricted || scope.isPathAllowed(f.path)) &&
                  f.stat.mtime > cutoff
              )
              .sort((a, b) => b.stat.mtime - a.stat.mtime)
              .slice(0, safeLimit)
              .map((f) => `${new Date(f.stat.mtime).toISOString()} ${f.path}`);

            textReply(reply, recent.length ? recent.join("\n") : `No files modified in the last ${safeDays} days`);
          } catch (err: unknown) {
            errorReply(reply, `vault_recent failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- vault_delete ---
      {
        name: "vault_delete",
        handler: (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) =>
          withMutationLock(async () => {
            try {
              const path = args.path;
              const recursive = Boolean(args.recursive);
              if (!path || typeof path !== "string") {
                return errorReply(reply, "path is required");
              }

              const normalized = this.resolveSafePath(path, scope);
              const stat = await this.app.vault.adapter.stat(normalized);
              if (!stat) {
                return errorReply(reply, `Path not found: ${path}`);
              }

              if (stat.type === "folder") {
                if (recursive && scope.isRestricted) {
                  await this.verifyRecursiveDeleteScope(normalized, scope);
                }
                await this.app.vault.adapter.rmdir(normalized, recursive);
                textReply(reply, `Deleted directory: ${normalized}`);
                return;
              }

              await this.app.vault.adapter.remove(normalized);
              textReply(reply, `Deleted: ${normalized}`);
            } catch (err: unknown) {
              errorReply(reply, `vault_delete failed: ${getErrorMessage(err)}`);
            }
          }),
      },
      // --- vault_create_dir ---
      {
        name: "vault_create_dir",
        handler: (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) =>
          withMutationLock(async () => {
            try {
              const path = args.path;
              if (!path || typeof path !== "string") {
                return errorReply(reply, "path is required");
              }

              const normalized = this.resolveSafePath(path, scope, { allowNonExistent: true });
              await this.app.vault.adapter.mkdir(normalized);
              textReply(reply, `Created directory: ${normalized}`);
            } catch (err: unknown) {
              errorReply(reply, `vault_create_dir failed: ${getErrorMessage(err)}`);
            }
          }),
      },
      // --- vault_file_info ---
      {
        name: "vault_file_info",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const path = args.path;
            if (!path || typeof path !== "string") {
              return errorReply(reply, "path is required");
            }

            const normalized = this.resolveSafePath(path, scope);
            const stat = await this.app.vault.adapter.stat(normalized);
            if (!stat) return errorReply(reply, `Could not stat: ${path}`);

            let lines: number | null = null;
            if (stat.type === "file" && stat.size <= MAX_FILE_INFO_LINE_BYTES) {
              const content = await this.app.vault.adapter.read(normalized);
              lines = content.split("\n").length;
            }

            textReply(
              reply,
              JSON.stringify(
                {
                  path: normalized,
                  type: stat.type,
                  size: stat.size,
                  lines,
                  mtime: new Date(stat.mtime).toISOString(),
                },
                null,
                2
              )
            );
          } catch (err: unknown) {
            errorReply(reply, `vault_file_info failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- vault_list_dir ---
      {
        name: "vault_list_dir",
        handler: async (
          args: Record<string, unknown>,
          reply: McpReplyFunction,
          scope: PathScope = UNRESTRICTED_SCOPE
        ) => {
          try {
            const rawPath = args.path === undefined ? "" : args.path;
            const onlySubdirs = typeof rawPath === "string" && rawPath.endsWith("/*/");
            const targetPath = onlySubdirs && typeof rawPath === "string" ? rawPath.slice(0, -3) : rawPath;
            const normalized = this.resolveSafePath(targetPath, scope, {
              allowRoot: true,
              isDir: true,
            });

            const entries = await this.app.vault.adapter.list(normalized);
            const rawFolders = entries.folders.filter(
              (f) => !this.isConfigPath(f) && (!scope.isRestricted || scope.isDirBrowsable(f))
            );
            const rawFiles = entries.files.filter(
              (f) => !this.isConfigPath(f) && (!scope.isRestricted || scope.isPathAllowed(f))
            );

            let result: string;
            if (onlySubdirs) {
              result = rawFolders.sort().join("\n");
            } else {
              const folders = rawFolders.map((f) => `${f}/`);
              result = [...folders, ...rawFiles].sort().join("\n");
            }

            textReply(reply, result || "(empty)");
          } catch (err: unknown) {
            errorReply(reply, `vault_list_dir failed: ${getErrorMessage(err)}`);
          }
        },
      },
      // --- vault_get_date ---
      {
        name: "vault_get_date",
        handler: async (_args: Record<string, unknown>, reply: McpReplyFunction) => {
          const d = new Date();
          const yyyy = d.getFullYear();
          const mm = String(d.getMonth() + 1).padStart(2, "0");
          const dd = String(d.getDate()).padStart(2, "0");
          textReply(reply, `${yyyy}-${mm}-${dd}`);
        },
      },
    ];
  }
}
