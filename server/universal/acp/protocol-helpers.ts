import type { PromptAttachment, UiQuestion } from "../../protocol.js";
import type { QuestionResult } from "../../pending-question.js";
import type { AgentEventSink, AgentTurnUsage } from "../driver-base.js";
import { decodeInlineImage, describeCliAttachment } from "../universal-attachments.js";
import { toAcpMcpServers } from "../engine-mcp.js";
import type {
	AcpContentBlock,
	AcpElicitationCreateParams,
	AcpElicitationResult,
	AcpPermissionOption,
	AcpPermissionOutcome,
	AcpPermissionRequestParams,
	AcpUsagePayload,
} from "./types.js";

export { toAcpMcpServers };

export interface BuildAcpPromptOptions {
	/** Prepended on the first turn of a session when non-empty. */
	systemPromptAppendix?: string;
	/** Whether the current turn already belongs to an existing session. */
	hasExistingSession?: boolean;
	/** Human-readable driver label for image validation errors. */
	driverLabel?: string;
}

/**
 * Builds ACP `session/prompt` content blocks from prompt text and Keel attachments.
 * Inline images are emitted as native ACP `image` blocks; non-image attachments are
 * appended to the leading text block via `describeCliAttachment`.
 */
export function buildAcpPromptContent(
	prompt: string,
	attachments: readonly PromptAttachment[] | undefined,
	options: BuildAcpPromptOptions = {},
): AcpContentBlock[] {
	const input =
		!options.hasExistingSession && options.systemPromptAppendix
			? `${options.systemPromptAppendix}\n\n${prompt}`
			: prompt;
	const textBlock: { type: "text"; text: string } = { type: "text", text: input };
	const content: AcpContentBlock[] = [textBlock];
	const label = options.driverLabel ?? "ACP";

	for (const attachment of attachments ?? []) {
		if (attachment.imageData && !attachment.fileData && !attachment.uploadPath) {
			const image = decodeInlineImage(attachment);
			if (!image) throw new Error(`Unsupported ${label} image format`);
			content.push({ type: "image", data: image.data, mimeType: image.mimeType });
			continue;
		}
		const note = describeCliAttachment(attachment);
		if (note) textBlock.text += `\n${note}`;
	}
	return content;
}

interface NormalizedOption {
	label: string;
	value: unknown;
	description?: string;
	preview?: string;
}

const CLAUDE_OPTION_META_KEY = "_claude/askUserQuestionOption";

function extractOptionPreview(option: any): string | undefined {
	const metaPreview = option?._meta?.[CLAUDE_OPTION_META_KEY]?.preview;
	if (typeof metaPreview === "string" && metaPreview) return metaPreview;
	if (typeof option?.preview === "string" && option.preview) return option.preview;
	return undefined;
}

function extractSchemaOptions(property: Record<string, any>): NormalizedOption[] {
	const choices = Array.isArray(property.oneOf)
		? property.oneOf
		: Array.isArray(property.anyOf)
			? property.anyOf
			: Array.isArray(property.items?.oneOf)
				? property.items.oneOf
				: Array.isArray(property.items?.anyOf)
					? property.items.anyOf
					: undefined;
	if (Array.isArray(choices)) {
		return choices
			.filter((option: any) => typeof option?.title === "string")
			.map((option: any) => {
				const preview = extractOptionPreview(option);
				return {
					label: option.title as string,
					value: option.const !== undefined ? option.const : option.title,
					...(typeof option.description === "string" ? { description: option.description } : {}),
					...(preview ? { preview } : {}),
				};
			});
	}
	const enumValues = Array.isArray(property.enum) ? property.enum : property.items?.enum;
	if (Array.isArray(enumValues)) {
		const enumNames: unknown[] = Array.isArray(property.enumNames)
			? property.enumNames
			: Array.isArray(property.items?.enumNames)
				? property.items.enumNames
				: [];
		return enumValues
			.filter((value: unknown) => value !== undefined && value !== null)
			.map((value: unknown, index: number) => ({
				label: typeof enumNames[index] === "string" ? (enumNames[index] as string) : String(value),
				value,
			}));
	}
	return [];
}

const CODEX_OTHER_OPTION_LABEL = "None of the above";
const CODEX_OTHER_OPTION_DESC = "Provide a different answer in the note field.";

function isCodexNoteProperty(property: unknown): property is Record<string, any> {
	return Boolean(property && typeof property === "object" && (property as any)._meta?.codex?.role === "user_note");
}

function isClaudeCustomProperty(id: string, properties: Record<string, any>): boolean {
	if (!id.endsWith("_custom")) return false;
	const baseId = id.slice(0, -"_custom".length);
	return Boolean(baseId && baseId in properties);
}

function isCodexSyntheticOtherOption(property: Record<string, any>, option: NormalizedOption): boolean {
	return (
		property?._meta?.codex?.isOther === true &&
		option.label === CODEX_OTHER_OPTION_LABEL &&
		option.value === CODEX_OTHER_OPTION_LABEL &&
		option.description === CODEX_OTHER_OPTION_DESC
	);
}

function findCompanionNoteKey(questionId: string, properties: Record<string, any>): string | undefined {
	for (const [key, prop] of Object.entries(properties)) {
		if (isCodexNoteProperty(prop) && prop._meta?.codex?.questionId === questionId) return key;
	}
	const customKey = `${questionId}_custom`;
	if (customKey in properties) return customKey;
	const otherKey = `${questionId}_other`;
	if (otherKey in properties) return otherKey;
	return undefined;
}

/**
 * Converts an ACP `elicitation/create` JSON Schema (`requestedSchema`) into Keel `UiQuestion[]`.
 * Supports `oneOf`/`anyOf`, `enum`/`enumNames`, `items.oneOf`/`items.anyOf`/`items.enum` (multi-select),
 * option `preview` metadata (Claude), freeform string properties, companion `<id>_other` (Agy) /
 * `<id>_custom` (Claude) / Codex `_note` freeform fields, and strips Codex's synthetic
 * "None of the above" fallback choice when Keel's freeform input handles it.
 */
export function questionsFromAcpElicitation(schema: Record<string, any>, message?: string): UiQuestion[] {
	const properties = schema?.properties;
	if (!properties || typeof properties !== "object") return [];
	const entries = Object.entries(properties as Record<string, any>).filter(
		([id, value]) =>
			!id.endsWith("_other") &&
			!isClaudeCustomProperty(id, properties) &&
			Boolean(value && typeof value === "object") &&
			!isCodexNoteProperty(value),
	);
	const single = entries.length === 1;
	const trimmedMessage = typeof message === "string" ? message.trim() : "";
	const questions: UiQuestion[] = [];
	for (const [id, value] of entries) {
		const options = extractSchemaOptions(value).filter((option) => !isCodexSyntheticOtherOption(value, option));
		const multiSelect =
			value.type === "array" ||
			Array.isArray(value.items?.oneOf) ||
			Array.isArray(value.items?.anyOf) ||
			Array.isArray(value.items?.enum);
		const isClaudeShape = `${id}_custom` in properties;
		const title = typeof value.title === "string" && value.title.trim() ? value.title.trim() : "";
		const description =
			typeof value.description === "string" && value.description.trim() ? value.description.trim() : "";
		let questionText: string;
		let header: string | undefined;
		let detail: string | undefined;
		if (isClaudeShape) {
			if (single && !description && trimmedMessage) {
				questionText = trimmedMessage;
				header = title || undefined;
			} else if (description) {
				questionText = description;
				header = title || undefined;
			} else {
				questionText = title || trimmedMessage || id;
			}
		} else {
			questionText = title || (single && trimmedMessage ? trimmedMessage : id);
			detail = description || undefined;
		}
		questions.push({
			id,
			question: questionText,
			...(header ? { header } : {}),
			...(detail ? { detail } : {}),
			options: options.map(({ label, description: optDesc, preview }) => ({
				label,
				...(optDesc ? { description: optDesc } : {}),
				...(preview ? { preview } : {}),
			})),
			...(multiSelect ? { multiSelect: true } : {}),
		});
	}
	return questions;
}

/**
 * 用户「驳回并附言」的附言。
 *
 * ACP elicitation **只有 `accept` 会读 `content`**（协议原文："It is only meaningful for `accept`.
 * Receivers ignore it for `decline` and `cancel`."），也没有 `reason` 字段 —— 把带附言的驳回映射成
 * `cancel` 就等于把附言丢掉，模型只看到「问卷被取消」。所以这一种驳回必须伪装成「已提交的自由文本
 * 答案」（与 CLI-stdio 路径 #1143 的 `allow` + `answers` 同一语义）。
 *
 * 无附言的取消 / 超时 / abort 不在此列，仍走 `cancel`。
 */
export function acpUserNote(result: QuestionResult): string {
	if (!result || typeof result !== "object" || Array.isArray(result)) return "";
	if (!("cancelled" in result) || result.userNote !== true) return "";
	const reason = typeof result.reason === "string" ? result.reason.trim() : "";
	return reason ? `[User dismissed with note] ${reason}` : "";
}

/** Maps a Keel `QuestionResult` back into an ACP `elicitation/create` `content` object. */
export function acpElicitationContent(
	questions: readonly UiQuestion[],
	schema: Record<string, any>,
	result: QuestionResult,
): Record<string, unknown> {
	const note = acpUserNote(result);
	if (note) {
		const first = questions[0];
		// 没有解析出问题就等于没有地方落笔：宁可让调用方回 cancel，也不要一个空的 accept。
		if (!first) return {};
		const properties = (schema?.properties ?? {}) as Record<string, any>;
		return { [findCompanionNoteKey(first.id, properties) ?? first.id]: note };
	}
	if (result === null || (typeof result === "object" && !Array.isArray(result))) return {};
	const content: Record<string, unknown> = {};
	const properties = (schema?.properties ?? {}) as Record<string, any>;
	for (const question of questions) {
		const answer = result.find((item) => item.id === question.id);
		if (!answer) continue;
		const property = properties[question.id];
		const options = property && typeof property === "object" ? extractSchemaOptions(property) : [];
		const selected = answer.selected
			.map((label) => options.find((option) => option.label === label)?.value)
			.filter((value: unknown) => value !== undefined);
		const custom = answer.custom?.trim() ?? "";
		if (selected.length > 0) {
			content[question.id] = question.multiSelect ? selected : selected[0];
		} else if (options.length === 0 && custom) {
			content[question.id] = custom;
			continue;
		} else if (
			custom &&
			property &&
			typeof property === "object" &&
			options.some((option) => isCodexSyntheticOtherOption(property, option))
		) {
			content[question.id] = CODEX_OTHER_OPTION_LABEL;
		}
		if (custom) {
			const noteKey = findCompanionNoteKey(question.id, properties);
			if (noteKey) {
				content[noteKey] = custom;
			} else if (options.length > 0) {
				content[`${question.id}_other`] = custom;
			} else if (!(question.id in content)) {
				content[question.id] = custom;
			}
		}
	}
	return content;
}

/** Formats Keel questionnaire answers as a plain-text follow-up reply for async elicitations. */
export function formatAcpQuestionAnswersText(questions: readonly UiQuestion[], result: QuestionResult): string {
	const note = acpUserNote(result);
	if (note) {
		const first = questions[0];
		return first ? `> ${first.question}\n\n${note}` : note;
	}
	if (result === null || (typeof result === "object" && !Array.isArray(result))) return "";
	const blocks: string[] = [];
	for (const question of questions) {
		const answer = result.find((item) => item.id === question.id);
		if (!answer) continue;
		const parts = answer.selected.filter((label) => typeof label === "string" && label.trim().length > 0);
		if (answer.custom?.trim()) parts.push(answer.custom.trim());
		if (parts.length === 0) continue;
		blocks.push(`> ${question.question}\n\n${parts.join("\n\n")}`);
	}
	return blocks.join("\n\n");
}

/** Collects user answers for an ACP `elicitation/create` request via `sink.onAskUserQuestions`. */
export async function askAcpElicitationQuestions(
	params: AcpElicitationCreateParams,
	sink: AgentEventSink,
	controller: AbortController,
): Promise<{ questions: UiQuestion[]; schema: Record<string, any>; result: QuestionResult }> {
	const schema = params.requestedSchema ?? {};
	const questions = questionsFromAcpElicitation(schema, params.message);
	let result: QuestionResult = null;
	if (typeof sink.onAskUserQuestions === "function" && questions.length > 0 && !controller.signal.aborted) {
		result = await new Promise<QuestionResult>((resolve) => {
			const done = (value: QuestionResult) => {
				controller.signal.removeEventListener("abort", abort);
				resolve(value);
			};
			const abort = () => done(null);
			controller.signal.addEventListener("abort", abort, { once: true });
			void sink.onAskUserQuestions!(questions, controller.signal).then(done, () => done(null));
		});
	}
	return { questions, schema, result };
}

/** Runs an ACP `elicitation/create` server request through `sink.onAskUserQuestions`. */
export async function handleAcpElicitationRequest(
	params: AcpElicitationCreateParams,
	sink: AgentEventSink,
	controller: AbortController,
): Promise<AcpElicitationResult> {
	const { questions, schema, result } = await askAcpElicitationQuestions(params, sink, controller);
	if (result === null || (typeof result === "object" && !Array.isArray(result))) {
		const content = acpElicitationContent(questions, schema, result);
		return Object.keys(content).length > 0 ? { action: "accept", content } : { action: "cancel" };
	}
	return { action: "accept", content: acpElicitationContent(questions, schema, result) };
}

/** Extracts a tool name from an ACP `tool_call` or `tool_call_update` payload. */
export function extractAcpToolName(update: Record<string, any>): string {
	if (typeof update.name === "string" && update.name) return update.name;
	if (typeof update.title === "string" && update.title) return update.title;
	if (typeof update.kind === "string" && update.kind) return update.kind;
	return "tool";
}

/** Extracts tool arguments from an ACP `tool_call` or `tool_call_update` payload. */
export function extractAcpToolArgs(update: Record<string, any>): Record<string, unknown> {
	if (update.args && typeof update.args === "object" && !Array.isArray(update.args)) {
		return update.args as Record<string, unknown>;
	}
	if (update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)) {
		return update.rawInput as Record<string, unknown>;
	}
	const fallback: Record<string, unknown> = {};
	const firstLoc = Array.isArray(update.locations) ? update.locations[0] : undefined;
	if (firstLoc && typeof firstLoc === "object" && typeof firstLoc.path === "string" && firstLoc.path) {
		fallback.path = firstLoc.path;
	}
	if (typeof update.title === "string" && update.title.trim()) {
		const name = extractAcpToolName(update);
		if (update.title !== name) fallback.title = update.title.trim();
	}
	return fallback;
}

function renderAcpToolContentItem(item: any): string {
	if (!item || typeof item !== "object") return "";
	if (typeof item.content?.text === "string") return item.content.text;
	if (typeof item.text === "string") return item.text;
	if (item.type === "content" && item.content?.type === "resource_link") {
		if (typeof item.content.uri === "string" && item.content.uri) return item.content.uri;
		if (typeof item.content.name === "string" && item.content.name) return item.content.name;
	}
	if (item.type === "diff" && typeof item.path === "string") {
		const newText = typeof item.newText === "string" ? item.newText : "";
		return newText ? `[diff ${item.path}]\n${newText}` : `[diff ${item.path}]`;
	}
	if (item.type === "resource" && typeof item.resource?.text === "string") {
		return item.resource.text;
	}
	return "";
}

/**
 * Text of an ACP compaction summary (`CompactionUpdate.summary` or one
 * `CompactionSummaryChunk.content`). Not every content block is displayable text;
 * the same renderer as tool output decides what earns a place in the summary.
 */
export function acpCompactionSummaryText(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks.map(renderAcpToolContentItem).filter(Boolean).join("\n").trim();
}

function extractAcpMetaOutput(update: Record<string, any>): string {
	const meta = update._meta;
	if (!meta || typeof meta !== "object") return "";
	const termData = (meta as Record<string, any>).terminal_output_delta?.data;
	if (typeof termData === "string" && termData.length > 0) return termData;
	const mcpData = (meta as Record<string, any>).mcp_output_delta?.data;
	if (typeof mcpData === "string" && mcpData.length > 0) return mcpData;
	return "";
}

/** Whether `rawOutput` only carries an exit-code wrapper (e.g. Codex non-terminal `commandEnd`). */
export function isAcpExitCodeOnlyOutput(update: Record<string, any>): boolean {
	if (Array.isArray(update.content) && update.content.length > 0) return false;
	if (extractAcpMetaOutput(update)) return false;
	const raw = update.rawOutput;
	return Boolean(
		raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 1 && "exit_code" in raw,
	);
}

/** Extracts tool output / error fields from an ACP `tool_call_update` payload. */
export function extractAcpToolOutput(
	update: Record<string, any>,
	driverLabel = "ACP",
): { output?: string; error?: string } {
	const content = Array.isArray(update.content)
		? update.content.map(renderAcpToolContentItem).filter(Boolean).join("\n")
		: "";
	const metaDelta = extractAcpMetaOutput(update);
	let rawOutputText: unknown = update.output;
	if (update.rawOutput !== undefined) {
		if (typeof update.rawOutput === "string") {
			rawOutputText = update.rawOutput;
		} else if (
			update.rawOutput &&
			typeof update.rawOutput === "object" &&
			!Array.isArray(update.rawOutput) &&
			typeof (update.rawOutput as Record<string, unknown>).output === "string"
		) {
			rawOutputText = (update.rawOutput as Record<string, unknown>).output;
		} else {
			rawOutputText = JSON.stringify(update.rawOutput);
		}
	}
	const output = content || metaDelta || rawOutputText;
	return {
		...(output !== undefined ? { output: typeof output === "string" ? output : JSON.stringify(output) } : {}),
		...(update.status === "failed" || update.error
			? {
					error: String(update.error?.message ?? update.error ?? `${driverLabel} ${extractAcpToolName(update)} failed`),
				}
			: {}),
	};
}

/**
 * `session/prompt` 的用量与同一回合 `usage_update` 的上下文信息。
 */
export interface AcpUsageOptions {
	/** `usage_update.size`：引擎报的上下文窗口。 */
	contextWindow?: number;
	/** `usage_update.used`：最近一次 API 调用的 prompt+output，即上下文占用。 */
	contextUsed?: number;
	/** `usage_update.cost`：会话累计成本读数（不是本回合增量）。 */
	cost?: { amount?: number; currency?: string };
	/**
	 * 适配器报的 `inputTokens` 是否已经包含缓存计数（默认 true = 含）。
	 *
	 * agy（Gemini 的 `promptTokenCount` 含 cached）需要再减一次；claude 与 codex 适配器
	 * 已经减过了（Anthropic 的 `input_tokens` 不含缓存计数，codex-acp 的 `toTokenCount()`
	 * 也自己减了 `cachedInputTokens` + `cacheWriteInputTokens`），再减一次就会把输入 token
	 * 少算成 `input - cached`。
	 */
	inputIncludesCache?: boolean;
}

/**
 * Converts ACP `session/prompt` usage (+ the turn's `usage_update`) into `AgentTurnUsage`.
 *
 * Context occupancy comes from `usage_update.used` — the *last* API call's
 * prompt+output. `usage.totalTokens` is the turn's accumulated spend across every
 * tool-call iteration, so it is only a fallback: as occupancy it would count the
 * same conversation prefix once per iteration and inflate the bar.
 */
export function parseAcpUsage(
	resultUsage: AcpUsagePayload | undefined,
	options: AcpUsageOptions = {},
): AgentTurnUsage | undefined {
	const { contextWindow, contextUsed, cost, inputIncludesCache = true } = options;
	if (!resultUsage && !contextWindow && contextUsed === undefined && !cost) return undefined;
	const u = resultUsage ?? {};
	const cached = Number(u.cachedReadTokens ?? 0);
	const rawInput = Number(u.inputTokens ?? 0);
	const costUSD = acpCostOf(cost);
	const usage: AgentTurnUsage = {
		inputTokens: Math.max(0, inputIncludesCache ? rawInput - cached : rawInput),
		cacheReadTokens: cached,
		...(u.cachedWriteTokens ? { cacheWriteTokens: Number(u.cachedWriteTokens) } : {}),
		outputTokens: Number(u.outputTokens ?? 0),
		...(typeof contextUsed === "number" && Number.isFinite(contextUsed)
			? { contextTokens: contextUsed }
			: typeof u.totalTokens === "number"
				? { contextTokens: u.totalTokens }
				: {}),
		...(contextWindow ? { contextWindow } : {}),
		...(costUSD !== undefined ? { costUSD, costBasis: "cumulative" as const } : {}),
	};
	return usage;
}

/**
 * `usage_update.cost` 是引擎**会话累计**成本（claude 适配器直接用 CLI 的 `total_cost_usd`）。
 * 只认 USD：其它币种没法定价，宁可不报也不要错算。
 */
function acpCostOf(cost: AcpUsageOptions["cost"]): number | undefined {
	const amount = cost?.amount;
	if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return undefined;
	const currency = (cost?.currency ?? "USD").trim().toUpperCase();
	return currency === "USD" ? amount : undefined;
}

/** Selects the best matching ACP permission option for an approve/deny decision. */
export function pickAcpPermissionOption(
	options: readonly AcpPermissionOption[] | undefined,
	decision: "approve" | "edit" | "deny",
): string | undefined {
	if (!Array.isArray(options) || options.length === 0) return undefined;
	const preferredKinds = decision === "deny" ? ["reject_once", "reject_always"] : ["allow_once", "allow_always"];
	for (const kind of preferredKinds) {
		const match = options.find((opt) => opt.kind === kind && typeof opt.optionId === "string" && opt.optionId);
		if (match) return match.optionId;
	}
	// deny 不兜底：没有 reject_* 就回 cancelled，绝不能拿 allow_* 当拒绝。
	if (decision === "deny") return undefined;
	// 批准也不兜到 reject_* 上：审核了放行、引擎却按拒绝执行，是同一种谎的两面。
	// 只有「没说 kind」的选项（老适配器 / 自定义 kind）才允许当兜底。
	return options.find(
		(opt) =>
			typeof opt.optionId === "string" &&
			Boolean(opt.optionId) &&
			opt.kind !== "reject_once" &&
			opt.kind !== "reject_always",
	)?.optionId;
}

/** Formats an ACP `session/request_permission` response from a host approval decision. */
export function formatAcpPermissionResponse(
	params: AcpPermissionRequestParams,
	decision: "approve" | "edit" | "deny" | "cancel",
): { outcome: AcpPermissionOutcome } {
	if (decision === "cancel") return { outcome: { outcome: "cancelled" } };
	const optionId = pickAcpPermissionOption(params.options, decision);
	if (!optionId) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId } };
}
