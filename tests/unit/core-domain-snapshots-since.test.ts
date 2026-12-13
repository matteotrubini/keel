import { describe, expect, it } from "vitest";
import {
	buildSnapshotProduct,
	SnapshotChannel,
	SnapshotPublisher,
	type SnapshotProduct,
	type SnapshotProductBuilder,
} from "../../server/core/runtime/domains/snapshots/index.js";
import { snapshotFrameContent, snapshotFrameKey } from "../../server/core/runtime/domains/snapshots/content-key.js";
import type { ServerMessage, UiMessage, UiState } from "../../server/core/runtime/protocol.js";
import type { ClockPort, TransportPort } from "../../server/core/runtime/contracts/ports.js";

class FakeClock implements ClockPort {
	at = 1_000;
	now(): number {
		return this.at;
	}
	after(ms: number, fn: () => void): () => void {
		const timer = setTimeout(fn, ms);
		return () => clearTimeout(timer);
	}
	advance(ms: number): void {
		this.at += ms;
	}
}

function message(id: string, text: string): UiMessage {
	return { id, role: "user", content: [{ type: "text", text }] };
}

/**
 * 真闸 + 真产品：`publisher → product → SnapshotChannel → 帧`。
 * 「发不发 / 全量还是增量」只在闸里判，生产者只产内容——`get_state{rev}` 也是闸按**本 sink** 的基线判。
 */
function harness() {
	const clock = new FakeClock();
	const frames: ServerMessage[] = [];
	let messages: UiMessage[] = [];
	let cwd = "/work";
	let version = 1;
	const channel = new SnapshotChannel();
	const deliver = (msg: ServerMessage): void => void frames.push(msg);
	const transport: TransportPort = {
		send: deliver,
		isClosed: () => false,
		publishSnapshot: (product, options) => void channel.push(product, deliver, options),
	};
	const build: SnapshotProductBuilder = {
		product: (frame) => {
			const light = {
				clientId: "c1",
				cwd,
				conversationId: frame.conversationId,
				sessionId: "s1",
				rev: frame.rev,
				version,
				streamingMessage: null,
				isStreaming: false,
				model: null,
				thinkingLevel: "off",
				availableThinkingLevels: [],
				queue: { steering: [], followUp: [] },
				tools: [],
				piConfigured: true,
				piAgentInstalled: true,
				stats: {
					totalMessages: messages.length,
					tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					cost: 0,
					contextUsage: { tokens: null, contextWindow: 0, percent: null },
				},
			} as unknown as SnapshotProduct["light"];
			return buildSnapshotProduct(light, [...messages]);
		},
	};
	const publisher = new SnapshotPublisher({ clock, transport, build });
	return {
		publisher,
		transport,
		clock,
		frames,
		setMessages(next: UiMessage[]): void {
			messages = next;
		},
		setCwd(next: string): void {
			cwd = next;
		},
		bumpVersion(): void {
			version += 1;
		},
	};
}

describe("domains/snapshots · 内容指纹", () => {
	it("同内容同键：rev / version 不算内容", () => {
		const key = (rev: number, version: number): string | undefined =>
			snapshotFrameKey({
				type: "snapshot",
				state: { rev, version, conversationId: "c1", messages: [message("m1", "hi")] } as unknown as UiState,
			});
		expect(key(1, 1)).toBe(key(9, 7));
	});

	it("消息身份变了 → 键变", () => {
		const key = (ids: string[]): string | undefined =>
			snapshotFrameKey({
				type: "snapshot",
				state: { rev: 1, conversationId: "c1", messages: ids.map((id) => message(id, "x")) } as unknown as UiState,
			});
		expect(key(["m1"])).not.toBe(key(["m1", "m2"]));
	});

	it("非 snapshot 帧给不出指纹（调用方退回「按变化出帧」）", () => {
		expect(snapshotFrameKey({ type: "notice", level: "info", text: "x" })).toBeUndefined();
	});

	it("增量帧的身份序列 = 基线 + appended", () => {
		const content = snapshotFrameContent(
			{
				type: "snapshot_delta",
				conversationId: "c1",
				rev: 3,
				baseRev: 2,
				appended: [message("m2", "b")],
				state: { conversationId: "c1", rev: 3, version: 1, streamingMessage: null } as never,
			},
			["m1"],
		);
		expect(content?.ids).toEqual(["m1", "m2"]);
	});
});

describe("domains/snapshots · get_state{rev} 走闸（per-sink 基线）", () => {
	it("since 命中本 sink 基线且内容未变 → 一帧都不发", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		const baselineRev = h.publisher.flush()?.rev ?? 0;
		expect(h.frames).toHaveLength(1);
		h.clock.advance(1_000);
		expect(h.publisher.flush({ since: baselineRev })).not.toBeNull();
		expect(h.frames).toHaveLength(1);
	});

	it("since 对不上（客户端落后 / 丢了状态）→ 补一帧全量", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.clock.advance(1_000);
		h.publisher.flush({ since: 1 });
		expect(h.frames.map((frame) => frame.type)).toEqual(["snapshot", "snapshot"]);
	});

	it("since 命中但内容变了 → 增量，baseRev 取本 sink 上一帧", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		const baselineRev = h.publisher.flush()?.rev ?? 0;
		h.setMessages([message("m1", "new")]);
		h.clock.advance(1_000);
		h.publisher.flush({ since: baselineRev });
		expect(h.frames.map((frame) => frame.type)).toEqual(["snapshot", "snapshot_delta"]);
		expect(h.frames[1]).toMatchObject({ baseRev: baselineRev });
	});

	it("内容没变就不发：主动 flush 也不重发（issue #965）", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.clock.advance(1_000);
		h.publisher.flush();
		expect(h.frames).toHaveLength(1);
		// 只换「版本号」不算内容变化 → 仍然不发。
		h.bumpVersion();
		h.clock.advance(1_000);
		h.publisher.flush();
		expect(h.frames).toHaveLength(1);
	});

	it("工作区变了 → 照发（cwd 属于内容）", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		h.publisher.flush();
		h.setCwd("/other");
		h.clock.advance(1_000);
		h.publisher.flush();
		expect(h.frames).toHaveLength(2);
	});

	it("换对话消耗一个版本号：新对话的第一帧 rev 不是 1，旧 rev 从此对不上", () => {
		const h = harness();
		h.publisher.switchConversation("c1");
		const first = h.publisher.flush();
		h.clock.advance(1_000);
		h.publisher.switchConversation("c2");
		const second = h.publisher.flush();
		expect(second?.rev).toBeGreaterThan(first?.rev ?? 0);
		expect(h.frames.map((frame) => frame.type)).toEqual(["snapshot", "snapshot"]);
		// 客户端拿着 c1 的 rev 来要 c2 的状态：必须补全量，绝不能当成「命中」。
		h.clock.advance(1_000);
		h.publisher.flush({ since: first?.rev });
		expect(h.frames.map((frame) => frame.type)).toEqual(["snapshot", "snapshot", "snapshot"]);
	});
});
