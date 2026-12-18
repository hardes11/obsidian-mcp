import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	normalizeVaultRelPath,
	assertRealPathInsideVault,
	matchesPathPrefix,
} from "../src/shared/vault-path";
import { createPathScope } from "../src/shared/path-scope";

describe("normalizeVaultRelPath", () => {
	it("normalizes slashes and interior dot segments", () => {
		assert.equal(normalizeVaultRelPath("Projects\\./Alpha//note.md"), "Projects/Alpha/note.md");
		assert.equal(normalizeVaultRelPath("/Projects/note.md/"), "Projects/note.md");
		assert.equal(normalizeVaultRelPath("~Drafts.md"), "~Drafts.md");
		assert.equal(normalizeVaultRelPath("Approx ~10x.md"), "Approx ~10x.md");
	});

	it("allows root only when allowRoot is true", () => {
		assert.equal(normalizeVaultRelPath("", { allowRoot: true }), "");
		assert.equal(normalizeVaultRelPath(".", { allowRoot: true }), "");
		assert.equal(normalizeVaultRelPath(undefined, { allowRoot: true }), "");
		assert.throws(() => normalizeVaultRelPath(""), /Path is required/);
	});

	it("rejects traversal, null bytes, drive prefixes, and tilde prefixes", () => {
		assert.throws(() => normalizeVaultRelPath("../../.ssh/id_rsa"), /traversal/i);
		assert.throws(() => normalizeVaultRelPath("Projects/../Secrets/a.md"), /traversal/i);
		assert.throws(() => normalizeVaultRelPath("a\\..\\b.md"), /traversal/i);
		assert.throws(() => normalizeVaultRelPath("a\0b.md"), /null/i);
		assert.throws(() => normalizeVaultRelPath("C:\\Users\\secret.md"), /drive/i);
		assert.throws(() => normalizeVaultRelPath("~/.ssh/id_rsa"), /Home-relative/i);
		assert.throws(() => normalizeVaultRelPath("~"), /Home-relative/i);
	});

	it("blocks Obsidian config directory (.obsidian or custom)", () => {
		assert.throws(
			() => normalizeVaultRelPath(".obsidian/plugins/mcp-bridge/main.js", { configDir: ".obsidian" }),
			/configuration directory/i
		);
		assert.throws(
			() => normalizeVaultRelPath("./.OBSIDIAN", { configDir: ".obsidian" }),
			/configuration directory/i
		);
		assert.throws(
			() => normalizeVaultRelPath(".custom-cfg/data.json", { configDir: ".custom-cfg" }),
			/configuration directory/i
		);
	});
});

describe("assertRealPathInsideVault", () => {
	it("allows files inside vault and blocks symlink escapes", () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vault-path-test-"));
		const vaultDir = path.join(tmpRoot, "vault");
		const outsideDir = path.join(tmpRoot, "outside");
		try {
			fs.mkdirSync(path.join(vaultDir, "Public"), { recursive: true });
			fs.mkdirSync(path.join(vaultDir, "Private"), { recursive: true });
			fs.mkdirSync(outsideDir, { recursive: true });

			fs.writeFileSync(path.join(vaultDir, "Public", "ok.md"), "ok\n");
			fs.writeFileSync(path.join(vaultDir, "Private", "secret.md"), "secret\n");
			fs.writeFileSync(path.join(outsideDir, "host-secret.txt"), "host\n");

			fs.symlinkSync(outsideDir, path.join(vaultDir, "Public", "escape-dir"));
			fs.symlinkSync(
				path.join(vaultDir, "Private", "secret.md"),
				path.join(vaultDir, "Public", "link-to-private.md")
			);

			assert.equal(
				assertRealPathInsideVault(vaultDir, "Public/ok.md"),
				"Public/ok.md"
			);

			assert.throws(
				() => assertRealPathInsideVault(vaultDir, "Public/escape-dir/host-secret.txt"),
				/Symlink escapes vault root/
			);
			assert.throws(
				() =>
					assertRealPathInsideVault(vaultDir, "Public/escape-dir/new-file.md", {
						allowNonExistent: true,
					}),
				/Symlink escapes vault root/
			);

			const scoped = createPathScope({ allowPrefixes: ["Public"] });
			assert.throws(
				() =>
					assertRealPathInsideVault(vaultDir, "Public/link-to-private.md", {
						scope: scoped,
					}),
				/Access denied by MCP scope/
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});

describe("matchesPathPrefix", () => {
	it("respects segment boundaries", () => {
		assert.equal(matchesPathPrefix("Projects/a.md", "Projects"), true);
		assert.equal(matchesPathPrefix("Projects", "Projects"), true);
		assert.equal(matchesPathPrefix("Projects-Archive/a.md", "Projects"), false);
		assert.equal(matchesPathPrefix("Any/file.md", ""), true);
	});
});
