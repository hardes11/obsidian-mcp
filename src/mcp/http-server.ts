import * as http from "node:http";
import * as crypto from "node:crypto";
import { McpRequest, McpResponse, McpNotification, Tool, JsonRpcId } from "./types";
import {
	PathScope,
	UNRESTRICTED_SCOPE,
	parseScopeFromHeaders,
	intersectPathScopes,
} from "../shared/path-scope";

const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;
const timerApi = typeof window !== "undefined" ? window : globalThis;

class PayloadTooLargeError extends Error {
	constructor(limit: number) {
		super(`Request body exceeds maximum size of ${limit} bytes`);
		this.name = "PayloadTooLargeError";
	}
}

interface HttpReplyFunction {
	(msg: Omit<McpResponse, "jsonrpc" | "id">): void;
	stream?: (msg: McpNotification | McpResponse) => void;
	end?: () => void;
}

interface Session {
	id: string;
	createdAt: number;
	scope: PathScope;
}

interface SSEStream {
	response: http.ServerResponse;
	sessionId: string;
	pingInterval: ReturnType<typeof setInterval>;
}

export interface ServerInfo {
	name: string;
	version: string;
}

export interface McpHttpServerConfig {
	onMessage: (request: McpRequest, reply: HttpReplyFunction, scope?: PathScope) => void;
	onConnection?: () => void;
	onDisconnection?: () => void;
	onReload?: () => Promise<void> | void;
	serverInfo?: ServerInfo;
	getToolDefinitions?: (scope?: PathScope) => Tool[];
	getAuthToken?: () => string;
	maxBodyBytes?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getRpcId(value: unknown): JsonRpcId | null {
	return typeof value === "string" || typeof value === "number" ? value : null;
}

function writeJsonResponse(
	res: http.ServerResponse,
	status: number,
	payload: unknown,
	extraHeaders: Record<string, string> = {}
): void {
	if (res.writableEnded || res.destroyed) return;
	res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
	res.end(JSON.stringify(payload));
}

export class McpHttpServer {
	private server: http.Server | null = null;
	private port = 0;
	private config: McpHttpServerConfig;
	private sessions: Map<string, Session> = new Map();
	private activeStreams: Set<SSEStream> = new Set();
	private eventIdCounter = 0;

	constructor(config?: McpHttpServerConfig) {
		this.config = config || {
			onMessage: () => {},
		};
	}

	/** Start listening strictly on 127.0.0.1 and return the bound port. */
	async start(port = 22360): Promise<number> {
		return new Promise((resolve, reject) => {
			const server = http.createServer((req, res) => {
				this.handleRequest(req, res).catch((err: unknown) => {
					const status = err instanceof PayloadTooLargeError ? 413 : 500;
					const message = err instanceof Error ? err.message : "Internal server error";
					if (!res.headersSent && !res.writableEnded && !res.destroyed) {
						writeJsonResponse(
							res,
							status,
							{
								jsonrpc: "2.0",
								error: { code: -32603, message },
								id: null,
							},
							status === 413 ? { Connection: "close" } : {}
						);
						if (status === 413) {
							res.once("finish", () => req.destroy());
						}
					} else if (!res.writableEnded && !res.destroyed) {
						res.end();
					}
				});
			});
			this.server = server;

			server.on("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "EADDRINUSE") {
					console.error(`[MCP Bridge] Port ${port} is in use`);
					reject(error);
				} else {
					console.error("[MCP Bridge] Server error:", error);
					reject(error);
				}
			});

			server.listen(port, "127.0.0.1", () => {
				const addr = server.address();
				this.port = addr && typeof addr === "object" ? addr.port : port;
				resolve(this.port);
			});
		});
	}

	async stop(): Promise<void> {
		for (const stream of this.activeStreams) {
			timerApi.clearInterval(stream.pingInterval);
			if (!stream.response.destroyed && !stream.response.writableEnded) {
				stream.response.end();
			}
		}
		this.activeStreams.clear();
		this.sessions.clear();
		this.port = 0;

		const server = this.server;
		this.server = null;
		if (!server) return;

		server.closeAllConnections();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	}

	get clientCount(): number {
		return this.activeStreams.size;
	}

	get serverPort(): number {
		return this.port;
	}

	private dispatchRpcRequest(
		request: McpRequest,
		reply: HttpReplyFunction,
		scope: PathScope
	): void {
		if (request.method === "initialize") {
			reply({
				result: {
					protocolVersion: "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: this.config.serverInfo || {
						name: "mcp-bridge",
						version: "0.1.1",
					},
				},
			});
			return;
		}

		if (request.method === "ping") {
			reply({ result: {} });
			return;
		}

		if (request.method === "tools/list") {
			const tools = this.config.getToolDefinitions?.(scope) || [];
			reply({ result: { tools } });
			return;
		}

		if (request.method === "tools/call") {
			this.config.onMessage(request, reply, scope);
			return;
		}

		reply({
			error: {
				code: -32601,
				message: `Method not found: ${request.method}`,
			},
		});
	}

	private async handleMcpSync(
		req: http.IncomingMessage,
		res: http.ServerResponse
	): Promise<void> {
		const scope = parseScopeFromHeaders(req.headers);
		const body = await this.readRequestBody(req);
		let request: unknown;
		try {
			request = JSON.parse(body);
		} catch {
			writeJsonResponse(res, 400, {
				jsonrpc: "2.0",
				error: { code: -32700, message: "Parse error" },
				id: null,
			});
			return;
		}

		if (!isPlainObject(request)) {
			writeJsonResponse(res, 400, {
				jsonrpc: "2.0",
				error: { code: -32600, message: "Invalid Request" },
				id: null,
			});
			return;
		}

		const rpcId = getRpcId(request.id);
		if (
			rpcId === null ||
			(typeof request.method === "string" && request.method.startsWith("notifications/"))
		) {
			if (!res.writableEnded && !res.destroyed) {
				res.writeHead(202);
				res.end();
			}
			return;
		}

		if (typeof request.method !== "string" || !request.method) {
			writeJsonResponse(res, 400, {
				jsonrpc: "2.0",
				error: { code: -32600, message: "Invalid Request: method is required" },
				id: rpcId,
			});
			return;
		}

		const rpcRequest: McpRequest = {
			jsonrpc: "2.0",
			id: rpcId,
			method: request.method,
			params: isPlainObject(request.params) ? request.params : undefined,
		};

		const response = await new Promise<McpResponse>((resolve) => {
			let settled = false;
			const reply: HttpReplyFunction = (msg) => {
				if (settled) return;
				settled = true;
				resolve({
					jsonrpc: "2.0",
					id: rpcId,
					...msg,
				});
			};
			this.dispatchRpcRequest(rpcRequest, reply, scope);
		});

		writeJsonResponse(res, 200, response);
	}

	private handleReload(
		req: http.IncomingMessage,
		res: http.ServerResponse
	): void {
		const scope = parseScopeFromHeaders(req.headers);
		if (scope.isRestricted) {
			writeJsonResponse(res, 403, { error: "Reload is not allowed for scoped clients" });
			return;
		}
		if (!this.config.onReload) {
			writeJsonResponse(res, 501, { error: "Reload handler is not configured" });
			return;
		}

		writeJsonResponse(res, 202, { status: "reloading" });
		timerApi.setTimeout(() => {
			try {
				void Promise.resolve(this.config.onReload?.()).catch((err: unknown) => {
					console.error("[MCP Bridge] Reload error:", err);
				});
			} catch (err: unknown) {
				console.error("[MCP Bridge] Reload error:", err);
			}
		}, 25);
	}

	private async handleRequest(
		req: http.IncomingMessage,
		res: http.ServerResponse
	): Promise<void> {
		if (!this.validateOrigin(req) || !this.validateHost(req)) {
			writeJsonResponse(res, 403, {
				jsonrpc: "2.0",
				error: {
					code: -32001,
					message: "Forbidden origin or host",
				},
			});
			return;
		}

		if (!this.validateAuth(req)) {
			writeJsonResponse(
				res,
				401,
				{
					jsonrpc: "2.0",
					error: {
						code: -32001,
						message: "Unauthorized: valid Bearer token required",
					},
				},
				{ "WWW-Authenticate": "Bearer" }
			);
			return;
		}

		let url: URL;
		try {
			url = new URL(req.url || "/", `http://${req.headers.host}`);
		} catch {
			writeJsonResponse(res, 400, {
				jsonrpc: "2.0",
				error: { code: -32600, message: "Malformed request URL" },
				id: null,
			});
			return;
		}

		if (url.pathname === "/sse") {
			if (req.method === "GET") {
				this.handleSSEConnection(req, res);
			} else {
				writeJsonResponse(res, 405, {
					jsonrpc: "2.0",
					error: { code: -32000, message: "Method not allowed. Use GET /sse" },
					id: null,
				});
			}
		} else if (url.pathname === "/messages") {
			if (req.method === "POST") {
				if (!this.validateJsonContentType(req)) {
					writeJsonResponse(res, 415, {
						jsonrpc: "2.0",
						error: { code: -32000, message: "Content-Type must be application/json" },
						id: null,
					});
					return;
				}
				await this.handleMessages(req, res, url);
			} else {
				writeJsonResponse(res, 405, {
					jsonrpc: "2.0",
					error: { code: -32000, message: "Method not allowed. Use POST /messages" },
					id: null,
				});
			}
		} else if (url.pathname === "/mcp") {
			if (req.method === "POST") {
				if (!this.validateJsonContentType(req)) {
					writeJsonResponse(res, 415, {
						jsonrpc: "2.0",
						error: { code: -32000, message: "Content-Type must be application/json" },
						id: null,
					});
					return;
				}
				await this.handleMcpSync(req, res);
			} else {
				writeJsonResponse(res, 405, {
					jsonrpc: "2.0",
					error: { code: -32000, message: "Method not allowed. Use POST /mcp" },
					id: null,
				});
			}
		} else if (url.pathname === "/reload") {
			if (req.method === "POST") {
				this.handleReload(req, res);
			} else {
				writeJsonResponse(res, 405, {
					jsonrpc: "2.0",
					error: { code: -32000, message: "Method not allowed. Use POST /reload" },
					id: null,
				});
			}
		} else {
			writeJsonResponse(res, 404, {
				jsonrpc: "2.0",
				error: {
					code: -32002,
					message: "Not found. Use /sse, /messages, /mcp, or /reload endpoints.",
				},
			});
		}
	}

	private handleSSEConnection(
		req: http.IncomingMessage,
		res: http.ServerResponse
	): void {
		const accept = req.headers.accept || "";
		if (!accept.includes("text/event-stream")) {
			writeJsonResponse(res, 406, { error: "Must accept text/event-stream" });
			return;
		}

		const sessionId = crypto.randomUUID();
		const scope = parseScopeFromHeaders(req.headers);
		const session: Session = {
			id: sessionId,
			createdAt: Date.now(),
			scope,
		};
		this.sessions.set(sessionId, session);

		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		});

		const pingInterval = timerApi.setInterval(() => {
			if (res.destroyed || res.writableEnded) {
				timerApi.clearInterval(pingInterval);
				return;
			}
			this.sendSSEMessage(res, "ping", new Date().toISOString());
		}, 30000);

		const stream: SSEStream = {
			response: res,
			sessionId,
			pingInterval,
		};

		this.activeStreams.add(stream);
		this.config.onConnection?.();

		const messagesEndpoint = `/messages?session_id=${sessionId}`;
		this.sendSSEMessage(res, "endpoint", messagesEndpoint);

		req.on("close", () => {
			timerApi.clearInterval(pingInterval);
			this.activeStreams.delete(stream);
			this.sessions.delete(sessionId);
			this.config.onDisconnection?.();
		});
	}

	private async handleMessages(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		url: URL
	): Promise<void> {
		const sessionId = url.searchParams.get("session_id");

		if (!sessionId || !this.sessions.has(sessionId)) {
			writeJsonResponse(res, 404, { error: "Session not found" });
			return;
		}

		const session = this.sessions.get(sessionId);
		const reqScope = parseScopeFromHeaders(req.headers);
		const scope = intersectPathScopes(session?.scope || UNRESTRICTED_SCOPE, reqScope);
		const body = await this.readRequestBody(req);
		let rawMessages: unknown[];

		try {
			const parsed: unknown = JSON.parse(body);
			rawMessages = Array.isArray(parsed) ? parsed : [parsed];
		} catch {
			writeJsonResponse(res, 400, { error: "Invalid JSON" });
			return;
		}

		if (rawMessages.length === 0 || !rawMessages.every(isPlainObject)) {
			writeJsonResponse(res, 400, { error: "Invalid JSON-RPC payload" });
			return;
		}

		const requests: McpRequest[] = [];
		for (const msg of rawMessages) {
			const rpcId = getRpcId(msg.id);
			if (
				rpcId !== null &&
				typeof msg.method === "string" &&
				!msg.method.startsWith("notifications/")
			) {
				requests.push({
					jsonrpc: "2.0",
					id: rpcId,
					method: msg.method,
					params: isPlainObject(msg.params) ? msg.params : undefined,
				});
			}
		}

		if (requests.length === 0) {
			if (!res.writableEnded && !res.destroyed) {
				res.writeHead(202);
				res.end();
			}
			return;
		}

		const stream = Array.from(this.activeStreams).find(
			(s) => s.sessionId === sessionId
		);
		if (!stream) {
			writeJsonResponse(res, 410, { error: "SSE connection lost" });
			return;
		}

		for (const request of requests) {
			const reply: HttpReplyFunction = (msg) => {
				const response: McpResponse = {
					jsonrpc: "2.0",
					id: request.id,
					...msg,
				};
				const eventId = ++this.eventIdCounter;
				this.sendSSEMessage(
					stream.response,
					"message",
					JSON.stringify(response),
					eventId.toString()
				);
			};

			reply.stream = (msg) => {
				const eventId = ++this.eventIdCounter;
				this.sendSSEMessage(
					stream.response,
					"message",
					JSON.stringify(msg),
					eventId.toString()
				);
			};

			reply.end = () => {
				stream.response.end();
			};

			this.dispatchRpcRequest(request, reply, scope);
		}

		if (!res.writableEnded && !res.destroyed) {
			res.writeHead(202);
			res.end();
		}
	}

	private sendSSEMessage(
		res: http.ServerResponse,
		event: string,
		data: string,
		id?: string
	): void {
		if (res.destroyed || res.writableEnded) return;

		if (id) {
			res.write(`id: ${id}\n`);
		}
		res.write(`event: ${event}\n`);
		res.write(`data: ${data}\n\n`);
	}

	private async readRequestBody(req: http.IncomingMessage): Promise<string> {
		const maxBytes = this.config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let rejected = false;

			req.on("data", (chunk: Buffer | string) => {
				if (rejected) return;
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				totalBytes += buf.length;
				if (totalBytes > maxBytes) {
					rejected = true;
					req.pause();
					reject(new PayloadTooLargeError(maxBytes));
					return;
				}
				chunks.push(buf);
			});

			req.on("end", () => {
				if (!rejected) {
					resolve(Buffer.concat(chunks).toString("utf8"));
				}
			});

			req.on("error", (err: Error) => {
				if (!rejected) {
					rejected = true;
					reject(err instanceof Error ? err : new Error(String(err)));
				}
			});
		});
	}

	private validateOrigin(req: http.IncomingMessage): boolean {
		if (req.headers.origin !== undefined) return false;
		const fetchSite = req.headers["sec-fetch-site"];
		if (typeof fetchSite === "string" && fetchSite.toLowerCase() !== "none") {
			return false;
		}
		return true;
	}

	private validateHost(req: http.IncomingMessage): boolean {
		const host = (req.headers.host || "").toLowerCase();
		if (!host) return false;
		const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/.exec(host);
		if (!match) return false;
		if (match[2] && this.port > 0 && match[2] !== String(this.port)) {
			return false;
		}
		return true;
	}

	private validateJsonContentType(req: http.IncomingMessage): boolean {
		const ct = (req.headers["content-type"] || "").toLowerCase();
		return ct === "application/json" || ct.startsWith("application/json;");
	}

	private validateAuth(req: http.IncomingMessage): boolean {
		if (!this.config.getAuthToken) return true;

		const expected = this.config.getAuthToken();
		if (!expected || expected.length < 16) return false;

		const authHeader = req.headers.authorization;
		if (!authHeader || typeof authHeader !== "string") return false;

		const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
		if (!match) return false;

		const providedBuf = Buffer.from(match[1], "utf8");
		const expectedBuf = Buffer.from(expected, "utf8");
		if (providedBuf.length !== expectedBuf.length) return false;

		return crypto.timingSafeEqual(providedBuf, expectedBuf);
	}
}
