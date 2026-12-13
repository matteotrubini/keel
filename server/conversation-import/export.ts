/**
 * 导出对话为**中性文本**（Markdown / 中性 JSONL）：导入的反向操作，与导入同住一个目录。
 *
 * 为什么不写各引擎的原生格式：那是逆向它们的私有存储（sqlite / 私有 jsonl），版本一变就坏；
 * 需求其实是"把这段历史带走/贴进另一个引擎"，Markdown 与中性 JSONL 就够。
 *
 * 边界：纯函数，不读盘、不认识引擎；工具调用与结果**文本化**（可读优先，不追求逐字节还原）。
 */
import type { UiMessage } from "../protocol.js";

export interface ExportableConversation {
	readonly title: string;
	readonly engine?: string;
	readonly cwd?: string;
	readonly messages: readonly UiMessage[];
}

const MAX_TOOL_TEXT = 4000;

function textOf(message: UiMessage): string {
	return message.content
		.map((block: UiMessage["content"][number]) => {
			if (block.type === "text" && typeof block.text === "string") return block.text;
			if (block.type === "thinking" && typeof block.thinking === "string") return `> ${block.thinking}`;
			if (block.type === "toolCall") {
				const args = typeof block.argumentsText === "string" ? block.argumentsText : "";
				return ["", "```tool", `${block.name}(${args})`, "```", ""].join("\n");
			}
			return "";
		})
		.filter(Boolean)
		.join("\n")
		.trim();
}

const ROLE_LABEL: Record<string, string> = {
	user: "用户",
	assistant: "助手",
	toolResult: "工具结果",
	compactionSummary: "压缩摘要",
	system: "系统",
};

/** 角色标签跟着语言走：导出件是给人看的。 */
function roleLabel(role: string, lang: "zh" | "en"): string {
	const zh: Record<string, string> = {
		user: "用户",
		assistant: "助手",
		toolResult: "工具结果",
		compactionSummary: "压缩摘要",
		system: "系统",
	};
	const en: Record<string, string> = {
		user: "User",
		assistant: "Assistant",
		toolResult: "Tool result",
		compactionSummary: "Compaction summary",
		system: "System",
	};
	return (lang === "zh" ? zh : en)[role] ?? ROLE_LABEL[role] ?? role;
}

export function renderConversationMarkdown(conversation: ExportableConversation, lang: "zh" | "en" = "zh"): string {
	const zh = lang === "zh";
	const lines: string[] = [`# ${conversation.title || (zh ? "对话" : "Conversation")}`];
	const meta = [
		conversation.engine ? `${zh ? "引擎" : "Engine"}: ${conversation.engine}` : "",
		conversation.cwd ? `${zh ? "工作区" : "Workspace"}: ${conversation.cwd}` : "",
		`${zh ? "消息数" : "Messages"}: ${conversation.messages.length}`,
	].filter(Boolean);
	if (meta.length > 0) lines.push("", `> ${meta.join(" · ")}`);

	for (const message of conversation.messages) {
		const body = textOf(message);
		if (!body) continue;
		const clipped = body.length > MAX_TOOL_TEXT ? `${body.slice(0, MAX_TOOL_TEXT)}…` : body;
		lines.push(
			"",
			`## ${roleLabel(message.role, lang)}${message.isError ? ` (${zh ? "失败" : "failed"})` : ""}`,
			"",
			clipped,
		);
	}
	return `${lines.join("\n").trim()}\n`;
}

/**
 * 中性 JSONL：一行一条消息，字段与宿主无关（`role` / `text` / `timestamp` / `toolCallId` / `customType`）。
 * 给"程序间搬运"用：任何引擎都能读，且不假装是某家的原生格式。
 */
export function renderConversationJsonl(conversation: ExportableConversation): string {
	return (
		conversation.messages
			.map((message) =>
				JSON.stringify({
					role: message.role,
					text: textOf(message),
					...(message.timestamp ? { timestamp: message.timestamp } : {}),
					...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
					...(message.customType ? { customType: message.customType } : {}),
					...(message.isError ? { isError: true } : {}),
				}),
			)
			.join("\n") + "\n"
	);
}

/**
 * 中性 JSONL → 消息（导出的反函数）：一行一条，字段就是 `renderConversationJsonl` 写的那几个。
 *
 * 用途：把「带走的历史」再搬回来（剪贴板 / 文件 / 另一台机器），不依赖任何引擎的存储。
 * 容错与导入一致：坏行跳过（截断的尾巴不该让整份历史读不出来），未知 role 也跳过。
 */
export function parseNeutralJsonl(text: string, prefix = "neutral"): UiMessage[] {
	const messages: UiMessage[] = [];
	const known = new Set(["user", "assistant", "toolResult", "compactionSummary", "system"]);
	for (const line of String(text ?? "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const role = typeof record.role === "string" ? record.role : "";
		if (!known.has(role)) continue;
		const body = typeof record.text === "string" ? record.text.trim() : "";
		if (!body) continue;
		messages.push({
			id: `${prefix}-${messages.length}`,
			role,
			content: [{ type: "text", text: body }],
			...(typeof record.timestamp === "number" ? { timestamp: record.timestamp } : {}),
			...(typeof record.toolCallId === "string" ? { toolCallId: record.toolCallId } : {}),
			...(typeof record.customType === "string" ? { customType: record.customType } : {}),
			...(record.isError === true ? { isError: true } : {}),
		});
	}
	return messages;
}

/** Markdown 导出件的角色标题（中英都认，导出时按语言二选一）。 */
const MD_ROLE_BY_LABEL: Record<string, string> = {
	用户: "user",
	User: "user",
	助手: "assistant",
	Assistant: "assistant",
	工具结果: "toolResult",
	"Tool result": "toolResult",
	压缩摘要: "compactionSummary",
	"Compaction summary": "compactionSummary",
	系统: "system",
	System: "system",
};

/**
 * Markdown 导出件 → 消息（`renderConversationMarkdown` 的反函数）。
 *
 * 只认自己产出的形状（`## 角色` 分段）；围栏代码块里的 `## ` 不当分段（工具块里就有）。
 * 未知角色标题按助手处理并在正文前保留标题文字——宁可多一段上下文，也不悄悄丢内容。
 */
export function parseConversationMarkdown(text: string, prefix = "md"): UiMessage[] {
	const lines = String(text ?? "").split(/\r?\n/);
	const messages: UiMessage[] = [];
	let role: string | null = null;
	let buffer: string[] = [];
	let inFence = false;

	const flush = () => {
		const body = buffer.join("\n").trim();
		buffer = [];
		if (!role || !body) return;
		messages.push({
			id: `${prefix}-${messages.length}`,
			role,
			content: [{ type: "text", text: body }],
		});
	};

	for (const line of lines) {
		if (line.trimStart().startsWith("```")) inFence = !inFence;
		const heading = inFence ? null : /^##\s+(.+?)\s*$/.exec(line);
		if (heading) {
			flush();
			const label = heading[1]!.replace(/\s*\(.*\)$/, "").trim();
			role = MD_ROLE_BY_LABEL[label] ?? "assistant";
			if (!MD_ROLE_BY_LABEL[label]) buffer.push(`## ${label}`);
			continue;
		}
		// 标题（`# `）与元信息引用块不进消息。
		if (!role) continue;
		buffer.push(line);
	}
	flush();
	return messages;
}

/**
 * 自动识别导出件格式：首行 `# ` 标题 = Markdown，否则按中性 JSONL 读。
 * 文件选择器只拿得到字节，不该逼用户再选一次格式。
 */
export function parseExportedTranscript(text: string, prefix = "import"): UiMessage[] {
	const first = String(text ?? "")
		.split(/\r?\n/)
		.find((line) => line.trim().length > 0);
	if (first && /^#\s+/.test(first.trim())) return parseConversationMarkdown(text, prefix);
	return parseNeutralJsonl(text, prefix);
}
