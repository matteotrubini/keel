/**
 * 跨引擎交接的**简报**（不保真，但目标引擎"知道内容"）。
 *
 * 设计取舍：不搬 transcript，搬状态。整段历史摊平喂给新引擎（`buildRebuiltContext` 的做法）又贵又吵，
 * 而且截断顺序不可控；这里按"任务"重组：目标、进度、下一步、动过的文件、已定约束、最近几轮。
 *
 * 边界：纯函数，不读盘、不调模型。摘要（Tier 1）由调用方先算好再传进来；本文件只负责组装与渲染。
 */
import type { UiMessage } from "../protocol.js";

export interface HandoffTurn {
	readonly role: "user" | "assistant";
	readonly text: string;
}

export interface HandoffBrief {
	readonly from: { readonly conversationId: string; readonly engine: string; readonly title: string };
	readonly goal: string;
	readonly done: readonly string[];
	readonly inProgress?: string;
	readonly nextSteps: readonly string[];
	readonly files: readonly string[];
	readonly decisions: readonly string[];
	readonly recentTurns: readonly HandoffTurn[];
	/** Tier 1 摘要（先生成简报）；Tier 0 时缺省。 */
	readonly summary?: string;
}

export interface HandoffBriefInput {
	readonly conversation: {
		readonly id: string;
		readonly title: string;
		readonly engine: string;
		readonly messages: readonly UiMessage[];
	};
	/** 计划步骤（`planStore` 的当前计划）；有就按它填 `done` / `nextSteps`。 */
	readonly planSteps?: readonly {
		readonly text: string;
		readonly status: "pending" | "in_progress" | "done" | "failed";
	}[];
	/** 最近几轮保留多少条消息（默认 6）。 */
	readonly recentTurnLimit?: number;
	/** 每轮文本上限（默认 600 字符）：简报要短到目标引擎能立刻进入状态。 */
	readonly maxTurnChars?: number;
	/** Tier 1：由调用方用模型生成的摘要。 */
	readonly summary?: string;
}

const DEFAULT_RECENT_TURNS = 6;
const DEFAULT_MAX_TURN_CHARS = 600;

/** 从消息里取纯文本（工具调用/图片等结构化内容不搬，只搬文字）。 */
export function messageText(message: UiMessage): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim();
}

const clipText = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** 首条非空用户消息 = 这次任务的目标（注入片段由导入/清洗链路已经在源头处理过）。 */
function goalOf(messages: readonly UiMessage[]): string {
	for (const message of messages) {
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (text) return text;
	}
	return "";
}

/**
 * 动过的文件：从工具调用块里抽 `path` / `file` 参数。
 * 不去读盘、不跑 git——简报是"我知道你在改什么"，不是账本。
 */
export function touchedFiles(messages: readonly UiMessage[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const message of messages) {
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const raw = typeof block.argumentsText === "string" ? block.argumentsText : "";
			for (const match of raw.matchAll(/"(?:path|file|filename|target)"\s*:\s*"([^"]+)"/g)) {
				const path = match[1]?.trim();
				if (!path || seen.has(path)) continue;
				seen.add(path);
				out.push(path);
			}
		}
	}
	return out.slice(0, 20);
}

/** 用户说过的约束（"别用 X"、"只改 Y"）：取用户消息里带约束词的短句，最多 5 条。 */
export function decisionsFrom(messages: readonly UiMessage[]): string[] {
	const patterns = [/\b(?:don't|do not|never|only|must)\b/i, /(?:不要|别|只用|只能|必须|禁止)/];
	const out: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		for (const sentence of messageText(message).split(/[。！？\n]|\.\s+/)) {
			const text = sentence.trim();
			if (text.length < 4 || text.length > 200) continue;
			if (!patterns.some((pattern) => pattern.test(text))) continue;
			if (!out.includes(text)) out.push(text);
			if (out.length >= 5) return out;
		}
	}
	return out;
}

/** 简报本体：所有字段都能从"消息 + 计划"推出来，缺什么就空着（渲染时整段省略）。 */
export function buildHandoffBrief(input: HandoffBriefInput): HandoffBrief {
	const messages = input.conversation.messages;
	const steps = input.planSteps ?? [];
	const recentLimit = Math.max(1, input.recentTurnLimit ?? DEFAULT_RECENT_TURNS);
	const maxChars = Math.max(80, input.maxTurnChars ?? DEFAULT_MAX_TURN_CHARS);

	const recentTurns: HandoffTurn[] = messages
		.filter((message) => message.role === "user" || message.role === "assistant")
		.slice(-recentLimit)
		.flatMap((message) => {
			const text = messageText(message);
			if (!text) return [];
			const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
			return [{ role: message.role === "user" ? ("user" as const) : ("assistant" as const), text: clipped }];
		});

	const done = steps.filter((step) => step.status === "done").map((step) => step.text);
	const pending = steps
		.filter((step) => step.status === "in_progress" || step.status === "pending")
		.map((step) => step.text);

	return {
		from: {
			conversationId: input.conversation.id,
			engine: input.conversation.engine,
			title: input.conversation.title,
		},
		// 目标也裁剪：首条用户消息可能是一整段粘贴的需求，简报要短。
		goal: clipText(goalOf(messages), 400),
		done,
		...(pending[0] ? { inProgress: pending[0] } : {}),
		nextSteps: pending,
		files: touchedFiles(messages),
		decisions: decisionsFrom(messages),
		recentTurns,
		...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
	};
}

/** 交给目标引擎的第一段话：明确"你在接续一个别的引擎里的任务"，并禁止它要求用户重述背景。 */
export function renderHandoffPrompt(brief: HandoffBrief, lang: "zh" | "en" = "zh"): string {
	const zh = lang === "zh";
	const lines: string[] = [];
	lines.push(
		zh
			? `你在接续一个在 **${brief.from.engine}** 引擎里开始的任务（原对话：「${brief.from.title}」）。历史没有被逐条搬过来，下面是交接简报——够你接着干，但**不要要求我重复背景**。`
			: `You are continuing a task that started in the **${brief.from.engine}** engine (source conversation: "${brief.from.title}"). History was not transferred verbatim; this is a handoff brief — enough to continue, so **do not ask me to restate the background**.`,
	);
	if (brief.summary) lines.push("", zh ? "## 交接摘要" : "## Handoff summary", brief.summary);
	if (brief.goal) lines.push("", zh ? "## 任务目标" : "## Goal", brief.goal);
	if (brief.done.length > 0) lines.push("", zh ? "## 已完成" : "## Done", ...brief.done.map((item) => `- ${item}`));
	if (brief.nextSteps.length > 0)
		lines.push("", zh ? "## 接下来" : "## Next steps", ...brief.nextSteps.map((item) => `- ${item}`));
	else if (brief.inProgress) lines.push("", zh ? "## 正在做" : "## In progress", brief.inProgress);
	if (brief.files.length > 0)
		lines.push("", zh ? "## 涉及的文件" : "## Files touched", ...brief.files.map((file) => `- ${file}`));
	if (brief.decisions.length > 0)
		lines.push("", zh ? "## 已定约束" : "## Decisions", ...brief.decisions.map((item) => `- ${item}`));
	if (brief.recentTurns.length > 0) {
		lines.push("", zh ? "## 最近几轮" : "## Recent turns");
		for (const turn of brief.recentTurns) lines.push(`- **${turn.role}**: ${turn.text.replace(/\r?\n/g, " ⏎ ")}`);
	}
	lines.push(
		"",
		zh
			? "先一句话确认你理解的任务，然后直接从「接下来」开始动手；需要我补充信息时，只问具体缺口。"
			: "Confirm the task in one line, then start from the next steps; if you need anything, ask only for the specific gap.",
	);
	return lines.join("\n");
}

/** 确认弹窗里要显示的保真度说明（UI 与后端共用同一份措辞，避免两处说法不一致）。 */
export function handoffFidelityNotice(lang: "zh" | "en" = "zh"): string {
	return lang === "zh"
		? "交接只带交接简报与最近几轮对话：工具调用结构、审批记录、图片附件不会保留——目标引擎看到的是文字。原对话保持不动，可随时回去。"
		: "Handoff carries only the brief plus the most recent turns: tool-call structure, approvals and image attachments are not preserved — the target engine sees text. The source conversation stays untouched.";
}

/** 「先生成简报」的额外代价说明（每次交接多一次模型调用，需要等待几秒）。 */
export function handoffDetailedCostNotice(lang: "zh" | "en" = "zh"): string {
	return lang === "zh"
		? "「先生成简报」会额外调用一次模型来总结当前任务，通常需要等待几秒。"
		: "“Generate a briefing first” makes one extra model call to summarize the task and usually takes a few seconds.";
}
