/**
 * 计划模式门禁：`createModeGate` 的一个具体策略（拒绝理由由宿主给）。
 *
 * 为什么判定不在这里：什么算只读（`bash` 命令白名单、工具自身的只读元数据、跨会话绕过）
 * 涉及产品语义，单源在宿主（`server/core/runtime/plan-mode.ts` 的 `planModeDenial`）。引擎只负责
 * 在 `ToolRegistry` 的洋葱链上按 `enabled` 拦截并把**宿主给的拒绝理由**回给模型。
 *
 * 边界：与委派模式共用 `mode-gate.ts` 的实现，这里只绑定插件 id 与语义说明。
 */
import type { ModeGate, ModeGateDenialInput } from "./mode-gate.js";
import { createModeGate } from "./mode-gate.js";

export type PlanModeDenialInput = ModeGateDenialInput;
export type PlanModeGate = ModeGate;

export interface PlanModeGateOptions {
	/** 返回拒绝原因；`null` 表示放行。 */
	readonly denial: (call: PlanModeDenialInput) => string | null;
}

export function createPlanModeGate(options: PlanModeGateOptions): PlanModeGate {
	return createModeGate({
		id: "plan-gate",
		description: "Plan-mode gate: deny non-read-only tool calls while the mode is on",
		denial: options.denial,
	});
}
