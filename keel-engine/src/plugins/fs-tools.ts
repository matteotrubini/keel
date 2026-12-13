import { join } from "node:path";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../../../server/core/contracts/tool-descriptions.js";
import type { ExecutionBackend } from "../backends/types.js";
import type { PluginDef } from "../kernel/types.js";
import { textResult } from "../runtime/tool-registry.js";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".turbo", "coverage"]);

async function walkFiles(backend: ExecutionBackend, root: string): Promise<string[]> {
	const files: string[] = [];
	const queue: string[] = [root];

	while (queue.length > 0) {
		const dir = queue.shift()!;
		let entries;
		try {
			entries = await backend.listDir(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.kind === "dir") {
				if (SKIP_DIRS.has(entry.name)) continue;
				queue.push(dir === "." ? entry.name : join(dir, entry.name));
			} else if (entry.kind === "file") {
				files.push(dir === "." ? entry.name : join(dir, entry.name));
			}
		}
	}
	return files;
}

function globToRegExp(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "__DOUBLE_STAR__")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]")
		.replace(/__DOUBLE_STAR__/g, ".*");
	return new RegExp(`^${escaped}$`, "i");
}

/**
 * 文件系统工具插件（read / write / edit / ls / grep / find）：
 * 纯粹依赖 `ctx.get("execBackend")`，与底层运行位置（本地/SSH/沙盒）完全解耦。
 */
export function createFsToolsPlugin(): PluginDef {
	return {
		id: "plugin-fs-tools",
		description: "Filesystem tools (read, write, edit, ls, grep, find) over ExecutionBackend",
		requires: ["tools", "execBackend"],
		apply(ctx) {
			const tools = ctx.get("tools");
			const backend = ctx.get("execBackend");

			ctx.effect(
				tools.register({
					name: "read",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.read,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							offset: { type: "number" },
							limit: { type: "number" },
						},
						required: ["path"],
						additionalProperties: false,
					},
					async execute(args) {
						const path = String(args.path);
						const raw = await backend.readFile(path);
						const lines = raw.split(/\r?\n/);
						const start = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) - 1 : 0;
						const end =
							typeof args.limit === "number" && args.limit > 0 ? start + Math.floor(args.limit) : lines.length;
						return textResult(lines.slice(start, end).join("\n"));
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "write",
					capabilities: ["fs:write"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.write,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							content: { type: "string" },
						},
						required: ["path", "content"],
						additionalProperties: false,
					},
					async execute(args) {
						const path = String(args.path);
						const content = String(args.content);
						await backend.writeFile(path, content);
						return textResult(`Wrote ${content.length} chars to ${path}`);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "edit",
					capabilities: ["fs:write"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.edit,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							oldText: { type: "string" },
							newText: { type: "string" },
						},
						required: ["path", "oldText", "newText"],
						additionalProperties: false,
					},
					async execute(args) {
						const path = String(args.path);
						const oldText = String(args.oldText);
						const newText = String(args.newText);
						const raw = await backend.readFile(path);
						if (!raw.includes(oldText)) {
							return textResult(`oldText not found in ${path}`, true);
						}
						const updated = raw.replace(oldText, newText);
						await backend.writeFile(path, updated);
						return textResult(`Updated ${path}`);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "ls",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.ls,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
						},
						additionalProperties: false,
					},
					async execute(args) {
						const dir = typeof args.path === "string" && args.path.trim() ? args.path : ".";
						const entries = await backend.listDir(dir);
						const text = entries.map((e) => (e.kind === "dir" ? `${e.name}/` : e.name)).join("\n");
						return textResult(text);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "grep",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.grep,
					parameters: {
						type: "object",
						properties: {
							pattern: { type: "string" },
							path: { type: "string" },
							ignoreCase: { type: "boolean" },
							limit: { type: "number" },
						},
						required: ["pattern"],
						additionalProperties: false,
					},
					async execute(args) {
						const pattern = String(args.pattern);
						const root = typeof args.path === "string" && args.path.trim() ? args.path : ".";
						const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : 100;
						const maxLineLength = 500;
						const maxBytes = 50 * 1024;
						let regex: RegExp;
						try {
							regex = new RegExp(pattern, args.ignoreCase ? "i" : "");
						} catch (err) {
							return textResult(`Invalid regex "${pattern}": ${(err as Error).message}`, true);
						}

						const files = await walkFiles(backend, root);
						const hits: string[] = [];
						let totalBytes = 0;
						let matchLimitReached = false;
						let byteLimitReached = false;
						let linesTruncated = false;

						for (const file of files) {
							if (matchLimitReached || byteLimitReached) break;
							let content: string;
							try {
								content = await backend.readFile(file);
							} catch {
								continue;
							}
							if (content.includes("\0")) continue;
							const lines = content.split(/\r?\n/);
							for (let i = 0; i < lines.length; i++) {
								if (regex.test(lines[i]!)) {
									if (hits.length >= limit) {
										matchLimitReached = true;
										break;
									}
									let lineText = lines[i]!;
									if (lineText.length > maxLineLength) {
										lineText = `${lineText.slice(0, maxLineLength)}...`;
										linesTruncated = true;
									}
									const entry = `${file}:${i + 1}: ${lineText}`;
									const entryBytes = Buffer.byteLength(entry, "utf8") + 1;
									if (totalBytes + entryBytes > maxBytes && hits.length > 0) {
										byteLimitReached = true;
										break;
									}
									hits.push(entry);
									totalBytes += entryBytes;
								}
							}
						}
						if (hits.length === 0) return textResult(`No matches for "${pattern}".`);
						const notices: string[] = [];
						if (matchLimitReached) notices.push(`${limit} matches limit reached`);
						if (byteLimitReached) notices.push("50KB output limit reached");
						if (linesTruncated) notices.push(`Some lines truncated to ${maxLineLength} chars`);
						const suffix = notices.length > 0 ? `\n\n[${notices.join(". ")}]` : "";
						return textResult(`${hits.join("\n")}${suffix}`);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "find",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.find,
					parameters: {
						type: "object",
						properties: {
							pattern: { type: "string" },
							path: { type: "string" },
							limit: { type: "number" },
						},
						required: ["pattern"],
						additionalProperties: false,
					},
					async execute(args) {
						const pattern = String(args.pattern).trim();
						const root = typeof args.path === "string" && args.path.trim() ? args.path : ".";
						const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : 1000;
						const maxBytes = 50 * 1024;
						const files = await walkFiles(backend, root);
						const hasGlob = /[*?]/.test(pattern);
						const matcher = hasGlob ? globToRegExp(pattern) : null;
						const needle = pattern.toLowerCase();
						const matched: string[] = [];
						let totalBytes = 0;
						let limitReached = false;
						let byteLimitReached = false;

						for (const file of files) {
							const normalized = file.replace(/\\/g, "/");
							const ok = matcher
								? matcher.test(normalized) || matcher.test(normalized.split("/").pop() ?? normalized)
								: normalized.toLowerCase().includes(needle);
							if (ok) {
								if (matched.length >= limit) {
									limitReached = true;
									break;
								}
								const entryBytes = Buffer.byteLength(normalized, "utf8") + 1;
								if (totalBytes + entryBytes > maxBytes && matched.length > 0) {
									byteLimitReached = true;
									break;
								}
								matched.push(normalized);
								totalBytes += entryBytes;
							}
						}
						if (matched.length === 0) return textResult(`No files matched "${pattern}".`);
						const notices: string[] = [];
						if (limitReached) notices.push(`${limit} results limit reached`);
						if (byteLimitReached) notices.push("50KB output limit reached");
						const suffix = notices.length > 0 ? `\n\n[${notices.join(". ")}]` : "";
						return textResult(`${matched.join("\n")}${suffix}`);
					},
				}),
			);
		},
	};
}
