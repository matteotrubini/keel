import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conversationTitle } from "../../server/core/runtime/agent-formatters.js";
import { renameSessionFile, readSessionName } from "../../server/core/runtime/adapters/sdk/session-info.js";
import {
	createConversationDispatchHandlers,
	type ConversationDispatchOptions,
} from "../../server/core/runtime/app/conversation-handlers.js";
import { restoreTranscriptTitle } from "../../server/core/runtime/app/host-frames.js";
import { Conversation, ConversationRegistry } from "../../server/core/runtime/kernel/conversation/index.js";
import type { ServerMessage } from "../../server/protocol.js";

const HEADER = { type: "session", version: 3, id: "s1", timestamp: "2024-01-01T00:00:00Z", cwd: "/work/demo" };
const NOW = 1_750_000_000_000;

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-conversation-rename-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function sessionFile(): Promise<string> {
	const file = join(dir, "session.jsonl");
	await writeFile(
		file,
		`${JSON.stringify(HEADER)}\n${JSON.stringify({
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2024-01-01T00:00:01Z",
			message: { role: "user", content: "原来的问题", timestamp: 1_700_000_001_000 },
		})}\n`,
		"utf8",
	);
	return file;
}

function harness(sessionFile?: string, overrides: Partial<ConversationDispatchOptions> = {}) {
	const registry = new ConversationRegistry<Conversation>();
	const conversation = registry.add(
		new Conversation({
			id: "conv-1",
			clientId: "client-1",
			cwd: "/work/demo",
			kind: "user",
			createdAt: 1,
			title: "旧标题",
			...(sessionFile ? { sessionFile } : {}),
		}),
	);
	registry.activate(conversation.id);
	const sent: ServerMessage[] = [];
	const calls = { conversations: 0, snapshot: 0, refreshed: [] as string[], patched: [] as unknown[] };
	const options: ConversationDispatchOptions = {
		registry,
		transport: { send: (message) => void sent.push(message), isClosed: () => false },
		cwd: () => "/work/demo",
		now: () => NOW,
		requestSnapshot: () => void calls.snapshot++,
		pushConversations: () => void calls.conversations++,
		persistSessionTitle: (file, title) => renameSessionFile({ sessionFile: file, title }),
		refreshSessionsFor: async (cwd) => void calls.refreshed.push(cwd),
		patchSession: (patch) => void calls.patched.push(patch),
		...overrides,
	};
	return { handlers: createConversationDispatchHandlers(options), conversation, sent, calls };
}

function fakeSession(name?: string, messages: unknown[] = []): AgentSession {
	return {
		sessionManager: { getSessionName: () => name },
		agent: { state: { messages } },
	} as unknown as AgentSession;
}

describe("#1044 · 打开中的对话重命名", () => {
	it("标题先写入转录，再更新内存并刷新所属项目的历史列表", async () => {
		const file = await sessionFile();
		const h = harness(file);

		await h.handlers.renameConversation("conv-1", "  新标题\n第二行  ");

		expect(h.conversation.meta.title).toBe("新标题 第二行");
		expect(h.conversation.meta.lastActiveAt).toBe(NOW);
		expect(await readSessionName(file)).toBe("新标题 第二行");
		expect(h.calls).toEqual({ conversations: 1, snapshot: 1, refreshed: ["/work/demo"], patched: [] });
		expect(h.sent).toEqual([]);
	});

	it("写盘失败保留旧标题，不推成功帧，并给出双语错误提示", async () => {
		const file = await sessionFile();
		const persistSessionTitle = vi.fn(async () => {
			throw new Error("disk full");
		});
		const h = harness(file, { persistSessionTitle });

		await expect(h.handlers.renameConversation("conv-1", "新标题")).resolves.toBeUndefined();

		expect(h.conversation.meta.title).toBe("旧标题");
		expect(h.conversation.meta.lastActiveAt).toBe(1);
		expect(h.calls).toEqual({ conversations: 0, snapshot: 0, refreshed: [], patched: [] });
		expect(h.sent).toEqual([
			{
				type: "notice",
				level: "error",
				text: "重命名未保存：disk full",
				textEn: "Could not save the new conversation name: disk full",
			},
		]);
	});

	it("标题落盘成功但历史刷新失败时保留新标题，并明确提示列表未刷新", async () => {
		const file = await sessionFile();
		const h = harness(file, {
			refreshSessionsFor: async () => {
				throw new Error("scan failed");
			},
		});

		await h.handlers.renameConversation("conv-1", "新标题");

		expect(h.conversation.meta.title).toBe("新标题");
		expect(await readSessionName(file)).toBe("新标题");
		expect(h.sent).toEqual([
			{
				type: "notice",
				level: "warning",
				text: "标题已保存，但历史列表刷新失败：scan failed",
				textEn: "The new name was saved, but refreshing the session list failed: scan failed",
			},
		]);
	});

	it("尚未落盘的新对话仍只改内存，不尝试创建转录", async () => {
		const persistSessionTitle = vi.fn();
		const h = harness(undefined, { persistSessionTitle });

		await h.handlers.renameConversation("conv-1", "新标题");

		expect(h.conversation.meta.title).toBe("新标题");
		expect(persistSessionTitle).not.toHaveBeenCalled();
		expect(h.calls.refreshed).toEqual([]);
	});
});

describe("#1044 · 重启后恢复转录标题", () => {
	it("显式会话名优先于首条用户消息", () => {
		const registry = new ConversationRegistry<Conversation>();
		const conversation = registry.add(
			new Conversation({
				id: "conv-1",
				clientId: "client-1",
				cwd: "/work/demo",
				kind: "user",
				createdAt: 1,
				sessionFile: "/sessions/s1.jsonl",
			}),
		);

		expect(
			restoreTranscriptTitle(
				conversation,
				conversationTitle(fakeSession("持久化标题", [{ role: "user", content: "首条问题" }])),
				NOW,
			),
		).toBe(true);
		expect(conversation.meta.title).toBe("持久化标题");
		expect(conversation.meta.lastActiveAt).toBe(NOW);
	});

	it("没有显式会话名时从首条用户消息恢复标题", () => {
		const registry = new ConversationRegistry<Conversation>();
		const conversation = registry.add(
			new Conversation({
				id: "conv-1",
				clientId: "client-1",
				cwd: "/work/demo",
				kind: "user",
				createdAt: 1,
				sessionFile: "/sessions/s1.jsonl",
			}),
		);

		expect(
			restoreTranscriptTitle(
				conversation,
				conversationTitle(fakeSession(undefined, [{ role: "user", content: "首条问题" }])),
				NOW,
			),
		).toBe(true);
		expect(conversation.meta.title).toBe("首条问题");
	});

	it("已有明确标题不被转录覆盖", () => {
		const registry = new ConversationRegistry<Conversation>();
		const conversation = registry.add(
			new Conversation({
				id: "conv-1",
				clientId: "client-1",
				cwd: "/work/demo",
				kind: "user",
				createdAt: 1,
				title: "明确标题",
				sessionFile: "/sessions/s1.jsonl",
			}),
		);

		expect(restoreTranscriptTitle(conversation, conversationTitle(fakeSession("转录标题")), NOW)).toBe(false);
		expect(conversation.meta.title).toBe("明确标题");
		expect(conversation.meta.lastActiveAt).toBe(1);
	});
});

describe("#1118 · 切对话失败必须终止过渡态", () => {
	it("目标不存在：notice 之后补一帧 transition_progress(error)", async () => {
		const h = harness();
		await h.handlers.switchConversation("gone");

		expect(h.sent).toContainEqual({
			type: "notice",
			level: "warning",
			text: "该对话不存在或已关闭",
			textEn: "This conversation does not exist or is already closed",
		});
		expect(h.sent).toContainEqual({
			type: "transition_progress",
			kind: "conversation",
			target: "gone",
			phase: "error",
			progress: 100,
			text: "该对话不存在或已关闭",
			textEn: "This conversation does not exist or is already closed",
		});
	});
});

describe("#1125 · 历史行重命名（renameSession）", () => {
	it("无活对话时落盘并按转录 header 的 cwd 重扫历史列表（含非当前项目）", async () => {
		const otherFile = join(dir, "other.jsonl");
		await writeFile(
			otherFile,
			`${JSON.stringify({ ...HEADER, cwd: "/work/other" })}\n${JSON.stringify({
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2024-01-01T00:00:01Z",
				message: { role: "user", content: "hello", timestamp: 1_700_000_001_000 },
			})}\n`,
			"utf8",
		);
		const h = harness();

		await h.handlers.renameSession(otherFile, "  历史新名\n第二行  ");

		expect(await readSessionName(otherFile)).toBe("历史新名 第二行");
		expect(h.calls).toEqual({
			conversations: 0,
			snapshot: 0,
			refreshed: ["/work/other"],
			patched: [{ cwd: "/work/other", path: otherFile, name: "历史新名 第二行" }],
		});
		expect(h.sent).toEqual([]);
	});

	it("转录头读不到 cwd 时退回当前工作区重扫", async () => {
		const noCwdFile = join(dir, "no-cwd.jsonl");
		await writeFile(
			noCwdFile,
			`${JSON.stringify({ type: "session", version: 3, id: "s2", timestamp: "2024-01-01T00:00:00Z" })}\n`,
			"utf8",
		);
		const h = harness();

		await h.handlers.renameSession(noCwdFile, "退回当前项目");

		expect(await readSessionName(noCwdFile)).toBe("退回当前项目");
		expect(h.calls.refreshed).toEqual(["/work/demo"]);
	});

	it("若内存中已有对话持有该转录（如 rowKind=history），同步改内存并推 conversations", async () => {
		const file = await sessionFile();
		const h = harness(file);

		await h.handlers.renameSession(file, "同步内存标题");

		expect(h.conversation.meta.title).toBe("同步内存标题");
		expect(h.conversation.meta.lastActiveAt).toBe(NOW);
		expect(await readSessionName(file)).toBe("同步内存标题");
		expect(h.calls).toEqual({
			conversations: 1,
			snapshot: 1,
			refreshed: ["/work/demo"],
			patched: [{ cwd: "/work/demo", path: file, name: "同步内存标题" }],
		});
	});

	it("写盘失败时发错误提示，不推帧、不改内存", async () => {
		const file = await sessionFile();
		const persistSessionTitle = vi.fn(async () => {
			throw new Error("read-only fs");
		});
		const h = harness(file, { persistSessionTitle });

		await expect(h.handlers.renameSession(file, "新名")).resolves.toBeUndefined();

		expect(h.conversation.meta.title).toBe("旧标题");
		expect(h.calls).toEqual({ conversations: 0, snapshot: 0, refreshed: [], patched: [] });
		expect(h.sent).toEqual([
			{
				type: "notice",
				level: "error",
				text: "重命名未保存：read-only fs",
				textEn: "Could not save the new conversation name: read-only fs",
			},
		]);
	});
});

describe("#1126 · 关闭对话后立即重扫历史列表（dismissConversation）", () => {
	it("有转录文件的对话移出时：先按 cwd 重扫历史列表，再推 conversations 与 snapshot", async () => {
		const file = await sessionFile();
		const order: string[] = [];
		const h = harness(file, {
			vacateActive: async () => true,
			refreshSessionsFor: async (cwd) => {
				order.push(`refresh:${cwd}`);
			},
			pushConversations: () => {
				order.push("pushConversations");
			},
			requestSnapshot: () => {
				order.push("requestSnapshot");
			},
		});

		await h.handlers.dismissConversation("conv-1");

		expect(order).toEqual(["refresh:/work/demo", "pushConversations", "requestSnapshot"]);
		expect(h.sent).toEqual([]);
	});

	it("重扫失败时静默降级，仍完成移出并推 conversations 与 snapshot", async () => {
		const file = await sessionFile();
		const h = harness(file, {
			vacateActive: async () => true,
			refreshSessionsFor: async () => {
				throw new Error("io error");
			},
		});

		await expect(h.handlers.dismissConversation("conv-1")).resolves.toBeUndefined();

		expect(h.calls.conversations).toBe(1);
		expect(h.calls.snapshot).toBe(1);
		expect(h.sent).toEqual([]);
	});

	it("尚未落盘的空白对话移出时不触发多余重扫", async () => {
		const h = harness(undefined, { vacateActive: async () => true });

		await h.handlers.dismissConversation("conv-1");

		expect(h.calls).toEqual({ conversations: 1, snapshot: 1, refreshed: [], patched: [] });
	});
});
