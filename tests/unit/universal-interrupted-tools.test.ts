import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UniversalSession } from "../../server/universal/universal-session.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import type { ServerMessage } from "../../server/protocol.js";
import { danglingToolResultText } from "../../server/core/runtime/dangling-tools.js";

/**
 * issue #1113：外部引擎（universal/ACP）的回合被 stop / 驱动报错 / ACP 超时打断后，
 * 已经发出去的 toolCall 永远拿不到结果 —— 转录里留下孤儿，前端工卡永远停在「运行中」，
 * 与左栏「已完成」自相矛盾。
 *
 * 盯住的是**落盘数据自洽**：中断的回合补一条终态 toolResult 且幂等；正常收尾一个字节都不多加。
 */

let dataDir: string;
let store: UniversalSessionStore;

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "pi-orphan-tools-"));
	store = new UniversalSessionStore(dataDir);
});

afterEach(() => {
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {}
});

function sessionWith(behaviour: (sink: any) => void): { session: UniversalSession; emitted: ServerMessage[] } {
	const emitted: ServerMessage[] = [];
	const driver = {
		id: "mock",
		name: "Mock Driver",
		createSession: async () => "sess-1",
		resumeSession: async () => {},
		getActiveSessionId: () => "sess-1",
		sendPrompt: async (_prompt: string, _attachments: unknown, sink: any) => behaviour(sink),
		abort: async () => {},
		dispose: () => {},
	} as any;
	const session = new UniversalSession({
		clientId: "orphan-client",
		cwd: process.cwd(),
		agentDir: dataDir,
		send: (msg) => emitted.push(msg),
		store,
		driver,
	});
	return { session, emitted };
}

const resultOf = (conv: UniversalConversation, callId: string) =>
	conv.messages.filter((m) => m.role === "toolResult" && m.toolCallId === callId);

const textOf = (conv: UniversalConversation, callId: string) =>
	resultOf(conv, callId)
		.flatMap((m) => m.content)
		.map((b) => (b.type === "text" ? ((b as { text?: string }).text ?? "") : ""))
		.join("\n");

describe("中断回合的孤儿 toolCall（#1113）", () => {
	it("驱动报错收尾：给已发出的调用补一条终态结果（不留给前端「运行中」）", async () => {
		const { session } = sessionWith((sink) => {
			sink.onToolStart("call-1", "run_command", { command: "npm run build" });
			sink.onError("Agy ACP request timed out: session/load");
		});
		await session.prompt("跑个命令");

		const conv = session.heldConversations()[0]!;
		const results = resultOf(conv, "call-1");
		expect(results).toHaveLength(1);
		expect(results[0]!.isError).toBe(true);
		// 文案与 pi 侧修转录文件同一份（dangling-tools.ts），不再另写一套措辞。
		expect(textOf(conv, "call-1")).toBe(danglingToolResultText("interrupted"));
	});

	it("正常收尾的回合不动：工具已有结果时不补第二份", async () => {
		const { session } = sessionWith((sink) => {
			sink.onToolStart("call-2", "run_command", { command: "echo ok" });
			sink.onToolEnd("call-2", { output: "ok" });
			sink.onTurnComplete({});
		});
		await session.prompt("跑个命令");

		const conv = session.heldConversations()[0]!;
		const results = resultOf(conv, "call-2");
		expect(results).toHaveLength(1);
		expect(results[0]!.isError).toBe(false);
		expect(textOf(conv, "call-2")).toBe("ok");
		expect(textOf(conv, "call-2")).not.toContain("没有返回结果");
	});

	it("只补缺的那一条：同回合里已有结果的调用保持原样", async () => {
		const { session } = sessionWith((sink) => {
			sink.onToolStart("call-3", "read", { path: "a.txt" });
			sink.onToolEnd("call-3", { output: "file body" });
			sink.onToolStart("call-4", "run_command", { command: "sleep 100" });
			sink.onError("aborted by user");
		});
		await session.prompt("跑两个");

		const conv = session.heldConversations()[0]!;
		expect(resultOf(conv, "call-3")).toHaveLength(1);
		expect(textOf(conv, "call-3")).toBe("file body");
		expect(resultOf(conv, "call-4")).toHaveLength(1);
		expect(textOf(conv, "call-4")).toContain("没有返回结果");
	});

	it("历史孤儿不在新回合收尾时被补到转录末尾（交给前端兜底，不破坏调用/结果配对）", async () => {
		const { session } = sessionWith((sink) => {
			sink.onToolStart("call-new", "read", { path: "a.txt" });
			sink.onToolEnd("call-new", { output: "ok" });
			sink.onTurnComplete({});
		});
		// 造一条「旧回合遗留」的孤儿调用（前端会把它显示成已中断）。
		const conv = session.heldConversations()[0]!;
		conv.messages.unshift({
			id: "a-legacy",
			role: "assistant",
			content: [{ type: "toolCall", id: "call-legacy", name: "run_command", argumentsText: "{}" }],
			timestamp: Date.now() - 60_000,
		});
		await session.prompt("新的一轮");
		expect(resultOf(conv, "call-legacy")).toHaveLength(0);
		expect(resultOf(conv, "call-new")).toHaveLength(1);
	});

	it("落盘里也是自洽的：重新加载后不会又变回孤儿", async () => {
		const { session } = sessionWith((sink) => {
			sink.onToolStart("call-5", "run_command", { command: "sleep 100" });
			sink.onAbort?.();
			sink.onError("stopped");
		});
		await session.prompt("跑个命令");
		const convId = session.heldConversations()[0]!.id;
		await store.saveConversation(process.cwd(), session.heldConversations()[0]!);

		const reloaded = store.loadConversation(process.cwd(), convId)!;
		expect(reloaded.messages.filter((m) => m.role === "toolResult" && m.toolCallId === "call-5")).toHaveLength(1);
	});
});
