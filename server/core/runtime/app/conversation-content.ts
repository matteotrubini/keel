/**
 * 「这条对话到底有没有内容」的唯一判据：跨客户端「另一处」行、孤儿运行时认领、左栏本地行共用一份。
 *
 * 为什么不能拿 `sessionFile` 当判据：开会话那一刻（`SessionManager.create`）就定下了预定的转录路径，
 * 连 `model_change` / `thinking_level_change` 都会立刻落盘 —— 于是**一条消息都没有的空白新对话**
 * 同样带着 `sessionFile`。把它当「有内容」，每关掉一个页面（测试标签页、AI 浏览器页、手机上随手开的页）
 * 就会给别的页面留一行「另一处 · 新对话 · 离线」的幽灵行。
 *
 * 判据与左栏本地行完全一致（`domains/history/frame.ts` 的 `inRunningList`）：默认标题 + 真实消息条数 0 = 空白。
 */
import type { Conversation } from "../kernel/conversation/index.js";
import type { SessionRegistry } from "./session-registry.js";

/** 已接上的会话里真正的消息条数（没接上 = 0；与 `session-surface` 的 `messageCount` 同口径）。 */
export function openedMessageCount(sessions: Pick<SessionRegistry, "get"> | undefined, conversationId: string): number {
	const messages = sessions?.get(conversationId)?.session.messages;
	return Array.isArray(messages) ? messages.length : 0;
}

/**
 * 对话里有没有真东西：会话**接上了**就只看消息条数（转录文件存在也可能是刚开出来的空壳）；
 * 没接上（已退役 / 只留注册表行）只能凭转录路径判断 —— 那是「落过盘的历史对话」，别当空白。
 */
export function conversationHasContent(
	sessions: Pick<SessionRegistry, "get"> | undefined,
	conversation: Conversation,
): boolean {
	if (sessions?.get(conversation.id)) return openedMessageCount(sessions, conversation.id) > 0;
	return conversation.meta.sessionFile !== undefined;
}
