import type { Conversation } from "../../kernel/conversation/index.js";
import type { TranscriptPlacement } from "../../contracts/transcript.js";

/**
 * 转录放置单源：**一条对话的 `.jsonl` 落在哪里，只由这张对话自己的事实决定。**
 *
 * 为什么要有这一层（#1135）：放置判定以前散在两处 —— Bot 私聊的目录在 `SessionRegistry` 里一个 `if`，
 * 临时对话的内存开关在 SDK 适配器里另一个 `if`，剩下全靠**创建时传给工厂什么**。于是一个忘了表态的
 * 调用点就静默落进项目会话目录，而历史列表是「目录里有没有 `.jsonl`」，转录立刻冒充成用户对话。
 *
 * 这里刻意做成**全函数**：输入只有对话自身（`ephemeral` / `kind` / `botId` / `sessionFile`），
 * 调用点传什么不参与判定 —— 没有「忘传」，也就没有这一类 bug。
 *
 * 三档放置：
 * - `memory`：不落盘（一次性运行、用户草稿）。`sessionFile` 已存在时**永远赢**：已有转录必须按文件打开，
 *   否则重开就把历史丢了（`persist_conversation` 转正走的是同一条路）。
 * - `dir(dir)`：落到指定目录（Bot 私聊的独立目录）。
 * - `dir(undefined)`：项目会话目录 —— 用户看到的历史就是这一档。
 */
export interface TranscriptPlacementEnv {
	/** Bot 私聊的转录目录（宿主给；缺省 = 没有独立目录，退回项目会话目录）。 */
	botSessionDir?(botId: string): string | undefined;
}

export type { TranscriptPlacement };

export function transcriptPlacementOf(conv: Conversation, env: TranscriptPlacementEnv = {}): TranscriptPlacement {
	// 已有转录：一律按文件打开（内存会话没有文件，所以这两件事不会同时成立，这里仍显式守住）。
	if (conv.ephemeral && conv.meta.sessionFile === undefined) return { kind: "memory" };
	const botId = conv.meta.kind === "bot" ? conv.meta.botId : undefined;
	if (botId) return { kind: "dir", dir: env.botSessionDir?.(botId) };
	return { kind: "dir" };
}
