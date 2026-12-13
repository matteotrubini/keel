import type { TextQuote } from "../protocol-attachments.js";

/**
 * 附件卡（`UiMessage.details`）的形状与**唯一产出点**。
 *
 * 附件卡是跨引擎的 UI 契约：pi 内核叶子 `server/attachments.ts` 与原生 CLI 引擎
 * `server/universal/universal-attachments.ts` 都要写它，前端 AttachmentCard、
 * 编辑重问（`web/src/question-attachments.ts`）再读它。形状散在写者手里时，
 * 「某个引擎漏一个 mode」只会等到线上才被发现（#1144 / #1147 / #1150 是同一族），
 * 所以写者一律调用 `attachmentCardDetails()`，读者一律只认 `AttachmentCardDetails`。
 *
 * ⚠️ `path` 的历史语义并不只是文件路径：`mode: "canvas"` 放 canvas graph id，
 * `mode: "conversation"` 放 conversationId/sessionPath，`mode: "page"` 放 URL。
 * 「能不能按文件路径打开」只由 `web/src/attachment-card.ts#openablePath` 回答，
 * 别再把 `path` 直接交给 `openFilePreview`（canvas 卡曾经就是这么错的）。
 */

/** 「凭什么打开 / 怎么显示」的判据；表现层只读它，不再读散落的布尔量。 */
export type AttachmentCardMode =
	"inline" | "reference" | "lines" | "image" | "bridged" | "page" | "conversation" | "quote" | "canvas" | "terminal";

/** `customType: "file"` 消息的 `details`。字段按 mode 选填，全部为 UI 展示服务。 */
export interface AttachmentCardDetails {
	mode?: AttachmentCardMode;
	name?: string;
	/** 文件路径 / 网页 URL / canvas graph id / 对话 id 四者共用（见文件头注释）。 */
	path?: string;
	size?: number;
	/** 行附件渲染后的行数（`startLine`/`endLine` 是用户选中的区间）。 */
	lines?: number;
	startLine?: number;
	endLine?: number;
	/** 目录引用的唯一判据（`mode` 仍是 `reference`）。 */
	type?: "folder";
	isDir?: boolean;
	title?: string;
	/** 浏览器上传落盘后的文件：编辑重发时按上传文件恢复，而不是当普通路径引用。 */
	upload?: boolean;
	attachmentHash?: string;
	attachmentUrl?: string;
	quote?: TextQuote;
	conversationId?: string;
	sessionPath?: string;
	terminalId?: string;
}

/**
 * 一个附件「是什么」——写者手里有的原料。
 *
 * 与 `PromptAttachment.mode` 不是一回事：`mode` 是传输语义，`kind` 是卡片形态
 * （目录、上传文件、行附件都可能是 `mode: "reference"`）。
 */
export type AttachmentCardSource =
	| { kind: "quote"; quote: TextQuote }
	| { kind: "page"; url: string; title: string }
	| { kind: "conversation"; name: string; conversationId?: string; sessionPath?: string }
	| { kind: "canvas"; graphId: string; title: string }
	| { kind: "terminal"; terminalId: string; title: string }
	| {
			kind: "image";
			name: string;
			path?: string;
			size?: number;
			attachmentHash?: string;
			attachmentUrl?: string;
	  }
	| {
			kind: "bridged";
			name: string;
			path?: string;
			size?: number;
			attachmentHash?: string;
			attachmentUrl?: string;
	  }
	| { kind: "upload"; name: string; path: string; size?: number; attachmentHash?: string; attachmentUrl?: string }
	| { kind: "folder"; name: string; path: string }
	| { kind: "file"; name: string; path: string; size?: number; lines?: { start: number; end: number } };

export function attachmentCardDetails(source: AttachmentCardSource): AttachmentCardDetails {
	switch (source.kind) {
		case "quote":
			return { mode: "quote", quote: source.quote };
		case "page":
			return { name: source.title, path: source.url, mode: "page" };
		case "conversation":
			return {
				name: source.name,
				path: source.conversationId ?? source.sessionPath,
				mode: "conversation",
				conversationId: source.conversationId,
				sessionPath: source.sessionPath,
			};
		case "canvas":
			return { mode: "canvas", path: source.graphId, name: source.title, title: source.title };
		case "terminal":
			// 活着的 PTY 不是文件：`path` 恒为空，卡片只能按 `terminalId` 寻址。
			return { mode: "terminal", path: "", name: source.title, terminalId: source.terminalId };
		case "image":
			return {
				mode: "image",
				name: source.name,
				...(source.path ? { path: source.path } : {}),
				...(source.size !== undefined ? { size: source.size } : {}),
				...(source.attachmentHash ? { attachmentHash: source.attachmentHash } : {}),
				...(source.attachmentUrl ? { attachmentUrl: source.attachmentUrl } : {}),
			};
		case "bridged":
			return {
				mode: "bridged",
				name: source.name,
				...(source.path ? { path: source.path } : {}),
				...(source.size !== undefined ? { size: source.size } : {}),
				...(source.attachmentHash ? { attachmentHash: source.attachmentHash } : {}),
				...(source.attachmentUrl ? { attachmentUrl: source.attachmentUrl } : {}),
			};
		case "upload":
			return {
				mode: "reference",
				name: source.name,
				path: source.path,
				upload: true,
				...(source.size !== undefined ? { size: source.size } : {}),
				...(source.attachmentHash ? { attachmentHash: source.attachmentHash } : {}),
				...(source.attachmentUrl ? { attachmentUrl: source.attachmentUrl } : {}),
			};
		case "folder":
			return { name: source.name, path: source.path, mode: "reference", type: "folder", isDir: true };
		case "file":
			return {
				name: source.name,
				path: source.path,
				...(source.size !== undefined ? { size: source.size } : {}),
				...(source.lines
					? {
							mode: "lines" as const,
							lines: source.lines.end - source.lines.start + 1,
							startLine: source.lines.start,
							endLine: source.lines.end,
						}
					: { mode: "reference" as const }),
			};
	}
}
