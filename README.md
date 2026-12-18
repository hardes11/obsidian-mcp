# Obsidian MCP Bridge

[![CI](https://github.com/hardes11/obsidian-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/hardes11/obsidian-mcp/actions/workflows/ci.yml)
[![License: 0BSD](https://img.shields.io/badge/license-0BSD-blue.svg)](./LICENSE)

A general-purpose Obsidian plugin that embeds a dual-transport **Model Context Protocol (MCP)** server directly inside Obsidian, turning any vault into structured, persistent agent memory (LLM wiki) for **Claude Code, Claude Desktop, Cursor, Codex, OpenCode, Antigravity**, and any standard MCP client.

> Repository slug note: previously named `obsidian-opencode-mcp-plugin`; GitHub automatically redirects the old URL to [`hardes11/obsidian-mcp`](https://github.com/hardes11/obsidian-mcp).

![Obsidian MCP Bridge Demo](./assets/demo.gif)

## Architecture

```
Stdio CLI (Claude Desktop, Claude Code, Cursor, Codex, generic MCP)
  MCP Client ◀── stdin/stdout ──▶ obsidian-mcp-stdio ──▶ POST /mcp ──┐
                 (auto-reads ~/.config/obsidian-mcp/tokens.json)     │
                                                                     ▼
Direct HTTP / SSE (OpenCode, stream-based clients)     McpHttpServer (127.0.0.1:22360)
  MCP Client ──▶ GET /sse, POST /messages ───────────────────────────┤
                 (Bearer auth + Host/Origin                          │
                  + X-Obsidian-MCP-* scope)                          ▼
                                                         ToolRegistry (22 tools)
                                                           ├── Serialized mutation queue (withMutationLock)
                                                           ├── Vault & MetadataCache (broken-link auto-lint)
                                                           ├── Native FileManager rename + scoped link rewriter
                                                           ├── Dataview Plugin API (DQL)
                                                           ├── Vector Search / Graph-RAG (multi-hop backlinks)
                                                           └── tokenizer-core (HuggingFace / tiktoken counts)
```

### Security & Reliability Design

- **Loopback-only & DNS-rebinding protection**: Binds strictly to `127.0.0.1`, validates `Host` (`127.0.0.1`, `localhost`, `[::1]` and matching bound port), rejects requests carrying `Origin` headers or cross-site `Sec-Fetch-Site`, and caps request bodies at 25 MB.
- **256-bit Bearer authentication**: Generates a persistent per-port 256-bit token (`crypto.randomBytes(32)`) stored only outside the vault in `~/.config/obsidian-mcp/tokens.json` (`0600` permissions, atomic `wx` temp write, symlinked config dir rejected) and rotatable from plugin settings. Required via `Authorization: Bearer <token>` on `/sse`, `/messages`, `/mcp`, and `/reload` (timing-safe comparison; fails closed on missing/empty tokens).
- **Vault boundary & symlink protection**: All path tools reject `..` traversal, null bytes, drive prefixes, leading `~`, Obsidian's `.obsidian` config directory, and any symlink resolving outside the vault root or outside the active client scope.
- **Cooperative per-client path & tool scoping**: Client launchers can enforce workspace isolation via `X-Obsidian-MCP-*` headers or `OBSIDIAN_MCP_*` stdio environment variables (`ALLOW_PREFIXES`, `DENY_PREFIXES`, `DENY_SEGMENTS`, `DENY_EXTENSIONS`, `DISABLE_TOOLS`). Any active path restriction automatically disables `query_dataview`, intersects SSE session scope across `/messages` requests (so headers can only narrow, never widen), and validates recursive directory deletes across all descendants. *(Scoping is cooperative for trusted client launchers sharing the local Bearer token.)*
- **Serialized mutation queue**: `vault_write`, `vault_edit`, `vault_delete`, `vault_create_dir`, and `rename_file` execute sequentially through a FIFO queue (`withMutationLock`) to eliminate concurrent read-modify-write races. Unrestricted renames delegate directly to Obsidian's `fileManager.renameFile` and await `metadataCache` resolution (`waitForCacheResolve`).
- **Broken-link auto-lint**: `vault_write` and `vault_edit` wait briefly for `metadataCache` resolution when link syntax is present and verify unresolved wikilinks against disk to surface broken links without stale-cache false positives.
- **Non-focus-stealing by default**: `autoOpenNotes` defaults to `false`; `open_note` opens or reuses a background tab unless both `autoOpenNotes` is enabled in settings and `background: false` is passed.

## 22 MCP Tools

| Category | Tools | Purpose |
|---|---|---|
| **Filesystem (11)** | `vault_read`, `vault_write`, `vault_edit`, `vault_search`, `vault_find`, `vault_recent`, `vault_delete`, `vault_create_dir`, `vault_file_info`, `vault_list_dir`, `vault_get_date` | Bounded-output regex search and file reading with 1-indexed line numbers, disk-verified broken-link reporting, glob matching, camelCase aliases on `vault_read`/`vault_write`/`vault_edit` |
| **Graph, Metadata & Dataview (6)** | `rename_file`, `get_backlinks`, `get_metadata`, `query_dataview`, `get_open_tabs`, `open_note` | Cache-safe link-updating renames, resolved backlinks, frontmatter/heading/tag metadata, live DQL queries, background-safe tab opening |
| **Graph-RAG & Semantic Search (2)** | `vault_semantic_search`, `vault_semantic_search_graph` | Vector similarity via Obsidian Vector Search + direct backlinks/forward links and multi-hop backlink graph expansion (`graphDepth`) |
| **Token Counting (1)** | `vault_count_tokens` | Exact LLM token counts via [`tokenizer-core`](https://github.com/hardes11/tokenizer-core) (HuggingFace for GLM/Qwen/DeepSeek, tiktoken for GPT; approximate heuristic for Claude/Gemini) |
| **Workspace (2)** | `get_current_file`, `get_workspace_files` | Active editor note and regex/prefix-filtered vault inventory |

## Prerequisites

- **Obsidian Desktop** `>= 1.0.0` (desktop-only plugin; uses Node.js `http`, `fs`, and `crypto`)
- **Node.js** `>= 18`
- **Optional community plugins:**
  - **Dataview** — required for `query_dataview`
  - **Vector Search** (`vector-search`) + running **Ollama** — required for `vault_semantic_search` and `vault_semantic_search_graph`

## Installation

### From Community Plugins / Prebuilt Release / BRAT

Install **MCP Bridge** from Obsidian's Community Plugins directory, download prebuilt plugin assets (`main.js`, `manifest.json`, `styles.css`) from [GitHub Releases](https://github.com/hardes11/obsidian-mcp/releases), or add `https://github.com/hardes11/obsidian-mcp` via **BRAT**.

### From Source (Plugin + `obsidian-mcp-stdio` CLI)

Clone the repository **outside** your Obsidian vault so `.git` and `node_modules` stay out of `.obsidian`:

```bash
git clone https://github.com/hardes11/obsidian-mcp.git
cd obsidian-mcp
npm ci && npm run build && npm run build:cli

# Copies main.js + manifest.json + styles.css to <vault>/.obsidian/plugins/mcp-bridge/
# and installs obsidian-mcp-stdio to ~/.local/bin/obsidian-mcp-stdio (Linux/macOS)
./install.sh /path/to/your/vault
```

*(On Windows, copy `main.js`, `manifest.json`, and `styles.css` into `<vault>\.obsidian\plugins\mcp-bridge\` and point your MCP client to `node C:\path\to\obsidian-mcp\obsidian-mcp-stdio.js`.)*

Then enable **MCP Bridge** in **Obsidian -> Settings -> Community plugins**.

## Authentication & Client Configuration

All endpoints require `Authorization: Bearer <token>`. On startup, the plugin persists a per-port token to `~/.config/obsidian-mcp/tokens.json` (`0600`), also copyable in **Settings -> MCP Bridge**.

### Stdio Clients (Recommended — Auto-Reads Token)

`obsidian-mcp-stdio` connects only to loopback URLs by default (`OBSIDIAN_MCP_ALLOW_REMOTE=1` opts in to remote hosts without reading `tokens.json`), automatically reads the token for the target port from `~/.config/obsidian-mcp/tokens.json` (with 401 token-rotation retry), or uses `OBSIDIAN_MCP_TOKEN` if set. Run `obsidian-mcp-stdio --help` for full CLI flags and environment variables.

**Claude Code:**
```bash
claude mcp add obsidian --scope user -- ~/.local/bin/obsidian-mcp-stdio
```

**Claude Desktop / Cursor / Generic MCP Client JSON:**
```json
{
  "mcpServers": {
    "obsidian": {
      "command": "/path/to/home/.local/bin/obsidian-mcp-stdio",
      "args": [],
      "env": {
        "OBSIDIAN_MCP_URL": "http://127.0.0.1:22360"
      }
    }
  }
}
```

### Direct HTTP / SSE Clients (e.g. OpenCode)

Pass the Bearer token from `~/.config/obsidian-mcp/tokens.json` in `Authorization` (example for OpenCode's `opencode.json`):

```json
{
  "mcp": {
    "obsidian": {
      "type": "remote",
      "url": "http://127.0.0.1:22360/sse",
      "headers": {
        "Authorization": "Bearer <token-from-tokens.json>"
      },
      "enabled": true
    }
  }
}
```

### Optional Environment / Header Scoping

| Environment Variable (Stdio) | Header Equivalent (HTTP/SSE) | Purpose |
|---|---|---|
| `OBSIDIAN_MCP_URL` | — | Target plugin URL (default `http://127.0.0.1:22360`) |
| `OBSIDIAN_MCP_TOKEN` | `Authorization: Bearer ...` | Override token instead of reading `tokens.json` |
| `OBSIDIAN_MCP_ALLOW_PREFIXES` | `X-Obsidian-MCP-Allow-Prefixes` | Comma-separated vault path allowlist |
| `OBSIDIAN_MCP_DENY_PREFIXES` | `X-Obsidian-MCP-Deny-Prefixes` | Comma-separated vault path denylist |
| `OBSIDIAN_MCP_DENY_SEGMENTS` | `X-Obsidian-MCP-Deny-Segments` | Comma-separated folder/file segments to block |
| `OBSIDIAN_MCP_DENY_EXTENSIONS` | `X-Obsidian-MCP-Deny-Extensions` | Comma-separated file extensions to block |
| `OBSIDIAN_MCP_DISABLE_TOOLS` | `X-Obsidian-MCP-Disable-Tools` | Comma-separated tool names to hide/disable |

## CamelCase Parameter Aliases

Core note-editing tools (`vault_read`, `vault_write`, `vault_edit`) accept both snake_case and camelCase parameter names (`path` / `filePath`, `old_string` / `oldString`, `new_string` / `newString`) for compatibility across MCP clients.

## Network & Local File Disclosures

- **Local HTTP listener & outside-vault token store:** Opens a loopback-only HTTP server on `127.0.0.1` (default port `22360`) and writes Bearer tokens to `~/.config/obsidian-mcp/tokens.json` (`0600`) so external stdio clients can authenticate without storing secrets inside the vault.
- **Tokenizer downloads:** On first use of `vault_count_tokens` with a HuggingFace-backed model, [`tokenizer-core`](https://github.com/hardes11/tokenizer-core) fetches tokenizer metadata from HuggingFace and caches it under `<configDir>/plugins/mcp-bridge/tokenizers/` (or the configured `tokenCacheDir`). Subsequent calls run offline.
- **Vector embeddings:** `vault_semantic_search` and `vault_semantic_search_graph` delegate query embedding generation to the community **Vector Search** plugin (typically backed by local Ollama).

## Development & Testing

```bash
npm install
npm run typecheck   # TypeScript typecheck
npm run build       # Typecheck + production bundle -> main.js
npm run build:cli   # Bundle stdio proxy -> obsidian-mcp-stdio.js
npm test            # Run automated unit tests (vault-path, path-scope, queue, token-store, http-server)
npm run dev         # Watch mode rebuilds for development
node scripts/reload-plugin.mjs --url http://127.0.0.1:22360  # Authenticated plugin reload via POST /reload
```

## Attribution

Forked and expanded from [iansinnott/obsidian-claude-code-mcp](https://github.com/iansinnott/obsidian-claude-code-mcp) (0BSD license). Original plugin connected Claude Code and Claude Desktop via WebSocket/terminal tools; this project replaces the transport with an authenticated loopback HTTP/SSE + stdio server, vault/symlink/scope enforcement, serialized mutation queue, native `FileManager` renames, broken-link auto-lint, Graph-RAG retrieval, and `tokenizer-core` token counting.

## License

0BSD. See [LICENSE](./LICENSE).
