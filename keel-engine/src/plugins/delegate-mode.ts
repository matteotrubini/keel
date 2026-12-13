/**
 * 委派（审查者）模式门禁：`createModeGate` 的另一个策略。
 *
 * 语义由宿主给：哪些调用必须派给执行会话（写盘 / 执行 / 派发工具），哪些允许（只读调研、纯问答）。
 * 引擎只做「开着就按理由拒」这一件事，所以两个引擎拿到的是同一套模式语义。
 *
 * 边界：不裁剪工具清单、不代替宿主决定派给谁；与计划模式共用 `mode-gate.ts`。
 */
import type { ModeGate, ModeGateDenialInput } from "./mode-gate.js";
import { createModeGate } from "./mode-gate.js";

export type DelegateModeDenialInput = ModeGateDenialInput;
export type DelegateModeGate = ModeGate;

export interface DelegateModeGateOptions {
	/** 返回拒绝原因；`null` 表示放行。 */
	readonly denial: (call: DelegateModeDenialInput) => string | null;
}

export function createDelegateModeGate(options: DelegateModeGateOptions): DelegateModeGate {
	return createModeGate({
		id: "delegate-gate",
		description: "Delegate-mode gate: deny calls that must go through the executor conversation",
		denial: options.denial,
	});
}
