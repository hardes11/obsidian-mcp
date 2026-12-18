import { Tool, McpRequest, McpReplyFunction } from "../mcp/types";
import { PathScope, UNRESTRICTED_SCOPE } from "./path-scope";
import { getErrorMessage, isRecord } from "./tool-helpers";

export interface ToolImplementation {
	name: string;
	handler: (
		args: Record<string, unknown>,
		reply: McpReplyFunction,
		scope?: PathScope
	) => Promise<void>;
}

export interface ToolDefinition extends Tool {
	category: "general" | "ide-specific" | "file" | "workspace";
}

export class ToolRegistry {
	private tools = new Map<
		string,
		{
			definition: ToolDefinition;
			implementation: ToolImplementation;
		}
	>();

	register(
		definition: ToolDefinition,
		implementation: ToolImplementation
	): void {
		if (definition.name !== implementation.name) {
			throw new Error(
				`Tool definition name "${definition.name}" doesn't match implementation name "${implementation.name}"`
			);
		}

		this.tools.set(definition.name, { definition, implementation });
	}

	async handleToolCall(
		req: McpRequest,
		reply: McpReplyFunction,
		scope: PathScope = UNRESTRICTED_SCOPE
	): Promise<void> {
		const params = req.params;
		const name = params?.name;
		const args = isRecord(params?.arguments) ? params.arguments : {};

		if (!name || typeof name !== "string") {
			return reply({
				error: {
					code: -32602,
					message: "Invalid params: tool name is required",
				},
			});
		}

		const tool = this.tools.get(name);
		if (!tool) {
			return reply({
				error: {
					code: -32602,
					message: `Unknown tool: ${name}`,
				},
			});
		}

		if (!scope.isToolAllowed(name)) {
			return reply({
				error: {
					code: -32603,
					message: `Tool '${name}' is disabled by MCP scope`,
				},
			});
		}

		try {
			await tool.implementation.handler(args, reply, scope);
		} catch (error: unknown) {
			reply({
				error: {
					code: -32603,
					message: `failed to call tool ${name}: ${getErrorMessage(error)}`,
				},
			});
		}
	}

	getToolDefinitions(category?: string, scope: PathScope = UNRESTRICTED_SCOPE): Tool[] {
		const definitions: Tool[] = [];
		for (const { definition } of this.tools.values()) {
			if (!scope.isToolAllowed(definition.name)) continue;
			if (!category || definition.category === category) {
				const { category: _category, ...toolDef } = definition;
				definitions.push(toolDef);
			}
		}
		return definitions;
	}

	getRegisteredToolNames(): string[] {
		return Array.from(this.tools.keys());
	}
}
