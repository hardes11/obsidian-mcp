import esbuild from "esbuild";

const banner = `#!/usr/bin/env node
`;

await esbuild.build({
	banner: {
		js: banner,
	},
	entryPoints: ["cli/obsidian-mcp-stdio.ts"],
	bundle: true,
	external: [],
	format: "cjs",
	target: "node18",
	logLevel: "info",
	sourcemap: false,
	treeShaking: true,
	outfile: "obsidian-mcp-stdio.js",
	minify: false,
	platform: "node",
});
