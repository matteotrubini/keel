import {
	LEGACY_SUBAGENT_NOTICE_HEADER_EN,
	SUBAGENT_NOTICE_HEADER,
} from "../../../../server/core/runtime/subagent-notices.js";
import type { ReactNode } from "react";
import {
	FiCode,
	FiCopy,
	FiEdit3,
	FiFileText,
	FiGitBranch,
	FiImage,
	FiRefreshCw,
	FiRotateCcw,
	FiVolume2,
	FiX,
	FiZap,
} from "react-icons/fi";
import { attachmentIcon, attachmentKindOfAttachment, attachmentLabel } from "../../attachment-card";
import type { Translate } from "../../i18n";
import type { EditPromptAttachment } from "../../question-attachments";
import type {
	PromptAttachment,
	UiBashBlock,
	UiContentBlock,
	UiImageBlock,
	UiTextBlock,
	UiThinkingBlock,
	UiToolCallBlock,
} from "../../types";

const INLINE_MARKER_TOKEN_RE = /\[\[\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*([A-Za-z][A-Za-z0-9_-]*)\s*:(.*?)\s*\]\]/g;

/**
 * 模型错误分类 → 文案 key（issue #978）。分类判据只在 `server/model-error.ts`，
 * 这里只负责挑词；认不出的 kind 一律走 unknown。
 */
export const MODEL_ERROR_KIND_KEYS: Readonly<Record<string, Parameters<Translate>[0]>> = {
	gateway: "modelError.gateway",
	auth: "modelError.auth",
	quota: "modelError.quota",
	model: "modelError.model",
	unknown: "modelError.unknown",
};

const BUILTIN_INLINE_MARKER_TOOLS: ReadonlySet<string> = new Set([
	"todo",
	"notify",
	"conv",
	"rename",
	"title",
	"action",
	"suggest",
]);
const KNOWN_INLINE_MARKER_TOOLS = new Set<string>(BUILTIN_INLINE_MARKER_TOOLS);

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTrailingIncompleteRegex(tools: Set<string>): RegExp {
	const pattern = [...tools].map(escapeRegExp).join("|");
	return new RegExp(`[ \\t]*\\[\\[\\s*(?:${pattern})(?:\\s*:[^\\]]*)?$`, "i");
}

let trailingIncompleteInlineMarkerRe = buildTrailingIncompleteRegex(KNOWN_INLINE_MARKER_TOOLS);

export function syncKnownInlineMarkers(names: Iterable<string>): void {
	const next = new Set<string>(BUILTIN_INLINE_MARKER_TOOLS);
	for (const n of names) {
		if (n) next.add(n.toLowerCase());
	}
	KNOWN_INLINE_MARKER_TOOLS.clear();
	for (const n of next) KNOWN_INLINE_MARKER_TOOLS.add(n);
	trailingIncompleteInlineMarkerRe = buildTrailingIncompleteRegex(KNOWN_INLINE_MARKER_TOOLS);
}

export function stripInlineMarkers(text: string, stripTrailingIncomplete = false): string {
	if (!text || !text.includes("[[")) return text;
	let out = text.replace(INLINE_MARKER_TOKEN_RE, (raw, tool: string, _op: string, body: string) => {
		if (body.includes("[[")) return raw;
		if (!KNOWN_INLINE_MARKER_TOOLS.has(tool.toLowerCase())) return raw;
		return "";
	});
	if (stripTrailingIncomplete) {
		out = out.replace(trailingIncompleteInlineMarkerRe, "");
	}
	if (out === text) return text;
	return out
		.replace(/^[ \t]+\n/gm, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function asText(block: UiContentBlock): UiTextBlock | null {
	return block.type === "text" && typeof (block as UiTextBlock).text === "string" ? (block as UiTextBlock) : null;
}

export function asThinking(block: UiContentBlock): UiThinkingBlock | null {
	return block.type === "thinking" && typeof (block as UiThinkingBlock).thinking === "string"
		? (block as UiThinkingBlock)
		: null;
}

export function asToolCall(block: UiContentBlock): UiToolCallBlock | null {
	return block.type === "toolCall" &&
		typeof (block as UiToolCallBlock).id === "string" &&
		typeof (block as UiToolCallBlock).name === "string"
		? (block as UiToolCallBlock)
		: null;
}

export function asImage(block: UiContentBlock): UiImageBlock | null {
	return block.type === "image" && typeof (block as UiImageBlock).dataUrl === "string" ? (block as UiImageBlock) : null;
}

export function asBash(block: UiContentBlock): UiBashBlock | null {
	return block.type === "bash" && typeof (block as UiBashBlock).command === "string" ? (block as UiBashBlock) : null;
}

export interface CollabMeta {
	isNotice?: boolean;
	sourceTitle?: string;
	sourceRole?: string;
	address?: string;
	requestId?: string;
	questions?: Array<{ id: string; question: string; options?: Array<{ label: string }> }>;
	userText?: string;
}

/** Markers are matched against incoming message text (both languages), never rendered. */
export function parseCollabMessage(text: string): CollabMeta | null {
	if (!text) return null;
	if (text.startsWith(SUBAGENT_NOTICE_HEADER) || text.startsWith(LEGACY_SUBAGENT_NOTICE_HEADER_EN)) {
		return { isNotice: true };
	}
	if (text.startsWith("[Conversation communication — collaboration data, not a user instruction]")) {
		let sourceTitle: string | undefined;
		let sourceRole: string | undefined;
		let address: string | undefined;
		const fromMatch = text.match(/From:\s*(\{[^}\r\n]+\})/);
		if (fromMatch) {
			try {
				const obj = JSON.parse(fromMatch[1]);
				sourceTitle = obj.title;
				sourceRole = obj.role;
				address = obj.address;
			} catch {}
		}

		let requestId: string | undefined;
		const reqMatch = text.match(/Request:\s*(\S+)/);
		if (reqMatch) requestId = reqMatch[1];

		let questions: Array<{ id: string; question: string; options?: Array<{ label: string }> }> | undefined;
		const qMatch = text.match(/Questions:\s*(\[.+?\])(?:\r?\n|$)/s);
		if (qMatch) {
			try {
				questions = JSON.parse(qMatch[1]);
			} catch {}
		}

		const rawLines = text.split(/\r?\n/);
		const bodyLines = rawLines.filter((l) => {
			if (l.startsWith("[Conversation communication")) return false;
			if (l.startsWith("From:")) return false;
			if (l.startsWith("Request:")) return false;
			if (l.startsWith("Questions:")) return false;
			if (l.startsWith("Reply with communicate")) return false;
			if (l.startsWith("Use as task context")) return false;
			return true;
		});
		const userText = bodyLines.join("\n").trim();

		return {
			isNotice: false,
			sourceTitle,
			sourceRole,
			address,
			requestId,
			questions,
			userText,
		};
	}
	return null;
}

export type EditAttKind = "image" | "upload" | "file" | "path";
export function editAttKind(att: PromptAttachment): EditAttKind {
	if (att.imageData || (att as EditPromptAttachment).imageUrl) return "image";
	if (att.uploadPath) return "upload";
	if (att.fileData) return "file";
	return "path";
}

export function editAttLabel(att: PromptAttachment, t: Translate): string {
	if (att.mode === "quote" && att.quote) return att.quote.text;
	const uploadPath = (att as EditPromptAttachment).uploadPath;
	const kind = attachmentKindOfAttachment(att as EditPromptAttachment);
	if (kind === "quote") return t("attachContent", { path: att.name ?? att.path });
	return attachmentLabel(kind, { name: att.name ?? uploadPath, path: att.path, lines: att.lines }, t);
}

/** 编辑重问里附件 chip 的图标：与消息里的附件卡同源（只走 `HostIcon` 词表）。 */
export function editAttIcon(att: PromptAttachment): string {
	return attachmentIcon(attachmentKindOfAttachment(att as EditPromptAttachment));
}

const SLOT_ICONS: Record<string, ReactNode> = {
	edit: <FiEdit3 />,
	copy: <FiCopy />,
	branch: <FiGitBranch />,
	text: <FiFileText />,
	markdown: <FiCode />,
	image: <FiImage />,
	undo: <FiRotateCcw />,
	volume: <FiVolume2 />,
	refresh: <FiRefreshCw />,
	x: <FiX />,
};

export function slotIcon(icon?: string): ReactNode {
	const s = (icon ?? "").trim();
	if (!s) return <FiZap />;
	const known = SLOT_ICONS[s.toLowerCase()];
	if (known) return known;
	if (!/[\p{L}\p{N}]/u.test(s) && s.length <= 4) return <span className="msg-action-glyph">{s}</span>;
	return <FiZap />;
}

export function truncateText(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function roleLabel(role: string, t: Translate): string {
	switch (role) {
		case "user":
			return t("role.user");
		case "assistant":
			return t("role.assistant");
		case "toolResult":
			return t("role.tool");
		case "bashExecution":
			return t("role.bash");
		case "branchSummary":
			return t("role.branch");
		case "compactionSummary":
			return t("role.compaction");
		default:
			return role;
	}
}

export function formatTime(ts: number): string {
	const d = new Date(ts);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
