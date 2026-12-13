/**
 * 单轮编排的**纯决策层**：从 `universal-session.ts` 搬出来的那一段「拼接 / 记账 / 收口」判定。
 *
 * 这里只放**不碰宿主会话状态**的真相（纯函数 + 一个回合的内存形状）：
 * - 上下文重建文案（`buildRebuiltContext`）与交互参数格式化（`argumentsField` 一族）；
 * - 回合对象 `ActiveUniversalTurn` 的字段定义（谁写它仍只有 `UniversalSession`）；
 * - 「哪些工具调用没拿到结果」的收口（`closeOrphanToolCalls`）与「引擎能不能吃插队」的判定
 *   （`canSteerTurn`）——规则住这里，副作用（落转录、注入）仍在会话那边。
 *
 * 判定与落盘分家的原因：这些规则以前埋在 6000 行的类里，改一条要读半个文件；而它们本身
 * 只依赖入参，搬出来之后既可以直接单测，也不会被宿主状态偷偷影响。
 */
import type { BaseAgentDriver } from "./driver-base.js";
import type { QueuedMessageEntry } from "../queue-utils.js";
import type { UiContentBlock, UiMessage, UiToolCallBlock } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import type { PluginTurnTimer } from "../core/runtime/plugin-run-timing.js";
import { formatToolArgumentsText } from "../core/runtime/tool-args-text.js";
import { danglingToolResultText, findDanglingToolCalls } from "../core/runtime/dangling-tools.js";
import { messageTextWithQuotes } from "../text-quote.js";

/** 重建上下文的前缀上限：超过就只留最后一段（宁可丢早期上下文，也不许把首包撑成超时）。 */
export const MAX_REBUILT_CONTEXT_CHARS = 64_000;

/**
 * Formats prior local messages into a bounded context prefix used when an engine session
 * must be rebuilt from scratch (after rollback, edit, retry, or fallback fork).
 */
export function buildRebuiltContext(messages: readonly UiMessage[]): string {
	const lines: string[] = [];
	for (const message of messages) {
		const body = messageTextWithQuotes(message).trim();
		if (!body) continue;
		lines.push(`[${message.role}] ${body}`);
	}
	if (lines.length === 0) return "";
	let joined = lines.join("\n");
	if (joined.length > MAX_REBUILT_CONTEXT_CHARS) {
		joined = `...[earlier context truncated]\n${joined.slice(-MAX_REBUILT_CONTEXT_CHARS)}`;
	}
	return `Previous conversation context:\n${joined}`;
}

/**
 * `argumentsText` 字段本身：没有入参时**不写这个键**（`{}` 会让「无参」与「参数没送到」同形，#1136）。
 * 判定与格式化单源在 `server/core/runtime/tool-args-text.ts`。
 */
export function argumentsField(args: unknown): { argumentsText?: string } {
	const text = formatToolArgumentsText(args);
	return text === undefined ? {} : { argumentsText: text };
}

/** A toolCall block that follows the same "no arguments ⇒ no field" rule. */
export function makeToolCallBlock(id: string, name: string, args: unknown): UiToolCallBlock {
	return { type: "toolCall", id, name, ...argumentsField(args) };
}

/** Update an existing toolCall block's formatted arguments when streamed input refines. */
export function applyToolCallArgs(
	blocks: UiContentBlock[] | undefined,
	callId: string,
	args: Record<string, unknown>,
): boolean {
	const block = blocks?.find((item): item is UiToolCallBlock => item.type === "toolCall" && item.id === callId);
	if (!block) return false;
	const next = argumentsField(args);
	if (next.argumentsText === undefined) delete block.argumentsText;
	else block.argumentsText = next.argumentsText;
	return true;
}

/**
 * One in-flight context compaction reported by an ACP engine. The summary is
 * accumulated from `compaction_summary_chunk` and replaced by the complete
 * `summary` on the terminal frame when the engine sends one.
 */
export interface ActiveCompaction {
	id: string;
	reason: string;
	startedAt: number;
	summary: string;
	tokensBefore?: number;
}

/**
 * 一个在跑的回合（`UniversalSession.activeTurns` 的值）。字段写者仍只有会话本体，
 * 这里只提供形状给 `steer` / 收口 / 插队判定共用。
 */
export interface ActiveUniversalTurn {
	conv: UniversalConversation;
	cwd: string;
	driver: BaseAgentDriver;
	streamingMessage: UiMessage | null;
	streamingThinking: string;
	streamingText: string;
	streamingBlockRaw: string;
	/** All assistant text emitted in this turn, across steering-split stretches. */
	markerText: string;
	/** True while a mid-turn `steerActiveTurn` async attempt is in flight for this turn. */
	steeringInFlight: boolean;
	/**
	 * 本回合落进转录的**第一段** assistant 消息 id。插队会把一个回合切成多段，
	 * 收口孤儿工具调用必须从第一段往后扫——只看最后一段会漏掉前面几段里没拿到结果的调用。
	 */
	stretchStartId?: string;
	pendingToolResults: UiMessage[];
	steeringQueue: QueuedMessageEntry[];
	followUpQueue: QueuedMessageEntry[];
	pendingToolCalls: number;
	runId: string;
	turnTimer: PluginTurnTimer;
	abortController: AbortController;
	checkpointTimer?: ReturnType<typeof setTimeout> | null;
	settleSubagents?: () => void;
	/** The prompt was `/compact …`; an ACP compaction in this turn is user-triggered. */
	manualCompact?: boolean;
	/** In-flight ACP compaction; cleared by its terminal frame or by turn end. */
	compaction?: ActiveCompaction;
}

/**
 * 本层只负责把合成结果当场落进会话，不另写第二套「哪些调用没结果」的规则。
 */
export function closeOrphanToolCalls(conv: UniversalConversation, turnStartId?: string): number {
	// 只扫**本回合**（从本轮 assistant 消息到转录末尾）：历史回合的孤儿不在每次收尾时重扫——
	// 把陈年结果补在转录末尾会破坏「调用后面紧跟结果」的配对语义（重建上下文尤其敏感），
	// 历史数据交给前端判 `interrupted` 兜底（#1113）。
	const start = turnStartId ? conv.messages.findIndex((m) => m.id === turnStartId) : -1;
	if (start < 0) return 0;
	const dangling = findDanglingToolCalls(conv.messages.slice(start));
	if (dangling.length === 0) return 0;
	const text = danglingToolResultText("interrupted");
	for (const call of dangling) {
		conv.messages.push({
			id: `t-${call.toolCallId}`,
			role: "toolResult",
			toolCallId: call.toolCallId,
			content: [{ type: "text", text }],
			isError: true,
			timestamp: Date.now(),
		});
	}
	return dangling.length;
}

/** 引擎能不能吃「轮中注入」：能力缺失按能吃算（与 `steerActiveTurn` 的降级路径一致）。 */
export function canSteerTurn(turn: ActiveUniversalTurn): boolean {
	return turn.driver.getEngineCapabilities?.().steer !== false;
}
