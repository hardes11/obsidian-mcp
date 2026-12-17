/**
 * Normalize an optional vault-relative path-prefix argument for the
 * search/list tools: strips trailing slashes so "Projects" and
 * "Projects/" behave identically. Absent/non-string input returns ""
 * (no filtering). Prefix matching is case-sensitive, like vault paths.
 */
export function normalizePathPrefix(path: unknown): string {
	return typeof path === "string"
		? path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")
		: "";
}
