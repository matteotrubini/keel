import { BUILTIN_TOOL_DESCRIPTIONS } from "../../../server/core/contracts/tool-descriptions.js";
import {
	InlineCodemodeSandbox,
	loadQuickJSWasm,
	type CodemodeTool,
	type CodemodeWasmModule,
} from "@earendil-works/pi-codemode";
import type { PluginDef } from "../kernel/types.js";
import { textResult } from "../runtime/tool-registry.js";

export interface CodemodePluginOptions {
	/** 单次脚本执行超时（默认 60_000ms）。 */
	readonly timeoutMs?: number;
	/** QuickJS 同步计算中断预算（默认 100_000）。 */
	readonly interruptBudget?: number;
}

let cachedWasm: Promise<CodemodeWasmModule> | null = null;
function getQuickJsWasm(): Promise<CodemodeWasmModule> {
	if (!cachedWasm) {
		cachedWasm = loadQuickJSWasm();
	}
	return cachedWasm;
}

/**
 * QuickJS WASM 脚本沙箱插件（`codemode`）：
 * - 在隔离的 QuickJS 沙箱里执行异步 JavaScript，批量编排与过滤工具结果；
 * - 所有工具（含 `defaultExposure: "codemode"` 的 MCP 工具）均暴露在 `tools.<name>(args)` 下；
 * - 每次嵌套调用都回流经 `ToolRegistry.execute()`，天然保留参数校验与审批中间件门禁。
 */
export function createCodemodePlugin(options: CodemodePluginOptions = {}): PluginDef {
	return {
		id: "plugin-codemode",
		description: "QuickJS WASM sandbox for scripted multi-tool execution (codemode)",
		requires: ["tools", "transport", "promptComposer"],
		apply(ctx) {
			const registry = ctx.get("tools");
			const transport = ctx.get("transport");
			const promptComposer = ctx.get("promptComposer");

			ctx.effect(
				promptComposer.addSlot({
					id: "codemode-catalog",
					priority: 40,
					render() {
						const scripted = registry
							.listAll()
							.filter((t) => t.name !== "codemode" && (t.defaultExposure ?? "direct") === "codemode");
						if (scripted.length === 0) return undefined;
						const lines = scripted.map((t) => `- tools.${t.name}(args): ${t.description}`);
						return ["## Codemode-Only Tools (call via `codemode` tool)", ...lines].join("\n");
					},
				}),
			);

			ctx.effect(
				registry.register({
					name: "codemode",
					capabilities: ["exec"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.codemode,
					parameters: {
						type: "object",
						properties: {
							code: { type: "string" },
						},
						required: ["code"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const code = String(args.code ?? "");
						if (!code.trim()) {
							return textResult("codemode requires non-empty JavaScript code.", true);
						}

						const codemodeTools: CodemodeTool[] = registry
							.listAll()
							.filter((t) => t.name !== "codemode" && (t.defaultExposure ?? "direct") !== "hidden")
							.map((def) => ({
								name: def.name,
								description: def.description,
								inputSchema: def.parameters,
								async execute(toolArgs, toolCtx) {
									const res = await registry.execute(
										{
											name: def.name,
											callId: `${execCtx.callId}:${def.name}`,
											args:
												toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)
													? (toolArgs as Record<string, unknown>)
													: {},
											sessionId: execCtx.sessionId,
											signal: toolCtx.signal,
										},
										transport,
									);
									const text = res.content
										.map((b) => (b.type === "text" ? b.text : ""))
										.filter(Boolean)
										.join("\n");
									if (res.isError) {
										throw new Error(text || `Tool ${def.name} failed`);
									}
									return text;
								},
							}));

						const sandbox = new InlineCodemodeSandbox({
							wasm: getQuickJsWasm(),
							tools: codemodeTools,
							timeoutMs: options.timeoutMs ?? 60_000,
							interruptBudget: options.interruptBudget,
						});

						try {
							const result = await sandbox.execute(code, { signal: execCtx.signal });
							const outLines: string[] = [];
							for (const item of result.output) {
								if (item.type === "text") outLines.push(item.text);
							}
							if (result.ok) {
								if (result.value !== undefined) {
									outLines.push(
										typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2),
									);
								}
								return textResult(outLines.join("\n").trim() || "(ok)", false, {
									calls: result.calls,
								});
							}
							outLines.push(`Codemode ${result.error.kind} error: ${result.error.message}`);
							return textResult(outLines.join("\n").trim(), true, {
								error: result.error,
								calls: result.calls,
							});
						} finally {
							await sandbox.close();
						}
					},
				}),
			);
		},
	};
}
