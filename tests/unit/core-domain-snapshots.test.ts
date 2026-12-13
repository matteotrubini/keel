import { describe, expect, it } from "vitest";
import type { ClockPort, TransportPort } from "../../server/core/runtime/contracts/ports.js";
import type { ServerMessage, UiMessage } from "../../server/protocol.js";
import {
	buildSnapshotProduct,
	buildSnapshotState,
	planSnapshot,
	SnapshotChannel,
	SnapshotPublisher,
	SNAPSHOT_INTERVAL_MS,
	type SnapshotPlan,
	type SnapshotPlanInput,
	type SnapshotProduct,
} from "../../server/core/runtime/domains/snapshots/index.js";
import type { SnapshotDeliveryOptions, SnapshotEnvView } from "../../server/core/runtime/contracts/snapshot-view.js";

const BASE: SnapshotPlanInput = { lastRev: 3, rev: 4, changed: true, sameConversation: true, forceFull: false };

function plan(overrides: Partial<SnapshotPlanInput> = {}): SnapshotPlan {
	return planSnapshot({ ...BASE, ...overrides });
}

class FakeClock implements ClockPort {
	private current = 0;
	private seq = 0;
	private readonly timers = new Map<number, { at: number; fn: () => void }>();
	cancelled = 0;

	now(): number {
		return this.current;
	}

	after(ms: number, fn: () => void): () => void {
		this.seq += 1;
		const id = this.seq;
		this.timers.set(id, { at: this.current + ms, fn });
		return () => {
			if (this.timers.delete(id)) this.cancelled += 1;
		};
	}

	get pendingTimers(): number {
		return this.timers.size;
	}

	advance(ms: number): void {
		this.current += ms;
		for (let guard = 0; guard < 100; guard += 1) {
			const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.current);
			if (due.length === 0) return;
			due.sort((a, b) => a[1].at - b[1].at);
			const [id, timer] = due[0];
			this.timers.delete(id);
			timer.fn();
		}
		throw new Error("fake clock: timer chain did not settle");
	}
}

/** 真闸：publisher → product → `SnapshotChannel` → 帧（全量 / 增量的判定只在闸里）。 */
function harness(frameMs?: number, options: { gate?: boolean } = {}) {
	const clock = new FakeClock();
	const frames: ServerMessage[] = [];
	const content = { messages: [] as UiMessage[], streaming: null as UiMessage | null, version: 1, cwd: "/work" };
	let closed = false;
	const channel = new SnapshotChannel();
	const deliver = (msg: ServerMessage): void => void frames.push(msg);
	const transport: TransportPort = { send: deliver, isClosed: () => closed };
	if (options.gate !== false) {
		transport.publishSnapshot = (product, o?: SnapshotDeliveryOptions) => void channel.push(product, deliver, o);
	}
	const publisher = new SnapshotPublisher({
		clock,
		transport,
		...(frameMs !== undefined ? { frameMs } : {}),
		build: {
			product: (frame) => {
				const light = {
					clientId: "c1",
					cwd: content.cwd,
					conversationId: frame.conversationId,
					sessionId: "s1",
					rev: frame.rev,
					version: content.version,
					streamingMessage: content.streaming,
					isStreaming: content.streaming !== null,
					model: null,
					thinkingLevel: "off",
					availableThinkingLevels: [],
					queue: { steering: [], followUp: [] },
					tools: [],
					piConfigured: true,
					piAgentInstalled: true,
					stats: {
						totalMessages: content.messages.length,
						tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						cost: 0,
						contextUsage: { tokens: null, contextWindow: 0, percent: null },
					},
				} as unknown as SnapshotProduct["light"];
				return buildSnapshotProduct(light, content.messages);
			},
		},
	});
	return {
		clock,
		transport,
		frames,
		publisher,
		content,
		close(): void {
			closed = true;
		},
		setMessages(next: UiMessage[]): void {
			content.messages = next;
		},
		setCwd(next: string): void {
			content.cwd = next;
		},
		bumpVersion(): void {
			content.version += 1;
		},
	};
}

function message(id: string, text = "x"): UiMessage {
	return { id, role: "user", content: [{ type: "text", text }] };
}

describe("domains/snapshots · planSnapshot 决策（只看内容，不看时间）", () => {
	it("有变化且纯追加 → 增量", () => {
		expect(plan()).toEqual({ kind: "delta", rev: 4, reason: "appended" });
	});

	it("强制全量优先于一切（未变化 / 换对话也不行）", () => {
		expect(plan({ forceFull: true, changed: false, sameConversation: false })).toEqual({
			kind: "full",
			rev: 4,
			reason: "forced",
		});
	});

	it("没有基线（rev 为 0）→ 全量，不给增量", () => {
		expect(plan({ lastRev: 0 })).toEqual({ kind: "full", rev: 4, reason: "no-baseline" });
	});

	it("换对话必全量（即便内容变了）", () => {
		expect(plan({ sameConversation: false })).toEqual({ kind: "full", rev: 4, reason: "conversation-changed" });
	});

	it("未变化一律 skip", () => {
		expect(plan({ changed: false })).toEqual({ kind: "skip", rev: 4, reason: "unchanged" });
	});

	it("纯函数：不改入参、同参同果（决策表里没有时钟）", () => {
		const input: SnapshotPlanInput = { ...BASE };
		const snapshot = JSON.stringify(input);
		expect(planSnapshot(input)).toEqual(planSnapshot(input));
		expect(JSON.stringify(input)).toBe(snapshot);
	});

	it("生产者默认合并间隔与老实现同口径", () => {
		expect(SNAPSHOT_INTERVAL_MS).toBe(60);
	});
});

describe("domains/snapshots · SnapshotPublisher 出帧（判定在闸里，每 sink 一份基线）", () => {
	it("第一次 flush 出全量帧，rev 从换对话那一次的版本号起", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		expect(h.publisher.flush()).toEqual({ rev: 2 });
		expect(h.frames).toHaveLength(1);
		expect(h.frames[0]?.type).toBe("snapshot");
		expect((h.frames[0] as { state: { rev: number } }).state.rev).toBe(2);
		expect(h.publisher.rev).toBe(2);
	});

	it("纯追加 → 增量，带本 sink 上一帧的 baseRev", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.setMessages([message("m1")]);
		h.clock.advance(60);
		expect(h.publisher.flush()).toEqual({ rev: 3 });
		expect(h.frames.map((f) => f.type)).toEqual(["snapshot", "snapshot_delta"]);
		expect(h.frames[1]).toMatchObject({ baseRev: 2, rev: 3, appended: [{ id: "m1" }] });
		expect(h.publisher.rev).toBe(3);
	});

	it("未到间隔的显式 flush 也照发（间隔只服务于合并请求）", () => {
		const h = harness(500);
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.setMessages([message("m1")]);
		h.clock.advance(499);
		// 显式 flush 定义就是「现在就要一帧」（老实现 `flushSnapshot()` 立刻出帧）：撞上间隔被丢掉，
		// 调用方就会以为已通知客户端、其实一帧没发（回滚 / 切会话 / 改设置都靠它）。
		h.publisher.flush();
		expect(h.frames).toHaveLength(2);
		// 合并请求（`request()`）照旧受间隔约束：排一次定时出帧，不越闸。
		h.publisher.request();
		h.setMessages([message("m2")]);
		expect(h.frames).toHaveLength(2);
		h.clock.advance(500);
		expect(h.frames).toHaveLength(3);
	});

	it("内容没变 → 一帧不发（rev / version 不算内容）", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.clock.advance(1_000);
		h.publisher.flush();
		h.bumpVersion();
		h.clock.advance(1_000);
		h.publisher.flush();
		expect(h.frames).toHaveLength(1);
		// 跳过也消耗版本号（老实现 `snapRev` 同口径）：下一次真发帧的 rev 有间隙。
		expect(h.publisher.rev).toBe(4);
	});

	it("工作区变了 → 照发（cwd 属于内容）", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.setCwd("/other");
		h.clock.advance(1_000);
		h.publisher.flush();
		expect(h.frames.map((f) => f.type)).toEqual(["snapshot", "snapshot_delta"]);
	});

	it("连续 request 只排一个合并定时器，到点只出一帧", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		expect(h.publisher.request()).toBe(true);
		expect(h.publisher.request()).toBe(false);
		expect(h.clock.pendingTimers).toBe(1);
		expect(h.frames).toHaveLength(0);
		h.clock.advance(SNAPSHOT_INTERVAL_MS);
		expect(h.clock.pendingTimers).toBe(0);
		expect(h.frames).toHaveLength(1);
	});

	it("flush 取消排队的合并帧，只立即发一次", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.request();
		expect(h.clock.pendingTimers).toBe(1);
		h.publisher.flush();
		expect(h.clock.cancelled).toBe(1);
		expect(h.clock.pendingTimers).toBe(0);
		expect(h.frames).toHaveLength(1);
		h.clock.advance(10_000);
		expect(h.frames).toHaveLength(1);
	});

	it("dispose 清空定时器与基线，之后一律不再发帧", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.request();
		h.publisher.dispose();
		expect(h.publisher.isDisposed).toBe(true);
		expect(h.clock.pendingTimers).toBe(0);
		h.clock.advance(10_000);
		expect(h.frames).toHaveLength(0);
		expect(h.publisher.request()).toBe(false);
		expect(h.publisher.flush()).toBeNull();
		expect(h.publisher.forceFull()).toBeNull();
		expect(h.frames).toHaveLength(0);
		expect(h.publisher.rev).toBe(0);
		expect(h.publisher.conversationId).toBe("");
	});

	it("forceFull 忽略「未变化」，直接发全量", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.publisher.flush();
		expect(h.frames).toHaveLength(1);
		h.publisher.forceFull();
		expect(h.frames.map((f) => f.type)).toEqual(["snapshot", "snapshot"]);
	});

	it("换对话后的下一帧必为全量", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.clock.advance(60);
		h.publisher.switchConversation("c2");
		h.publisher.flush();
		expect(h.frames.map((f) => f.type)).toEqual(["snapshot", "snapshot"]);
		expect((h.frames[1] as { state: { conversationId: string } }).state.conversationId).toBe("c2");
	});

	it("通道已关时既不出帧也不推进 rev", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.close();
		expect(h.publisher.flush()).toBeNull();
		expect(h.publisher.forceFull()).toBeNull();
		expect(h.frames).toHaveLength(0);
		expect(h.publisher.rev).toBe(0);
	});

	it("宿主没接闸（未实现 publishSnapshot）→ 退化为整包全量", () => {
		const h = harness(undefined, { gate: false });
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.setMessages([message("m1")]);
		h.clock.advance(60);
		h.publisher.flush();
		expect(h.frames.map((f) => f.type)).toEqual(["snapshot", "snapshot"]);
	});
});

const ENV: SnapshotEnvView = {
	clientId: "c1",
	cwd: "/work",
	settingsVersion: 1,
	piConfigured: true,
	piAgentInstalled: true,
};

describe("快照状态 · 沙盒 / 工作树是全貌字段（协议 UiState 已声明）", () => {
	it("env 给了就出键（值原样）", () => {
		const state = buildSnapshotState(
			1,
			{
				...ENV,
				sandbox: { name: "box", path: "/work/.sandbox/box", sourcePath: null, ephemeral: true } as never,
				worktree: { currentPath: "/work", mainPath: "/work", worktrees: [] } as never,
			},
			null,
		);
		expect(state.sandbox).toMatchObject({ name: "box" });
		expect(state.worktree).toMatchObject({ currentPath: "/work" });
	});

	it("env 不给就不出键（旧帧形状逐字不变）", () => {
		const state = buildSnapshotState(1, ENV, null);
		expect("sandbox" in state).toBe(false);
		expect("worktree" in state).toBe(false);
	});

	it("显式 null 会出键（客户端据此清掉沙盒/工作树横幅）", () => {
		const state = buildSnapshotState(1, { ...ENV, sandbox: null, worktree: null }, null);
		expect(state.sandbox).toBeNull();
		expect(state.worktree).toBeNull();
	});

	it("压缩门态非空就出 compaction 键（#1042 的横幅）", () => {
		const compaction = { reason: "threshold", startedAt: 12345 };
		const state = buildSnapshotState(1, ENV, {
			conversationId: "c1",
			sessionId: "s1",
			messages: [],
			streamingMessage: null,
			isStreaming: false,
			model: null,
			thinkingLevel: "off",
			availableThinkingLevels: [],
			tools: [],
			steering: [],
			followUp: [],
			compaction,
		} as never);
		expect(state.compaction).toEqual(compaction);
	});

	it("没在压缩就不出 compaction 键（旧帧形状不变）", () => {
		const state = buildSnapshotState(1, ENV, null);
		expect("compaction" in state).toBe(false);
	});
});

describe("快照状态 · 建议操作按钮必须进快照（`[[action:suggest:…]]`）", () => {
	const CONV = {
		conversationId: "c1",
		sessionId: "s1",
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		tools: [],
		steering: [],
		followUp: [],
	};

	it("有建议时出键（值原样）", () => {
		const actionSuggestions = [
			{ id: "act-1", label: "继续", prompt: "继续" },
			{ id: "act-2", label: "换个思路", prompt: "重新来一遍" },
		];
		const state = buildSnapshotState(1, ENV, { ...CONV, actionSuggestions } as never);
		expect(state.actionSuggestions).toEqual(actionSuggestions);
	});

	it("没有建议时不出键（旧帧形状不变）", () => {
		const state = buildSnapshotState(1, ENV, { ...CONV } as never);
		expect("actionSuggestions" in state).toBe(false);
	});
});

describe("快照状态 · 计划看板必须进快照（不能只靠 plan_updated 帧）", () => {
	const CONV = {
		conversationId: "c1",
		sessionId: "s1",
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		tools: [],
		steering: [],
		followUp: [],
	} as const;

	it("有计划就出键（值原样）", () => {
		const plan = {
			steps: [{ id: "a", title: "A", status: "in_progress" as const }],
			activeStepId: "a",
			updatedAt: 123,
		};
		const state = buildSnapshotState(1, ENV, { ...CONV, plan } as never);
		expect(state.plan).toEqual(plan);
	});

	it("没计划也出 null 键（客户端据此清掉上一条对话的看板）", () => {
		const state = buildSnapshotState(1, ENV, CONV as never);
		expect("plan" in state).toBe(true);
		expect(state.plan).toBeNull();
	});
});
