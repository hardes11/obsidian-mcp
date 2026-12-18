import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const TOKEN_DIR = path.join(os.homedir(), ".config", "obsidian-mcp");
export const TOKEN_FILE = path.join(TOKEN_DIR, "tokens.json");

export function generateAuthToken(): string {
	return crypto.randomBytes(32).toString("hex");
}

export function isLoopbackHost(hostname: string): boolean {
	const lower = hostname.trim().toLowerCase();
	return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

export function extractPortFromUrl(urlStr: string): string {
	const parsed = new URL(urlStr);
	if (parsed.port) return parsed.port;
	return parsed.protocol === "https:" ? "443" : "80";
}

function readTokenMap(tokenFile = TOKEN_FILE): Record<string, string> {
	try {
		const raw = fs.readFileSync(tokenFile, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const out: Record<string, string> = {};
			for (const [k, v] of Object.entries(parsed)) {
				if (typeof v === "string") out[k] = v;
			}
			return out;
		}
	} catch {
		// File may not exist yet or be unreadable; start clean.
	}
	return {};
}

export function writePortToken(
	port: number | string,
	token: string,
	tokenFile = TOKEN_FILE
): void {
	const tokenDir = path.dirname(tokenFile);
	if (fs.existsSync(tokenDir)) {
		const stat = fs.lstatSync(tokenDir);
		if (stat.isSymbolicLink()) {
			throw new Error(`Refusing to write tokens into symlinked directory: ${tokenDir}`);
		}
	}
	fs.mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(tokenDir, 0o700);
	} catch {
		// Best-effort permission tightening
	}

	const map = readTokenMap(tokenFile);
	map[String(port)] = token;

	const tmpPath = `${tokenFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmpPath, JSON.stringify(map, null, 2) + "\n", {
		encoding: "utf8",
		mode: 0o600,
		flag: "wx",
	});
	try {
		fs.chmodSync(tmpPath, 0o600);
	} catch {
		// Best-effort permission tightening
	}
	fs.renameSync(tmpPath, tokenFile);
}

export function readPortToken(port: number | string, tokenFile = TOKEN_FILE): string | null {
	const map = readTokenMap(tokenFile);
	const token = map[String(port)];
	return typeof token === "string" && token.length > 0 ? token : null;
}
