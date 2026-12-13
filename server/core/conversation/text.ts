/**
 * 文本规整：外部引擎的 transcript 里混着大量「不是人说的话」——注入上下文、
 * system-reminder、客户端横幅、ANSI 残渣。筛选口径只在这里写一次，适配器不各写一套。
 */

const ANSI = /\u001B\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
	return text.includes("\u001B") ? text.replace(ANSI, "") : text;
}

const INJECTED_PREFIXES = [
	"# AGENTS.md instructions",
	"<user_instructions>",
	"<environment_context>",
	"<INSTRUCTIONS>",
	"<skills_instructions>",
	"<system-reminder>",
	"<world_state>",
	"<multi_agent_",
	"<user_query>",
];

export function isInjectedText(text: string): boolean {
	const head = text.trimStart();
	return INJECTED_PREFIXES.some((prefix) => head.startsWith(prefix));
}

const RULE_LINE = /^\s*[─-]{4,}\s*$/;

/** 去掉客户端注入在每条用户消息前面的横幅（第一行是 `── Inline Markers ──` 那类）。 */
export function stripPromptPreamble(text: string): string {
	// 生成方给的是一段带前导空行的块，先搭掉空行再认首行（与宿主侧 `injected-prompt.ts` 同口径）。
	const lines = text
		.replace(/\r\n/g, "\n")
		.replace(/^\s*\n+/, "")
		.split("\n");
	if (!/^\s*[─-]{3,}.*Inline Markers/i.test(lines[0] ?? "")) return text;
	for (let index = 1; index < lines.length; index += 1) {
		if (RULE_LINE.test(lines[index]))
			return lines
				.slice(index + 1)
				.join("\n")
				.trim();
	}
	return text;
}

/** 用户正文规整：去横幅、去注入、去首尾空白；空串表示「这句不是人说的」。 */
export function cleanUserText(text: string): string {
	const cleaned = stripPromptPreamble(stripAnsi(text)).trim();
	if (!cleaned || isInjectedText(cleaned)) return "";
	return cleaned;
}

/** 助手正文：允许保留注入样式的内容（模型确实说过），只去 ANSI 与首尾空白。 */
export function cleanAssistantText(text: string): string {
	return stripAnsi(text).trim();
}

export function oneLine(text: string, cap: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
}

/** 标题：取首条人话截断；注入内容不配当标题。 */
export function summarize(text: string, cap = 80): string {
	return oneLine(cleanUserText(text) || text, cap);
}

/** 工具入参缩成一行（字符串原样、对象 JSON、其它空串）。 */
export function argumentsText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined || value === null) return "";
	try {
		return JSON.stringify(value);
	} catch {
		return "";
	}
}

/** 从 message.content 里抽纯文本（Claude/OpenAI 都可能给字符串或块数组）。 */
export function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as { type?: unknown; text?: unknown };
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}
