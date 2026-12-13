/**
 * 一轮时序的守卫：**sink 先接、最后解绑**，以及轮中注入的"同一拍"约束。
 *
 * 为什么值得守：这两条以前只写在注释里。`sendPrompt` 的顺序错了，症状是"第一轮问卷弹不出来"或
 * "用量少了最后一轮"；`steer` 中间多一个 `await`，症状是"同一段话被投两遍"——都是看起来偶发、
 * 实际必现的时序 bug。
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../keel-engine/src/index.js";
import { runKeelTurn, steerKeelSession } from "../../server/keel-engine/keel-turn.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

const sink = (): AgentEventSink =>
	({
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolEnd: vi.fn(),
		onError: vi.fn(),
		onTurnComplete: vi.fn(),
	}) satisfies AgentEventSink;

function fakeSession(result: unknown) {
	const order: string[] = [];
	const session = {
		meter: {
			subscribe: () => () => order.push("unsub-meter"),
			getSnapshot: () => ({ contextTokens: null, tokens: {}, costUSD: 0 }),
			finishTurn: () => {
				order.push("finish-turn");
				return { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUSD: 0 };
			},
		},
		subscribe: () => () => order.push("unsub-events"),
		currentPhase: "idle" as string,
		submit: async () => {
			order.push("submit");
			return result;
		},
	};
	return { session: session as unknown as AgentSession, order };
}

describe("keel turn timing", () => {
	it("activates the sink before submit and releases it after the meter settles", async () => {
		const events: string[] = [];
		const s = sink();
		const { session, order } = fakeSession({ finalMessage: { stopReason: "stop" }, steps: 1 });

		await runKeelTurn({
			session,
			sink: s,
			model: { provider: "p", id: "m" },
			prompt: "hi",
			setActiveSink: (next) => events.push(next ? "sink-on" : "sink-off"),
		});

		// 接 sink 必须在 submit 之前（首轮就可能弹问卷/审批）。
		expect(events).toEqual(["sink-on", "sink-off"]);
		expect(order).toEqual(["submit", "finish-turn", "unsub-events", "unsub-meter"]);
		expect(s.onTurnComplete).toHaveBeenCalledWith({ model: "p/m", usage: expect.any(Object) });
		expect(s.onError).not.toHaveBeenCalled();
	});

	it("reports stop-reason errors and max-steps to the sink instead of throwing", async () => {
		const s = sink();
		const failed = fakeSession({ finalMessage: { stopReason: "error", errorMessage: "boom" }, steps: 1 });
		await runKeelTurn({
			session: failed.session,
			sink: s,
			model: { provider: "p", id: "m" },
			prompt: "x",
			setActiveSink: () => {},
		});
		expect(s.onError).toHaveBeenCalledWith("boom");

		const maxed = sink();
		const capped = fakeSession({ finalMessage: { stopReason: "stop" }, maxStepsReached: true, steps: 9 });
		await runKeelTurn({
			session: capped.session,
			sink: maxed,
			model: { provider: "p", id: "m" },
			prompt: "x",
			setActiveSink: () => {},
		});
		expect(maxed.onError).toHaveBeenCalledWith("Reached max tool steps limit (9).");
	});

	it("turns a thrown submit into an error event and still releases the sink", async () => {
		const s = sink();
		const released: (AgentEventSink | null)[] = [];
		const session = {
			meter: { subscribe: () => () => {}, getSnapshot: () => ({ contextTokens: null, tokens: {}, costUSD: 0 }) },
			subscribe: () => () => {},
			submit: async () => {
				throw new Error("network down");
			},
		} as unknown as AgentSession;
		await runKeelTurn({
			session,
			sink: s,
			model: { provider: "p", id: "m" },
			prompt: "x",
			setActiveSink: (next) => released.push(next),
		});
		// 异常按**原对象**交给 sink（宿主日志里能看到 stack），不是拍平成字符串。
		expect(s.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "network down" }));
		expect(s.onTurnComplete).not.toHaveBeenCalled();
		expect(released).toEqual([s, null]);
	});

	it("injects only while running, reading the phase in the same tick", async () => {
		const submit = vi.fn(async () => ({ finalMessage: undefined, steps: 0 }));
		const running = { currentPhase: "running", submit } as unknown as AgentSession;
		expect(await steerKeelSession(running, "more")).toBe("injected");
		expect(submit).toHaveBeenCalledWith("more", "steer");

		const idle = { currentPhase: "idle", submit } as unknown as AgentSession;
		expect(await steerKeelSession(idle, "more")).toBe("idle");
		expect(await steerKeelSession(null, "more")).toBe("idle");
		// 未运行时**不**投递：否则会凭空开一轮（宿主随后又回落一次，同一段话被投两遍）。
		expect(submit).toHaveBeenCalledTimes(1);
	});
});
