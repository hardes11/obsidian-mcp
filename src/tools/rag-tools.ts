import { App } from "obsidian";
import { ToolImplementation, ToolDefinition } from "../shared/tool-registry";
import { McpReplyFunction } from "../mcp/types";
import { PathScope, UNRESTRICTED_SCOPE } from "../shared/path-scope";
import { normalizePathPrefix } from "../obsidian/utils";
import { matchesPathPrefix } from "../shared/vault-path";
import {
	ObsidianAppExt,
	errorReply,
} from "../shared/tool-helpers";

interface VectorSearchChunk {
	path: string;
	embedding: number[];
	title: string;
	chunkIndex: number;
	startLine: number;
	endLine: number;
	text?: string;
}

interface VectorSearchPlugin {
	vectorStore: Map<string, VectorSearchChunk>;
	getEmbedding(prompt: string): Promise<number[]>;
	cosineSimilarity(a: number[], b: number[]): number;
	settings: {
		searchThreshold: number;
		maxResults: number;
	};
}

interface ScoredSearchResult {
	path: string;
	title: string;
	similarity: number;
	startLine: number;
	endLine: number;
	chunkIndex: number;
	totalChunks: number;
}

export const RAG_TOOL_DEFINITIONS: ToolDefinition[] = [
	{
		name: "vault_semantic_search",
		description:
			"Search the Obsidian vault using semantic similarity. Returns ranked chunks from notes matching query meaning. Requires the Obsidian Vector Search plugin + Ollama embeddings.",
		category: "general",
		inputSchema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Natural language search query. Be specific and descriptive for best results.",
				},
				topK: {
					type: "number",
					description: "Maximum number of results to return (default: 10, max: 100)",
				},
				pathFilter: {
					type: "string",
					description:
						"Optional path prefix to filter results (e.g. 'Projects/' or 'Daily/'). Only chunks under this prefix are searched.",
				},
			},
			required: ["query"],
		},
	},
	{
		name: "vault_semantic_search_graph",
		description:
			"Semantic search enriched with direct backlinks, forward links, and multi-hop backlink graph expansion from Obsidian's metadata cache.",
		category: "general",
		inputSchema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Natural language search query. Be specific and descriptive for best results.",
				},
				topK: {
					type: "number",
					description: "Maximum number of results to return (default: 10, max: 100)",
				},
				pathFilter: {
					type: "string",
					description:
						"Optional path prefix to filter results (e.g. 'Projects/'). Only chunks under this prefix are searched.",
				},
				graphDepth: {
					type: "number",
					description:
						"Backlink expansion depth (0 = direct links only, 1 = 1-hop backlinks [default], max: 3)",
				},
			},
			required: ["query"],
		},
	},
];

export class RagTools {
	constructor(private app: App) {}

	private getVectorSearchPlugin(): VectorSearchPlugin | null {
		const plugins = (this.app as ObsidianAppExt).plugins?.plugins;
		if (!plugins) return null;
		const candidate = plugins["vector-search"];
		return (candidate as VectorSearchPlugin | undefined) || null;
	}

	private getResolvedLinks(): Record<string, Record<string, number>> {
		return this.app.metadataCache.resolvedLinks || {};
	}

	private buildReverseBacklinkMap(scope: PathScope): Map<string, string[]> {
		const resolvedLinks = this.getResolvedLinks();
		const reverse = new Map<string, string[]>();
		for (const [source, links] of Object.entries(resolvedLinks)) {
			if (scope.isRestricted && !scope.isPathAllowed(source)) continue;
			for (const target of Object.keys(links)) {
				let list = reverse.get(target);
				if (!list) {
					list = [];
					reverse.set(target, list);
				}
				list.push(source);
			}
		}
		return reverse;
	}

	private getForwardLinks(filePath: string, scope: PathScope = UNRESTRICTED_SCOPE): string[] {
		const resolvedLinks = this.getResolvedLinks();
		const links = resolvedLinks[filePath];
		if (!links) return [];
		const targets = Object.keys(links);
		return scope.isRestricted ? targets.filter((t) => scope.isPathAllowed(t)) : targets;
	}

	private expandBacklinks(
		paths: string[],
		depth: number,
		reverseMap: Map<string, string[]>
	): string[] {
		if (depth <= 0) return [];
		const discovered = new Set<string>();
		let current = new Set(paths);
		const visited = new Set(paths);
		for (let d = 0; d < depth; d++) {
			const next = new Set<string>();
			for (const p of current) {
				const backlinks = reverseMap.get(p) || [];
				for (const b of backlinks) {
					if (!visited.has(b)) {
						visited.add(b);
						discovered.add(b);
						next.add(b);
					}
				}
			}
			if (next.size === 0) break;
			current = next;
		}
		return Array.from(discovered);
	}

	private runSemanticSearch(
		plugin: VectorSearchPlugin,
		queryEmbedding: number[],
		maxResults: number,
		pathFilter?: string,
		scope: PathScope = UNRESTRICTED_SCOPE
	): ScoredSearchResult[] {
		const threshold = plugin.settings.searchThreshold ?? 0.5;
		const normalizedFilter = normalizePathPrefix(pathFilter);

		const chunkCountByPath = new Map<string, number>();
		for (const chunk of plugin.vectorStore.values()) {
			chunkCountByPath.set(chunk.path, (chunkCountByPath.get(chunk.path) || 0) + 1);
		}

		const scored: ScoredSearchResult[] = [];
		for (const chunk of plugin.vectorStore.values()) {
			if (scope.isRestricted && !scope.isPathAllowed(chunk.path)) continue;
			if (!matchesPathPrefix(chunk.path, normalizedFilter)) continue;
			const similarity = plugin.cosineSimilarity(queryEmbedding, chunk.embedding);
			if (similarity >= threshold) {
				scored.push({
					path: chunk.path,
					title: chunk.title,
					similarity: Math.round(similarity * 10000) / 10000,
					startLine: chunk.startLine,
					endLine: chunk.endLine,
					chunkIndex: chunk.chunkIndex,
					totalChunks: chunkCountByPath.get(chunk.path) || 1,
				});
			}
		}

		scored.sort((a, b) => b.similarity - a.similarity);
		return scored.slice(0, maxResults);
	}

	private jsonErrorResult(reply: McpReplyFunction, message: string): void {
		reply({
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify({ error: message, results: [] }),
					},
				],
			},
		});
	}

	private countScopedChunks(plugin: VectorSearchPlugin, scope: PathScope): number {
		if (!scope.isRestricted) return plugin.vectorStore.size;
		let count = 0;
		for (const chunk of plugin.vectorStore.values()) {
			if (scope.isPathAllowed(chunk.path)) count++;
		}
		return count;
	}

	createImplementations(): ToolImplementation[] {
		return [
			{
				name: "vault_semantic_search",
				handler: async (
					args: Record<string, unknown>,
					reply: McpReplyFunction,
					scope: PathScope = UNRESTRICTED_SCOPE
				) => {
					const { query, topK, pathFilter } = args;

					if (!query || typeof query !== "string") {
						errorReply(reply, "query is required (string)", -32602);
						return;
					}

					const plugin = this.getVectorSearchPlugin();
					if (!plugin) {
						this.jsonErrorResult(
							reply,
							"Vector Search plugin is not installed or not enabled. Install it from Community Plugins and rebuild the vector index."
						);
						return;
					}

					if (plugin.vectorStore.size === 0) {
						this.jsonErrorResult(
							reply,
							"Vector index is empty. Open Vector Search plugin settings and rebuild the index first."
						);
						return;
					}

					const queryEmbedding = await plugin.getEmbedding(query);
					if (!queryEmbedding || !Array.isArray(queryEmbedding) || queryEmbedding.length === 0) {
						this.jsonErrorResult(reply, "Failed to generate embedding. Is Ollama running?");
						return;
					}

					const rawTopK = Number(topK ?? plugin.settings.maxResults ?? 10);
					const maxResults = Math.min(
						Math.max(1, Math.floor(Number.isFinite(rawTopK) ? rawTopK : 10)),
						100
					);
					const filterStr = typeof pathFilter === "string" ? pathFilter : undefined;
					const results = this.runSemanticSearch(
						plugin,
						queryEmbedding,
						maxResults,
						filterStr,
						scope
					);
					const totalIndexed = this.countScopedChunks(plugin, scope);

					reply({
						result: {
							content: [
								{
									type: "text",
									text: JSON.stringify({ results, totalIndexed }, null, 2),
								},
							],
						},
					});
				},
			},
			{
				name: "vault_semantic_search_graph",
				handler: async (
					args: Record<string, unknown>,
					reply: McpReplyFunction,
					scope: PathScope = UNRESTRICTED_SCOPE
				) => {
					const { query, topK, pathFilter, graphDepth } = args;

					if (!query || typeof query !== "string") {
						errorReply(reply, "query is required (string)", -32602);
						return;
					}

					const plugin = this.getVectorSearchPlugin();
					if (!plugin) {
						this.jsonErrorResult(
							reply,
							"Vector Search plugin is not installed or not enabled. Install it from Community Plugins and rebuild the vector index."
						);
						return;
					}

					if (plugin.vectorStore.size === 0) {
						this.jsonErrorResult(
							reply,
							"Vector index is empty. Open Vector Search plugin settings and rebuild the index first."
						);
						return;
					}

					const queryEmbedding = await plugin.getEmbedding(query);
					if (!queryEmbedding || !Array.isArray(queryEmbedding) || queryEmbedding.length === 0) {
						this.jsonErrorResult(reply, "Failed to generate embedding. Is Ollama running?");
						return;
					}

					const rawTopK = Number(topK ?? plugin.settings.maxResults ?? 10);
					const maxResults = Math.min(
						Math.max(1, Math.floor(Number.isFinite(rawTopK) ? rawTopK : 10)),
						100
					);
					const rawDepth = Number(graphDepth ?? 1);
					const depth = Math.min(Math.max(0, Math.floor(Number.isFinite(rawDepth) ? rawDepth : 1)), 3);
					const filterStr = typeof pathFilter === "string" ? pathFilter : undefined;

					const baseResults = this.runSemanticSearch(
						plugin,
						queryEmbedding,
						maxResults,
						filterStr,
						scope
					);
					const resultPaths = Array.from(new Set(baseResults.map((r) => r.path)));
					const reverseMap = this.buildReverseBacklinkMap(scope);
					const expandedPaths = this.expandBacklinks(resultPaths, depth, reverseMap);

					const enrichment: Record<string, { backlinks: string[]; forwardLinks: string[] }> = {};
					for (const p of resultPaths) {
						enrichment[p] = {
							backlinks: reverseMap.get(p) || [],
							forwardLinks: this.getForwardLinks(p, scope),
						};
					}

					const enrichedResults = baseResults.map((r) => ({
						...r,
						backlinks: enrichment[r.path]?.backlinks || [],
						forwardLinks: enrichment[r.path]?.forwardLinks || [],
					}));

					const totalIndexed = this.countScopedChunks(plugin, scope);

					reply({
						result: {
							content: [
								{
									type: "text",
									text: JSON.stringify(
										{
											results: enrichedResults,
											graphExpandedPaths: expandedPaths,
											totalIndexed,
										},
										null,
										2
									),
								},
							],
						},
					});
				},
			},
		];
	}
}
