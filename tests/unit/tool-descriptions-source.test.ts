/**
 * 工具描述的**单源**守卫（设计稿 §六.2 点名的反例）。
 *
 * 背景：`keel-driver.ts` 曾另抄 11 条描述当"宿主未起时的 fallback"，与引擎注册面已经漂移
 * （`tool_search` / `spawn_subagent` / `codemode` / `ask_user_question` 两处文案不同）——
 * 同一工具在首轮前后描述不一致，而这类漂移只靠人眼是发现不了的。
 *
 * 三条断言：① 表里每个名字都在工具目录里；② 引擎插件不再写字面量；③ 驱动不再持有第二张表。
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ALL_AGENT_TOOL_ENTRIES } from "../../server/core/contracts/tool-catalog.js";
import {
	BUILTIN_TOOL_DESCRIPTIONS,
	BUILTIN_TOOL_SUMMARY,
} from "../../server/core/contracts/tool-descriptions.js";

const read = (p: string) => readFileSync(p, "utf8");

describe("builtin tool descriptions", () => {
	it("only names tools that actually exist (catalog entry or engine registration)", () => {
		const known = new Set(ALL_AGENT_TOOL_ENTRIES.map((entry) => entry.name));
		// 引擎内部工具（如 spawn_subagent）不进宿主目录，但确实注册；两者都算「存在」。
		for (const file of readdirSync("keel-engine/src/plugins")) {
			if (!file.endsWith(".ts")) continue;
			const source = read("keel-engine/src/plugins/" + file);
			for (const m of source.matchAll(/name: "([a-z_]+)"/g)) known.add(m[1]);
		}
		const unknown = Object.keys(BUILTIN_TOOL_DESCRIPTIONS).filter((name) => !known.has(name));
		expect(unknown).toEqual([]);
	});

	it("keeps the summary list derived from the same table", () => {
		// 兜底清单必须是同一份表的投影（顺序与文本都一致），否则又会长出第二张表。
		expect(BUILTIN_TOOL_SUMMARY.map((item) => item.name)).toEqual(Object.keys(BUILTIN_TOOL_DESCRIPTIONS));
		for (const item of BUILTIN_TOOL_SUMMARY) {
			expect(item.description).toBe(BUILTIN_TOOL_DESCRIPTIONS[item.name]);
		}
	});

	it("engine plugins reference the table instead of inlining the text", () => {
		const plugins = ["fs-tools", "shell-tool", "tool-search", "codemode", "subagent", "ask-user"];
		for (const plugin of plugins) {
			const source = read(`keel-engine/src/plugins/${plugin}.ts`);
			expect(source).toContain("BUILTIN_TOOL_DESCRIPTIONS");
			// 任何一条描述原文都不该在插件里再出现一次。
			for (const text of Object.values(BUILTIN_TOOL_DESCRIPTIONS)) {
				expect(source).not.toContain(text);
			}
		}
	});

	it("the keel driver no longer owns a second table", () => {
		const source = read("server/keel-engine/keel-driver.ts");
		expect(source).not.toContain("DEFAULT_TOOL_DESCRIPTIONS");
		expect(source).toContain("BUILTIN_TOOL_SUMMARY");
		for (const text of Object.values(BUILTIN_TOOL_DESCRIPTIONS)) {
			expect(source).not.toContain(text);
		}
	});
});
