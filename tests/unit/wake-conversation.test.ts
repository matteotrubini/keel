import { describe, expect, it, vi } from "vitest";
import {
	getConversationInfo,
	getConversationInfoBySessionFile,
	wakeConversation,
} from "../../server/core/runtime/app/engine-coordination.js";
import { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";

/**
 * 唤醒投递只认「受理」回执（`deliverNote` → `TurnRunner.deliver()`）：
 * 它回答「消息进去了吗」，**不**回答「这一轮跑完了吗」。
 *
 * `noteConversation` 故意留成一个“等整轮且会抛”的版本：回归要钉的就是「唤醒路径不再用它」。
 */
function fakeRuntime(conv: any, delivered: any = { ok: true, state: "started" }) {
	return {
		registry: {
			get: (id: string) => (id === conv.id ? conv : undefined),
			bySessionFile: (file: string) => (file === conv.meta?.sessionFile ? conv : undefined),
			list: () => [conv],
		},
		deliverNote: vi.fn(async () => delivered),
		noteConversation: vi.fn(async () => Promise.reject(new Error("turn failed fast"))),
	} as any;
}

describe("定时任务唤醒原对话（#1046）", () => {
	const base = { isQuiesced: () => false, attach: async () => ({}) as any, sockets: new Map() };

	it("有活着的持有者（按对话 id）就投回原对话，不新开会话", async () => {
		const conv = { id: "c-2", meta: { cwd: "/p", sessionFile: undefined } };
		const runtime = fakeRuntime(conv);
		const runtimes = new Map([["client-a", runtime]]);
		const receipt = await wakeConversation({ ...base, runtimes }, "c-2", "hi", {});
		expect(receipt).toMatchObject({ ok: true, conversationId: "c-2" });
		expect(runtime.deliverNote).toHaveBeenCalledWith("c-2", "hi");
	});

	it("这一轮在受理后立刻失败，不算「没投进去」：不再回 ok:false 让上层重跑一遍", async () => {
		// 回归：旧实现 race 一个**等整轮**的 noteConversation 1.5s，这一轮秒失败就会拿到「投递失败」，
		// 上层 `scheduler-delivery` 据此再跑一遍（副作用翻倍，自有对话的任务还会被改绑）。
		const conv = { id: "c-2", meta: { cwd: "/p" } };
		const runtime = fakeRuntime(conv, { ok: true, state: "started" });
		const runtimes = new Map([["client-a", runtime]]);
		const receipt = await wakeConversation({ ...base, runtimes }, "c-2", "hi", {});
		expect(receipt.ok).toBe(true);
		expect(runtime.noteConversation).not.toHaveBeenCalled();
	});

	it("没有持有者也没有转录：如实回 ok:false，让上层转无头", async () => {
		const receipt = await wakeConversation({ ...base, runtimes: new Map() }, "c-9", "hi", {});
		expect(receipt.ok).toBe(false);
	});

	it("投递被投递口拒收（missed）时回 ok:false 与原因", async () => {
		const conv = { id: "c-2", meta: { cwd: "/p" } };
		const runtime = fakeRuntime(conv, { ok: false, state: "missed", error: "note rejected" });
		const runtimes = new Map([["client-a", runtime]]);
		const receipt = await wakeConversation({ ...base, runtimes }, "c-2", "hi", {});
		expect(receipt).toEqual({ ok: false, error: "note rejected" });
	});

	it("getConversationInfo 跨运行时查 cwd", () => {
		const conv = { id: "c-2", meta: { cwd: "/p" } };
		expect(getConversationInfo(new Map([["a", fakeRuntime(conv)]]), "c-2")).toEqual({ cwd: "/p" });
		expect(getConversationInfo(new Map(), "c-2")).toBeUndefined();
	});

	it("按转录寻址不受同名运行时 id 干扰（每个客户端的 c-1 各自一份）", () => {
		// 回归：`getConversationInfo` 按 id 只会命中第一个客户端（可能是**另一个**项目的对话），
		// 定时任务的材料就会搬进别人目录。有转录就必须走转录。
		const mine = { id: "c-1", meta: { cwd: "/mine", sessionFile: "/s/mine.jsonl" } };
		const other = { id: "c-1", meta: { cwd: "/other", sessionFile: "/s/other.jsonl" } };
		const runtimes = new Map([
			["client-a", fakeRuntime(mine)],
			["client-b", fakeRuntime(other)],
		]);
		expect(getConversationInfoBySessionFile(runtimes, "/s/other.jsonl")).toEqual({
			cwd: "/other",
			conversationId: "c-1",
		});
		expect(getConversationInfoBySessionFile(runtimes, "/s/missing.jsonl")).toBeUndefined();
		expect(getConversationInfoBySessionFile(runtimes, "")).toBeUndefined();
	});

	it("只有运行时 id、且多个客户端里都有同名 id：拒绝猜测（防串台），不做任何投递", async () => {
		const runtimeA = fakeRuntime({ id: "c-2", meta: { cwd: "/a" } });
		const runtimeB = fakeRuntime({ id: "c-2", meta: { cwd: "/b" } });
		const runtimes = new Map([
			["client-a", runtimeA],
			["client-b", runtimeB],
		]);
		const receipt = await wakeConversation({ ...base, runtimes }, "c-2", "hi", {});
		expect(receipt.ok).toBe(false);
		expect(receipt.error).toContain("防串台");
		expect(runtimeA.deliverNote).not.toHaveBeenCalled();
		expect(runtimeB.deliverNote).not.toHaveBeenCalled();
	});

	it("转录文件不属于本引擎时拒绝按它恢复（不把别人的会话开起来）", async () => {
		const attach = vi.fn(async () => ({}) as any);
		const receipt = await wakeConversation(
			{ ...base, runtimes: new Map(), attach, ownsSessionFile: () => false },
			"c-2",
			"hi",
			{ sessionFile: "/elsewhere/events.jsonl" },
		);
		expect(receipt.ok).toBe(false);
		expect(receipt.error).toContain("不属于本引擎");
		expect(attach).not.toHaveBeenCalled();
	});
});

describe("回合计时（#1054）", () => {
	it("beginTurn 写 startedAt，endTurn 补 finishedAt", () => {
		const conv = new Conversation({ id: "c1", clientId: "k", cwd: "/p" } as any);
		expect(conv.turnTiming).toBeNull();
		conv.beginTurn(1000);
		expect(conv.turnTiming).toEqual({ startedAt: 1000 });
		conv.endTurn(4000);
		expect(conv.turnTiming).toEqual({ startedAt: 1000, finishedAt: 4000 });
	});
});
