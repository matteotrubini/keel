import type { UiMessage } from "../protocol.js";
import type { SubagentState } from "../subagents.js";
import type { SubagentTemplate } from "../subagent-templates.js";
import type { ContextWindowSource } from "../core/runtime/context-usage-percent.js";

export interface UniversalConversationStats {
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
		/** 窗口数从哪来（CLI 自报 / 设置覆盖 / 未知）：底栏据此标 CLI / 设置 / 未知。 */
		contextWindowSource?: ContextWindowSource;
	};
}

export interface UniversalConversation {
	engine?: string;
	cwd?: string;
	id: string;
	title: string;
	driverSessionId?: string;
	/** True after rollback or fallback fork: next turn rebuilds context from local messages into a fresh engine session. */
	pendingContextRebuild?: boolean;
	createdAt: number;
	turnTiming?: { startedAt: number; finishedAt?: number } | null;
	updatedAt: number;
	messages: UiMessage[];
	pinned?: boolean;
	isEphemeral?: boolean;
	/** 计划模式开关（每对话一份；与 pi 的 chat-modes 同语义，由 `set_plan_mode` 拨）。 */
	planMode?: boolean;
	/** 委派（审查者）模式开关（每对话一份；与 pi 的 chat-modes 同语义，由 `set_delegate_mode` 拨）。 */
	delegateMode?: boolean;
	/** 审查者模式绑定的常驻执行对话 id（派活复用；对话被删则重开一个）。 */
	delegateConvId?: string;
	/** 接续自哪条对话 / 哪个引擎（跨引擎交接的出处，UI 用于显示徽标）。 */
	handoffFrom?: { conversationId: string; engine: string; at: number };
	stats?: UniversalConversationStats;

	isSubagent?: boolean;
	subagentType?: string;
	subagentPrompt?: string;
	subagentParentId?: string;
	subagentState?: SubagentState;
	subagentStreaming?: boolean;
	subagentError?: string;
	subagentCanceled?: boolean;
	/** 派发时的通知开关（默认开；`notifyOnDone:false` 才为 false）。 */
	subagentNotifyOnDone?: boolean;
	/** 完成通知真投进父对话的那一刻；有值 = “真的通知过了”（提交点在投递之后）。 */
	subagentNotifyAt?: number;
	/** 上一次投递失败的原因（失败不写 `subagentNotifyAt`，也不许无声无息）。 */
	subagentNotifyError?: string;
	subagentTemplate?: SubagentTemplate;
	subagentModel?: string;
	subagentHandoffTo?: string[];
	subagentHandoffFrom?: string[];
	/** True for a native (engine-side) subagent session: view only, never prompted by the client. */
	subagentReadOnly?: boolean;
	/** The engine-side session id behind a native child (`subagentReadOnly`); used for `session/cancel`. */
	subagentAcpSessionId?: string;
	/** The native child advertised ACP `capabilities.cancel`; only then may the host stop it. */
	subagentCancelable?: boolean;
	/** The engine could no longer observe a live child (ACP `state: unknown`). */
	subagentUnknown?: boolean;
}

export interface ActiveTurnState {
	userMessageId: string;
	assistantMessageId: string;
	thinkingText: string;
	assistantText: string;
	activeToolCalls: Map<
		string,
		{
			id: string;
			name: string;
			argumentsText: string;
			startTime: number;
		}
	>;
}
