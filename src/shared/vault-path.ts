import * as fs from "fs";
import * as path from "path";
import type { PathScope } from "./path-scope";

export interface NormalizeVaultPathOptions {
	allowRoot?: boolean;
	configDir?: string;
}

export interface RealPathCheckOptions {
	allowNonExistent?: boolean;
	scope?: PathScope;
	isDir?: boolean;
}

function isInsideBase(baseReal: string, candidate: string): boolean {
	return candidate === baseReal || candidate.startsWith(baseReal + path.sep);
}

/**
 * Validate and normalize a vault-relative path into canonical POSIX form.
 * Rejects traversal (".."), null bytes, Windows drive letters, leading "~",
 * and any path inside Obsidian's configuration directory (.obsidian by default).
 */
export function normalizeVaultRelPath(
	rawPath: unknown,
	opts: NormalizeVaultPathOptions = {}
): string {
	if ((rawPath === undefined || rawPath === null) && opts.allowRoot) {
		return "";
	}
	if (typeof rawPath !== "string") {
		throw new Error("Path must be a string");
	}
	if (rawPath.includes("\0")) {
		throw new Error("Path must not contain null bytes");
	}

	const cleaned = rawPath.replace(/\\/g, "/").trim();
	if (/^[a-zA-Z]:/.test(cleaned)) {
		throw new Error("Absolute drive paths are not allowed");
	}
	if (/^~(\/|$)/.test(cleaned)) {
		throw new Error("Home-relative paths are not allowed");
	}

	const rawSegments = cleaned.split("/");
	if (rawSegments.some((seg) => seg === "..")) {
		throw new Error("Path traversal ('..') is not allowed");
	}

	const normalized = rawSegments
		.filter((seg) => seg.length > 0 && seg !== ".")
		.join("/");

	if (!normalized) {
		if (opts.allowRoot) return "";
		throw new Error("Path is required");
	}

	const cfgRaw = opts.configDir || ".obsidian";
	const cfgNorm = cfgRaw
		.replace(/\\/g, "/")
		.split("/")
		.filter((s) => s.length > 0 && s !== ".")
		.join("/")
		.toLowerCase();

	if (cfgNorm) {
		const lower = normalized.toLowerCase();
		if (lower === cfgNorm || lower.startsWith(cfgNorm + "/")) {
			throw new Error("Access to Obsidian configuration directory is not allowed");
		}
	}

	return normalized;
}

/**
 * Resolve symlinks on disk and guarantee that the canonical target stays
 * inside the vault root (and inside the active PathScope, if restricted).
 * Returns the canonical vault-relative POSIX path.
 */
export function assertRealPathInsideVault(
	basePath: string,
	relPath: string,
	opts: RealPathCheckOptions = {}
): string {
	const baseReal = fs.realpathSync(basePath);
	const targetAbs = relPath ? path.resolve(baseReal, relPath) : baseReal;
	if (!isInsideBase(baseReal, targetAbs)) {
		throw new Error("Path escapes vault root");
	}

	let realTarget: string;
	if (fs.existsSync(targetAbs)) {
		realTarget = fs.realpathSync(targetAbs);
	} else {
		// Resolve the nearest existing ancestor so symlinked parent directories
		// cannot escape the vault even when creating a new file or folder.
		let ancestor = path.dirname(targetAbs);
		while (!fs.existsSync(ancestor)) {
			const parent = path.dirname(ancestor);
			if (parent === ancestor) break;
			ancestor = parent;
		}
		if (!fs.existsSync(ancestor)) {
			throw new Error("Vault root does not exist");
		}
		const realAncestor = fs.realpathSync(ancestor);
		if (!isInsideBase(baseReal, realAncestor)) {
			throw new Error("Symlink escapes vault root");
		}
		const remainder = path.relative(ancestor, targetAbs);
		realTarget = path.join(realAncestor, remainder);
	}

	if (!isInsideBase(baseReal, realTarget)) {
		throw new Error("Symlink escapes vault root");
	}

	const realRel = path.relative(baseReal, realTarget).split(path.sep).join("/");
	if (opts.scope?.isRestricted) {
		const allowed = opts.isDir
			? opts.scope.isDirBrowsable(realRel)
			: realRel.length > 0 && opts.scope.isPathAllowed(realRel);
		if (!allowed) {
			throw new Error("Access denied by MCP scope");
		}
	}

	return realRel;
}

/**
 * Segment-boundary-safe prefix check ("Projects" matches "Projects/a.md"
 * but never "Projects-Archive/a.md").
 */
export function matchesPathPrefix(filePath: string, prefix: string): boolean {
	if (!prefix) return true;
	return filePath === prefix || filePath.startsWith(prefix + "/");
}
