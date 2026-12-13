import { describe, expect, it } from "vitest";
import { applySessionCompactionEvent, markQueuedCompaction } from "../../server/core/runtime/app/session-compaction.js";
import { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";
import { conversationViewFromSession } from "../../server/core/runtime/adapters/sdk/view.js";

/**
 * #1042：「正在压缩上下文」横幅的数据链 ——
 * SDK 事件 → `conv.compaction` → 快照 `state.compaction`（前端 `MessageList` 已读）。
 *
 * 门有两相：`queued`（已请求、回合收口后才压）与 `running`（真在压）。两者都**关门**，
 * 但只有 `running` 上横幅——否则 `compact_context` 一调用，进度条就从回合尾部一直亮到压缩结束。
 */

function conv(): Conversation {
	return new Conversation({
		id: "c1",
		clientId: "client-1",
		cwd: "/work",
		kind: "user",
		createdAt: 1,
	});
}

describe("压缩门态：SDK 事件 → 对话", () => {
	it("compaction_start 置位（reason 原样、计时从真开压算起）", () => {
		const c = conv();
		expect(applySessionCompactionEvent(c, { type: "compaction_start", reason: "threshold" }, 1000)).toBe(true);
		expect(c.compaction).toEqual({ reason: "threshold", startedAt: 1000, phase: "running" });
		expect(c.compactionView()).toEqual({ reason: "threshold", startedAt: 1000 });
	});

	it("重复的 start 不再出帧（换了时钟也只认第一次的计时），compaction_end 清空", () => {
		const c = conv();
		applySessionCompactionEvent(c, { type: "compaction_start", reason: "manual" }, 1000);
		expect(applySessionCompactionEvent(c, { type: "compaction_start", reason: "manual" }, 1500)).toBe(false);
		expect(c.compaction?.startedAt).toBe(1000);
		expect(applySessionCompactionEvent(c, { type: "compaction_end", aborted: false }, 2000)).toBe(true);
		expect(c.compaction).toBeNull();
		expect(c.compactionView()).toBeNull();
		// 已经空了再来一次 end：不算变化
		expect(applySessionCompactionEvent(c, { type: "compaction_end" }, 3000)).toBe(false);
	});

	it("别的会话事件不碰门态", () => {
		const c = conv();
		expect(applySessionCompactionEvent(c, { type: "agent_start" }, 1)).toBe(false);
		expect(applySessionCompactionEvent(c, undefined, 1)).toBe(false);
		expect(c.compaction).toBeNull();
	});

	it("缺 reason 的 start 按 manual 记（SDK 老版本不发 reason）", () => {
		const c = conv();
		applySessionCompactionEvent(c, { type: "compaction_start" }, 5);
		expect(c.compaction).toEqual({ reason: "manual", startedAt: 5, phase: "running" });
	});

	it("工具请求先关门：queued 关门但不上横幅，start 到了才亮", () => {
		const c = conv();
		expect(markQueuedCompaction(c, "manual", 42)).toBe(true);
		expect(c.compaction).toEqual({ reason: "manual", startedAt: 42, phase: "queued" });
		expect(c.compactionView()).toBeNull();
		applySessionCompactionEvent(c, { type: "compaction_start", reason: "manual" }, 99);
		expect(c.compaction).toEqual({ reason: "manual", startedAt: 99, phase: "running" });
		expect(c.compactionView()).toEqual({ reason: "manual", startedAt: 99 });
	});
});

describe("压缩门态：快照投影", () => {
	it("会话视图带 compaction，组帧据此出横幅", () => {
		const c = conv();
		applySessionCompactionEvent(c, { type: "compaction_start", reason: "overflow" }, 99);
		const view = conversationViewFromSession(c, undefined);
		expect(view.compaction).toEqual({ reason: "overflow", startedAt: 99 });
	});

	it("没在压缩时视图给 null", () => {
		expect(conversationViewFromSession(conv(), undefined).compaction).toBeNull();
	});

	it("queued 期间视图给 null（横幅不从回合尾部亮起）", () => {
		const c = conv();
		markQueuedCompaction(c, "manual", 7);
		expect(conversationViewFromSession(c, undefined).compaction).toBeNull();
	});
});
