/**
 * 思考档位词表单源守卫（docs/single-source-remediation.md §四 P1）。
 *
 * 全量 7 档词表曾有 12 处各写一遍：驱动默认值、「按支持集收窄」的顺序、durable 模型目录、
 * 群组路由校验、斜杠命令回退、前端常量、画布节点…。加/改名一个档位时漏改任何一处，
 * 就是「UI 里有、驱动 indexOf 得 -1 于是静默降成 off」。
 *
 * 注意：**子集是另一条不变量**（如 Bot 草案的 6 档、模型管理的默认 5 档、quick-ask 的 6 档），
 * 它们是刻意的产品选择，本守卫只钉「全量 7 档」那份。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isThinkingLevel, THINKING_LEVELS } from "../../server/core/runtime/thinking-levels.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SINGLE_SOURCE = "server/core/runtime/thinking-levels.ts";
const FULL_SET = /\[\s*"off"\s*,\s*"minimal"\s*,\s*"low"\s*,\s*"medium"\s*,\s*"high"\s*,\s*"xhigh"\s*,\s*"max"\s*\]/;

function productionFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
		const rel = `${dir}/${entry.name}`;
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			productionFiles(rel, out);
		} else if (/\.(ts|tsx)$/.test(entry.name)) {
			out.push(rel);
		}
	}
	return out;
}

const files = ["server", "server/core/runtime", "web/src"].flatMap((dir) => productionFiles(dir));

describe("思考档位词表：单源", () => {
	it("词表与判定", () => {
		expect([...THINKING_LEVELS]).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(isThinkingLevel("high")).toBe(true);
		expect(isThinkingLevel("ultra")).toBe(false);
	});

	it("全量 7 档只写在单源里", () => {
		const offenders = files.filter(
			(rel) => rel !== SINGLE_SOURCE && FULL_SET.test(readFileSync(join(ROOT, rel), "utf8")),
		);
		expect(offenders, "改引 THINKING_LEVELS / THINKING_VALUES").toEqual([]);
	});

	it("旧导出面仍在（subagent-templates 与前端常量都只是再导）", () => {
		expect(readFileSync(join(ROOT, "server/core/runtime/subagent-templates.ts"), "utf8")).toContain(
			"thinking-levels.js",
		);
		const web = readFileSync(join(ROOT, "web/src/thinking-levels.ts"), "utf8");
		expect(web).toContain("THINKING_LEVELS");
		expect(web).not.toMatch(FULL_SET);
	});

	it("前端画布用的是同一份（不是又抄一遍）", () => {
		for (const rel of [
			"web/src/components/canvas/CanvasNodeCard.tsx",
			"web/src/components/canvas/CanvasNodeDrawer.tsx",
		]) {
			expect(readFileSync(join(ROOT, rel), "utf8")).toContain("THINKING_VALUES");
		}
	});
});
