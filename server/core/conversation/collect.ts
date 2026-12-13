/**
 * 消息收集器：适配器把引擎记录映射成规范消息时的唯一落点。
 *
 * 两个不变量在这里兜底：
 * - 时间单调（引擎按时间排序，同毫秒并列会打乱轮次）；
 * - 空内容不落（空壳消息会把 import 结果喂成「导入了一堆空白」）。
 */
import { LIMITS, type Block, type MessageRecord } from "./types.js";

export class MessageCollector {
	private readonly items: MessageRecord[] = [];
	private lastAt = 0;

	constructor(private readonly prefix: string) {}

	push(role: MessageRecord["role"], blocks: Block[], at: number, extra?: Partial<MessageRecord>): void {
		if (blocks.length === 0) return;
		const timestamp = at > this.lastAt ? at : this.lastAt + 1;
		this.lastAt = timestamp;
		this.items.push({
			id: `${this.prefix}-${this.items.length}`,
			role,
			at: timestamp,
			blocks,
			...extra,
		});
	}

	text(role: MessageRecord["role"], text: string, at: number, extra?: Partial<MessageRecord>): void {
		if (!text) return;
		this.push(role, [{ type: "text", text }], at, extra);
	}

	/** 工具结果：文本放第一个 text 块，关联与错误位放 toolResult 块。 */
	toolResult(callId: string, output: string, isError: boolean, at: number): void {
		if (!callId) return;
		const blocks: Block[] = [{ type: "toolResult", callId, ...(isError ? { isError: true } : {}) }];
		if (output) blocks.push({ type: "text", text: output });
		this.push("tool", blocks, at, { toolCallId: callId });
	}

	toArray(): MessageRecord[] {
		return this.items.slice(-LIMITS.messages);
	}
}

/** 取消息里的正文（工具结果消息的第一个 text 块）。 */
export function messageText(message: MessageRecord): string {
	for (const block of message.blocks) {
		if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
			return (block as { text: string }).text;
		}
	}
	return "";
}
