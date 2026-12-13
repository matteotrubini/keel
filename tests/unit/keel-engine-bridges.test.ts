/**
 * 两个从驱动里抽出的搬运模块的单测：
 * - 问卷映射（纯函数）：取消/超时/自由文本/多选的边界；
 * - 子代理 sink 分发（有状态但无 IO）：事件转发、结束时出状态并清理。
 *
 * 这两处在驱动里都只能靠端到端点击验证，出错的表现分别是「问答卡片答了但模型没收到」
 * 与「子代理卡片永远转圈」——都不报错，所以值得单测。
 */
import { describe, expect, it } from "vitest";
import { CANCELLED, fromQuestionResult, toUiQuestions } from "../../server/keel-engine/ask-user-bridge.js";
import { SubagentSinkBridge } from "../../server/keel-engine/subagent-sink-bridge.js";
import type { AgentEventSink, AgentSubagentSink } from "../../server/universal/driver-base.js";

describe("ask-user bridge", () => {
	it("maps kernel questions to the UI shape", () => {
		const ui = toUiQuestions([
			{
				id: "q1",
				question: "Which database?",
				header: "Storage",
				multiSelect: false,
				options: [{ label: "sqlite", description: "file based" }, { label: "postgres" }],
			},
			{ id: "q2", question: "Anything else?" },
		]);
		expect(ui[0]).toEqual({
			id: "q1",
			question: "Which database?",
			header: "Storage",
			multiSelect: false,
			options: [{ label: "sqlite", description: "file based" }, { label: "postgres" }],
		});
		// 没有 options / multiSelect 的题目不凭空补字段（UI 据此渲染自由输入）。
		expect(ui[1]).toEqual({ id: "q2", question: "Anything else?" });
	});

	it("normalizes single / multi / custom answers", () => {
		expect(
			fromQuestionResult([
				{ id: "q1", selected: ["sqlite"] },
				{ id: "q2", selected: ["a", "b"] },
				{ id: "q3", selected: [], custom: "其他方案" },
				{ id: "q4", selected: ["a"], custom: "再加一句" },
			]),
		).toEqual({
			cancelled: false,
			answers: { q1: "sqlite", q2: ["a", "b"], q3: "其他方案", q4: ["a", "再加一句"] },
		});
	});

	it("treats cancel / timeout / empty as 'not answered'", () => {
		expect(fromQuestionResult(null)).toEqual(CANCELLED);
		expect(fromQuestionResult(undefined)).toEqual(CANCELLED);
		expect(fromQuestionResult([])).toEqual(CANCELLED);
		expect(fromQuestionResult({ cancelled: true } as never)).toEqual(CANCELLED);
		expect(fromQuestionResult({ status: "timed_out", timed_out: true } as never)).toEqual(CANCELLED);
	});
});

describe("subagent sink bridge", () => {
	function childSink(log: string[]): AgentSubagentSink {
		return {
			onState: (info) => log.push(`state:${info.state?.state ?? "none"}`),
			onTextDelta: (delta) => log.push(`text:${delta}`),
			onThinkingDelta: (delta) => log.push(`thinking:${delta}`),
			onToolStart: (callId, name) => log.push(`start:${callId}:${name}`),
			onToolEnd: (callId, result) => log.push(`end:${callId}:${"output" in result ? result.output : result.error}`),
		};
	}

	it("routes lifecycle events to the child sink and cleans up on end", () => {
		const log: string[] = [];
		const hostSink = {
			onSubagentSpawned: () => childSink(log),
		} as unknown as AgentEventSink;
		const bridge = new SubagentSinkBridge({ sink: () => hostSink, cwd: () => "/repo" });
		const callbacks = bridge.callbacks(() => "s-parent");

		callbacks.onStart?.({ sessionId: "sub-1", parentSessionId: "s-parent", title: "Helper", task: "check" });
		expect(bridge.size).toBe(1);
		callbacks.onEvent?.("sub-1", { type: "text_delta", sessionId: "sub-1", delta: "hi" } as never);
		callbacks.onEvent?.("sub-1", {
			type: "tool_exec_start",
			sessionId: "sub-1",
			callId: "c1",
			name: "read",
			args: {},
		} as never);
		callbacks.onEvent?.("sub-1", {
			type: "tool_exec_end",
			sessionId: "sub-1",
			callId: "c1",
			result: { content: [{ type: "text", text: "file body" }] },
		} as never);
		callbacks.onEnd?.({ sessionId: "sub-1", ok: true, summary: "done" });

		expect(log).toEqual(["text:hi", "start:c1:read", "end:c1:file body", "state:completed"]);
		expect(bridge.size).toBe(0);

		// 结束之后再来事件：安静忽略，不抛也不串到别的子代理身上。
		callbacks.onEvent?.("sub-1", { type: "text_delta", sessionId: "sub-1", delta: "late" } as never);
		expect(log).toHaveLength(4);
	});

	it("ignores subagents the host never handed a sink for", () => {
		const hostSink = { onSubagentSpawned: () => undefined } as unknown as AgentEventSink;
		const bridge = new SubagentSinkBridge({ sink: () => hostSink, cwd: () => "/repo" });
		const callbacks = bridge.callbacks(() => "s-parent");
		callbacks.onStart?.({ sessionId: "sub-2", parentSessionId: "s-parent", title: "H", task: "t" });
		expect(bridge.size).toBe(0);
		expect(() => callbacks.onEnd?.({ sessionId: "sub-2", ok: false, summary: "x" })).not.toThrow();
	});
});
