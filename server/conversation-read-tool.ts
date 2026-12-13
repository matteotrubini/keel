/**
 * 「读另一条对话」的宿主契约（`conversation` 工具与随手问共用的那一支）。
 *
 * 历史上这里还有一个独立的 `conversation_read` 工具定义：它与 `conversation` 同名争位、
 * 从没被挂载过（AI 永远看不见），读转录的诉求已由 `conversation` 的 `get_result` / `list`
 * 与随手问的上下文读取覆盖，所以工具本体已删除，只留宿主契约。
 */
import type { TranscriptInputMessage } from "./core/runtime/transcript-input.js";
import type { ClaimView } from "./claim-store.js";

export { toTranscriptInput, type TranscriptInputMessage } from "./core/runtime/transcript-input.js";

export interface ConversationListEntry {
	id: string;
	title: string;
	cwd: string;
	messageCount: number;
	isStreaming: boolean;
	isSubagent: boolean;
	parentId?: string;
}

export interface HistorySessionEntry {
	path: string;
	name?: string;
	firstMessage: string;
	messageCount: number;
	modified: number;
	cwd: string;
}

export interface ConversationReadHost {
	listRunningConversations(): ConversationListEntry[];
	readRunningConversation(
		id: string,
	): { title: string; cwd: string; isSubagent: boolean; messages: TranscriptInputMessage[] } | undefined;
	listHistorySessions(scope: "current" | "all", cwd: string): Promise<HistorySessionEntry[]>;
	readHistorySession(path: string): Promise<
		| {
				title: string;
				cwd: string;
				sessionPath: string;
				messages: TranscriptInputMessage[];
		  }
		| undefined
	>;
	/** `conversation` 的 `files` 视图用（并行认领表）；缺省 = 不显示。 */
	listClaims?(cwd: string): ClaimView[];
}
