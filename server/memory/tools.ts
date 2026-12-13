import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MEMORY_TOOL_NAME } from "../core/runtime/tool-names.js";
import type { MemoryService } from "./service.js";
import type { MemoryCaller, MemorySearchHit, MemorySearchMode, MemoryWriteMode } from "./types.js";

/**
 * AI Agent Tool 适配器：直接复用 `MemoryService` 同源函数，不另起实现。
 * 供任何对话、Bot 或插件按需注入给模型调用。
 */

function formatSearchHits(hits: MemorySearchHit[]): string {
	if (hits.length === 0) return "No matching memory entries found.";
	return hits
		.map((h, i) => {
			const loc = `${h.scope}/${h.path}#L${h.startLine}-${h.endLine}`;
			const heading = h.heading ? ` (${h.heading})` : "";
			return `[${i + 1}] ${loc}${heading} [score=${h.score}]\n${h.snippet}`;
		})
		.join("\n\n");
}

function errResult(err: unknown) {
	const msg = err instanceof Error ? err.message : String(err);
	return {
		content: [{ type: "text" as const, text: `Memory error: ${msg}` }],
		details: { ok: false, error: msg },
	};
}

export interface MemoryToolFactoryOptions {
	defaultScope?: string;
	/** 搜索未显式指定 scopes 时的默认检索范围列表（如 `[workspaceScope, "global"]`）。 */
	defaultScopes?: readonly string[];
	/** 只读模式（例如子代理）：拒绝 `write` 与 `delete`。 */
	readOnly?: boolean;
	caller: MemoryCaller;
}

const MEMORY_WRITE_TEXT_KEYS = ["content", "text", "value", "memory", "fact", "note", "body"] as const;

/** 从模型入参中兼容提取写入正文（支持 content / text / value / memory / fact / note / body 等常见键）。 */
export function pickMemoryWriteText(
	raw: Record<string, unknown> | null | undefined,
	preferredKeys: readonly string[] = MEMORY_WRITE_TEXT_KEYS,
): string | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const seen = new Set<string>();
	let firstEmpty: string | undefined;
	for (const key of [...preferredKeys, ...MEMORY_WRITE_TEXT_KEYS]) {
		if (seen.has(key)) continue;
		seen.add(key);
		const val = raw[key];
		if (typeof val !== "string") continue;
		if (val.trim().length > 0) return val;
		if (firstEmpty === undefined) firstEmpty = val;
	}
	return firstEmpty;
}

const VALID_OPS = new Set(["search", "read", "write", "list", "delete"]);
const VALID_WRITE_MODES = new Set<MemoryWriteMode>(["overwrite", "append", "section"]);
const VALID_SEARCH_MODES = new Set<MemorySearchMode>(["hybrid", "vector", "fts"]);

export const MEMORY_TOOL_DESCRIPTION =
	"Search, read, write, list, or delete persistent Markdown memories across workspace and global scopes. Call op=search or op=list before op=read; never store secrets.";

export const MEMORY_TOOL_PROMPT_SNIPPET = "search, read, write, list or delete persistent memories";

export const MEMORY_TOOL_PROMPT_GUIDELINES = [
	"Call op=search or op=list before op=read; pass startLine/endLine when inspecting large files.",
	"Default search covers both active workspace and global scopes; pass scope='global' for cross-project user preferences.",
	"Prefer op=write with mode='section' or mode='append' to update existing notes cleanly; never store credentials or tokens.",
];

const UNIFIED_MEMORY_PARAMETERS = Type.Object({
	op: Type.String(),
	query: Type.Optional(Type.String()),
	scope: Type.Optional(Type.String()),
	scopes: Type.Optional(Type.Array(Type.String())),
	path: Type.Optional(Type.String()),
	content: Type.Optional(Type.String()),
	mode: Type.Optional(Type.String()),
	section: Type.Optional(Type.String()),
	startLine: Type.Optional(Type.Number()),
	endLine: Type.Optional(Type.Number()),
	topK: Type.Optional(Type.Number()),
	searchMode: Type.Optional(Type.String()),
	prefix: Type.Optional(Type.String()),
});

type UnifiedMemoryInput = {
	op: string;
	query?: string;
	scope?: string;
	scopes?: string[];
	path?: string;
	content?: string;
	mode?: string;
	section?: string;
	startLine?: number;
	endLine?: number;
	topK?: number;
	searchMode?: string;
	prefix?: string;
};

/**
 * 统一单工具适配器（`memory`）：合并 search / read / write / list / delete 到单一多 op 工具，
 * 供主对话、子代理（`readOnly: true`）、外部引擎桥接与插件复用。
 */
export function makeMemoryTool(service: MemoryService, options: MemoryToolFactoryOptions): ToolDefinition {
	const defaultScope = options.defaultScope ?? "global";
	const defaultScopes =
		options.defaultScopes && options.defaultScopes.length > 0 ? [...new Set(options.defaultScopes)] : [defaultScope];
	const caller = options.caller;
	const readOnly = Boolean(options.readOnly);

	return defineTool({
		name: MEMORY_TOOL_NAME,
		label: "Memory",
		description: MEMORY_TOOL_DESCRIPTION,
		promptSnippet: MEMORY_TOOL_PROMPT_SNIPPET,
		promptGuidelines: MEMORY_TOOL_PROMPT_GUIDELINES,
		parameters: UNIFIED_MEMORY_PARAMETERS,
		execute: async (
			_id,
			rawParams,
		): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> => {
			try {
				const params = (rawParams ?? {}) as UnifiedMemoryInput;
				const op = String(params.op ?? "").trim();
				if (!VALID_OPS.has(op)) {
					return errResult(new Error(`Invalid op "${op}". Expected one of: search, read, write, list, delete.`));
				}
				if (readOnly && (op === "write" || op === "delete")) {
					return errResult(new Error(`Memory tool is read-only in this context (op=${op} denied).`));
				}

				switch (op) {
					case "search": {
						const query = String(params.query ?? "").trim();
						if (!query) return errResult(new Error("op=search requires non-empty query."));
						const scopes =
							params.scopes && params.scopes.length > 0 ? params.scopes : params.scope ? [params.scope] : defaultScopes;
						const modeRaw = params.searchMode ? String(params.searchMode).trim() : undefined;
						const mode =
							modeRaw && VALID_SEARCH_MODES.has(modeRaw as MemorySearchMode)
								? (modeRaw as MemorySearchMode)
								: undefined;
						const res = await service.search({ scopes, query, topK: params.topK, mode }, caller);
						return {
							content: [{ type: "text", text: formatSearchHits(res.hits) }],
							details: { ok: true, op, modeUsed: res.modeUsed, totalChunks: res.totalChunks, hits: res.hits },
						};
					}
					case "read": {
						const path = String(params.path ?? "").trim();
						if (!path) return errResult(new Error("op=read requires path."));
						const res = await service.read(
							{
								scope: params.scope ?? defaultScope,
								path,
								startLine: params.startLine,
								endLine: params.endLine,
							},
							caller,
						);
						return {
							content: [{ type: "text", text: res.content }],
							details: {
								ok: true,
								op,
								scope: res.scope,
								path: res.path,
								startLine: res.startLine,
								endLine: res.endLine,
								totalLines: res.totalLines,
							},
						};
					}
					case "write": {
						const path = String(params.path ?? "").trim();
						if (!path) return errResult(new Error("op=write requires path."));
						const content = pickMemoryWriteText(params as Record<string, unknown>, ["content", "text"]);
						if (typeof content !== "string") return errResult(new Error("op=write requires string content."));
						const modeRaw = params.mode ? String(params.mode).trim() : undefined;
						if (modeRaw && !VALID_WRITE_MODES.has(modeRaw as MemoryWriteMode)) {
							return errResult(new Error(`Invalid write mode "${modeRaw}". Expected overwrite, append, or section.`));
						}
						const res = await service.write(
							{
								scope: params.scope ?? defaultScope,
								path,
								content,
								mode: modeRaw as MemoryWriteMode | undefined,
								section: params.section,
							},
							caller,
						);
						return {
							content: [
								{
									type: "text",
									text: `Saved ${res.scope}/${res.path} (${res.chunksIndexed} chunks, vectorStatus=${res.vectorStatus})`,
								},
							],
							details: { ...(res as unknown as Record<string, unknown>), op },
						};
					}
					case "list": {
						const scope = params.scope ?? defaultScope;
						const docs = await service.list(scope, caller, params.prefix);
						const text = docs.length === 0 ? "(empty)" : docs.map((d) => `${d.path} (${d.sizeBytes}B)`).join("\n");
						return {
							content: [{ type: "text", text }],
							details: { ok: true, op, scope, count: docs.length, docs: docs.slice(0, 100) },
						};
					}
					case "delete": {
						const path = String(params.path ?? "").trim();
						if (!path) return errResult(new Error("op=delete requires path."));
						const scope = params.scope ?? defaultScope;
						await service.delete({ scope, path }, caller);
						return {
							content: [{ type: "text", text: `Deleted ${scope}/${path}` }],
							details: { ok: true, op, scope, path },
						};
					}
					default:
						return errResult(new Error(`Unsupported op: ${op}`));
				}
			} catch (err) {
				return errResult(err);
			}
		},
	});
}

export function createMemoryToolDefinitions(
	service: MemoryService,
	options: MemoryToolFactoryOptions,
): ToolDefinition[] {
	const defaultScope = options.defaultScope ?? "global";
	const caller = options.caller;

	const searchTool: ToolDefinition = {
		name: "memory_search",
		label: "Search memory",
		description: "Semantic + full-text search across scoped Markdown memories.",
		parameters: Type.Object({
			query: Type.String(),
			scopes: Type.Optional(Type.Array(Type.String())),
			topK: Type.Optional(Type.Number()),
			mode: Type.Optional(Type.Union([Type.Literal("hybrid"), Type.Literal("vector"), Type.Literal("fts")])),
		}),
		execute: async (_id, rawParams) => {
			try {
				const params = rawParams as {
					query: string;
					scopes?: string[];
					topK?: number;
					mode?: "hybrid" | "vector" | "fts";
				};
				const scopes = params.scopes && params.scopes.length > 0 ? params.scopes : [defaultScope];
				const res = await service.search({ scopes, query: params.query, topK: params.topK, mode: params.mode }, caller);
				return {
					content: [{ type: "text", text: formatSearchHits(res.hits) }],
					details: { ok: true, modeUsed: res.modeUsed, totalChunks: res.totalChunks, hits: res.hits },
				};
			} catch (err) {
				return errResult(err);
			}
		},
	};

	const readTool: ToolDefinition = {
		name: "memory_read",
		label: "Read memory",
		description: "Read a Markdown memory file (optionally by line range).",
		parameters: Type.Object({
			path: Type.String(),
			scope: Type.Optional(Type.String()),
			startLine: Type.Optional(Type.Number()),
			endLine: Type.Optional(Type.Number()),
		}),
		execute: async (_id, rawParams) => {
			try {
				const params = rawParams as { path: string; scope?: string; startLine?: number; endLine?: number };
				const res = await service.read(
					{
						scope: params.scope ?? defaultScope,
						path: params.path,
						startLine: params.startLine,
						endLine: params.endLine,
					},
					caller,
				);
				return {
					content: [{ type: "text", text: res.content }],
					details: {
						ok: true,
						scope: res.scope,
						path: res.path,
						startLine: res.startLine,
						endLine: res.endLine,
						totalLines: res.totalLines,
					},
				};
			} catch (err) {
				return errResult(err);
			}
		},
	};

	const writeTool: ToolDefinition = {
		name: "memory_write",
		label: "Write memory",
		description: "Write or update a Markdown memory file and automatically refresh its vector index.",
		parameters: Type.Object({
			path: Type.String(),
			content: Type.String(),
			scope: Type.Optional(Type.String()),
			mode: Type.Optional(Type.Union([Type.Literal("overwrite"), Type.Literal("append"), Type.Literal("section")])),
			section: Type.Optional(Type.String()),
		}),
		execute: async (_id, rawParams) => {
			try {
				const params = rawParams as {
					path: string;
					content: string;
					scope?: string;
					mode?: "overwrite" | "append" | "section";
					section?: string;
				};
				const res = await service.write(
					{
						scope: params.scope ?? defaultScope,
						path: params.path,
						content: params.content,
						mode: params.mode,
						section: params.section,
					},
					caller,
				);
				return {
					content: [
						{
							type: "text",
							text: `Saved ${res.scope}/${res.path} (${res.chunksIndexed} chunks, vectorStatus=${res.vectorStatus})`,
						},
					],
					details: res as unknown as Record<string, unknown>,
				};
			} catch (err) {
				return errResult(err);
			}
		},
	};

	const listTool: ToolDefinition = {
		name: "memory_list",
		label: "List memories",
		description: "List Markdown memory files under a scope.",
		parameters: Type.Object({
			scope: Type.Optional(Type.String()),
			prefix: Type.Optional(Type.String()),
		}),
		execute: async (_id, rawParams) => {
			try {
				const params = rawParams as { scope?: string; prefix?: string };
				const docs = await service.list(params.scope ?? defaultScope, caller, params.prefix);
				const text = docs.length === 0 ? "(empty)" : docs.map((d) => `${d.path} (${d.sizeBytes}B)`).join("\n");
				return {
					content: [{ type: "text", text }],
					details: { ok: true, count: docs.length, docs: docs.slice(0, 100) },
				};
			} catch (err) {
				return errResult(err);
			}
		},
	};

	const deleteTool: ToolDefinition = {
		name: "memory_delete",
		label: "Delete memory",
		description: "Delete a Markdown memory file and remove its vector index entries.",
		parameters: Type.Object({
			path: Type.String(),
			scope: Type.Optional(Type.String()),
		}),
		execute: async (_id, rawParams) => {
			try {
				const params = rawParams as { path: string; scope?: string };
				const scope = params.scope ?? defaultScope;
				await service.delete({ scope, path: params.path }, caller);
				return {
					content: [{ type: "text", text: `Deleted ${scope}/${params.path}` }],
					details: { ok: true, scope, path: params.path },
				};
			} catch (err) {
				return errResult(err);
			}
		},
	};

	return [searchTool, readTool, writeTool, listTool, deleteTool];
}
