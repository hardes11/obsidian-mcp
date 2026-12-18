export type JsonRpcId = string | number;

export interface McpRequest {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: Record<string, unknown>;
}

export interface McpTextContent {
	type: "text";
	text: string;
}

export interface McpResponse {
	jsonrpc: "2.0";
	id: JsonRpcId | null;
	result?: unknown;
	error?: { code: number; message: string };
}

export interface McpNotification {
	jsonrpc: "2.0";
	method: string;
	params?: Record<string, unknown>;
}

export interface ToolSchemaProperty {
	type: string;
	description?: string;
	items?: { type: string };
}

export interface Tool {
	name: string;
	description: string;
	inputSchema: {
		type: "object";
		properties: Record<string, ToolSchemaProperty>;
		required?: string[];
	};
}

export type McpReplyFunction = (msg: Omit<McpResponse, "jsonrpc" | "id">) => void;
