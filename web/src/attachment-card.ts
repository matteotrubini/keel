import type { AttachmentCardDetails } from "../../server/core/runtime/contracts/attachment-cards.js";
import type { MessageKey } from "./i18n/catalog";
import type { Translate } from "./i18n";

/**
 * 附件卡的**表现单一来源**：`details` → 图标 / 徽标 / 路径形态 / 有没有正文 / refnote。
 *
 * 以前这些判断是 `AttachmentCard` 里的一串布尔量（`isReference = mode === "reference"
 * || isCanvas || isTerminal` 之类）再加反向排除条件，于是每加一个 mode 都要在每条
 * `!isX && !isY` 里补一次，还会让 canvas / terminal 继承文件引用的「打开预览」入口
 * （#1150 修的正是这个）。现在只有两张表：`attachmentKind()` 决定「是什么」，
 * `attachmentCardView()` 决定「怎么显示」。新增一个 mode = 一张表里加一行。
 */

export type AttachmentKind =
	| "image"
	| "bridged"
	| "page"
	| "conversation"
	| "canvas"
	| "terminal"
	| "quote"
	| "folder"
	| "upload"
	| "lines"
	| "inline"
	| "file";

/** 卡头 id 处的显示方式：不可点文本 / 外链 / 文件预览 / 不显示。 */
export type CardPathKind = "none" | "text" | "link" | "preview";
export type CardRefNote = "none" | "file" | "folder";

/** 徽标文案的 key 直接取自字典，写错 key 编译期就红。 */
export type BadgeKey = MessageKey;

export interface AttachmentCardView {
	kind: AttachmentKind;
	/** host-icon 词表里的名字（图标只走 `HostIcon`，禁 emoji）。 */
	icon: string;
	/** 卡头徽标；`withSize` 表示按 `details.size` 追加「 · 4 KB」（没有 size 就不加分隔符）。 */
	badge: { key: BadgeKey; params?: Record<string, string | number>; withSize?: boolean };
	path: CardPathKind;
	/** 有可展开的正文吗？没有就别把卡头画成 `role="button"` + `aria-expanded`。 */
	expandable: boolean;
	refnote: CardRefNote;
	/** 卡片容器的类名（`attachcard` + 变体）。 */
	cardClass: string;
	/** 徽标的类名（`attachcard-mode` 之后那一段）。 */
	badgeClass: string;
}

/** `details` → 语义种类。目录/上传/行附件都可能是 `mode: "reference"`，所以先看更具体的字段。 */
export function attachmentKind(details: AttachmentCardDetails): AttachmentKind {
	if (details.mode === "quote") return "quote";
	if (details.type === "folder" || details.isDir) return "folder";
	if (details.mode === "page") return "page";
	if (details.mode === "conversation") return "conversation";
	if (details.mode === "canvas") return "canvas";
	if (details.mode === "terminal") return "terminal";
	// `inline` 是旧版「全文注入」的遗留值：内容确实在 content 里，卡片要能展开看。
	if (details.mode === "inline") return "inline";
	if (details.mode === "lines") return "lines";
	if (details.mode === "image") return "image";
	if (details.mode === "bridged") return "bridged";
	if (details.upload) return "upload";
	return "file";
}

/**
 * 附件本身（待发 chips / 编辑重问 / 队列）→ 种类。
 *
 * 与 `attachmentKind(details)` 同一张表：输入换成了附件字段，但「目录 / 上传文件 /
 * 行附件都可能是 `mode: "reference"`」这条判据不再各写一遍。
 */
export function attachmentKindOfAttachment(att: {
	mode?: string;
	path?: string;
	type?: "folder";
	isDir?: boolean;
	upload?: boolean;
	imageData?: string;
	imageUrl?: string;
	mimeType?: string;
	uploadPath?: string;
	fileData?: string;
	attachmentHash?: string;
	terminalId?: string;
}): AttachmentKind {
	// 内联字节 / 内容地址的图片在待发附件里没有 `mode`，按字节判断而不是按名字。
	if (att.imageData || att.imageUrl || att.mimeType?.startsWith("image/")) return "image";
	return attachmentKind({
		mode: att.mode as AttachmentCardDetails["mode"],
		path: att.path,
		type: att.type,
		isDir: att.isDir,
		upload: att.upload ?? Boolean(att.uploadPath || att.fileData || att.attachmentHash),
	});
}

const ICON: Record<AttachmentKind, string> = {
	image: "attachment",
	bridged: "attachment",
	page: "browser",
	conversation: "message",
	canvas: "share",
	terminal: "desktop",
	quote: "attachment",
	folder: "folder",
	upload: "file",
	lines: "attachment",
	inline: "attachment",
	file: "attachment",
};

export function attachmentIcon(kind: AttachmentKind): string {
	return ICON[kind];
}

/**
 * 能不能按**文件路径**打开预览。
 *
 * 这是「`details.path` 是不是文件路径」的唯一判据：canvas（graph id）、conversation
 * （对话 id）、page（URL）、terminal（空路径）一律返回 null。任何预览入口都别绕开它。
 */
export function openablePath(details: AttachmentCardDetails): string | null {
	const kind = attachmentKind(details);
	if (kind !== "file" && kind !== "upload" && kind !== "lines" && kind !== "image" && kind !== "bridged") {
		return null;
	}
	const path = details.path?.trim();
	return path ? path : null;
}

/**
 * 卡头徽标 + 正文能力。
 *
 * `expandable` 的判据是「手里真有可读内容」：行附件与内嵌图片有正文，文件引用没有
 * （文件内容永远不进 prompt，见 `docs/architecture-attachments.md`）。旧版引擎的历史
 * 卡片可能是 `mode: "reference"` + 内嵌图（#1144），所以「手里有图」优先于 mode。
 */
export function attachmentCardView(details: AttachmentCardDetails, opts: { hasImage: boolean }): AttachmentCardView {
	const declared = attachmentKind(details);
	// 「手里真有图」优先于 mode：旧版引擎的历史卡片是 `mode: "reference"` + 内嵌图（#1144），
	// 它该长成图片卡，而不是「仅引用」死卡。
	const kind = opts.hasImage && (declared === "file" || declared === "upload") ? "image" : declared;
	const path = openablePath(details);
	const expandable = opts.hasImage || kind === "lines" || kind === "inline" || kind === "bridged";
	const cardClass = (variant: string | null): string => (variant ? `attachcard ${variant}` : "attachcard");
	const view = (v: Omit<AttachmentCardView, "kind" | "expandable">): AttachmentCardView => ({ ...v, kind, expandable });
	switch (kind) {
		case "image":
			return view({
				icon: ICON[kind],
				badge: { key: "image" },
				path: path ? "preview" : "none",
				refnote: "none",
				cardClass: cardClass(null),
				badgeClass: "inline",
			});
		case "bridged":
			return view({
				icon: ICON[kind],
				badge: { key: "bridgedVision" },
				path: path ? "preview" : "none",
				refnote: "none",
				cardClass: cardClass(null),
				badgeClass: "bridged",
			});
		case "inline":
			// 旧版内联卡：正文就是附件文本，徽标只报行数。
			return view({
				icon: ICON[kind],
				badge: { key: "inlineLines", params: { n: details.lines ?? 1 } },
				path: path ? "preview" : "none",
				refnote: "none",
				cardClass: cardClass(null),
				badgeClass: "inline",
			});
		case "lines":
			return view({
				icon: ICON[kind],
				badge: {
					key: "inlineLinesRange",
					params: { start: details.startLine ?? 1, end: details.endLine ?? details.startLine ?? 1 },
				},
				path: path ? "preview" : "none",
				refnote: "none",
				cardClass: cardClass(null),
				badgeClass: "lines",
			});
		case "page":
			return view({
				icon: ICON[kind],
				badge: { key: "attachPageShort" },
				path: "link",
				refnote: "none",
				cardClass: cardClass("page"),
				badgeClass: "page",
			});
		case "conversation":
			// path 是对话 id / sessionPath：只当文本展示，永远不当文件预览入口。
			return view({
				icon: ICON[kind],
				badge: { key: "attachConversationShort" },
				path: details.path ? "text" : "none",
				refnote: "none",
				cardClass: cardClass("conversation"),
				badgeClass: "conversation",
			});
		case "canvas":
			// path 是 graph id：同样是文本，不是文件。
			return view({
				icon: ICON[kind],
				badge: { key: "canvasTab" },
				path: details.path ? "text" : "none",
				refnote: "none",
				cardClass: cardClass("reference"),
				badgeClass: "ref",
			});
		case "terminal":
			// 活着的 PTY：没有可展示的路径，也没有可展开的正文。
			return view({
				icon: ICON[kind],
				badge: { key: "terminal" },
				path: "none",
				refnote: "none",
				cardClass: cardClass("reference"),
				badgeClass: "ref",
			});
		case "folder":
			return view({
				icon: ICON[kind],
				badge: { key: "folderRefShort" },
				path: details.path ? "text" : "none",
				refnote: "folder",
				cardClass: cardClass("reference"),
				badgeClass: "ref",
			});
		case "quote":
			// 引用卡由 `TextQuoteCard` 渲染，这条分支不可达；保留是为了让表是完整的。
			return view({
				icon: ICON[kind],
				badge: { key: "refOnlyShort" },
				path: "none",
				refnote: "none",
				cardClass: cardClass(null),
				badgeClass: "inline",
			});
		case "upload":
		case "file":
			return view({
				icon: ICON[kind],
				badge: { key: "refOnlyShort", withSize: true },
				path: path ? "preview" : "none",
				refnote: "file",
				cardClass: cardClass("reference"),
				badgeClass: "ref",
			});
	}
}

/**
 * chips / 编辑重问里的附件标签。
 *
 * 输入是附件本身（`PromptAttachment` / 待发附件的公共字段），不是 `details`——待发附件
 * 还没有卡片，但同一类附件在输入框和消息里应该长得一样。引用（quote）由 `TextQuoteCard`
 * 自己渲染，所以这里排除它。
 */
export function attachmentLabel(
	kind: Exclude<AttachmentKind, "quote">,
	input: { name?: string; path?: string; lines?: { start: number; end: number } },
	t: Translate,
): string {
	const path = input.path ?? "";
	const base = path.split("/").pop() || path;
	const name = input.name ?? base;
	switch (kind) {
		case "image":
		case "bridged":
			return t("attachImage", { name });
		case "upload":
			return t("attachFile", { name });
		case "folder":
			return t("folderRef", { path });
		case "page":
			return t("attachPage", { name });
		case "canvas":
			return `${t("canvasTab")} · ${name}`;
		case "terminal":
			return t("attachTerminal", { name });
		case "conversation":
			return t("attachConversation", { name });
		case "inline":
			return t("attachContent", { path: base });
		case "lines":
			return t("attachLines", {
				path: base,
				start: input.lines?.start ?? 1,
				end: input.lines?.end ?? input.lines?.start ?? 1,
			});
		case "file":
			return t("refOnly", { path: base });
	}
}
