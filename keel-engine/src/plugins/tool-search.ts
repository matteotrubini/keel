import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../../../server/core/contracts/tool-descriptions.js";
import { textResult } from "../runtime/tool-registry.js";

export interface ToolSearchPluginOptions {
	/** 当模型通过 `tool_search` 找到并请求激活 `deferred` 工具时回调宿主/会话，将工具名加入活跃集。 */
	readonly onPromote?: (sessionId: string, names: readonly string[]) => void;
}

/**
 * 按需工具发现插件（`tool_search`）：
 * - 检索 `ToolRegistry` 中 `defaultExposure === "deferred"` 的工具；
 * - 命中后通过 `onPromote` 动态提升到当前会话的活跃工具集，下一轮模型即可直接调用。
 */
export function createToolSearchPlugin(options: ToolSearchPluginOptions = {}): PluginDef {
	return {
		id: "plugin-tool-search",
		description: "Discover and dynamically activate deferred tools",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");

			ctx.effect(
				tools.register({
					name: "tool_search",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.tool_search,
					parameters: {
						type: "object",
						properties: {
							query: { type: "string" },
							activate: { type: "boolean" },
						},
						required: ["query"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const query = String(args.query ?? "")
							.trim()
							.toLowerCase();
						const activate = args.activate !== false;

						const deferred = tools.listAll().filter((t) => (t.defaultExposure ?? "direct") === "deferred");
						const matches = query
							? deferred.filter(
									(t) =>
										t.name.toLowerCase().includes(query) ||
										t.description.toLowerCase().includes(query) ||
										(t.namespace?.toLowerCase().includes(query) ?? false),
								)
							: deferred;

						if (matches.length === 0) {
							return textResult(`No deferred tools matched "${query}".`);
						}

						const names = matches.map((t) => t.name);
						if (activate && options.onPromote) {
							options.onPromote(execCtx.sessionId, names);
						}

						const lines = matches.map((t) => `- ${t.name}${t.namespace ? ` [${t.namespace}]` : ""}: ${t.description}`);
						const header = activate
							? `Activated ${names.length} tool(s) for next step:`
							: `Found ${names.length} deferred tool(s):`;
						return textResult(`${header}\n${lines.join("\n")}`, false, { names, activated: activate });
					},
				}),
			);
		},
	};
}
