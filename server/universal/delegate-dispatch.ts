/**
 * 审查者模式的派活路由：主对话只审阅，用户请求转给唯一的常驻执行对话。
 *
 * 为什么独立成模块：这段是「谁的请求进哪个对话」的路由决定，跨对话、跨回合，出错的表现是
 * 请求悄悄丢了或者被执行两次——都很难从 UI 上看出来。宿主回调收窄成接口后可以直接测分支。
 *
 * 边界：不创建引擎会话、不发模型请求。「执行对话忙不忙」交给已有的投递门（注入 / 插队 / 排队），
 * 这里只决定「要不要派、派给哪个对话」。
 */
import type { UniversalConversation } from "./universal-types.js";

export interface DelegateDispatchHost {
	/** 该对话是否正在跑回合（决定是续派还是新开——两种都走同一个 sendTo）。 */
	readonly getConversation: (id: string) => UniversalConversation | undefined;
	/** 新建常驻执行对话（落盘、进历史、可续聊），返回它。 */
	readonly createExecutor: (parent: UniversalConversation, title: string) => UniversalConversation;
	/** 记住/清除「这个审查者对应的执行对话」。 */
	readonly setDelegateConvId: (parentId: string, execId: string | null) => void;
	/** 把请求交给执行对话（内部复用同一条投递门）。 */
	readonly sendTo: (conv: UniversalConversation, text: string) => void;
	readonly notice: (level: "info" | "error", text: string, textEn: string) => void;
	readonly lang: () => string;
	readonly flush: () => void;
}

const truncate = (text: string, max = 120): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * 返回 `true` 表示请求已被派走（调用方**不要**再跑自己的回合）。
 *
 * 计划模式优先：两个模式同时开着时不派活，主对话自己出计划（与 pi 侧 `delegate-dispatch.ts` 同序）。
 */
export function dispatchToDelegate(
	host: DelegateDispatchHost,
	reviewer: UniversalConversation,
	text: string,
	attachments?: unknown,
): boolean {
	if (reviewer.delegateMode !== true) return false;
	if (reviewer.planMode === true) return false;
	const trimmed = text.trim();
	if (!trimmed) return false;
	// 执行对话自己也要是「能收回合的普通对话」：被删掉或正在退役就重开一个。
	const existing = reviewer.delegateConvId ? host.getConversation(reviewer.delegateConvId) : undefined;
	const executor =
		existing ?? host.createExecutor(reviewer, host.lang().startsWith("zh") ? "委派执行" : "Delegate executor");
	if (!existing) host.setDelegateConvId(reviewer.id, executor.id);

	try {
		host.sendTo(executor, trimmed);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		host.notice(
			"error",
			`审查者模式：派活失败（${message}）。可关闭审查者模式后重试。`,
			`Reviewer mode: dispatch failed (${message}). Turn reviewer mode off and retry.`,
		);
		host.flush();
		return false;
	}

	host.notice(
		"info",
		`🔎 已派给执行对话：${truncate(trimmed)}（本对话只审阅）`,
		`🔎 Dispatched to the executor conversation: ${truncate(trimmed)} (this conversation reviews only)`,
	);
	host.flush();
	void attachments;
	return true;
}

/** 执行对话跑完一轮后的回执（只给一句摘要，正文在执行对话里看）。 */
export function delegateCompletionNotice(executor: UniversalConversation): { text: string; textEn: string } | null {
	const last = [...executor.messages].reverse().find((message) => message.role === "assistant");
	const raw = (last?.content ?? [])
		.map((block) => (block.type === "text" ? block.text : ""))
		.filter(Boolean)
		.join(" ");
	const summary = truncate(raw.replace(/\s+/g, " ").trim());
	if (!summary) return null;
	return { text: `🔎 执行对话已完成：${summary}`, textEn: `🔎 Executor finished: ${summary}` };
}
