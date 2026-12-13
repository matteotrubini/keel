import type { PluginDef } from "../kernel/types.js";
import { isReadOnlyTool, textResult, type ToolCallContext } from "../runtime/tool-registry.js";

export type ApprovalDecision =
	| "allow"
	| { readonly allow: true; readonly editedArgs?: Record<string, unknown> }
	| { readonly allow: false; readonly reason?: string };

/** 宿主规则库的结论（能力 × 资源匹配）：命中就不问人。`null` = 没命中，继续走下面的问询流程。 */
export type ApprovalPreDecision = { readonly action: "allow" | "deny"; readonly reason?: string } | null;

export interface ApprovalPluginOptions {
	/** 规则库先判：allow 直接放行、deny 直接拒（带理由），都不需要弹窗。 */
	readonly predecide?: (call: ToolCallContext) => ApprovalPreDecision;
	/** 判断一次工具调用是否需要审批（默认：所有非只读工具，只读判定走 `isReadOnlyTool()` 单源）。 */
	shouldGate?: (call: ToolCallContext) => boolean;
	/** 向宿主/策略请求审批决定（支持异步等待用户点击批准/拒绝）。 */
	decide: (call: ToolCallContext) => Promise<ApprovalDecision> | ApprovalDecision;
}

/**
 * 权限审批中间件插件：
 * 不需要给每个工具单独写包装函数，统一挂在 ToolRegistry 中间件洋葱链上，卸载自动撤除。
 */
export function createApprovalPlugin(options: ApprovalPluginOptions): PluginDef {
	const shouldGate = options.shouldGate ?? ((call) => !isReadOnlyTool(call.tool));
	return {
		id: "plugin-approval",
		description: "Tool execution approval middleware",
		requires: ["tools"],
		apply(ctx) {
			ctx.inject(["tools"], (subCtx) => {
				const tools = subCtx.get("tools");
				subCtx.effect(
					tools.use(async (call, next) => {
						const pre = options.predecide?.(call) ?? null;
						if (pre?.action === "allow") return next();
						if (pre?.action === "deny") {
							return textResult(`Tool "${call.tool.name}" denied: ${pre.reason ?? "Denied by approval rules"}`, true);
						}
						if (!shouldGate(call)) return next();
						const decision = await options.decide(call);
						if (decision === "allow") return next();
						if (decision.allow) {
							if (decision.editedArgs) call.args = decision.editedArgs;
							return next();
						}
						const reason = decision.reason?.trim() || "Denied by approval policy";
						return textResult(`Tool "${call.tool.name}" denied: ${reason}`, true);
					}),
				);
			});
		},
	};
}
