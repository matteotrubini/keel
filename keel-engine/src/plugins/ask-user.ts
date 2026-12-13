import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../../../server/core/contracts/tool-descriptions.js";
import { textResult } from "../runtime/tool-registry.js";

export interface AskUserQuestionOption {
	readonly label: string;
	readonly description?: string;
}

export interface AskUserQuestionItem {
	readonly id: string;
	readonly question: string;
	readonly header?: string;
	readonly options?: readonly AskUserQuestionOption[];
	readonly multiSelect?: boolean;
}

export interface AskUserPluginOptions {
	readonly ask: (
		questions: readonly AskUserQuestionItem[],
		signal: AbortSignal,
		sessionId: string,
	) => Promise<{ readonly answers: Record<string, string | string[]>; readonly cancelled?: boolean }>;
}

/**
 * 交互问卷插件（`ask_user_question`）：
 * 允许模型在不确定需求或存在多个设计分支时向用户发起结构化提问。
 */
export function createAskUserPlugin(options: AskUserPluginOptions): PluginDef {
	return {
		id: "plugin-ask-user",
		description: "Interactive user question tool (ask_user_question)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "ask_user_question",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.ask_user_question,
					parameters: {
						type: "object",
						properties: {
							questions: {
								type: "array",
								items: {
									type: "object",
									properties: {
										id: { type: "string" },
										question: { type: "string" },
										header: { type: "string" },
										multiSelect: { type: "boolean" },
										options: {
											type: "array",
											items: {
												type: "object",
												properties: {
													label: { type: "string" },
													description: { type: "string" },
												},
												required: ["label"],
											},
										},
									},
									required: ["question"],
								},
							},
						},
						required: ["questions"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const raw = Array.isArray(args.questions) ? args.questions : [];
						const questions: AskUserQuestionItem[] = raw.map((q, idx) => {
							const item = q as Record<string, unknown>;
							return {
								id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q${idx + 1}`,
								question: String(item.question ?? ""),
								...(typeof item.header === "string" ? { header: item.header } : {}),
								...(typeof item.multiSelect === "boolean" ? { multiSelect: item.multiSelect } : {}),
								...(Array.isArray(item.options) ? { options: item.options as AskUserQuestionOption[] } : {}),
							};
						});
						if (questions.length === 0) {
							return textResult("No questions provided.", true);
						}
						const res = await options.ask(questions, execCtx.signal, execCtx.sessionId);
						if (res.cancelled) {
							return textResult("User cancelled the question prompt.", true);
						}
						return textResult(JSON.stringify(res.answers, null, 2), false, res);
					},
				}),
			);
		},
	};
}
