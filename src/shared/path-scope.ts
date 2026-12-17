export const SCOPE_HEADERS = {
	denySegments: "x-obsidian-mcp-deny-segments",
	denyPrefixes: "x-obsidian-mcp-deny-prefixes",
	allowPrefixes: "x-obsidian-mcp-allow-prefixes",
	denyExtensions: "x-obsidian-mcp-deny-extensions",
	disableTools: "x-obsidian-mcp-disable-tools",
} as const;

export interface PathScope {
	readonly isRestricted: boolean;
	isPathAllowed(rawPath: string): boolean;
	isDirBrowsable(rawPath: string): boolean;
	isToolAllowed(toolName: string): boolean;
}

export interface PathScopeOptions {
	denySegments?: string[];
	denyPrefixes?: string[];
	allowPrefixes?: string[];
	denyExtensions?: string[];
	disableTools?: string[];
}

export const UNRESTRICTED_SCOPE: PathScope = {
	isRestricted: false,
	isPathAllowed: () => true,
	isDirBrowsable: () => true,
	isToolAllowed: () => true,
};

function parseCsv(value: string | string[] | undefined): string[] {
	if (!value) return [];
	const raw = Array.isArray(value) ? value.join(",") : value;
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

function getHeaderValue(
	headers: Record<string, string | string[] | undefined>,
	key: string
): string | undefined {
	const raw = headers[key] ?? headers[key.toLowerCase()];
	if (Array.isArray(raw)) return raw.join(",");
	return typeof raw === "string" ? raw : undefined;
}

/**
 * Normalize a vault-relative path for scope comparisons, or return null if
 * the input contains unsafe constructs (null bytes, "..", drive letters, or
 * leading "~"). Collapses both leading and interior "." segments so
 * "Private/./Secrets/key.md" normalizes to "Private/Secrets/key.md".
 */
export function tryNormalizeScopePath(rawPath: string): string | null {
	if (typeof rawPath !== "string" || rawPath.includes("\0")) return null;
	const cleaned = rawPath.replace(/\\/g, "/").trim();
	if (/^[a-zA-Z]:/.test(cleaned) || /^~(\/|$)/.test(cleaned)) {
		return null;
	}
	const rawSegments = cleaned.split("/");
	if (rawSegments.some((seg) => seg === "..")) {
		return null;
	}
	return rawSegments.filter((seg) => seg.length > 0 && seg !== ".").join("/");
}

export function normalizeScopePath(rawPath: string): string {
	return tryNormalizeScopePath(rawPath) ?? "";
}

function matchesPrefix(lowerPath: string, lowerPrefix: string): boolean {
	return lowerPath === lowerPrefix || lowerPath.startsWith(lowerPrefix + "/");
}

export function createPathScope(opts: PathScopeOptions): PathScope {
	const denySegments = new Set<string>(
		(opts.denySegments || []).map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0)
	);
	const denyPrefixes = (opts.denyPrefixes || [])
		.map((p) => tryNormalizeScopePath(p)?.toLowerCase() ?? "")
		.filter((p) => p.length > 0);
	const allowPrefixes = (opts.allowPrefixes || [])
		.map((p) => tryNormalizeScopePath(p)?.toLowerCase() ?? "")
		.filter((p) => p.length > 0);
	const denyExtensions = new Set<string>(
		(opts.denyExtensions || [])
			.map((e) => e.trim().replace(/^\.+/, "").toLowerCase())
			.filter((e) => e.length > 0)
	);
	const disabledTools = new Set<string>(
		(opts.disableTools || []).map((t) => t.trim()).filter((t) => t.length > 0)
	);

	const hasPathRules =
		denySegments.size > 0 ||
		denyPrefixes.length > 0 ||
		allowPrefixes.length > 0 ||
		denyExtensions.size > 0;

	// Fail closed: Dataview queries execute across the full vault index and
	// cannot enforce per-path scoping, so disable query_dataview automatically
	// whenever any path rule is active.
	if (hasPathRules) {
		disabledTools.add("query_dataview");
	}

	const hasRules = hasPathRules || disabledTools.size > 0;
	if (!hasRules) {
		return UNRESTRICTED_SCOPE;
	}

	const isSegmentDenied = (segmentsLower: string[]): boolean => {
		for (const seg of segmentsLower) {
			if (denySegments.has(seg)) return true;
		}
		return false;
	};

	const isPrefixDenied = (lowerPath: string): boolean => {
		for (const prefix of denyPrefixes) {
			if (matchesPrefix(lowerPath, prefix)) return true;
		}
		return false;
	};

	return {
		isRestricted: true,

		isPathAllowed(rawPath: string): boolean {
			const norm = tryNormalizeScopePath(rawPath);
			if (!norm) return false;

			const lower = norm.toLowerCase();
			const segments = lower.split("/");
			if (isSegmentDenied(segments)) return false;
			if (isPrefixDenied(lower)) return false;

			if (denyExtensions.size > 0) {
				const lastSeg = segments[segments.length - 1];
				const dotIdx = lastSeg.lastIndexOf(".");
				if (dotIdx > 0 && dotIdx < lastSeg.length - 1) {
					const ext = lastSeg.slice(dotIdx + 1);
					if (denyExtensions.has(ext)) return false;
				}
			}

			if (allowPrefixes.length > 0) {
				return allowPrefixes.some((p) => matchesPrefix(lower, p));
			}

			return true;
		},

		isDirBrowsable(rawPath: string): boolean {
			const norm = tryNormalizeScopePath(rawPath);
			if (norm === null) return false;
			if (!norm) return true;

			const lower = norm.toLowerCase();
			const segments = lower.split("/");
			if (isSegmentDenied(segments)) return false;
			if (isPrefixDenied(lower)) return false;

			if (allowPrefixes.length === 0) return true;

			return allowPrefixes.some(
				(p) => matchesPrefix(lower, p) || p.startsWith(lower + "/")
			);
		},

		isToolAllowed(toolName: string): boolean {
			return !disabledTools.has(toolName);
		},
	};
}

/**
 * Intersect two PathScopes so per-request headers can only narrow (never
 * widen) an existing SSE session scope.
 */
export function intersectPathScopes(a: PathScope, b: PathScope): PathScope {
	if (!a.isRestricted) return b;
	if (!b.isRestricted) return a;
	return {
		isRestricted: true,
		isPathAllowed: (rawPath: string) => a.isPathAllowed(rawPath) && b.isPathAllowed(rawPath),
		isDirBrowsable: (rawPath: string) => a.isDirBrowsable(rawPath) && b.isDirBrowsable(rawPath),
		isToolAllowed: (toolName: string) => a.isToolAllowed(toolName) && b.isToolAllowed(toolName),
	};
}

export function parseScopeFromHeaders(
	headers: Record<string, string | string[] | undefined>
): PathScope {
	const denySegments = parseCsv(getHeaderValue(headers, SCOPE_HEADERS.denySegments));
	const denyPrefixes = parseCsv(getHeaderValue(headers, SCOPE_HEADERS.denyPrefixes));
	const allowPrefixes = parseCsv(getHeaderValue(headers, SCOPE_HEADERS.allowPrefixes));
	const denyExtensions = parseCsv(getHeaderValue(headers, SCOPE_HEADERS.denyExtensions));
	const disableTools = parseCsv(getHeaderValue(headers, SCOPE_HEADERS.disableTools));

	if (
		denySegments.length === 0 &&
		denyPrefixes.length === 0 &&
		allowPrefixes.length === 0 &&
		denyExtensions.length === 0 &&
		disableTools.length === 0
	) {
		return UNRESTRICTED_SCOPE;
	}

	return createPathScope({
		denySegments,
		denyPrefixes,
		allowPrefixes,
		denyExtensions,
		disableTools,
	});
}
