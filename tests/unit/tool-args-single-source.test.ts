import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	formatToolArgumentsText,
	hasToolArguments,
	hasToolArgumentsText,
} from "../../server/core/runtime/tool-args-text.js";

/**
 * 「空入参不是内容」的单源守卫（#1136）。
 *
 * 生产者 `formatToolArgumentsText` 与消费者 `hasToolArgumentsText` 必须成对：
 * 只改一边就会重新长出「落盘 `{}`、渲染又当没参数」的分裂。
 */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(`${ROOT}${path}`, "utf8");

describe("生产者：没有入参就不写 argumentsText", () => {
	it("undefined / null / 空对象 / 空数组 → undefined（省略字段）", () => {
		for (const v of [undefined, null, {}, []]) {
			expect(formatToolArgumentsText(v), JSON.stringify(v)).toBeUndefined();
		}
	});

	it("有内容的入参照常序列化", () => {
		expect(formatToolArgumentsText({ op: "pages" })).toBe('{\n  "op": "pages"\n}');
		expect(formatToolArgumentsText({ a: 1 }, { pretty: false })).toBe('{"a":1}');
		expect(formatToolArgumentsText([1, 2])).toBe("[\n  1,\n  2\n]");
	});

	it('标量与 falsy 字段仍是内容（0 / false / "" 是真实参数值）', () => {
		expect(formatToolArgumentsText({ timeout: 0 })).toBe('{\n  "timeout": 0\n}');
		expect(formatToolArgumentsText({ enabled: false })).toBe('{\n  "enabled": false\n}');
		expect(formatToolArgumentsText({ name: "" })).toBe('{\n  "name": ""\n}');
	});

	it("hasToolArguments 与格式化同口径", () => {
		expect(hasToolArguments({})).toBe(false);
		expect(hasToolArguments({ a: undefined })).toBe(false);
		expect(hasToolArguments({ toJSON: () => ({}) })).toBe(false);
		expect(hasToolArguments("text")).toBe(true);
	});
});

describe("消费者：空形态不渲染，半截 JSON 不消失", () => {
	it("空形态（含历史落盘的 {}）→ 不渲染", () => {
		for (const v of [undefined, "", "   ", "{}", "{ }", "{\n}", "[]", "[ ]", "null", " null "]) {
			expect(hasToolArgumentsText(v), String(v)).toBe(false);
		}
	});

	it("半截 JSON 仍渲染（流式补发期间不闪现）", () => {
		for (const v of ["{", '{"path": "src/a.ts"', '{"a":']) {
			expect(hasToolArgumentsText(v), v).toBe(true);
		}
	});
});

describe("生产者与消费者互补：不会出现「写了却不显示」或「没写却显示」", () => {
	it("同一组入参在两个方向上都一致", () => {
		const cases: unknown[] = [
			{},
			{ a: undefined },
			{ toJSON: () => ({}) },
			[],
			undefined,
			null,
			{ a: 1 },
			[1],
			{ n: 0 },
		];
		for (const args of cases) {
			const text = formatToolArgumentsText(args);
			expect(hasToolArgumentsText(text), JSON.stringify(args)).toBe(hasToolArguments(args));
		}
	});

	it("空入参不落 {}：序列化结果里没有 argumentsText 键", () => {
		const { argumentsText } = { argumentsText: formatToolArgumentsText({}) };
		expect(argumentsText).toBeUndefined();
	});
});

describe("单源守卫：`{}` 不再有第二个生产者", () => {
	it('universal-session 不自己 stringify 入参，也不硬编码 "{}"', () => {
		const source = read("server/universal/universal-session.ts");
		expect(source).not.toContain("JSON.stringify(args, null, 2)");
		expect(source).not.toContain('argumentsText: "{}"');
	});

	it("pi 侧 serialize 走同一个生产者", () => {
		const source = read("server/core/runtime/serialize.ts");
		expect(source).toContain("formatToolArgumentsText(b.arguments");
	});

	it("检索索引与工具卡都走同一个消费者", () => {
		expect(read("web/src/search-folded.ts")).toContain("hasToolArgumentsText(");
		expect(read("web/src/features/toolcall/ToolCallBody.tsx")).toContain("hasToolArgumentsText(");
	});
});
