/** 消息引用中保持稳定身份的文本片段。 */
export interface TextQuote {
	text: string;
	messageId: string;
	role: string;
	sessionId?: string;
}

/** 用户在线上上传或引用的附件。 */
export interface PromptAttachment {
	path: string;
	mode?: "inline" | "reference" | "lines" | "page" | "conversation" | "quote" | "canvas" | "terminal";
	quote?: TextQuote;
	/** 终端内容在发送时现场解析，避免把历史输出固化到附件引用里。 */
	terminalId?: string;
	conversationId?: string;
	sessionPath?: string;
	lines?: { start: number; end: number };
	/** 首次上传的瞬时内联字节，服务端落盘后应改写成内容地址。 */
	imageData?: string;
	fileData?: string;
	uploadPath?: string;
	/** 已落盘内联字节的 SHA-256 内容地址。 */
	attachmentHash?: string;
	/** 内容地址对应的只读预览和恢复地址。 */
	attachmentUrl?: string;
	mimeType?: string;
	name?: string;
	size?: number;
	/** 目录引用（输入框 chip 与草稿恢复按它渲染成文件夹；服务端解析路径时不需要）。 */
	isDir?: boolean;
}

/** 队列只保存无内联字节的附件引用。 */
export type QueuedPromptAttachment = Omit<PromptAttachment, "imageData" | "fileData">;

/** 重投时把队列图片引用恢复成 SDK image 块。 */
export interface QueuedImageRef {
	attachmentHash: string;
	mimeType: string;
	name?: string;
}
