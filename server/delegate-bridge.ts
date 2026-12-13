/**
 * 委派（审查者）模式的宿主策略（单源在 `server/core/runtime/delegate-mode.ts`：`delegationDenial` + 提示词）。
 *
 * 为什么要多这一层：独立引擎（`keel-engine/` 与 `server/keel-engine/`）零依赖 `server/core/runtime/`，
 * 而「审查者模式禁什么、该说什么」是产品语义。引擎只收两个窄口：拒绝判定与提示词。
 *
 * 边界：只提供判定与文案；「把用户请求转给常驻执行对话」是编排层的活（pi 侧见
 * `server/core/runtime/app/delegate-dispatch.ts`），不在本文件。
 */
import { DELEGATION_SYSTEM_PROMPT, delegationDenial } from "./core/runtime/delegate-mode.js";

export interface HostDelegatePolicy {
	/** 返回拒绝原因；`null` = 放行（只读调研、只读命令、纯问答）。 */
	readonly denial: (toolName: string, args: Record<string, unknown>) => string | null;
	/** 审查者模式的系统提示词。 */
	readonly prompt: () => string;
}

export const hostDelegatePolicy: HostDelegatePolicy = {
	denial: (toolName, args) => delegationDenial(toolName, args)?.reason ?? null,
	prompt: () => DELEGATION_SYSTEM_PROMPT,
};
