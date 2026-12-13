/**
 * 一轮输入拼装的守卫：**顺序**与**形状**（`sendPrompt` 与 `steer` 必须一致）。
 *
 * 为什么值得守：文本 / 图片 / 引用 / 文件四种附件拼进同一条输入，顺序或包装一变，轮中注入与
 * 正常发送就会给出不同的模型输入——症状是"注入的图看不见""引用丢了角色标注"。
 */
import { describe, expect, it } from "vitest";
import { buildUserContent } from "../../server/keel-engine/keel-turn.js";
import type { PromptAttachment } from "../../server/protocol.js";

const image = (data: string, mimeType = "image/png"): PromptAttachment =>
	({ name: "a.png", path: "/tmp/a.png", mimeType, imageData: data }) as PromptAttachment;
const quoted = (role: string, text: string): PromptAttachment =>
	({ name: "q", path: "/tmp/q", quote: { role, text } }) as PromptAttachment;
const file = (name: string, fileData: string): PromptAttachment =>
	({ name, path: `/tmp/${name}`, fileData }) as PromptAttachment;
const reference = (path: string, lines?: { start: number; end: number }): PromptAttachment =>
	({ name: path, path, ...(lines ? { lines } : {}) }) as PromptAttachment;

describe("keel turn content", () => {
	it("returns the bare prompt when there is nothing attached", () => {
		expect(buildUserContent("hi")).toBe("hi");
		expect(buildUserContent("hi", [])).toBe("hi");
	});

	it("keeps text-only turns as strings", () => {
		// 引用与文件都拍进正文：没有图片就不该变成块数组（供应商对字符串更宽容）。
		const out = buildUserContent("hi", [quoted("user", "earlier"), file("a.txt", "content")]);
		expect(typeof out).toBe("string");
		expect(out).toContain("hi");
		expect(out).toContain("[Quoted user message]\nearlier");
		expect(out).toContain("[Attachment: a.txt]\ncontent");
	});

	it("puts the body first, then images, and strips the data URL prefix", () => {
		const out = buildUserContent("look", [image("data:image/png;base64,AAAA")]);
		expect(Array.isArray(out)).toBe(true);
		const blocks = out as { type: string; text?: string; data?: string; mimeType?: string }[];
		expect(blocks[0]).toEqual({ type: "text", text: "look" });
		expect(blocks[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
	});

	it("never sends an empty text block for image-only turns", () => {
		const blocks = buildUserContent("   ", [image("AAAA")]) as { type: string; text?: string }[];
		expect(blocks[0]?.type).toBe("text");
		expect(blocks[0]?.text).toBe("(image attachment)");
	});

	it("annotates file references with their line range", () => {
		const out = buildUserContent("", [reference("src/a.ts", { start: 3, end: 9 })]);
		expect(out).toBe("[Referenced file: src/a.ts (lines 3-9)]");
	});
});
