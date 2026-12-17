export interface McpRequest {
	jsonrpc: "2.0";
	id: string | number;
	method: string;
	params?: any;
}

export interface McpResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: any;
	error?: { code: number; message: string };
}

export interface McpNotification {
	jsonrpc: "2.0";
	method: string;
	params?: any;
}

export interface Tool {
	name: string;
	description: string;
	inputSchema: {
		type: "object";
		properties: Record<string, any>;
		required?: string[];
	};
}

export type McpReplyFunction = (msg: Omit<McpResponse, "jsonrpc" | "id">) => void;
