import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../../../server/core/contracts/tool-descriptions.js";
import { textResult } from "../runtime/tool-registry.js";

/**
 * Shell 工具插件（bash）：
 * 通过 `ExecutionBackend.exec` 异步执行，带硬超时与 AbortSignal 取消。
 */
export function createShellToolPlugin(): PluginDef {
	return {
		id: "plugin-shell-tool",
		description: "Shell execution tool (bash) over ExecutionBackend",
		requires: ["tools", "execBackend"],
		apply(ctx) {
			const tools = ctx.get("tools");
			const backend = ctx.get("execBackend");

			ctx.effect(
				tools.register({
					name: "bash",
					capabilities: ["exec"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.bash,
					parameters: {
						type: "object",
						properties: {
							command: { type: "string" },
							cwd: { type: "string" },
							timeoutMs: { type: "number" },
						},
						required: ["command"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const res = await backend.exec(String(args.command), {
							cwd: typeof args.cwd === "string" ? args.cwd : undefined,
							timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
							signal: execCtx.signal,
						});
						const parts: string[] = [];
						if (res.stdout) parts.push(res.stdout);
						if (res.stderr) parts.push(`[stderr]\n${res.stderr}`);
						if (res.timedOut) parts.push("[timed out]");
						if (res.aborted) parts.push("[aborted]");
						const out = parts.join("\n").trim() || `(exit code ${res.exitCode})`;
						return textResult(out, res.exitCode !== 0 || res.timedOut || res.aborted, res);
					},
				}),
			);
		},
	};
}
