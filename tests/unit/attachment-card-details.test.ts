import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	attachmentCardDetails,
	type AttachmentCardDetails,
} from "../../server/core/runtime/contracts/attachment-cards.js";
import { DEFAULT_CLIENT_SETTINGS } from "../../server/core/runtime/settings-schema.js";
import { buildAttachmentMessages, type AttachmentContext } from "../../server/attachments.js";
import { createDefaultCanvasGraph, saveCanvasGraph } from "../../server/canvas/canvas-store.js";
import { createAttachmentUiMessages } from "../../server/universal/universal-attachments.js";
import type { PromptAttachment, TerminalInfo } from "../../server/protocol.js";

/**
 * 附件卡 `details` 只有一个产出点（`attachmentCardDetails`）。
 *
 * 这里守两件事：
 * 1. 每种附件产出的 `details` 形状就是读者期望的那一份（字段名/含义不变）；
 * 2. **两个引擎的写者对同一条附件给出同一份 `details`** —— pi 内核叶子
 *    `buildAttachmentMessages` 与原生 CLI `createAttachmentUiMessages` 曾经各写一套，
 *    「universal 漏一个 mode」只在线上被发现（#1144 / #1147 / #1150）。
 */

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "piweb-card-details-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	vi.unstubAllEnvs();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("attachmentCardDetails: 每种附件的卡片形状", () => {
	it("文件引用 / 行附件 / 上传 / 目录", () => {
		expect(attachmentCardDetails({ kind: "file", name: "a.txt", path: "a.txt", size: 12 })).toEqual({
			name: "a.txt",
			path: "a.txt",
			size: 12,
			mode: "reference",
		});
		expect(
			attachmentCardDetails({ kind: "file", name: "a.txt", path: "a.txt", size: 12, lines: { start: 2, end: 3 } }),
		).toEqual({
			name: "a.txt",
			path: "a.txt",
			size: 12,
			mode: "lines",
			lines: 2,
			startLine: 2,
			endLine: 3,
		});
		expect(
			attachmentCardDetails({ kind: "upload", name: "b.md", path: "/uploads/c1/b.md", size: 3, attachmentHash: "h" }),
		).toEqual({
			name: "b.md",
			path: "/uploads/c1/b.md",
			size: 3,
			mode: "reference",
			upload: true,
			attachmentHash: "h",
		});
		expect(attachmentCardDetails({ kind: "folder", name: "src", path: "src" })).toEqual({
			name: "src",
			path: "src",
			mode: "reference",
			type: "folder",
			isDir: true,
		});
	});

	it("图片 / 视觉桥", () => {
		expect(attachmentCardDetails({ kind: "image", name: "a.png", size: 4 })).toEqual({
			name: "a.png",
			size: 4,
			mode: "image",
		});
		expect(attachmentCardDetails({ kind: "bridged", name: "a.png", path: "a.png", size: 4 })).toEqual({
			name: "a.png",
			path: "a.png",
			size: 4,
			mode: "bridged",
		});
	});

	it("引用类：网页 / 对话 / 画布 / 终端", () => {
		expect(attachmentCardDetails({ kind: "page", url: "https://a.example/x", title: "A" })).toEqual({
			name: "A",
			path: "https://a.example/x",
			mode: "page",
		});
		expect(attachmentCardDetails({ kind: "conversation", name: "旧对话", conversationId: "c1" })).toEqual({
			name: "旧对话",
			path: "c1",
			mode: "conversation",
			conversationId: "c1",
			sessionPath: undefined,
		});
		expect(attachmentCardDetails({ kind: "conversation", name: "历史", sessionPath: "/s/1.jsonl" })).toEqual({
			name: "历史",
			path: "/s/1.jsonl",
			mode: "conversation",
			conversationId: undefined,
			sessionPath: "/s/1.jsonl",
		});
		expect(attachmentCardDetails({ kind: "canvas", graphId: "g-1", title: "流程" })).toEqual({
			mode: "canvas",
			path: "g-1",
			name: "流程",
			title: "流程",
		});
		// 活着的 PTY 没有文件路径：`path` 必须是空串，卡片只能按 terminalId 寻址。
		expect(attachmentCardDetails({ kind: "terminal", terminalId: "t1", title: "dev" })).toEqual({
			mode: "terminal",
			path: "",
			name: "dev",
			terminalId: "t1",
		});
	});
});

function piCtx(cwd: string, terminals: TerminalInfo[] = []): AttachmentContext {
	return {
		cwd,
		clientId: "test-client",
		emit: () => {},
		settings: DEFAULT_CLIENT_SETTINGS,
		session: { model: { input: ["text"], name: "test", id: "test" } } as never,
		resolveTerminal: (id: string) => terminals.find((t) => t.id === id),
	};
}

const term = (id: string, title: string): TerminalInfo => ({
	id,
	title,
	cwd: "/tmp",
	cols: 80,
	rows: 24,
	running: false,
	exitCode: null,
	ownerKind: "client",
});

describe("两个引擎写同一份 details", () => {
	it("对话引用（按 id / 按 path）", async () => {
		const ctx = piCtx(tempDir());
		for (const att of [
			{ path: "", mode: "conversation" as const, name: "另一段对话", conversationId: "c-9" },
			{ path: "", mode: "conversation" as const, name: "历史会话", sessionPath: "/data/s/1.jsonl" },
		]) {
			const pi = (await buildAttachmentMessages(ctx, [att])) as { message: { details?: unknown } }[];
			const universal = createAttachmentUiMessages([att], 1);
			expect(universal[0].details).toEqual(pi[0].message.details);
			expect(universal[0].details).toMatchObject({ mode: "conversation", path: att.conversationId ?? att.sessionPath });
		}
	});

	it("终端引用", async () => {
		const ctx = piCtx(tempDir(), [term("t1", "dev server")]);
		const att: PromptAttachment = { path: "", mode: "terminal", name: "dev server", terminalId: "t1" };
		const pi = (await buildAttachmentMessages(ctx, [att])) as { message: { details?: unknown } }[];
		const universal = createAttachmentUiMessages([att], 1);
		expect(universal[0].details).toEqual(pi[0].message.details);
		expect(universal[0].details).toEqual(
			attachmentCardDetails({ kind: "terminal", terminalId: "t1", title: "dev server" }),
		);
	});

	it("网页引用", async () => {
		const ctx = piCtx(tempDir());
		const att: PromptAttachment = { path: "https://a.example/page", mode: "page", name: "A 页" };
		const pi = (await buildAttachmentMessages(ctx, [att])) as { message: { details?: unknown } }[];
		const universal = createAttachmentUiMessages([att], 1);
		expect(universal[0].details).toEqual(pi[0].message.details);
	});

	it("画布引用（graph id 不是文件路径）", async () => {
		const dataDir = tempDir();
		vi.stubEnv("KEEL_DATA_DIR", dataDir);
		const graph = createDefaultCanvasGraph("pipeline.png");
		graph.name = "构建流程";
		await saveCanvasGraph(dataDir, graph);
		const ctx = piCtx(tempDir());
		const att: PromptAttachment = { path: graph.id, mode: "canvas", name: graph.name };
		const pi = (await buildAttachmentMessages(ctx, [att])) as { message: { details?: unknown } }[];
		const universal = createAttachmentUiMessages([att], 1);
		expect(universal[0].details).toEqual(pi[0].message.details);
		expect(universal[0].details).toEqual(
			attachmentCardDetails({ kind: "canvas", graphId: graph.id, title: graph.name }),
		);
	});

	it("工作区文件与行附件（字段一致，path 由各引擎自己归一）", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "notes.txt"), "hello world");
		const ctx = piCtx(cwd);
		const pi = (await buildAttachmentMessages(ctx, [
			{ path: "notes.txt", mode: "lines", lines: { start: 1, end: 1 } },
		])) as {
			message: { details?: AttachmentCardDetails };
		}[];
		const universal = createAttachmentUiMessages(
			[{ path: join(cwd, "notes.txt"), mode: "lines", lines: { start: 1, end: 1 } }],
			1,
		);
		const piDetails = pi[0].message.details!;
		const uniDetails = universal[0].details as AttachmentCardDetails;
		expect(uniDetails.mode).toBe(piDetails.mode);
		expect(uniDetails.size).toBe(piDetails.size);
		expect(uniDetails.startLine).toBe(piDetails.startLine);
		expect(uniDetails.endLine).toBe(piDetails.endLine);
		expect(uniDetails.lines).toBe(piDetails.lines);
	});
});
