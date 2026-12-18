import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { McpHttpServer } from "../src/mcp/http-server";
import { ToolRegistry } from "../src/shared/tool-registry";
import { createPathScope } from "../src/shared/path-scope";

const VALID_TOKEN = "a".repeat(64);

function rawHttpRequest(opts: {
	port: number;
	method: string;
	path: string;
	headers?: Record<string, string>;
	bodyChunks?: Buffer[];
}): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port: opts.port,
				path: opts.path,
				method: opts.method,
				headers: opts.headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			}
		);
		req.on("error", reject);
		for (const chunk of opts.bodyChunks || []) {
			req.write(chunk);
		}
		req.end();
	});
}

describe("McpHttpServer security and protocol", () => {
	it("enforces Bearer auth, Host/Origin checks, UTF-8 chunk assembly, and size limits", async () => {
		let authToken = VALID_TOKEN;
		let reloadCount = 0;
		const calls: Array<{ name: string; allowedDataview: boolean }> = [];
		const registry = new ToolRegistry();
		registry.register(
			{
				name: "echo_text",
				description: "Echo input",
				category: "general",
				inputSchema: { type: "object", properties: { text: { type: "string" } } },
			},
			{
				name: "echo_text",
				handler: async (args, reply, scope) => {
					calls.push({
						name: "echo_text",
						allowedDataview: scope?.isToolAllowed("query_dataview") ?? true,
					});
					reply({
						result: {
							content: [{ type: "text", text: typeof args.text === "string" ? args.text : "" }],
						},
					});
				},
			}
		);

		const server = new McpHttpServer({
			onMessage: (req, reply, scope) => {
				void registry.handleToolCall(req, reply, scope);
			},
			onReload: () => {
				reloadCount++;
			},
			serverInfo: { name: "mcp-bridge-test", version: "0.1.0" },
			getToolDefinitions: (scope) => registry.getToolDefinitions(undefined, scope),
			getAuthToken: () => authToken,
			maxBodyBytes: 1024,
		});

		const port = await server.start(0);
		try {
			// Missing and invalid Bearer token -> 401
			const noAuth = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: { "Content-Type": "application/json" },
				bodyChunks: [Buffer.from("{}")],
			});
			assert.equal(noAuth.status, 401);

			// Empty configured authToken fails closed -> 401
			authToken = "";
			const failClosed = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
				},
				bodyChunks: [Buffer.from("{}")],
			});
			assert.equal(failClosed.status, 401);
			authToken = VALID_TOKEN;

			// Browser Origin or bad Host -> 403
			const badOrigin = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
					Origin: "https://evil.example",
				},
				bodyChunks: [Buffer.from("{}")],
			});
			assert.equal(badOrigin.status, 403);

			const badHost = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					Host: "evil.example:22360",
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
				},
				bodyChunks: [Buffer.from("{}")],
			});
			assert.equal(badHost.status, 403);

			// notifications/initialized returns 202 without invoking ToolRegistry
			const notif = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
				},
				bodyChunks: [Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))],
			});
			assert.equal(notif.status, 202);
			assert.equal(calls.length, 0);

			// ping & unknown method
			const ping = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
				},
				bodyChunks: [Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }))],
			});
			assert.equal(ping.status, 200);
			assert.deepEqual(JSON.parse(ping.body).result, {});

			const unknownMethod = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
				},
				bodyChunks: [Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/list" }))],
			});
			assert.equal(unknownMethod.status, 200);
			assert.equal(JSON.parse(unknownMethod.body).error.code, -32601);

			// Multi-byte UTF-8 split mid-codepoint across chunks
			const payload = JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "echo_text", arguments: { text: "em—dash café" } },
			});
			const buf = Buffer.from(payload, "utf8");
			const emByteIdx = buf.indexOf("em") + 3; // inside 3-byte UTF-8 em-dash
			const utf8Res = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
					"X-Obsidian-MCP-Allow-Prefixes": "Public",
				},
				bodyChunks: [buf.subarray(0, emByteIdx), buf.subarray(emByteIdx)],
			});
			assert.equal(utf8Res.status, 200);
			assert.equal(JSON.parse(utf8Res.body).result.content[0].text, "em—dash café");
			assert.equal(calls[0].allowedDataview, false);

			// Body > maxBodyBytes -> 413
			const tooBig = await rawHttpRequest({
				port,
				method: "POST",
				path: "/mcp",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${VALID_TOKEN}`,
				},
				bodyChunks: [Buffer.alloc(1500, 0x61)],
			});
			assert.equal(tooBig.status, 413);

			// /reload rejected when scoped, allowed when unscoped
			const scopedReload = await rawHttpRequest({
				port,
				method: "POST",
				path: "/reload",
				headers: {
					Authorization: `Bearer ${VALID_TOKEN}`,
					"X-Obsidian-MCP-Disable-Tools": "vault_delete",
				},
			});
			assert.equal(scopedReload.status, 403);

			const okReload = await rawHttpRequest({
				port,
				method: "POST",
				path: "/reload",
				headers: { Authorization: `Bearer ${VALID_TOKEN}` },
			});
			assert.equal(okReload.status, 202);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(reloadCount, 1);

			// SSE session scope cannot be widened on POST /messages
			await new Promise<void>((resolve, reject) => {
				const sseReq = http.request(
					{
						hostname: "127.0.0.1",
						port,
						path: "/sse",
						method: "GET",
						headers: {
							Accept: "text/event-stream",
							Authorization: `Bearer ${VALID_TOKEN}`,
							"X-Obsidian-MCP-Allow-Prefixes": "Public",
						},
					},
					(sseRes) => {
						let buf = "";
						let sent = false;
						sseRes.on("data", async (chunk: Buffer) => {
							buf += chunk.toString("utf8");
							if (!sent && buf.includes("/messages?session_id=")) {
								sent = true;
								const m = /data:\s*(\/messages\?session_id=[^\r\n]+)/.exec(buf);
								assert.ok(m);
								const msgRes = await rawHttpRequest({
									port,
									method: "POST",
									path: m[1],
									headers: {
										"Content-Type": "application/json",
										Authorization: `Bearer ${VALID_TOKEN}`,
										"X-Obsidian-MCP-Allow-Prefixes": "Private",
									},
									bodyChunks: [
										Buffer.from(
											JSON.stringify({
												jsonrpc: "2.0",
												id: 99,
												method: "tools/call",
												params: { name: "echo_text", arguments: { text: "sse" } },
											})
										),
									],
								});
								assert.equal(msgRes.status, 202);
							}
							if (buf.includes('"id":99')) {
								// Session restricted Public intersected with Private still enforces query_dataview disabled
								assert.equal(calls[calls.length - 1].allowedDataview, false);
								sseReq.destroy();
								resolve();
							}
						});
						sseRes.on("error", (err: any) => {
							if (err?.code !== "ECONNRESET") reject(err);
						});
					}
				);
				sseReq.on("error", (err: any) => {
					if (err?.code !== "ECONNRESET") reject(err);
				});
				sseReq.end();
			});

			// Unused import guard for PathScope usage check
			assert.equal(createPathScope({}).isRestricted, false);
		} finally {
			await server.stop();
			assert.equal(server.serverPort, 0);
		}
	});
});
