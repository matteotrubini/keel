/**
 * 提示词归属的守卫（决策记录：`docs/architecture-keel-prompt-ownership.md`）。
 *
 * 三条断言把"宿主产文案、引擎只拼接"钉成可执行：
 * 1. 引擎不认识宿主文案常量（否则引擎开始承担产品语义）；
 * 2. `compose()` 只有一个调用点（每轮取一次；拼两次会让模式段落重复，且从输出上很难发现）；
 * 3. keel 侧组装从宿主文案单源取，驱动里不含文案字面量。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(p, "utf8");
const walk = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
	);

describe("prompt ownership", () => {
	it("the engine never references host prompt copy", () => {
		const offenders = walk("keel-engine/src").filter((file) => {
			const source = read(file);
			return source.includes("BUILTIN_SOUL") || source.includes("DEFAULT_PROMPT_TEMPLATE");
		});
		expect(offenders).toEqual([]);
	});

	it("composes the system prompt exactly once per turn", () => {
		const callers = walk("keel-engine/src").filter((file) => /\.compose\(/.test(read(file)));
		expect(callers).toEqual([join("keel-engine/src", "runtime", "turn-loop.ts")]);
	});

	it("keel builds its prompt from the host single source, not from local copy", () => {
		const prompt = read("server/keel-engine/keel-prompt.ts");
		expect(prompt).toContain('from "../prompt-composer.js"');
		expect(prompt).toContain("resolveSectionTexts");
		expect(prompt).toContain("BUILTIN_SOUL");

		// 驱动只取数与判定：不搬文案（`BUILTIN_SOUL` 只在组装模块里出现）。
		const driver = read("server/keel-engine/keel-driver.ts");
		expect(driver).not.toContain("BUILTIN_SOUL");
		expect(driver).not.toContain("DEFAULT_PROMPT_TEMPLATE");
	});
});
