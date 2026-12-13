/**
 * 引擎事件 → 宿主 sink 的单向桥（`keel-driver.sendPrompt` 里唯一"翻译"层）。
 *
 * 为什么单独一块：这是**唯一**把 `TurnEvent` / `UsageSnapshot` 转成 `AgentEventSink` 回调的地方，
 * 两处订阅必须成对解绑（否则同一 sink 会收到上一轮的死事件）。调用方只在 `finally` 里用返回值。
 *
 * 边界：不判定结果、不发 `onTurnComplete`（结束时序归驱动）；本模块不 await、不抛错。
 */
import type { SessionUsageSnapshot, TurnEvent } from "../../keel-engine/src/index.js";
import type { AgentEventSink } from "../universal/driver-base.js";

interface SinkSource {
	readonly meter: {
		subscribe(cb: (snap: SessionUsageSnapshot) => void): () => void;
		getSnapshot(): SessionUsageSnapshot;
	};
	subscribe(cb: (ev: TurnEvent) => void): () => void;
}

function textOf(ev: Extract<TurnEvent, { type: "tool_exec_end" }>): string {
	return ev.result.content
		.map((b) => (b.type === "text" ? b.text : ""))
		.filter(Boolean)
		.join("\n");
}

/**
 * 接线并返回**解绑函数**。`sink` 只收到本会话的增量事件：先推一次当前用量快照（若有），
 * 之后随 `meter` 更新。
 */
export function bridgeSessionToSink(source: SinkSource, sink: AgentEventSink): () => void {
	const unsubMeter = source.meter.subscribe((snap) => {
		if (snap.contextTokens !== null) {
			sink.onUsageUpdate?.({ contextTokens: snap.contextTokens, contextWindow: snap.contextWindow });
		}
	});
	const initial = source.meter.getSnapshot();
	if (initial.contextTokens !== null) {
		sink.onUsageUpdate?.({ contextTokens: initial.contextTokens, contextWindow: initial.contextWindow });
	}

	const unsub = source.subscribe((ev) => {
		switch (ev.type) {
			case "text_delta":
				sink.onTextDelta(ev.delta);
				break;
			case "thinking_delta":
				sink.onThinkingDelta(ev.delta);
				break;
			case "tool_exec_start":
				sink.onToolStart(ev.callId, ev.name, ev.args);
				break;
			case "tool_exec_end": {
				const text = textOf(ev);
				sink.onToolEnd(ev.callId, ev.result.isError ? { error: text } : { output: text });
				break;
			}
			default:
				break;
		}
	});

	return () => {
		unsub();
		unsubMeter();
	};
}
