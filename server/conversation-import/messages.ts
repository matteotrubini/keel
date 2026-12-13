import type { UiContentBlock, UiMessage } from "../protocol.js";
import { cleanTranscriptUserText } from "../core/runtime/injected-prompt.js";
import { stripAnsi } from "./jsonl.js";

/** 单条工具结果文本上限：导入是「读历史」，没必要把整份 grep 输出塞进会话。 */
export const MAX_TOOL_OUTPUT_CHARS = 4000;

/** 导入会话的消息总数上限：超出的部分截掉并留一条说明，避免一次性把历史顶格塞进快照。 */
export const MAX_IMPORTED_MESSAGES = 4000;

export interface DraftBlock {
	type: string;
	[key: string]: unknown;
}

/** 会话消息收集器：id 按引擎前缀 + 序号生成，保证同一会话内唯一且稳定。 */
export class ImportedMessages {
	private readonly items: UiMessage[] = [];
	constructor(private readonly prefix: string) {}

	get length(): number {
		return this.items.length;
	}

	push(role: string, content: UiContentBlock[], timestamp?: number, extra?: Partial<UiMessage>): void {
		if (content.length === 0) return;
		const message: UiMessage = {
			id: `${this.prefix}-${this.items.length}`,
			role,
			content,
		};
		if (timestamp && Number.isFinite(timestamp)) message.timestamp = timestamp;
		if (extra) Object.assign(message, extra);
		this.items.push(message);
	}

	text(role: string, text: string, timestamp?: number, extra?: Partial<UiMessage>): void {
		const trimmed = role === "user" ? cleanImportedUserText(text) : stripAnsi(text).trim();
		if (!trimmed) return;
		this.push(role, [{ type: "text", text: trimmed }], timestamp, extra);
	}

	/** 用户消息专用：多条文本块拼成一条，并丢掉注入消息（AGENTS.md / system-reminder 等）。 */
	userText(parts: readonly string[], timestamp?: number): void {
		this.text("user", parts.join("\n"), timestamp);
	}

	toolResult(callId: string, output: string, isError: boolean, timestamp?: number): void {
		if (!callId) return;
		const trimmed = stripAnsi(output).trim();
		const content: UiContentBlock[] = [];
		if (trimmed) {
			const truncated = trimmed.length > MAX_TOOL_OUTPUT_CHARS;
			content.push({
				type: "text",
				text: truncated ? `${trimmed.slice(0, MAX_TOOL_OUTPUT_CHARS)}…` : trimmed,
				...(truncated ? { truncated: true } : {}),
			});
		}
		this.push("toolResult", content, timestamp, { toolCallId: callId, isError });
	}

	toArray(): UiMessage[] {
		return this.items.slice(-MAX_IMPORTED_MESSAGES);
	}
}

/** 把 JSON 值安全地缩成一行，供 toolCall 的 `argumentsText` 使用。 */
export function argumentsText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	try {
		return JSON.stringify(value);
	} catch {
		return "";
	}
}

/**
 * 从 `file:///a/b` 这类 workspace URI 取本地路径。
 * 外部引擎把 cwd 存成 URI（agy）或直接存路径（claude/codex/dsh/opencode），两者都收。
 */
export function cwdFromUri(value: unknown): string {
	if (typeof value === "string") return decodeFileUri(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			const path = decodeFileUri(item);
			if (path) return path;
		}
	}
	return "";
}

function decodeFileUri(value: unknown): string {
	if (typeof value !== "string" || !value.trim()) return "";
	const raw = value.trim();
	if (!raw.startsWith("file://")) return raw;
	const withoutScheme = raw.slice("file://".length);
	// `file:///path` → `/path`；`file://host/path` 视为远程 URI，不收。
	if (!withoutScheme.startsWith("/")) return "";
	try {
		return decodeURIComponent(withoutScheme);
	} catch {
		return withoutScheme;
	}
}

/**
 * 导入要的是人话：Codex 的 AGENTS.md/环境注入、DSH 的 system-reminder、以及 keel 自己的
 * Inline Markers 前导横幅都要筛掉。识别口径只住在转录层单源（`injected-prompt.ts`），
 * 每个适配器只管映射，不各写一套过滤。
 */
export {
	isInjectedPromptText as isInjectedUserText,
	stripInjectedPromptPreamble as stripPromptPreamble,
} from "../core/runtime/injected-prompt.js";

/** 导入用的用户正文规整：去前导横幅、去注入消息、去首尾空白。 */
export function cleanImportedUserText(text: string): string {
	return cleanTranscriptUserText(stripAnsi(text)).trim();
}
