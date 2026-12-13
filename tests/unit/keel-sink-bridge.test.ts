/**
 * sink 桥的守卫：**成对解绑**与四类事件的翻译形状。
 *
 * 这条不变量以前藏在 `sendPrompt` 的 `finally` 里，只能靠端到端用例间接覆盖。
 * 这里用一个假事件源把「一轮收口后不再向旧 sink 推事件」直接钉住。
 */
import { describe, expect, it, vi } from "vitest";
import type { SessionUsageSnapshot, TurnEvent } from "../../keel-engine/src/index.js";
import { bridgeSessionToSink } from "../../server/keel-engine/keel-sink-bridge.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

const snap = (partial: { contextTokens: number | null; contextWindow?: number }): SessionUsageSnapshot => ({
	...partial,
	tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	costUSD: 0,
});

function fakeSource(initial: SessionUsageSnapshot) {
	const meters = new Set<(snap: SessionUsageSnapshot) => void>();
	const listeners = new Set<(ev: TurnEvent) => void>();
	return {
		meter: {
			subscribe(cb: (snap: SessionUsageSnapshot) => void) {
				meters.add(cb);
				return () => {
					meters.delete(cb);
				};
			},
			getSnapshot: () => initial,
		},
		subscribe(cb: (ev: TurnEvent) => void) {
			listeners.add(cb);
			return () => {
				listeners.delete(cb);
			};
		},
		emitUsage(snap: SessionUsageSnapshot) {
			for (const cb of meters) cb(snap);
		},
		emit(ev: TurnEvent) {
			for (const cb of listeners) cb(ev);
		},
		get meterCount() {
			return meters.size;
		},
		get listenerCount() {
			return listeners.size;
		},
	};
}

function fakeSink() {
	return {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolEnd: vi.fn(),
		onUsageUpdate: vi.fn(),
		onError: vi.fn(),
		onTurnComplete: vi.fn(),
	} satisfies AgentEventSink;
}

describe("keel sink bridge", () => {
	it("pushes the current usage once, then only real updates", () => {
		const sink = fakeSink();
		const source = fakeSource(snap({ contextTokens: 1234, contextWindow: 200000 }));
		bridgeSessionToSink(source, sink);
		expect(sink.onUsageUpdate).toHaveBeenCalledTimes(1);
		// 桥只转发这两个字段（sink 的契约是 `{ contextTokens, contextWindow }`，不带成本细节）。
		expect(sink.onUsageUpdate).toHaveBeenLastCalledWith({ contextTokens: 1234, contextWindow: 200000 });

		source.emitUsage(snap({ contextTokens: 2000, contextWindow: 200000 }));
		expect(sink.onUsageUpdate).toHaveBeenCalledTimes(2);

		// 未知用量（null）不该推 0，否则界面会显示"已用 0"。
		source.emitUsage(snap({ contextTokens: null, contextWindow: 200000 }));
		expect(sink.onUsageUpdate).toHaveBeenCalledTimes(2);
	});

	it("skips the initial push when the meter has no reading yet", () => {
		const sink = fakeSink();
		bridgeSessionToSink(fakeSource(snap({ contextTokens: null, contextWindow: 200000 })), sink);
		expect(sink.onUsageUpdate).not.toHaveBeenCalled();
	});

	it("translates the four turn events and ignores the rest", () => {
		const sink = fakeSink();
		const source = fakeSource(snap({ contextTokens: null, contextWindow: 1 }));
		bridgeSessionToSink(source, sink);

		source.emit({ type: "text_delta", delta: "hi" } as unknown as TurnEvent);
		source.emit({ type: "thinking_delta", delta: "hmm" } as unknown as TurnEvent);
		source.emit({ type: "tool_exec_start", callId: "c1", name: "read", args: { path: "a" } } as unknown as TurnEvent);
		source.emit({
			type: "tool_exec_end",
			callId: "c1",
			result: {
				isError: false,
				content: [
					{ type: "text", text: "ok" },
					{ type: "text", text: "" },
				],
			},
		} as unknown as TurnEvent);
		source.emit({
			type: "tool_exec_end",
			callId: "c2",
			result: { isError: true, content: [{ type: "text", text: "boom" }] },
		} as unknown as TurnEvent);
		// 不该被翻译的类型（无对应 sink 回调）只静默跳过。
		source.emit({ type: "turn_start" } as unknown as TurnEvent);

		expect(sink.onTextDelta).toHaveBeenCalledWith("hi");
		expect(sink.onThinkingDelta).toHaveBeenCalledWith("hmm");
		expect(sink.onToolStart).toHaveBeenCalledWith("c1", "read", { path: "a" });
		// 空文本块被丢掉，多块用换行连（与旧实现逐字节一致）。
		expect(sink.onToolEnd).toHaveBeenNthCalledWith(1, "c1", { output: "ok" });
		expect(sink.onToolEnd).toHaveBeenNthCalledWith(2, "c2", { error: "boom" });
	});

	it("detaches both subscriptions so a finished turn cannot reach the old sink", () => {
		const sink = fakeSink();
		const source = fakeSource(snap({ contextTokens: 10, contextWindow: 100 }));
		const detach = bridgeSessionToSink(source, sink);
		expect(source.listenerCount).toBe(1);
		expect(source.meterCount).toBe(1);

		detach();
		expect(source.listenerCount).toBe(0);
		expect(source.meterCount).toBe(0);

		const before = sink.onTextDelta.mock.calls.length;
		source.emit({ type: "text_delta", delta: "late" } as unknown as TurnEvent);
		source.emitUsage(snap({ contextTokens: 99, contextWindow: 100 }));
		expect(sink.onTextDelta.mock.calls.length).toBe(before);
		expect(sink.onUsageUpdate).toHaveBeenCalledTimes(1);
	});
});
