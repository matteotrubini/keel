/**
 * 转录投影（重放单源）：一份事件日志的分支路径 → 喂给模型的消息序列。
 *
 * 为什么单独一层：恢复 / 分叉 / 压缩 / 编辑都必须是「**重放 + 追加**」，不是「改内存再序列化」。
 * 把投影写成纯函数（输入只有从根到叶的条目），实时会话与离线重放就一定得到同一份结果——
 * 否则「同一个日志两种解释」这类 bug 只能靠人眼比对（守卫：`keel-engine-replay.test.ts`）。
 *
 * 边界：只认 `message` / `compaction` 两种条目；`custom`（插件旁述）与未知形状一律跳过——
 * 投影只回答「模型看到什么」，不回答「界面上有什么」。
 */
import type { CoreMessage } from "../transport/types.js";
import type { TranscriptCompactionEntry, TranscriptEntry, TranscriptMessageEntry } from "./transcript.js";

/** 压缩摘要以这条前缀进入上下文（与 `defaultCompactor` 的约定一致）。 */
export const COMPACTION_SUMMARY_PREFIX = "[Conversation Summary]\n";

/**
 * 纯投影：分支上最近一次压缩节点之前的消息被摘要替代，`keepFromId` 起保留尾消息，
 * 压缩点之后的消息原样接上。
 */
export function projectMessages(branch: readonly TranscriptEntry[]): CoreMessage[] {
	let lastCompactIdx = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i]!.type === "compaction") {
			lastCompactIdx = i;
			break;
		}
	}

	const messagesOf = (entries: readonly TranscriptEntry[]): CoreMessage[] =>
		entries.filter((e): e is TranscriptMessageEntry => e.type === "message").map((e) => e.message);

	if (lastCompactIdx < 0) return messagesOf(branch);

	const compact = branch[lastCompactIdx] as TranscriptCompactionEntry;
	const out: CoreMessage[] = [
		{ role: "user", content: `${COMPACTION_SUMMARY_PREFIX}${compact.summary}`, timestamp: compact.timestamp },
	];

	if (compact.keepFromId) {
		// 保留段只在压缩点之前找：之后的条目本身就会整段接上，重复拼接会让同一条消息出现两次。
		const keepStart = branch.findIndex((e, idx) => idx < lastCompactIdx && e.id === compact.keepFromId);
		if (keepStart >= 0) out.push(...messagesOf(branch.slice(keepStart, lastCompactIdx)));
	}

	out.push(...messagesOf(branch.slice(lastCompactIdx + 1)));
	return out;
}
