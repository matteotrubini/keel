/**
 * 对话导出的守卫：**中性格式**，人/任何引擎都能读，且不假装是某家的原生格式。
 *
 * 为什么值得测：导出是"带走历史"的出口，错在细节上才致命——工具调用丢了名字、压缩摘要当成
 * 普通助手消息、坏消息让整份导出报错。这里钉住三件事：角色与元信息可读、工具调用文本化、
 * 空对话不产出"半个文件"。
 */
import { describe, expect, it } from "vitest";
import {
	parseConversationMarkdown,
	parseExportedTranscript,
	parseNeutralJsonl,
	renderConversationJsonl,
	renderConversationMarkdown,
} from "../../server/conversation-import/export.js";
import type { UiMessage } from "../../server/protocol.js";

const msg = (role: string, content: UiMessage["content"], extra: Partial<UiMessage> = {}): UiMessage => ({
	id: `${role}-${content.length}`,
	role,
	content,
	...extra,
});

const conversation = {
	title: "修 a.ts",
	engine: "pi",
	cwd: "/repo",
	messages: [
		msg("user", [{ type: "text", text: "把 a.ts 的 bug 修掉" }], { timestamp: 1 }),
		msg("assistant", [
			{ type: "thinking", thinking: "先读文件" },
			{ type: "text", text: "我来改" },
			{ type: "toolCall", id: "c1", name: "edit", argumentsText: '{"path":"a.ts"}' },
		]),
		msg("toolResult", [{ type: "text", text: "ok" }], { toolCallId: "c1", isError: false }),
	],
};

describe("conversation export", () => {
	it("renders readable Markdown with meta, roles and tool calls", () => {
		const md = renderConversationMarkdown(conversation, "zh");
		expect(md.startsWith("# 修 a.ts")).toBe(true);
		expect(md).toContain("引擎: pi");
		expect(md).toContain("工作区: /repo");
		expect(md).toContain("## 用户");
		expect(md).toContain("## 助手");
		expect(md).toContain("## 工具结果");
		expect(md).toContain("> 先读文件"); // thinking 以引用块保留
		expect(md).toContain("```tool");
		expect(md).toContain('edit({"path":"a.ts"})');
		expect(md.endsWith("\n")).toBe(true);
	});

	it("switches role labels with the language", () => {
		const en = renderConversationMarkdown(conversation, "en");
		expect(en).toContain("## User");
		expect(en).toContain("## Assistant");
		expect(en).toContain("Engine: pi");
	});

	it("exports neutral JSONL: one line per message, host-agnostic fields only", () => {
		const lines = renderConversationJsonl(conversation).trim().split("\n");
		expect(lines).toHaveLength(3);
		const first = JSON.parse(lines[0]!);
		expect(first).toMatchObject({ role: "user", text: "把 a.ts 的 bug 修掉", timestamp: 1 });
		const third = JSON.parse(lines[2]!);
		expect(third).toMatchObject({ role: "toolResult", toolCallId: "c1" });
		// 不含引擎私货字段（导出件要能被任何一方读）。
		expect(Object.keys(first).sort()).toEqual(["role", "text", "timestamp"]);
	});

	it("round-trips Markdown: the exported human-readable file imports back", () => {
		const md = renderConversationMarkdown(conversation, "zh");
		const back = parseConversationMarkdown(md, "md");
		expect(back.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(String((back[0]!.content[0] as { text: string }).text)).toBe("把 a.ts 的 bug 修掉");
		// 工具块里的 `## ` 不能被当成新分段。
		expect(String((back[1]!.content[0] as { text: string }).text)).toContain("```tool");
	});

	it("auto-detects the exported format (heading = Markdown, otherwise JSONL)", () => {
		const md = renderConversationMarkdown(conversation, "en");
		expect(parseExportedTranscript(md).map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		const jsonl = renderConversationJsonl(conversation);
		expect(parseExportedTranscript(jsonl).map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(parseExportedTranscript("")).toEqual([]);
	});
	it("round-trips through neutral JSONL: export then import keeps the text", () => {
		const jsonl = renderConversationJsonl(conversation);
		const back = parseNeutralJsonl(jsonl, "rt");
		expect(back.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(back[0]!.content[0]).toEqual({ type: "text", text: "把 a.ts 的 bug 修掉" });
		// 工具调用被文本化后仍在正文里（可读优先，不追求逐字段还原）。
		expect(String((back[1]!.content[0] as { text: string }).text)).toContain('edit({"path":"a.ts"})');
		expect(back[2]).toMatchObject({ toolCallId: "c1" });
		// 幂等：再导出一次不漂移。
		expect(renderConversationJsonl({ ...conversation, messages: back })).toBe(renderConversationJsonl(conversation));
	});

	it("tolerates a truncated tail and unknown roles when importing neutral JSONL", () => {
		const jsonl = renderConversationJsonl(conversation);
		expect(parseNeutralJsonl(`${jsonl}{"role":"assistant","text":"cut"`)).toHaveLength(3);
		expect(parseNeutralJsonl('{"role":"martian","text":"hi"}')).toEqual([]);
	});

	it("never produces a half file for an empty or contentless conversation", () => {
		const empty = renderConversationMarkdown({ title: "空", messages: [] }, "zh");
		expect(empty.startsWith("# 空")).toBe(true);
		expect(empty).toContain("消息数: 0");
		expect(renderConversationJsonl({ title: "空", messages: [] })).toBe("\n");
		// 只有空内容的消息：不产出空标题段。
		const blank = renderConversationMarkdown(
			{ title: "t", messages: [msg("assistant", [{ type: "text", text: "   " }])] },
			"zh",
		);
		expect(blank).not.toContain("## 助手");
	});
});
