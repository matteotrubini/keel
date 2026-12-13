/**
 * 流式期间「再塞一段文字」的投递策略单源（#1138）。
 *
 * 边界：本函数只回答「这一段文字进当前这一轮怎么进」（inject / enqueue / abort-resend），
 * **不**回答「现在能不能投」——那是内核的门（`server/core/runtime/domains/turns/gate.ts`）
 * 的事：压缩 / 退役已经在上游被挡住，能走到这里的只有「确实在一轮里」的输入。
 *
 * 一个回合正在跑时，用户再发一段话有且只有三种去处：
 * - `inject`：真投进**当前这一轮**（引擎有 steering 通道，且现在投进去不会破坏当轮）；
 * - `enqueue-steer`：排到本回合的插队队列，回合结束/工具结束立刻跑（不掐断当轮）；
 * - `abort-resend`：中断当前生成，重新提一轮。
 *
 * 这四种知识（用户显式排队、斜杠命令、工具在飞、已有积压、引擎是否真注入、注入是否抢占）
 * 原先串在 `UniversalSession.prompt()` 的 if 链里，每加一种引擎/一种门就多一处分叉，
 * 顺序还容易改错。这里收成纯函数：**没有 IO、没有 Conversation**，加引擎只改输入、不改分支。
 *
 * 两条顺序不变式（违反任何一条都会丢内容或乱序）：
 * 1. 抢占式注入**不能在工具在飞时**发生——引擎会中止当前生成周期，正在跑的工具拿不到结果，
 *    转录里就留下一条永远「运行中」的调用；
 * 2. 队列非空时**不能**注入——否则新消息越过已在排队的那条，先被模型看到。
 */
export type LiveDeliveryPlan = "inject" | "enqueue-steer" | "abort-resend";

export interface LiveDeliveryInput {
	/** 斜杠命令有宿主侧生命周期（`/subagent`、`/skill:`、原生 CLI 命令），不进轮中注入。 */
	isSlash: boolean;
	/** 引擎此刻真能注入（驱动声明 + 协商结果，见 `SteerOutcome`）。 */
	canInject: boolean;
	/** 该引擎的注入会中止当前生成周期（ACP `_session/steering` 即如此）。 */
	injectPreempts: boolean;
	/** 本回合已发出、还没有结果的工具调用数。 */
	pendingToolCalls: number;
	/** 本回合插队队列深度。 */
	steerQueueDepth: number;
	/** 本回合排队跟随队列深度。 */
	followUpQueueDepth: number;
	/** 已有一次轮中注入在飞（异步 RPC / 技能扫描期间），禁止并发重入。 */
	steeringInFlight?: boolean;
}

/**
 * 唯一判定：这段文字现在该怎么进去。
 *
 * 注意 `abort-resend` 是**既有**行为（纯流式吐字期直接中断重发），不是新路径：
 * 没有 steering 通道的引擎（codex / dsh / 老适配器）永远走 `enqueue-steer` 或 `abort-resend`，
 * 与引入本函数之前完全一致。
 */
export function planLiveDelivery(input: LiveDeliveryInput): LiveDeliveryPlan {
	const backlogged = input.steerQueueDepth > 0 || input.followUpQueueDepth > 0 || input.steeringInFlight === true;
	const toolsInFlight = input.pendingToolCalls > 0;

	if (input.canInject) {
		if (input.isSlash) return backlogged || toolsInFlight ? "enqueue-steer" : "abort-resend";
		// 不变式 1：抢占式注入不与在飞工具共存。
		if (toolsInFlight && input.injectPreempts) return "enqueue-steer";
		// 不变式 2：不越过已在排队的消息。
		if (backlogged) return "enqueue-steer";
		return "inject";
	}

	// 无注入通道：沿用「工具在飞或有积压就排队（不掐断），否则中断重发」。
	return backlogged || toolsInFlight ? "enqueue-steer" : "abort-resend";
}
