# Contributing to Obsidian MCP Bridge

Thank you for contributing to Obsidian MCP Bridge (`mcp-bridge`).

## Local Setup

```bash
npm ci
npm run build
npm run build:cli
npm test
```

## Development Workflow

- Run `npm run dev` to watch and rebuild `main.js`.
- Run `npm run typecheck` to check both plugin (`tsconfig.json`) and stdio CLI (`tsconfig.cli.json`) TypeScript builds.
- Run `npm test` before submitting changes; add unit tests under `test/` for any path-scoping, transport, or queue behavior changes.
- Keep `main.ts` and `src/` strictly typed without `any`, avoid `innerHTML` / `new Function` / hardcoded `.obsidian` paths, and keep `main.js` under 5 MB so Obsidian Sync users are unaffected.

## Submitting Pull Requests

1. Fork `hardes11/obsidian-mcp` and create a feature branch from `main`.
2. Ensure `npm ci && npm run build && npm run build:cli && npm test` passes cleanly.
3. Open a pull request describing what changed and how it was verified.
