import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const TEST_DIR = "test";
const OUT_DIR = "tmp/tests";

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const testFiles = fs
	.readdirSync(TEST_DIR)
	.filter((f) => f.endsWith(".test.ts"))
	.sort()
	.map((f) => path.join(TEST_DIR, f));

if (testFiles.length === 0) {
	console.error("No test/*.test.ts files found.");
	process.exit(1);
}

await esbuild.build({
	entryPoints: testFiles,
	bundle: true,
	outdir: OUT_DIR,
	outExtension: { ".js": ".mjs" },
	format: "esm",
	platform: "node",
	target: "node18",
	logLevel: "warning",
});

const builtFiles = fs
	.readdirSync(OUT_DIR)
	.filter((f) => f.endsWith(".test.mjs"))
	.sort()
	.map((f) => path.join(OUT_DIR, f));

const result = spawnSync(process.execPath, ["--test", ...builtFiles], {
	stdio: "inherit",
});

fs.rmSync(OUT_DIR, { recursive: true, force: true });
process.exit(result.status ?? 1);
