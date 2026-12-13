import type { AttachmentContext, AttachmentsPort } from "../../contracts/attachments.js";
import type { TurnImageContent } from "../../contracts/session.js";
import type { PromptAttachment, QueuedImageRef, QueuedPromptAttachment } from "../../protocol.js";
import { formatStreamingPrompt } from "../../text-quote.js";

export interface PrepareUserTurnInput {
	text: string;
	port?: AttachmentsPort;
	ctx: AttachmentContext;
	attachments?: readonly PromptAttachment[];
	notice?(level: "warning", text: string, textEn: string): void;
}

/**
 * 当前用户轮次的唯一结构化载荷。
 *
 * `text` 是模型正文（含文件引用、视觉桥与引用块），`visibleText` 是用户原话，
 * `attachments` 只保存队列可恢复的内容地址。运行状态不再改变这份内容。
 */
export interface PreparedUserTurn {
	text: string;
	visibleText: string;
	images: TurnImageContent[];
	queuedImages: QueuedImageRef[];
	attachments: QueuedPromptAttachment[];
}

/**
 * 附件只在这里构建一次，并直接投影成当前用户消息的正文与图片块。
 *
 * 不能把附件另送 `sendCustomMessage(deliverAs: "nextTurn")`：`nextTurn` 会跨轮缓冲，
 * 插话和追问只能看到纯文本，切走对话时附件还会丢。
 */
export async function prepareUserTurn(input: PrepareUserTurnInput): Promise<PreparedUserTurn> {
	const attachments = [...(input.attachments ?? [])];
	const base: PreparedUserTurn = {
		text: input.text,
		visibleText: input.text,
		images: [],
		queuedImages: [],
		attachments: [],
	};
	if (attachments.length === 0) return base;
	if (!input.port) {
		input.notice?.(
			"warning",
			"附件未随这条消息发出：这条连接的附件通道未接线（消息正文已发送）。",
			"Attachments were not sent with this message: the attachment channel is not wired (the text was sent).",
		);
		return base;
	}

	const prepared = await input.port.prepare(input.ctx, attachments);
	return {
		text: formatStreamingPrompt(input.text, prepared.textAsides, prepared.quotes, prepared.imageNames),
		visibleText: input.text,
		images: prepared.images,
		queuedImages: prepared.queuedImages,
		attachments: prepared.queuedAttachments,
	};
}
