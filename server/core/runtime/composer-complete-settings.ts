export const DEFAULT_COMPOSER_COMPLETE_PROMPT = [
	"你是聊天输入框的智能续写助手。根据当前对话上下文、工作区背景和用户提供的参考依据，自然续写用户正在输入的文本。",
	"规则：",
	"1. 只输出续写部分，不要重复用户已经输入的文字。",
	"2. 不要加引号、前缀、解释或 Markdown 代码块包裹。",
	"3. 保持简洁自然，通常 1~2 句话即可；如果无法合理续写，输出空字符串。",
].join("\n");

export const MAX_COMPOSER_COMPLETE_PROMPT_LENGTH = 16_384;
export const MAX_COMPOSER_COMPLETE_REFERENCE_LENGTH = 16_384;
export const DEFAULT_COMPOSER_COMPLETE_MIN_CHARS = 2;
export const MIN_COMPOSER_COMPLETE_MIN_CHARS = 0;
export const MAX_COMPOSER_COMPLETE_MIN_CHARS = 20;

export type ComposerCompleteContextScope = "off" | "recent" | "last_assistant";

const CONTEXT_SCOPES = new Set<ComposerCompleteContextScope>(["off", "recent", "last_assistant"]);

export interface ComposerCompleteSettings {
	composerCompleteEnabled: boolean;
	composerCompleteModel: string | null;
	composerCompleteMinChars: number;
	composerCompleteAutoContinue: boolean;
	composerCompletePrompt: string;
	composerCompleteReference: string;
	composerCompleteContextScope: ComposerCompleteContextScope;
	composerCompleteWorkspaceContext: boolean;
}

export function isComposerCompleteModel(value: unknown): value is string {
	return typeof value === "string" && /^[^\s/]+\/\S+$/.test(value) && value.length <= 512;
}

export function normalizeComposerCompleteSettings(
	value: Partial<Record<keyof ComposerCompleteSettings, unknown>>,
): ComposerCompleteSettings {
	const model = typeof value.composerCompleteModel === "string" ? value.composerCompleteModel.trim() : null;
	const prompt = value.composerCompletePrompt;
	const reference = value.composerCompleteReference;
	const rawMinChars = value.composerCompleteMinChars;
	const minChars =
		typeof rawMinChars === "number" && Number.isFinite(rawMinChars)
			? Math.min(MAX_COMPOSER_COMPLETE_MIN_CHARS, Math.max(MIN_COMPOSER_COMPLETE_MIN_CHARS, Math.round(rawMinChars)))
			: DEFAULT_COMPOSER_COMPLETE_MIN_CHARS;
	return {
		composerCompleteEnabled: typeof value.composerCompleteEnabled === "boolean" ? value.composerCompleteEnabled : true,
		composerCompleteModel: isComposerCompleteModel(model) ? model : null,
		composerCompleteMinChars: minChars,
		composerCompleteAutoContinue:
			typeof value.composerCompleteAutoContinue === "boolean" ? value.composerCompleteAutoContinue : false,
		composerCompletePrompt:
			typeof prompt === "string" && prompt.trim() && prompt.length <= MAX_COMPOSER_COMPLETE_PROMPT_LENGTH
				? prompt
				: DEFAULT_COMPOSER_COMPLETE_PROMPT,
		composerCompleteReference:
			typeof reference === "string" && reference.length <= MAX_COMPOSER_COMPLETE_REFERENCE_LENGTH ? reference : "",
		composerCompleteContextScope: CONTEXT_SCOPES.has(value.composerCompleteContextScope as ComposerCompleteContextScope)
			? (value.composerCompleteContextScope as ComposerCompleteContextScope)
			: "recent",
		composerCompleteWorkspaceContext:
			typeof value.composerCompleteWorkspaceContext === "boolean" ? value.composerCompleteWorkspaceContext : true,
	};
}

export function mergeComposerCompleteSettings(
	current: Partial<Record<keyof ComposerCompleteSettings, unknown>>,
	patch: Partial<Record<keyof ComposerCompleteSettings, unknown>>,
): ComposerCompleteSettings {
	const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
	return normalizeComposerCompleteSettings({ ...current, ...defined });
}
