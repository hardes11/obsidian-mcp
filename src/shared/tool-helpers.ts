import type { App, TFile, Workspace } from "obsidian";
import type { McpReplyFunction } from "../mcp/types";

export function textReply(reply: McpReplyFunction, text: string): void {
	reply({ result: { content: [{ type: "text", text }] } });
}

export function errorReply(reply: McpReplyFunction, message: string, code = -32603): void {
	reply({ error: { code, message } });
}

export function getErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ObsidianPluginManagerExt {
	plugins?: Record<string, unknown>;
	disablePlugin?: (id: string) => Promise<void>;
	enablePlugin?: (id: string) => Promise<void>;
}

export interface ObsidianAppExt extends App {
	plugins?: ObsidianPluginManagerExt;
}

export interface EditorWithCursor {
	setCursor(pos: { line: number; ch: number }): void;
	scrollIntoView(range: { from: { line: number; ch: number }; to: { line: number; ch: number } }, center?: boolean): void;
}

export interface MarkdownViewExt {
	file?: TFile | null;
	editor?: EditorWithCursor;
}

export interface WorkspaceExt extends Workspace {
	getMostRecentLeaf(): import("obsidian").WorkspaceLeaf | null;
}
