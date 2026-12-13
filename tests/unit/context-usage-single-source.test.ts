/**
 * 上下文占用百分比单源守卫（docs/single-source-remediation.md 批次 G1）。
 *
 * 同一条不变量「已用 / 窗口 × 100」曾经三处各写一遍，且已经不一致：
 * pi 侧 `(tokens / window) * 100`（能显示 107% 与小数），通用引擎两处取整 + 夹 100。
 * 现在算法只许住在 `server/core/runtime/context-usage.ts`。
 *
 * 客户端（ContextUsage / BarStatusItems）不在守卫范围：它的分母是「软上限与窗口取小」，
 * 是另一条不变量，本来就该自己算。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contextUsagePercent } from "../../server/core/runtime/context-usage-percent.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

const CONSUMERS = ["server/core/runtime/adapters/sdk/session-stats.ts", "server/universal/universal-session.ts"];

describe("上下文占用百分比：单源", () => {
	it("算法语义（取整 / 夹 100 / 拿不到就 null）", () => {
		expect(contextUsagePercent(0, 200_000)).toBe(0);
		expect(contextUsagePercent(1_000, 200_000)).toBe(1);
		expect(contextUsagePercent(1_999, 200_000)).toBe(1);
		expect(contextUsagePercent(2_000, 200_000)).toBe(1);
		expect(contextUsagePercent(100_000, 200_000)).toBe(50);
		expect(contextUsagePercent(300_000, 200_000)).toBe(100);
		expect(contextUsagePercent(null, 200_000)).toBeNull();
		expect(contextUsagePercent(1_000, 0)).toBeNull();
		expect(contextUsagePercent(Number.NaN, 200_000)).toBeNull();
	});

	it("引擎侧不再自己算百分比", () => {
		const offenders = CONSUMERS.filter((rel) => /Math\.min\(100,\s*Math\.round\(/.test(source(rel)));
		expect(offenders, "改用 contextUsagePercent()").toEqual([]);
	});

	it("两边都真的接了单源", () => {
		const missing = CONSUMERS.filter((rel) => !source(rel).includes("contextUsagePercent"));
		expect(missing).toEqual([]);
	});
});
