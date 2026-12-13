/**
 * 计划模式的宿主策略（单源在 `server/core/runtime/plan-mode.ts`：`planModeDenial` + `buildPlanModePrompt`）。
 *
 * 为什么要多这一层：独立引擎（`keel-engine/` 与 `server/keel-engine/`）零依赖 `server/core/runtime/`，
 * 而「什么算只读」「计划模式该说什么」都是产品语义。于是语义留在宿主，引擎只收两个窄口：
 * 拒绝判定 `denial(toolName, args) → 原因 | null` 与提示词 `prompt(mode, custom)`。
 */
import { buildPlanModePrompt, planModeDenial } from "./core/runtime/plan-mode.js";

export interface HostPlanModePolicy {
	/** 返回拒绝原因；`null` = 放行（只读工具、只读命令、`plan_update` …）。 */
	readonly denial: (toolName: string, args: Record<string, unknown>) => string | null;
	/** 计划模式提示词：`append` 追加在系统提示词后，`replace` 且填了自定义文案时整体替换。 */
	readonly prompt: (mode: "append" | "replace", custom: string) => string;
}

export const hostPlanModePolicy: HostPlanModePolicy = {
	denial: (toolName, args) => planModeDenial(toolName, args)?.reason ?? null,
	prompt: (mode, custom) => buildPlanModePrompt(mode, custom),
};
