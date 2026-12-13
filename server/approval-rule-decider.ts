/**
 * 审批规则库 → 引擎审批结论的适配器（能力 × 资源匹配的落点）。
 *
 * 为什么在 `server/` 根：规则表与匹配口径单源在 `server/core/runtime/approval-rules.ts`，
 * 而 `server/keel-engine/**` 禁止 import `server/core/runtime/*`。于是这里把规则表编译成一个**纯函数**，
 * 引擎只收 `(call) => { action, reason } | null` 这个窄口。
 *
 * 匹配输入：
 * - `toolName`：引擎/宿主的工具名（规则里 `tools` 仍按名字匹配，兼容既有规则）；
 * - `capabilities`：工具的声明能力（keel 内建工具都有，来自 `ToolDef.capabilities`）；
 * - 资源：规则自己去参数里抽（`field: "path" | "command"`），与 pi 侧同一份实现。
 *
 * 边界：只给结论，不问人不弹窗；没命中返回 `null`，视作"照常走人工审批"。
 */
import { evaluateApprovalRules, type ApprovalRule } from "./core/runtime/approval-rules.js";

export interface ApprovalRuleMatchInput {
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	readonly capabilities?: readonly string[];
}

export type ApprovalRuleVerdict = { readonly action: "allow" | "deny"; readonly reason?: string } | null;

export interface ApprovalRuleDeciderOptions {
	readonly rules: () => readonly ApprovalRule[];
	readonly cwd: () => string;
	readonly workspaceRoots?: () => readonly string[];
}

/**
 * `deny` 优先于 `allow`：表里同时命中时按整表语义取 deny（`evaluateApprovalRules` 自身是首条命中，
 * 这里补一道 deny 复核，避免"规则顺序决定安全"）。`ask` / `none` 返回 `null`，引擎照常弹审批。
 */
export function createApprovalRuleDecider(options: ApprovalRuleDeciderOptions) {
	return (input: ApprovalRuleMatchInput): ApprovalRuleVerdict => {
		const rules = [...options.rules()];
		if (rules.length === 0) return null;
		const cwd = options.cwd();
		const roots = [...(options.workspaceRoots?.() ?? [])];
		const caps = input.capabilities;
		const evaluate = (table: ApprovalRule[]) =>
			evaluateApprovalRules(table, input.toolName, input.args, cwd, roots, caps);

		const denyOnly = evaluate(rules.filter((rule) => rule.action === "deny"));
		const verdict = denyOnly.action === "deny" ? denyOnly : evaluate(rules);
		if (verdict.action === "allow" || verdict.action === "deny") {
			const reason = verdict.reason ?? verdict.matchedRule?.reason ?? verdict.matchedRule?.label;
			return { action: verdict.action, ...(reason ? { reason } : {}) };
		}
		return null;
	};
}
