/**
 * 默认交接摘要：跨引擎回退时唯一能带过去的东西。
 *
 * 三条硬约束（都来自真实事故，不是风格偏好）：
 * 1. **不含上一次交接的产物**——否则 A→B→A 是「摘要的摘要」，越搬越长；
 * 2. **预算按目标算**，不是按源：目标是哪个引擎、窗口多大，摘要就只能多大；
 * 3. **带工作台账**：只留「用户说了什么、助手回了什么」等于把工具做过的事全丢了。
 */
import { LIMITS, type Block, type MessageRecord } from "./types.js";
import type { DigestComposer } from "./ports.js";

const HANDOFF_MARK = "handoff.seed";
const EARLY_USER_CHARS = 120;
const RECENT_MESSAGES = 8;
const TOOL_LEDGER_MAX = 40;
const TOOL_LINE_CHARS = 160;

/** 上一次交接塞进来的种子消息：采集素材时必须排除。 */
export function isHandoffProduct(message: MessageRecord): boolean {
	return message.blocks.some(
		(block) => block.type === "custom" && (block as { customType?: string }).customType === HANDOFF_MARK,
	);
}

function textOf(message: MessageRecord): string {
	const parts: string[] = [];
	for (const block of message.blocks) {
		if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n").trim();
}

function oneLine(text: string, cap: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
}

function toolCallLine(block: Block): string | undefined {
	if (block.type !== "toolCall") return undefined;
	const name = (block as { name?: string }).name ?? "tool";
	const args = (block as { argumentsText?: string }).argumentsText ?? "";
	return oneLine(args ? `- ${name} ${args}` : `- ${name}`, TOOL_LINE_CHARS);
}

function truncateToBudget(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	// 尾部信息比头部新：宁可丢开头，也不许把最近的进展切掉。
	return `…（更早的交接内容已省略）\n${text.slice(-maxChars)}`;
}

export function createDefaultDigest(): DigestComposer {
	return {
		compose(record, options) {
			const maxChars = Math.max(2000, options.maxChars ?? LIMITS.handoffChars);
			const usable = record.messages.filter((message) => !isHandoffProduct(message));

			const userTexts = usable
				.filter((message) => message.role === "user")
				.map((message) => oneLine(textOf(message), EARLY_USER_CHARS))
				.filter(Boolean);
			const requests = userTexts.map((text, index) => `${index + 1}. ${text}`);

			const recent = usable.slice(-RECENT_MESSAGES).filter(hasText);
			const recentLines = recent.map((message) => {
				const label = message.role === "user" ? "用户" : message.role === "assistant" ? "助手" : "工具";
				return `- [${label}] ${oneLine(textOf(message), 400)}`;
			});

			const ledger: string[] = [];
			for (const message of usable) {
				for (const block of message.blocks) {
					const line = toolCallLine(block);
					if (line) ledger.push(line);
				}
			}

			const sections: string[] = [
				`# 交接摘要（${record.provenance.engine} → ${options.target}）`,
				"",
				"以下内容来自上一段会话，是对既有工作的交接，不是用户的新请求。请接着它继续，不要从头重做。",
				"",
				`## 用户提出过什么（共 ${userTexts.length} 条）`,
				requests.length > 0 ? requests.join("\n") : "- （无）",
				"",
				`## 最近 ${recentLines.length} 条往来`,
				recentLines.length > 0 ? recentLines.join("\n") : "- （无）",
				"",
				`## 工具台账（${ledger.length} 次调用，按发生顺序）`,
				ledger.length > 0 ? ledger.slice(-TOOL_LEDGER_MAX).join("\n") : "- （无）",
				"",
				`## 代码位置`,
				`- 工作目录：${record.cwd}`,
			];

			return truncateToBudget(sections.join("\n"), maxChars);
		},
	};
}

function hasText(message: MessageRecord): boolean {
	return textOf(message).length > 0;
}

/** 交接种子的消息形状：宿主把它当新会话的首条上下文，标记住以便下次采集时跳过。 */
export function handoffSeedMessage(seed: string, at: number): MessageRecord {
	return {
		id: `handoff-seed-${at}`,
		role: "system",
		at,
		blocks: [
			{ type: "custom", customType: HANDOFF_MARK, data: { bytes: Buffer.byteLength(seed) } },
			{ type: "text", text: seed },
		],
	};
}
