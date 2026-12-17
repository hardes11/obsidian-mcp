import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	generateAuthToken,
	isLoopbackHost,
	readPortToken,
	writePortToken,
} from "../src/shared/token-store";

describe("token-store", () => {
	it("generates 256-bit hex tokens and persists with 0600 permissions", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "token-store-test-"));
		const tokenFile = path.join(tmpDir, "config", "tokens.json");
		try {
			const t1 = generateAuthToken();
			const t2 = generateAuthToken();
			assert.equal(t1.length, 64);
			assert.notEqual(t1, t2);

			writePortToken(22360, t1, tokenFile);
			writePortToken(22361, t2, tokenFile);

			assert.equal(readPortToken(22360, tokenFile), t1);
			assert.equal(readPortToken(22361, tokenFile), t2);
			assert.equal(readPortToken(99999, tokenFile), null);

			if (process.platform !== "win32") {
				const mode = fs.statSync(tokenFile).mode & 0o777;
				assert.equal(mode, 0o600);
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("refuses symlinked token directory", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "token-sym-test-"));
		const realTarget = path.join(tmpDir, "real");
		const symDir = path.join(tmpDir, "sym");
		try {
			fs.mkdirSync(realTarget, { recursive: true });
			fs.symlinkSync(realTarget, symDir);
			assert.throws(
				() => writePortToken(22360, generateAuthToken(), path.join(symDir, "tokens.json")),
				/symlinked directory/i
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("validates loopback hostnames strictly", () => {
		assert.equal(isLoopbackHost("127.0.0.1"), true);
		assert.equal(isLoopbackHost("localhost"), true);
		assert.equal(isLoopbackHost("::1"), true);
		assert.equal(isLoopbackHost("[::1]"), true);
		assert.equal(isLoopbackHost("192.168.1.10"), false);
		assert.equal(isLoopbackHost("attacker.example.com"), false);
	});
});
