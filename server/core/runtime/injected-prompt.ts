/**
 * 「注入进 prompt 的东西不是用户说的话」的单源口径。
 *
 * 生成方在宿主侧（`server/marker-service.ts#buildGuidance`、`server/claim-files-tool.ts#claimBriefingText`、
 * `server/universal/universal-attachments.ts#formatPromptWithSkills`）。**没有系统提示词通道**的引擎
 * （如 pi-acp / codex：适配器不广告 `sessionCapabilities.systemPrompt`）只能把这几段挂在
 * **用户消息正文**上，于是它们会跟着用户消息一起落进引擎自己的转录：
 * - 引擎把「首条用户消息的头部」当会话标题（pi / pi-acp 就是截前 80 字符），标题就成了横幅本身；
 * - 首条消息、检索文本、导入正文里都混着一段不是人说的话。
 *
 * claude 自 `sessionCapabilities.systemPrompt` 广告起走会话级系统提示词通道（`acp-driver.ts` 的
 * `withSessionSystemPrompt()`），不再落进用户消息；本节口径仍然要保留——老适配器与其它引擎还在走
 * turn-prefix，**且历史转录里已经落进去过**，清理不能拆。
 *
 * 所以凡是从转录里推导「用户说了什么」的地方（标题 / 首条消息 / 检索文本）都要先过这里，
 * 别在每个消费点各写一套正则。
 */

/** 宿主会注入到用户消息最前面的外部内容前缀（各引擎的上下文注入形态）。 */
const INJECTED_PROMPT_PREFIXES = [
	"# AGENTS.md instructions",
	"<user_instructions>",
	"<environment_context>",
	"<INSTRUCTIONS>",
	"<skills_instructions>",
	"<system-reminder>",
	"<world_state>",
	"<multi_agent_",
	"<user_query>",
] as const;

/** 横幅首行：`────────── Inline Markers ──────────`（横线种类随生成方变化，只认「横线 + Inline Markers」）。 */
const PREAMBLE_HEAD = /^\s*[─—-]{3,}.*Inline Markers/i;

/** 横幅末行：一条纯横线（`──────────`），之后才是用户真正写的那句话。 */
const RULE_LINE = /^\s*[─-]{4,}\s*$/;

/** 这段文本是不是「不是人说的话」（注入的上下文块，整段都不该当用户内容）。 */
export function isInjectedPromptText(text: string): boolean {
	const head = text.trimStart();
	return INJECTED_PROMPT_PREFIXES.some((prefix) => head.startsWith(prefix));
}

/** 首行是不是注入横幅的开头。截断过的名字（只剩首行）只能靠它判断，因为末行已经被截掉了。 */
export function isInjectedPromptPreambleHead(text: string): boolean {
	const firstLine =
		text
			.replace(/\r\n/g, "\n")
			.replace(/^\s*\n+/, "")
			.split("\n")[0] ?? "";
	return PREAMBLE_HEAD.test(firstLine);
}

/** 去掉横幅，留下用户真正写的那句话；没有横幅就原样返回。 */
export function stripInjectedPromptPreamble(text: string): string {
	// 生成方给的是一段带前导空行的块（`\n\n────────── Inline Markers ──…`），先搭掉空行再认首行。
	const lines = text
		.replace(/\r\n/g, "\n")
		.replace(/^\s*\n+/, "")
		.split("\n");
	if (!PREAMBLE_HEAD.test(lines[0] ?? "")) return text;
	for (let index = 1; index < lines.length; index += 1) {
		if (RULE_LINE.test(lines[index])) {
			return lines
				.slice(index + 1)
				.join("\n")
				.trim();
		}
	}
	return text;
}

/** 转录里的用户正文规整：去横幅、去 skill 注入块、去每轮简报、去注入消息；空串表示「这句不是人说的话」。 */
export function cleanTranscriptUserText(text: string): string {
	const stripped = stripInjectedBriefing(stripInjectedSkillBlocks(stripInjectedPromptPreamble(text)));
	// 什么都没摘就一个字都不改：历史条目的形状（含尾随空白）不归这里顺手重写。
	const candidate = stripped === text ? text : stripped.trim();
	if (!candidate.trim() || isInjectedPromptText(candidate)) return "";
	return candidate;
}

/**
 * 去掉 `formatPromptWithSkills` 的 skill 注入块：`[Skill: x]` + 正文之后隔着一行 `[User Prompt]`，
 * 那行之后才是人话。前面没有 `[Skill: …]` 就不动（用户真写 `[User Prompt]` 也不能被吃掉）。
 */
export function stripInjectedSkillBlocks(text: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const marker = lines.findIndex((line) => /^\s*\[User Prompt\]\s*$/.test(line));
	if (marker <= 0 || !lines.slice(0, marker).some((line) => /^\s*\[Skill:/.test(line))) return text;
	return lines
		.slice(marker + 1)
		.join("\n")
		.replace(/^\s*\n+/, "");
}

/**
 * 去掉每轮追加在用户正文末尾的认领 / 并行简报（`claim-files-tool.ts#claimBriefingText`）：
 * 简报总在最后，所以从头部行切到末尾就是它的边界（头部行 + 它的 `- ` 明细行一起走）。
 */
export function stripInjectedBriefing(text: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const head = lines.findIndex((line) => /^\s*\[Parallel (?:runs|claims)\]/.test(line));
	if (head < 0) return text;
	// 简报的明细行只有 `- …`：头部行后面还有别的正文，就说明这段是引用，不是简报。
	const tail = lines.slice(head + 1).filter((line) => line.trim());
	if (tail.some((line) => !/^\s*-\s/.test(line))) return text;
	if (head === 0) return "";
	return lines.slice(0, head).join("\n").replace(/\s+$/, "");
}

/**
 * 转录里的会话名：引擎给的 `session_info.name` 可能是「首条消息前缀」的截断版，
 * 横幅开头的名字救不回来（真标题在截断点之后），只能丢掉换成首条用户消息。
 */
export function cleanTranscriptSessionName(name: string | undefined | null): string | undefined {
	const trimmed = name?.trim();
	if (!trimmed || isInjectedPromptPreambleHead(trimmed)) return undefined;
	return trimmed;
}
