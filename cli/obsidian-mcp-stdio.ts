import * as readline from "node:readline";
import { extractPortFromUrl, isLoopbackHost, readPortToken } from "../src/shared/token-store";
import { SCOPE_HEADERS } from "../src/shared/path-scope";

const CLI_VERSION = "0.1.1";

function printHelp(): void {
	process.stdout.write(`obsidian-mcp-stdio v${CLI_VERSION}

Stdio-to-HTTP/MCP proxy for Obsidian MCP Bridge.
Reads JSON-RPC 2.0 requests from stdin, forwards to POST <url>/mcp with Bearer
authentication, and writes responses to stdout.

Environment variables:
  OBSIDIAN_MCP_URL              Target plugin URL (default: http://127.0.0.1:22360)
  OBSIDIAN_MCP_TOKEN            Override Bearer token instead of reading tokens.json
  OBSIDIAN_MCP_ALLOW_REMOTE     Set to 1 to permit non-loopback OBSIDIAN_MCP_URL
  OBSIDIAN_MCP_ALLOW_PREFIXES   Comma-separated vault path allowlist
  OBSIDIAN_MCP_DENY_PREFIXES    Comma-separated vault path denylist
  OBSIDIAN_MCP_DENY_SEGMENTS    Comma-separated folder/file segments to block
  OBSIDIAN_MCP_DENY_EXTENSIONS  Comma-separated file extensions to block
  OBSIDIAN_MCP_DISABLE_TOOLS    Comma-separated tool names to disable

Flags:
  -h, --help     Show this help message and exit
  -v, --version  Show version and exit
`);
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
	printHelp();
	process.exit(0);
}

if (process.argv.includes("--version") || process.argv.includes("-v")) {
	process.stdout.write(`obsidian-mcp-stdio ${CLI_VERSION}\n`);
	process.exit(0);
}

const PLUGIN_URL = (process.env.OBSIDIAN_MCP_URL || "http://127.0.0.1:22360").replace(
	/\/+$/,
	""
);
const PARSED_URL = new URL(PLUGIN_URL);
const IS_LOOPBACK = isLoopbackHost(PARSED_URL.hostname);
if (!IS_LOOPBACK && process.env.OBSIDIAN_MCP_ALLOW_REMOTE !== "1") {
	process.stderr.write(
		`[obsidian-mcp-stdio] Refusing non-loopback URL '${PLUGIN_URL}'. Set OBSIDIAN_MCP_ALLOW_REMOTE=1 with OBSIDIAN_MCP_TOKEN if intentional.\n`
	);
	process.exit(1);
}
const TARGET_PORT = extractPortFromUrl(PLUGIN_URL);

const SCOPE_ENV_MAP: Array<[string, string]> = [
	["OBSIDIAN_MCP_DENY_SEGMENTS", SCOPE_HEADERS.denySegments],
	["OBSIDIAN_MCP_DENY_PREFIXES", SCOPE_HEADERS.denyPrefixes],
	["OBSIDIAN_MCP_ALLOW_PREFIXES", SCOPE_HEADERS.allowPrefixes],
	["OBSIDIAN_MCP_DENY_EXTENSIONS", SCOPE_HEADERS.denyExtensions],
	["OBSIDIAN_MCP_DISABLE_TOOLS", SCOPE_HEADERS.disableTools],
];

function resolveScopeHeaders(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [envKey, headerName] of SCOPE_ENV_MAP) {
		const val = process.env[envKey]?.trim();
		if (val) {
			out[headerName] = val;
		}
	}
	return out;
}

const ACTIVE_SCOPE_HEADERS = resolveScopeHeaders();

function resolveAuthToken(): string | null {
	if (process.env.OBSIDIAN_MCP_TOKEN) {
		return process.env.OBSIDIAN_MCP_TOKEN;
	}
	// Never read local tokens.json for non-loopback URLs.
	if (!IS_LOOPBACK) return null;
	return readPortToken(TARGET_PORT);
}

type JsonRpcId = string | number | null;

interface JsonRpcResponse {
	jsonrpc: string;
	id: JsonRpcId;
	result?: unknown;
	error?: { code: number; message: string };
}

function getRequestId(request: Record<string, unknown>): JsonRpcId {
	const raw = request.id;
	if (typeof raw === "string" || typeof raw === "number") return raw;
	return null;
}

async function postMcp(
	request: Record<string, unknown>,
	token: string | null,
	signal: AbortSignal
): Promise<Response> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...ACTIVE_SCOPE_HEADERS,
	};
	if (token) {
		headers["Authorization"] = `Bearer ${token}`;
	}
	return fetch(`${PLUGIN_URL}/mcp`, {
		method: "POST",
		headers,
		body: JSON.stringify(request),
		signal,
	});
}

async function sendRequest(request: Record<string, unknown>): Promise<JsonRpcResponse> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 120_000);
	const reqId = getRequestId(request);

	try {
		const initialToken = resolveAuthToken();
		let response = await postMcp(request, initialToken, controller.signal);

		if (response.status === 401 && IS_LOOPBACK && !process.env.OBSIDIAN_MCP_TOKEN) {
			const refreshedToken = readPortToken(TARGET_PORT);
			if (refreshedToken && refreshedToken !== initialToken) {
				response = await postMcp(request, refreshedToken, controller.signal);
			}
		}

		if (!response.ok) {
			const text = await response.text().catch(() => "");
			return {
				jsonrpc: "2.0",
				id: reqId,
				error: {
					code: -32603,
					message: `HTTP ${response.status}: ${text}`,
				},
			};
		}

		if (response.status === 202) {
			return { jsonrpc: "2.0", id: reqId, result: {} };
		}

		return (await response.json()) as JsonRpcResponse;
	} finally {
		clearTimeout(timeout);
	}
}

async function handleLine(request: Record<string, unknown>): Promise<void> {
	const rawId = request.id;
	const hasId = typeof rawId === "string" || typeof rawId === "number";
	try {
		const response = await sendRequest(request);
		if (hasId) {
			process.stdout.write(JSON.stringify(response) + "\n");
		}
	} catch (err: unknown) {
		const isAbort = err instanceof Error && err.name === "AbortError";
		const msg = err instanceof Error ? err.message : String(err);
		if (isAbort) {
			process.stderr.write("[obsidian-mcp-stdio] Request timed out\n");
		} else {
			process.stderr.write(`[obsidian-mcp-stdio] Error: ${msg}\n`);
		}

		if (hasId) {
			const errorResponse: JsonRpcResponse = {
				jsonrpc: "2.0",
				id: rawId,
				error: {
					code: -32603,
					message: msg,
				},
			};
			process.stdout.write(JSON.stringify(errorResponse) + "\n");
		}
	}
}

async function main(): Promise<void> {
	process.stderr.write(`[obsidian-mcp-stdio] Connecting to ${PLUGIN_URL}\n`);
	if (Object.keys(ACTIVE_SCOPE_HEADERS).length > 0) {
		process.stderr.write("[obsidian-mcp-stdio] Active scope filter enabled\n");
	}

	const rl = readline.createInterface({
		input: process.stdin,
		terminal: false,
	});

	const inFlight = new Set<Promise<void>>();

	for await (const line of rl) {
		const trimmed = line.trim();
		if (!trimmed) continue;

		let request: unknown;
		try {
			request = JSON.parse(trimmed);
		} catch {
			process.stderr.write("[obsidian-mcp-stdio] Invalid JSON on stdin\n");
			continue;
		}

		if (!request || typeof request !== "object" || Array.isArray(request)) {
			process.stderr.write("[obsidian-mcp-stdio] Ignoring non-object JSON-RPC message\n");
			continue;
		}

		const task = handleLine(request as Record<string, unknown>);
		inFlight.add(task);
		void task.finally(() => inFlight.delete(task));
	}

	await Promise.allSettled(inFlight);
}

main().catch((err: unknown) => {
	const msg = err instanceof Error ? err.stack || err.message : String(err);
	process.stderr.write(`[obsidian-mcp-stdio] Fatal: ${msg}\n`);
	process.exit(1);
});
