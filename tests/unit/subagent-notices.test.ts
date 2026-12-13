import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createSubagentNotices,
	renderSubagentNotice,
	shouldAutoNotify,
	SUBAGENT_NOTICE_HEADER,
	type SubagentNoticeItem,
	type SubagentNotices,
} from "../../server/core/runtime/subagent-notices.js";

/**
 * 守卫三件事：提交点在后、限速只随投递前进（顺延必然收敛）、一个 run 至多一条通知。
 * 时钟必须与定时器**锁步**（`now` 直接用被 fake 的 `Date.now`）：以前的假时钟先把墙钟推到
 * 终点再 fire 定时器，中间的重试看到的是未来时间，于是「顺延永远出不了窗口」(#1120) 测不出来。
 */

function item(id: string, over: Partial<SubagentNoticeItem> = {}): SubagentNoticeItem {
	return { id, type: "general", title: `任务 ${id}`, state: "done", output: `完成 ${id}`, ...over };
}

interface Harness {
	notices: SubagentNotices;
	delivered: { parentId: string; at: number; text: string }[];
	notified: string[];
	failed: { runId: string; reason: string }[];
	warns: string[];
	setDeliver(value: (parentId: string, text: string) => Promise<void>): void;
	setDisposed(value: boolean): void;
	advance(ms: number): Promise<void>;
}

function harness(
	options: {
		batchDelayMs?: number;
		burstWindowMs?: number;
		burstMax?: number;
		/** 覆盖默认告警口（用来验证「错误路径二次抛错」不留下 unhandled rejection）。 */
		warn?: (text: string, textEn: string) => void;
	} = {},
): Harness {
	let deliver: (parentId: string, text: string) => Promise<void> = async () => {};
	let disposed = false;
	const delivered: { parentId: string; at: number; text: string }[] = [];
	const notified: string[] = [];
	const failed: { runId: string; reason: string }[] = [];
	const warns: string[] = [];
	/** 持久半边的假实现：提交点写进去，`isNoticeSettled` 读它。 */
	const settled = new Set<string>();
	const notices = createSubagentNotices({
		now: () => Date.now(),
		deliver: (parentId, text) => {
			delivered.push({ parentId, at: Date.now(), text });
			return deliver(parentId, text);
		},
		markNotified: (runId) => {
			notified.push(runId);
			settled.add(runId);
		},
		markNotifyFailed: (runId, reason) => {
			failed.push({ runId, reason });
			settled.add(runId);
		},
		isNoticeSettled: (runId) => settled.has(runId),
		warn: (text) => void warns.push(text),
		...options,
	});
	return {
		notices,
		delivered,
		notified,
		failed,
		warns,
		setDeliver: (value) => {
			deliver = value;
		},
		setDisposed: (value) => {
			disposed = value;
		},
		advance: async (ms) => {
			await vi.advanceTimersByTimeAsync(ms);
		},
	};
}

const announce = (h: Harness, id: string, parentId = "parent") =>
	h.notices.announce({ parentId, isDisposed: () => false, item: item(id) });

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("子代理完成通知：开关判据（所有引擎同一份）", () => {
	it("默认通知：未传 / true 都算开", () => {
		expect(shouldAutoNotify(undefined)).toBe(true);
		expect(shouldAutoNotify(true)).toBe(true);
	});

	it("只有显式 false 与 manual 关掉", () => {
		expect(shouldAutoNotify(false)).toBe(false);
		expect(shouldAutoNotify("manual")).toBe(false);
	});
});

describe("子代理完成通知：正文", () => {
	it("带稳定标题、子代理身份与产出摘要", () => {
		const text = renderSubagentNotice([item("sa-1", { output: "第一行\n第二行" })]);
		expect(text).toContain(SUBAGENT_NOTICE_HEADER);
		expect(text).toContain("**sa-1**");
		expect(text).toContain("✅ 正常完成");
		expect(text).toContain("  > 第一行\n  > 第二行");
	});

	it("失败态带原因；摘要截到 500 字", () => {
		const text = renderSubagentNotice([item("sa-2", { state: "failed", error: "boom", output: "x".repeat(800) })]);
		expect(text).toContain("❌ 执行失败（boom）");
		expect(text.replace(/\s/g, "")).not.toContain("x".repeat(501));
	});
});

describe("子代理完成通知：投递与提交点", () => {
	it("合并窗口内多条只发一次，并且成功后才记 notifiedAt", async () => {
		const h = harness();
		announce(h, "sa-1");
		announce(h, "sa-2");
		await h.advance(400);
		expect(h.delivered).toHaveLength(1);
		expect(h.delivered[0]?.text).toContain("**sa-1**");
		expect(h.delivered[0]?.text).toContain("**sa-2**");
		expect(h.notified).toEqual(["sa-1", "sa-2"]);
		expect(h.failed).toEqual([]);
		expect(h.notices.pending()).toBe(0);
	});

	it("同一 run 重复登记只算一条（合并窗口内 / 投递之后都不再发）", async () => {
		const h = harness();
		announce(h, "sa-dup");
		announce(h, "sa-dup");
		await h.advance(400);
		expect(h.delivered).toHaveLength(1);
		expect(h.delivered[0]?.text.match(/\*\*sa-dup\*\*/g)).toHaveLength(1);
		expect(h.notified).toEqual(["sa-dup"]);

		announce(h, "sa-dup");
		await h.advance(400);
		expect(h.delivered).toHaveLength(1);
	});

	it("投递失败：不记 notifiedAt，记失败原因，并且给用户一条 warning", async () => {
		const h = harness();
		h.setDeliver(async () => {
			throw new Error("conversation parent cannot accept a note in phase retired");
		});
		announce(h, "sa-3");
		await h.advance(400);
		expect(h.notified).toEqual([]);
		expect(h.failed).toEqual([{ runId: "sa-3", reason: "conversation parent cannot accept a note in phase retired" }]);
		expect(h.warns).toHaveLength(1);
		expect(h.warns[0]).toContain("未能投递（1 个）");
		expect(h.warns[0]).toContain("phase retired");
		expect(h.notices.pending()).toBe(0);
	});

	it("告警自己抛错（传输层没了）：收尾照样结清，不把提示变成 unhandled rejection", async () => {
		const h = harness({
			warn: () => {
				throw new Error("transport is gone");
			},
		});
		h.setDeliver(async () => {
			throw new Error("boom");
		});
		announce(h, "sa-5");
		await h.advance(400);
		// 失败留痕在 warn 之前，义务在 finally 里结清：不会留下「永远欠着」的 outbox。
		expect(h.failed).toEqual([{ runId: "sa-5", reason: "boom" }]);
		expect(h.notices.pending()).toBe(0);
	});

	it("父对话已释放（disposed）时不投递，也不写账本", async () => {
		const h = harness();
		h.notices.announce({ parentId: "parent", isDisposed: () => true, item: item("sa-4") });
		await h.advance(400);
		expect(h.delivered).toEqual([]);
		expect(h.notified).toEqual([]);
		expect(h.notices.pending()).toBe(0);
	});
});

describe("子代理完成通知：限速顺延有界（#1043 / #1120）", () => {
	it("窗口内第 3 批不丢弃，窗口一过就投（不刷新窗口，也不无限顺延）", async () => {
		const h = harness({ batchDelayMs: 10, burstWindowMs: 60_000, burstMax: 2 });
		announce(h, "sa-1");
		await h.advance(10);
		announce(h, "sa-2");
		await h.advance(10);
		announce(h, "sa-3");
		await h.advance(10);
		expect(h.delivered).toHaveLength(2);
		expect(h.notices.pending()).toBe(1);

		// 锚点是第 2 批的投递时刻（20ms）：窗口末 = 60020ms。卡点过不去就是 #1120。
		await h.advance(60_000);
		const third = h.delivered[2];
		expect(third?.text).toContain("**sa-3**");
		expect(third?.at).toBeGreaterThanOrEqual(60_020);
		expect(third?.at).toBeLessThan(60_020 + 1_000);
		expect(h.notified).toEqual(["sa-1", "sa-2", "sa-3"]);
		expect(h.notices.pending()).toBe(0);
	});

	it("顺延期间又有新的完成：合并进同一批，截止时间不被推后", async () => {
		const h = harness({ batchDelayMs: 10, burstWindowMs: 60_000, burstMax: 2 });
		announce(h, "sa-1");
		await h.advance(10);
		announce(h, "sa-2");
		await h.advance(10);
		announce(h, "sa-3");
		await h.advance(10); // sa-3 进入顺延（截止 60020）
		announce(h, "sa-4");
		await h.advance(10);
		expect(h.delivered).toHaveLength(2);

		await h.advance(60_000);
		expect(h.delivered).toHaveLength(3);
		expect(h.delivered[2]?.text).toContain("**sa-3**");
		expect(h.delivered[2]?.text).toContain("**sa-4**");
		expect(h.delivered[2]?.at).toBeLessThan(60_020 + 1_000);
		expect(h.notified).toEqual(["sa-1", "sa-2", "sa-3", "sa-4"]);
	});

	it("持续入队也不会饿死：每条要么投出，要么带失败原因", async () => {
		const h = harness({ batchDelayMs: 10, burstWindowMs: 1_000, burstMax: 2 });
		const ids = Array.from({ length: 8 }, (_, i) => `sa-${i + 1}`);
		for (const id of ids) {
			announce(h, id);
			await h.advance(120);
		}
		await h.advance(5_000);
		expect(h.notices.pending()).toBe(0);
		expect(h.failed).toEqual([]);
		const seen = h.delivered.map((d) => d.text).join("\n");
		for (const id of ids) expect(seen).toContain(`**${id}**`);
	});
});
