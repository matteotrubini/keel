/**
 * 入站门：**这段文字现在能不能进 SDK** 的唯一判定（相位关门与压缩留队是同一张门）。
 *
 * 为什么收在这里：压缩的「已请求」段 SDK 根本不报错（消息先入队，再被 `compact()` 掐死），
 * 判据散在 6 个入站口时漏一处就丢一条消息、而回执照样说「已受理」。
 * 边界：纯函数、零 IO、不 import SDK；门关时怎么办（留队 / 报错）由调用方决定。
 */
import type { Conversation } from "../../kernel/conversation/index.js";

/** - `open`：可以进；- `compacting`：门关，先留队；- `closed`：退役，fail-closed（绝不复活）。 */
export type TurnGateState = "open" | "compacting" | "closed";

/** 只认这两个字段：门态写者唯一（`Conversation.setCompaction` / 相位机），这里只读投影。 */
export function turnGateOf(conv: Pick<Conversation, "acceptsTurns" | "compaction">): TurnGateState {
	if (!conv.acceptsTurns) return "closed";
	return conv.compaction ? "compacting" : "open";
}

/** 门关着却有人直接喂轮：调用方必须留队重投（`TurnRunner.deliver()` 已经按这个契约转成 `queued`）。 */
export class TurnGatedError extends Error {
	readonly code = "turn_gated";

	constructor(
		readonly conversationId: string,
		readonly reason = "compaction",
	) {
		super(
			`Cannot run a turn: conversation ${conversationId} is compacting (${reason}). Queue the input and retry when the gate opens.`,
		);
		this.name = "TurnGatedError";
	}
}

/**
 * SDK 在压缩期间拒收提示词时抛的错。**唯一一份文案匹配**（`server/` 侧只 re-export）：
 * 门在 SDK 之前就挡住了绝大多数情况，这里只兜「判据与真压缩之间关上的那几毫秒」。
 */
export function isCompactionRejection(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return /compaction is in progress/i.test(message);
}
