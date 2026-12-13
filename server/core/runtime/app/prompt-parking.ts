import type { TransportPort } from "../contracts/ports.js";
import type { TurnInput } from "../contracts/session.js";

/** 每个对话最多攒这么多条压缩期排队消息。 */
const MAX_PARKED = 64;

/**
 * 压缩期间用户发来的消息（#1048）：门关时只在这里排队，压缩结束由 `take` 一次性取走
 * （多条合并成一条）。只管排队与回执，真正投递仍走运行时的唯一喂轮出口。
 */
export class PromptParking {
	private readonly queues = new Map<string, TurnInput[]>();

	park(conversationId: string, input: TurnInput, transport: TransportPort): void {
		const queue = this.queues.get(conversationId) ?? [];
		if (queue.length >= MAX_PARKED) {
			transport.send({
				type: "notice",
				level: "warning",
				text: "对话待发消息积压过多，这条没有排队。",
				textEn: "Too many pending messages for this conversation; this one was not queued.",
			});
			return;
		}
		this.queues.set(conversationId, [
			...queue,
			{
				...input,
				...(input.images?.length ? { images: [...input.images] } : {}),
				...(input.queuedImages?.length ? { queuedImages: [...input.queuedImages] } : {}),
				...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
			},
		]);
		// 前端回显气泡据此不再按 TTL 回收（#1049）。
		transport.send({ type: "prompt_queued", conversationId, text: input.visibleText ?? input.text });
		transport.send({
			type: "notice",
			level: "info",
			text: "上下文压缩进行中：消息已排队，压缩结束后会自动发送。",
			textEn: "Context compaction in progress: message queued and will be sent when it finishes.",
		});
	}

	take(conversationId: string): TurnInput | undefined {
		const queue = this.queues.get(conversationId);
		this.queues.delete(conversationId);
		if (!queue?.length) return undefined;
		if (queue.length === 1) return queue[0];
		const images = queue.flatMap((input) => input.images ?? []);
		const queuedImages = queue.flatMap((input) => input.queuedImages ?? []);
		const attachments = queue.flatMap((input) => input.attachments ?? []);
		return {
			text: queue.map((input) => input.text).join("\n\n"),
			visibleText: queue.map((input) => input.visibleText ?? input.text).join("\n\n"),
			...(images.length ? { images } : {}),
			...(queuedImages.length ? { queuedImages } : {}),
			...(attachments.length ? { attachments } : {}),
		};
	}
}

/** SDK 在压缩期间拒绝提交提示词时抛的错。文案匹配的单源在内核 gate（`domains/turns/gate.ts`）：
 * 这里只保留同名出口（老 import 面不变），别再写第二份正则——两份迟早分叉。 */
export { isCompactionRejection } from "../domains/turns/gate.js";
