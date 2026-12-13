/**
 * 一轮输入的**内容拼装**：文本 + 附件（图片 / 引用消息 / 文件内容 / 文件引用）→ 引擎输入。
 *
 * 为什么独立：这是"用户写了什么"变成"模型看到什么"的唯一映射，`sendPrompt` 与 `steer` 共用；
 * 顺序（正文在前、图片作为独立块、引用与文件拍进正文）一旦分叉，轮中注入与正常发送就会不一致。
 *
 * 边界：不读磁盘、不做大小校验（附件体积由宿主上传层把关）；无附件时返回 `string`（不包装成块）。
 */
import type { AgentSession, CoreContentBlock, ModelRef } from "../../keel-engine/src/index.js";
import type { AgentEventSink, SteerOutcome } from "../universal/driver-base.js";
import type { PromptAttachment } from "../protocol.js";
import { bridgeSessionToSink } from "./keel-sink-bridge.js";

export function buildUserContent(
	prompt: string,
	attachments?: readonly PromptAttachment[],
): string | readonly CoreContentBlock[] {
	if (!attachments || attachments.length === 0) return prompt;

	const blocks: CoreContentBlock[] = [];
	const textParts: string[] = [];
	if (prompt.trim()) textParts.push(prompt);

	for (const att of attachments) {
		if (att.imageData && att.mimeType?.startsWith("image/")) {
			// data URL 前缀会进模型输入：只留 base64 本体。
			const cleanBase64 = att.imageData.replace(/^data:[^;]+;base64,/, "");
			blocks.push({ type: "image", data: cleanBase64, mimeType: att.mimeType });
			continue;
		}
		if (att.quote?.text) {
			textParts.push(`[Quoted ${att.quote.role} message]\n${att.quote.text}`);
			continue;
		}
		if (att.fileData) {
			textParts.push(`[Attachment: ${att.name ?? att.path}]\n${att.fileData}`);
			continue;
		}
		if (att.path) {
			const range = att.lines ? ` (lines ${att.lines.start}-${att.lines.end})` : "";
			textParts.push(`[Referenced file: ${att.path}${range}]`);
		}
	}

	const combinedText = textParts.join("\n\n");
	if (blocks.length === 0) return combinedText || prompt;
	// 只有图片的轮次不能是空文本块（部分供应商会拒），给个占位。
	return [{ type: "text", text: combinedText || "(image attachment)" }, ...blocks];
}

export interface KeelTurnInput {
	readonly session: AgentSession;
	readonly sink: AgentEventSink;
	/** 本轮模型：调用方解析后传进来（模型回退发生在驱动侧，不在时序里）。 */
	readonly model: ModelRef;
	readonly prompt: string;
	readonly attachments?: readonly PromptAttachment[];
	/** 宿主工具（审批 / 问卷）需要知道"当前是哪一轮的 sink"；结束要还原。 */
	readonly setActiveSink: (sink: AgentEventSink | null) => void;
}

/**
 * 跑一轮：接 sink → 提交 → 结果判定 → 计量收尾 → 解绑。
 *
 * 顺序不可换：`setActiveSink` 必须在 `submit` 之前（问卷/审批可能在第一个工具调用前就来），
 * 解绑必须在 `finishTurn` 之后（用量由 meter 在结束时结算，晚读会少一轮）。
 * 错误只报给 sink、不向上抛：驱动层把"一轮失败"当事件，不当异常。
 */
export async function runKeelTurn(input: KeelTurnInput): Promise<void> {
	const { session, sink } = input;
	input.setActiveSink(sink);
	const detachSink = bridgeSessionToSink(session, sink);
	try {
		const result = await session.submit(buildUserContent(input.prompt, input.attachments));
		if (result.finalMessage?.stopReason === "error" && result.finalMessage.errorMessage) {
			sink.onError(result.finalMessage.errorMessage);
		} else if (result.maxStepsReached) {
			sink.onError(`Reached max tool steps limit (${result.steps}).`);
		}
		const usage = session.meter.finishTurn();
		sink.onTurnComplete({
			model: `${input.model.provider}/${input.model.id}`,
			...(usage ? { usage } : {}),
		});
	} catch (error) {
		sink.onError(error instanceof Error ? error : String(error));
	} finally {
		detachSink();
		input.setActiveSink(null);
	}
}

/**
 * 轮中注入：走同一条投递门（`submit(…, "steer")`），不是旁路开关。
 *
 * 相位判定与投递必须在**同一拍**完成（中间没有 await）：否则一轮刚好收口时会变成
 * 「回执已注入、实际开了新一轮」，宿主又回落一次，同一段话会被投两遍。
 */
export async function steerKeelSession(
	session: AgentSession | null,
	prompt: string,
	attachments?: readonly PromptAttachment[],
): Promise<SteerOutcome> {
	if (!session || session.currentPhase !== "running") return "idle";
	await session.submit(buildUserContent(prompt, attachments), "steer");
	return "injected";
}
