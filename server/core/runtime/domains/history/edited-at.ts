/**
 * 「用户创作时间」（`editedAt`）的唯一推导：只认用户亲手写下的内容。
 *
 * 不变量：引擎自己的输出（assistant 文本、toolResult、压缩摘要、系统提示）不算编辑。
 * 左栏的顺序只按这个时间排；拿转录的「最近活动时间」排序就是「多个对话同时跑时，
 * 谁刚吐了一段就跳到最上面」。缺时间戳的消息跳过，绝不回落到「现在」。
 */
export interface EditedAtMessage {
	role: string;
	timestamp?: number;
}

export function lastUserMessageAt(messages: readonly EditedAtMessage[]): number | undefined {
	let latest: number | undefined;
	for (const message of messages) {
		if (message.role !== "user") continue;
		const at = message.timestamp;
		if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) continue;
		if (latest === undefined || at > latest) latest = at;
	}
	return latest;
}
