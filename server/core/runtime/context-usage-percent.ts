/**
 * 上下文占用百分比（单源）。
 *
 * 同一条不变量只许有一种算法：`percent = clamp(round(tokens / contextWindow * 100), 0..100)`，
 * 拿不到 token 数或窗口 ≤ 0 时给 `null`（前端据此显示「—」，不许把 0 当成「用量 0% 已知」）。
 *
 * 曾经三处各写一遍，且已经不一致：通用引擎两处取整 + 夹 100，pi 侧直接
 * `(tokens / window) * 100`——同一个会话在底栏能显示 107%、带小数，和另一引擎对不上。
 *
 * 注意：**客户端**（`web/src/components/ContextUsage.tsx` 等）会自己重算百分比，因为它的分母是
 * 「软上限与窗口取小」，与这里的「窗口百分比」不是同一条不变量；别把那两处并过来。
 */

export type ContextWindowSource = "discovered" | "override" | "unknown";

export function contextUsagePercent(tokens: number | null | undefined, contextWindow: number): number | null {
	if (typeof tokens !== "number" || !Number.isFinite(tokens)) return null;
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;
	return Math.min(100, Math.round((tokens / contextWindow) * 100));
}
