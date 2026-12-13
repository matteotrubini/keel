/**
 * 子代理 sink 分发：内核子会话的生命周期事件 → 宿主给每个子代理的回调（流式 / 状态）。
 *
 * 为什么独立：驱动里这段是「按 sessionId 查 childSink，再把事件翻成 UI 回调」的纯分发，
 * 却和会话/驱动字段纠缠在一起，出错的表现是「子代理卡片永远转圈」（事件丢了没人发现）。
 * 抽出来后可以用假 sink 直测：onStart 拿到 sink、事件转发、结束出状态并清理。
 *
 * 边界：不创建子会话、不落盘；只做事件搬运。`sink()` 每次现取，因为会话可能重连。
 */
import type { AgentSubagentSink, AgentEventSink } from "../universal/driver-base.js";
import type { SubagentLifecycleCallbacks } from "../../keel-engine/src/index.js";

export interface SubagentSinkBridgeOptions {
	/** 当前会话的宿主 sink（会话接入 / 断开时变）。 */
	readonly sink: () => AgentEventSink | null;
	/** 子代理继承的工作目录。 */
	readonly cwd: () => string;
}

export class SubagentSinkBridge {
	private readonly children = new Map<string, AgentSubagentSink>();
	private readonly options: SubagentSinkBridgeOptions;

	constructor(options: SubagentSinkBridgeOptions) {
		this.options = options;
	}

	get size(): number {
		return this.children.size;
	}

	/** 传给内核子代理插件的回调（全部是搬运，不改语义）。 */
	callbacks(parentSessionId: () => string): SubagentLifecycleCallbacks {
		return {
			onStart: (info) => {
				const childSink = this.options.sink()?.onSubagentSpawned?.({
					sessionId: info.sessionId,
					parentSessionId: info.parentSessionId,
					title: info.title,
					description: info.task,
					cwd: this.options.cwd(),
					state: { state: "running" },
				});
				if (childSink) this.children.set(info.sessionId, childSink);
			},
			onEvent: (sessionId, event) => {
				const childSink = this.children.get(sessionId);
				if (!childSink) return;
				if (event.type === "text_delta") childSink.onTextDelta(event.delta);
				else if (event.type === "thinking_delta") childSink.onThinkingDelta(event.delta);
				else if (event.type === "tool_exec_start") childSink.onToolStart(event.callId, event.name, event.args);
				else if (event.type === "tool_exec_end") {
					const text = event.result.content
						.map((block) => (block.type === "text" ? block.text : ""))
						.filter(Boolean)
						.join("\n");
					childSink.onToolEnd(event.callId, event.result.isError ? { error: text } : { output: text });
				}
			},
			onEnd: (info) => {
				const childSink = this.children.get(info.sessionId);
				if (!childSink) return;
				childSink.onState({
					sessionId: info.sessionId,
					parentSessionId: parentSessionId(),
					state: { state: info.ok ? "completed" : "failed" },
				});
				this.children.delete(info.sessionId);
			},
		};
	}

	clear(): void {
		this.children.clear();
	}
}
