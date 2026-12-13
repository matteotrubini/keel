import { beforeEach, describe, expect, it, vi } from "vitest";

const openTurnSession = vi.fn();

vi.mock("../../server/core/runtime/adapters/sdk/index.js", () => ({
	openTurnSession: (...args: unknown[]) => openTurnSession(...args),
}));

const { SessionRegistry, SessionHeldError, SessionUnavailableError } =
	await import("../../server/core/runtime/app/session-registry.js");
const { Conversation } = await import("../../server/core/runtime/kernel/conversation/index.js");
const { TranscriptClaims } = await import("../../server/core/runtime/app/transcript-claims.js");

function makeConv(overrides: Partial<{ id: string; sessionFile: string }> = {}) {
	return new Conversation({
		id: overrides.id ?? "c1",
		clientId: "client-1",
		cwd: "/work",
		kind: "user",
		createdAt: 1,
		sessionFile: overrides.sessionFile,
	});
}

function fakeOpened(overrides: { sessionFile?: string } = {}) {
	const dispose = vi.fn();
	return { dispose, value: { session: { dispose }, sessionId: "s1", sessionFile: overrides.sessionFile, dispose } };
}

describe("app · SessionRegistry", () => {
	beforeEach(() => {
		openTurnSession.mockReset();
	});

	it("首次 ensure 打开会话，之后复用同一份", async () => {
		const opened = fakeOpened({ sessionFile: "/tmp/s1.jsonl" });
		openTurnSession.mockResolvedValue(opened.value);
		const registry = new SessionRegistry({ agentDir: "/agent" });
		const conv = makeConv();

		const first = await registry.ensure(conv);
		const second = await registry.ensure(conv);

		expect(openTurnSession).toHaveBeenCalledTimes(1);
		expect(openTurnSession).toHaveBeenCalledWith({
			cwd: "/work",
			agentDir: "/agent",
			// 放置只由对话自己的事实算出来（`transcriptPlacementOf`）：普通对话 = 项目会话目录。
			placement: { kind: "dir" },
			sessionFile: undefined,
			tools: undefined,
			customTools: undefined,
		});
		expect(first).toBe(second);
		expect(registry.has("c1")).toBe(true);
		expect(registry.openCount()).toBe(1);
		expect(conv.meta.sessionFile).toBe("/tmp/s1.jsonl");
	});

	it("退役中的对话不开会话（fail-closed 先于开会话）", async () => {
		const registry = new SessionRegistry({ agentDir: "/agent" });
		const conv = makeConv();
		conv.retire();
		await expect(registry.ensure(conv)).rejects.toBeInstanceOf(SessionUnavailableError);
		expect(openTurnSession).not.toHaveBeenCalled();
	});

	it("开会话失败时不留半成品，可重试", async () => {
		const registry = new SessionRegistry({ agentDir: "/agent" });
		const conv = makeConv();
		openTurnSession.mockRejectedValueOnce(new Error("boom"));
		await expect(registry.ensure(conv)).rejects.toThrow("boom");
		expect(registry.has("c1")).toBe(false);

		const opened = fakeOpened();
		openTurnSession.mockResolvedValueOnce(opened.value);
		await expect(registry.ensure(conv)).resolves.toBe(opened.value);
	});

	it("close 释放 SDK 会话并回调，重复 close 不再 dispose", async () => {
		const opened = fakeOpened();
		openTurnSession.mockResolvedValue(opened.value);
		const onClosed = vi.fn();
		const registry = new SessionRegistry({ agentDir: "/agent", onClosed });
		await registry.ensure(makeConv());

		registry.close("c1");
		registry.close("c1");

		expect(opened.dispose).toHaveBeenCalledTimes(1);
		expect(onClosed).toHaveBeenCalledTimes(1);
		expect(registry.has("c1")).toBe(false);
	});

	it("closeAll 只释放一次", async () => {
		const a = fakeOpened();
		const b = fakeOpened();
		openTurnSession.mockResolvedValueOnce(a.value).mockResolvedValueOnce(b.value);
		const registry = new SessionRegistry({ agentDir: "/agent" });
		await registry.ensure(makeConv({ id: "a" }));
		await registry.ensure(makeConv({ id: "b" }));

		registry.closeAll();
		registry.closeAll();

		expect(a.dispose).toHaveBeenCalledTimes(1);
		expect(b.dispose).toHaveBeenCalledTimes(1);
		expect(registry.openCount()).toBe(0);
	});

	it("续开已有转录时把 sessionFile 透传给适配器", async () => {
		openTurnSession.mockResolvedValue(fakeOpened().value);
		const registry = new SessionRegistry({ agentDir: "/agent" });
		await registry.ensure(makeConv({ sessionFile: "/tmp/existing.jsonl" }));
		expect(openTurnSession).toHaveBeenCalledWith({
			cwd: "/work",
			agentDir: "/agent",
			placement: { kind: "dir" },
			sessionFile: "/tmp/existing.jsonl",
			tools: undefined,
			customTools: undefined,
		});
	});

	it("onOpened 收到对话与句柄", async () => {
		const opened = fakeOpened();
		openTurnSession.mockResolvedValue(opened.value);
		const onOpened = vi.fn();
		const registry = new SessionRegistry({ agentDir: "/agent", onOpened });
		const conv = makeConv();
		await registry.ensure(conv);
		expect(onOpened).toHaveBeenCalledWith(conv, opened.value);
	});
});

describe("app · SessionRegistry 转录所有权", () => {
	beforeEach(() => {
		openTurnSession.mockReset();
	});

	it("两个 registry 共享 claims：同一份转录只开一次，另一个 fail-closed", async () => {
		const claims = new TranscriptClaims();
		const opened = fakeOpened({ sessionFile: "/tmp/shared.jsonl" });
		openTurnSession.mockResolvedValue(opened.value);
		const a = new SessionRegistry({ agentDir: "/agent", clientId: "A", claims });
		const b = new SessionRegistry({ agentDir: "/agent", clientId: "B", claims });

		await a.ensure(makeConv({ id: "c-a", sessionFile: "/tmp/shared.jsonl" }));
		await expect(b.ensure(makeConv({ id: "c-b", sessionFile: "/tmp/shared.jsonl" }))).rejects.toBeInstanceOf(
			SessionHeldError,
		);

		expect(openTurnSession).toHaveBeenCalledTimes(1);
		expect(b.has("c-b")).toBe(false);
		expect(claims.ownerOf("/tmp/shared.jsonl")).toEqual({ clientId: "A", conversationId: "c-a" });
	});

	it("关闭会话释放所有权，另一个 registry 才能接手", async () => {
		const claims = new TranscriptClaims();
		const first = fakeOpened({ sessionFile: "/tmp/shared.jsonl" });
		const second = fakeOpened({ sessionFile: "/tmp/shared.jsonl" });
		openTurnSession.mockResolvedValueOnce(first.value).mockResolvedValueOnce(second.value);
		const a = new SessionRegistry({ agentDir: "/agent", clientId: "A", claims });
		const b = new SessionRegistry({ agentDir: "/agent", clientId: "B", claims });

		await a.ensure(makeConv({ id: "c-a", sessionFile: "/tmp/shared.jsonl" }));
		a.close("c-a");
		await b.ensure(makeConv({ id: "c-b", sessionFile: "/tmp/shared.jsonl" }));

		expect(openTurnSession).toHaveBeenCalledTimes(2);
		expect(claims.ownerOf("/tmp/shared.jsonl")).toEqual({ clientId: "B", conversationId: "c-b" });
	});

	it("transferFrom 连所有权一起搬，旧 conversation 不再持有", async () => {
		const claims = new TranscriptClaims();
		const opened = fakeOpened({ sessionFile: "/tmp/shared.jsonl" });
		openTurnSession.mockResolvedValue(opened.value);
		const a = new SessionRegistry({ agentDir: "/agent", clientId: "A", claims });
		const b = new SessionRegistry({ agentDir: "/agent", clientId: "B", claims });
		await a.ensure(makeConv({ id: "c-a", sessionFile: "/tmp/shared.jsonl" }));

		expect(b.transferFrom(a, "c-a", "c-a2")).toBe(opened.value);
		expect(b.has("c-a2")).toBe(true);
		expect(a.has("c-a")).toBe(false);
		expect(claims.ownerOf("/tmp/shared.jsonl")).toEqual({ clientId: "B", conversationId: "c-a2" });
	});

	it("transferFrom 之后来源侧也收口：先搬（onTransferred）、再放（来源 onClosed）", async () => {
		const opened = fakeOpened({ sessionFile: "/tmp/shared.jsonl" });
		openTurnSession.mockResolvedValue(opened.value);
		const order: string[] = [];
		const a = new SessionRegistry({
			agentDir: "/agent",
			clientId: "A",
			onClosed: (id) => order.push(`closed:${id}`),
		});
		const b = new SessionRegistry({
			agentDir: "/agent",
			clientId: "B",
			onTransferred: (_source, from, to) => order.push(`moved:${from}->${to}`),
		});
		await a.ensure(makeConv({ id: "c-a", sessionFile: "/tmp/shared.jsonl" }));

		b.transferFrom(a, "c-a", "c-a2");

		// 顺序不能反：来源收口的前提是目标已经把要搬的搬走了（否则连资源带 UI 一起丢）。
		expect(order).toEqual(["moved:c-a->c-a2", "closed:c-a"]);
	});

	it("空白对话落盘后补登记所有权", async () => {
		const claims = new TranscriptClaims();
		const opened = fakeOpened({ sessionFile: "/tmp/new.jsonl" });
		openTurnSession.mockResolvedValue(opened.value);
		const registry = new SessionRegistry({ agentDir: "/agent", clientId: "A", claims });

		await registry.ensure(makeConv({ id: "c-new" }));

		expect(claims.ownerOf("/tmp/new.jsonl")).toEqual({ clientId: "A", conversationId: "c-new" });
	});

	it("空白对话落盘后 bindBotSession 失败或会话退役时释放刚补登记的所有权", async () => {
		const claims = new TranscriptClaims();
		const first = fakeOpened({ sessionFile: "/tmp/new-fail.jsonl" });
		const second = fakeOpened({ sessionFile: "/tmp/new-fail.jsonl" });
		openTurnSession.mockResolvedValueOnce(first.value).mockResolvedValueOnce(second.value);
		const a = new SessionRegistry({
			agentDir: "/agent",
			clientId: "A",
			claims,
			bindBotSession: async () => {
				throw new Error("bind failed");
			},
		});
		const b = new SessionRegistry({ agentDir: "/agent", clientId: "B", claims });

		await expect(a.ensure(makeConv({ id: "c-fail" }))).rejects.toThrow("bind failed");
		expect(first.dispose).toHaveBeenCalledTimes(1);
		expect(claims.ownerOf("/tmp/new-fail.jsonl")).toBeUndefined();

		await expect(b.ensure(makeConv({ id: "c-ok", sessionFile: "/tmp/new-fail.jsonl" }))).resolves.toBe(second.value);
		expect(claims.ownerOf("/tmp/new-fail.jsonl")).toEqual({ clientId: "B", conversationId: "c-ok" });
	});
});

describe("app · SessionRegistry 工具装载透传", () => {
	beforeEach(() => {
		openTurnSession.mockReset();
	});

	it("tools / customTools 由注入的装载钩子决定，注册表不加默认值", async () => {
		openTurnSession.mockResolvedValue(fakeOpened().value);
		const tool = { name: "ask_user_question" };
		const registry = new SessionRegistry({
			agentDir: "/agent",
			toolsFor: () => ["read", "bash"],
			customToolsFor: () => [tool],
		});
		await registry.ensure(makeConv());
		expect(openTurnSession).toHaveBeenCalledWith(
			expect.objectContaining({ tools: ["read", "bash"], customTools: [tool] }),
		);
	});

	it("钩子没给就不传，交给 SDK 默认", async () => {
		openTurnSession.mockResolvedValue(fakeOpened().value);
		const registry = new SessionRegistry({ agentDir: "/agent" });
		await registry.ensure(makeConv());
		const arg = openTurnSession.mock.calls[0][0] as Record<string, unknown>;
		expect(arg.tools).toBeUndefined();
		expect(arg.customTools).toBeUndefined();
	});

	it("每轮提醒（requestReminder）按对话注入，未给端口就不出现在选项里", async () => {
		openTurnSession.mockResolvedValue(fakeOpened().value);
		const reminder = () => "[Parallel claims]";
		const registry = new SessionRegistry({
			agentDir: "/agent",
			requestReminderFor: (conv) => (conv.id === "c1" ? reminder : undefined),
		});
		await registry.ensure(makeConv({ id: "c1" }));
		await registry.ensure(makeConv({ id: "c2" }));
		expect(openTurnSession.mock.calls[0][0]).toEqual(expect.objectContaining({ requestReminder: reminder }));
		expect(openTurnSession.mock.calls[1][0]).not.toHaveProperty("requestReminder");
	});
});
