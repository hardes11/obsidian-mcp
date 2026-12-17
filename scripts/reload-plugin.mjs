#!/usr/bin/env node

// Reload the MCP Bridge plugin inside a running Obsidian vault via the
// authenticated POST /reload HTTP endpoint, then poll POST /mcp until up.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TOKEN_FILE = path.join(os.homedir(), ".config", "obsidian-mcp", "tokens.json");
const RECONNECT_ATTEMPTS = 30;
const RECONNECT_INTERVAL_MS = 1000;

function isLoopbackHost(hostname) {
  const lower = hostname.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function parseUrl(argv) {
  let url = "http://127.0.0.1:22360";
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--url") {
      if (!argv[i + 1]) {
        console.error("reload-plugin: --url requires a value");
        process.exit(2);
      }
      url = argv[i + 1];
      i++;
    } else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node scripts/reload-plugin.mjs [--url http://127.0.0.1:22360]");
      process.exit(0);
    } else {
      console.error(`reload-plugin: unknown argument: ${argv[i]}`);
      process.exit(2);
    }
  }
  return url.replace(/\/+$/, "");
}

function readToken(port) {
  if (process.env.OBSIDIAN_MCP_TOKEN) return process.env.OBSIDIAN_MCP_TOKEN;
  try {
    const map = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
    return typeof map?.[String(port)] === "string" ? map[String(port)] : null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const baseUrl = parseUrl(process.argv);
  const parsed = new URL(baseUrl);
  if (!isLoopbackHost(parsed.hostname)) {
    console.error(`reload-plugin: refusing non-loopback URL '${baseUrl}'`);
    process.exit(2);
  }
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const token = readToken(port);
  if (!token) {
    console.error(`reload-plugin: no Bearer token found for port ${port} in ${TOKEN_FILE}`);
    process.exit(2);
  }

  console.log(`[reload-plugin] Triggering POST ${baseUrl}/reload`);
  const reloadRes = await fetch(`${baseUrl}/reload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!reloadRes.ok) {
    const text = await reloadRes.text().catch(() => "");
    console.error(`[reload-plugin] Reload rejected (${reloadRes.status}): ${text}`);
    process.exit(1);
  }

  console.log(
    `[reload-plugin] Waiting for reconnect (${RECONNECT_ATTEMPTS} attempts, ${RECONNECT_INTERVAL_MS}ms apart)`
  );
  for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS; attempt++) {
    await sleep(RECONNECT_INTERVAL_MS);
    try {
      const currentToken = readToken(port) || token;
      const probeRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${currentToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "reload-plugin", version: "0.1.0" },
          },
        }),
      });
      if (probeRes.ok) {
        const data = await probeRes.json();
        if (data?.result?.serverInfo) {
          console.log(`[reload-plugin] Reconnected on attempt ${attempt}:`);
          console.log(JSON.stringify(data.result.serverInfo, null, 2));
          process.exit(0);
        }
      }
    } catch {
      // Server still restarting; retry.
    }
  }

  console.error(`[reload-plugin] Reconnect timed out at ${baseUrl}.`);
  console.error(
    "Manual recovery: open Obsidian -> Settings -> Community plugins and toggle 'MCP Bridge' off then on."
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(`[reload-plugin] Fatal: ${err.message}`);
  process.exit(1);
});
