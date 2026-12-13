import { randomUUID } from "node:crypto";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../../../server/core/contracts/tool-descriptions.js";
import type { PluginHost } from "../kernel/host.js";
import type { PluginDef } from "../kernel/types.js";
import { AgentSession } from "../runtime/session.js";
import { textResult } from "../runtime/tool-registry.js";
import { Transcript } from "../runtime/transcript.js";
import type { TranscriptStore } from "../runtime/transcript.js";
import type { TurnEvent } from "../runtime/turn-loop.js";
import type { ModelRef } from "../transport/types.js";

/** 子代理在父日志里的边（`custom` 条目：不进消息投影，但可回读）。 */
export interface SubagentLogEdge {
	readonly kind: "spawn" | "end";
	readonly childSessionId: string;
	readonly title: string;
	readonly task?: string;
	readonly readOnly?: boolean;
	readonly ok?: boolean;
	readonly steps?: number;
	readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}

export interface SubagentLifecycleCallbacks {
	onStart?(info: { sessionId: string; parentSessionId: string; title: string; task: string }): void;
	onEvent?(sessionId: string, event: TurnEvent): void;
	onEnd?(info: {
		sessionId: string;
		ok: boolean;
		summary: string;
		/** 子代理自己的计量（独立于父会话）。 */
		steps?: number;
		usage?: { readonly inputTokens: number; readonly outputTokens: number };
	}): void;
}

export interface SubagentPluginOptions {
	readonly getHost: () => PluginHost;
	readonly getModel: () => ModelRef;
	readonly getCwd?: () => string | undefined;
	readonly maxSteps?: number;
	readonly callbacks?: SubagentLifecycleCallbacks;
	/**
	 * 子代理的转录端口：给文件实现即「一等 session」（重启后还能回读），不给就只有内存。
	 * 传 sessionId 进来，落点由宿主决定（引擎不认识目录结构）。
	 */
	readonly transcriptFor?: (info: {
		sessionId: string;
		parentSessionId: string;
		title: string;
	}) => Transcript | Promise<Transcript>;
	/** 父会话的转录（有则把 spawn / end 边写进父日志）。 */
	readonly parentTranscript?: () => TranscriptStore | undefined;
}

/**
 * 原生子代理插件（`spawn_subagent`）：
 * - 在同一微内核上派生独立隔离的子 `AgentSession`（内存转录 + 独立 AbortSignal + 默认禁止递归派生）；
 * - 支持只读调研模式（`readOnly: true`），并通过回调向宿主实时推送子代理流式事件。
 */
/** 子代理自己的计量读数（与父会话互不影响）。 */
function usageOf(child: AgentSession): { inputTokens: number; outputTokens: number } | undefined {
	const snap = child.meter.getSnapshot();
	const inputTokens = snap.tokens.input + snap.tokens.cacheRead + snap.tokens.cacheWrite;
	const outputTokens = snap.tokens.output;
	if (inputTokens === 0 && outputTokens === 0) return undefined;
	return { inputTokens, outputTokens };
}

export function createSubagentPlugin(options: SubagentPluginOptions): PluginDef {
	return {
		id: "plugin-subagent",
		description: "Spawn isolated child AgentSession subagents",
		requires: ["tools", "transport", "promptComposer"],
		apply(ctx) {
			ctx.inject(["tools"], (subCtx) => {
				const tools = subCtx.get("tools");
				/** 在跑的子会话（前台与后台都登记）：取消 / 宿主销毁时统一收尾。 */
				const running = new Map<string, { child: AgentSession; title: string }>();

				subCtx.effect(() => {
					for (const [, entry] of running) entry.child.abort();
					running.clear();
				});

				subCtx.effect(
					tools.register({
						name: "spawn_subagent",
						capabilities: ["spawn"],
						namespace: "core",
						description: BUILTIN_TOOL_DESCRIPTIONS.spawn_subagent,
						parameters: {
							type: "object",
							properties: {
								title: { type: "string" },
								task: { type: "string" },
								readOnly: { type: "boolean" },
								background: { type: "boolean" },
							},
							required: ["task"],
							additionalProperties: false,
						},
						async execute(args, execCtx) {
							const task = String(args.task ?? "").trim();
							if (!task) return textResult("spawn_subagent requires a non-empty task.", true);
							const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "Subagent";
							const readOnly = args.readOnly === true;
							const background = args.background === true;

							const subId = `sub-${randomUUID()}`;
							const cwd = options.getCwd?.();
							const transcript = options.transcriptFor
								? await options.transcriptFor({ sessionId: subId, parentSessionId: execCtx.sessionId, title })
								: Transcript.inMemory({ sessionId: subId, cwd });
							const child = new AgentSession({
								id: subId,
								cwd,
								host: options.getHost(),
								model: options.getModel(),
								transcript,
								policy: {
									disabled: ["spawn_subagent", "ask_user_question"],
									...(readOnly ? { readOnlyOnly: true } : {}),
								},
								...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
							});
							running.set(subId, { child, title });

							options.callbacks?.onStart?.({
								sessionId: subId,
								parentSessionId: execCtx.sessionId,
								title,
								task,
							});
							// 父子边写在父日志里：宿主的侧栏卡片 / 重启后的回读都从这份日志来。
							await options.parentTranscript?.()?.appendCustom("subagent.spawn", {
								childSessionId: subId,
								title,
								task,
								readOnly,
								background,
							});

							const unsub = child.subscribe((ev) => {
								options.callbacks?.onEvent?.(subId, ev);
							});
							// 前台绑定本轮的中止信号；后台子会话跨轮存活，只由取消 / 宿主销毁收尾。
							const onParentAbort = () => child.abort();
							if (!background) execCtx.signal.addEventListener("abort", onParentAbort, { once: true });

							const finish = async (): Promise<{ ok: boolean; text: string; steps: number }> => {
								try {
									const res = await child.submit(task);
									const summary =
										res.finalMessage?.content
											.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
											.map((b) => b.text)
											.join("\n")
											.trim() || "(subagent returned empty output)";
									const ok = !res.aborted && res.finalMessage?.stopReason !== "error";
									const usage = usageOf(child);
									options.callbacks?.onEnd?.({ sessionId: subId, ok, summary, steps: res.steps, usage });
									await options.parentTranscript?.()?.appendCustom("subagent.end", {
										childSessionId: subId,
										title,
										ok,
										steps: res.steps,
										...(usage ? { usage } : {}),
									});
									return { ok, text: summary, steps: res.steps };
								} catch (error) {
									const msg = error instanceof Error ? error.message : String(error);
									options.callbacks?.onEnd?.({ sessionId: subId, ok: false, summary: msg });
									await options.parentTranscript?.()?.appendCustom("subagent.end", {
										childSessionId: subId,
										title,
										ok: false,
									});
									return { ok: false, text: `Subagent failed: ${msg}`, steps: 0 };
								} finally {
									unsub();
									execCtx.signal.removeEventListener("abort", onParentAbort);
									running.delete(subId);
									await child.dispose();
								}
							};

							if (background) {
								void finish();
								return textResult(
									`Delegated to subagent ${subId} ("${title}"). It reports completion separately.`,
									false,
									{
										subagentSessionId: subId,
										background: true,
									},
								);
							}
							const outcome = await finish();
							return textResult(outcome.text, !outcome.ok, { subagentSessionId: subId, steps: outcome.steps });
						},
					}),
				);

				subCtx.effect(
					tools.register({
						name: "cancel_subagent",
						capabilities: ["spawn"],
						namespace: "core",
						description: BUILTIN_TOOL_DESCRIPTIONS.cancel_subagent,
						parameters: {
							type: "object",
							properties: { sessionId: { type: "string" } },
							required: ["sessionId"],
							additionalProperties: false,
						},
						async execute(args) {
							const sessionId = String(args.sessionId ?? "").trim();
							if (!sessionId) return textResult("cancel_subagent requires a sessionId.", true);
							const entry = running.get(sessionId);
							if (!entry) return textResult(`No running subagent "${sessionId}".`, true);
							entry.child.abort();
							return textResult(`Cancelled subagent ${sessionId}.`, false, { subagentSessionId: sessionId });
						},
					}),
				);
			});
		},
	};
}
