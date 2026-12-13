/**
 * 问卷桥：内核 `ask_user_question` 的问答形状 ↔ 宿主 UI 的形状。
 *
 * 为什么独立：这段是纯映射（问题列表 → `UiQuestion[]`，`QuestionResult` → 内核 answers），
 * 但原来埋在驱动里 45 行，只能靠端到端点击验证。抽出来后可以直接断言边界：
 * 取消 / 超时 / 空结果都当"未作答"、`custom` 文本与多选如何合并。
 *
 * 边界：不发起请求、不等待用户；管道（sink / 超时）由驱动负责。
 */
import type { AskUserQuestionItem } from "../../keel-engine/src/index.js";
import type { QuestionAnswer, UiQuestion } from "../protocol.js";
import type { QuestionResult } from "../pending-question.js";

export const CANCELLED = { answers: {}, cancelled: true } as const;

export function toUiQuestions(questions: readonly AskUserQuestionItem[]): UiQuestion[] {
	return questions.map((question) => ({
		id: question.id,
		question: question.question,
		...(question.header ? { header: question.header } : {}),
		...(question.multiSelect !== undefined ? { multiSelect: question.multiSelect } : {}),
		...(question.options
			? {
					options: question.options.map((option) => ({
						label: option.label,
						...(option.description ? { description: option.description } : {}),
					})),
				}
			: {}),
	}));
}

/**
 * `QuestionResult` → 内核 answers。
 * `custom` 自由文本优先与已选项合并（多选时追加，单选时替换），否则按选择数量决定标量还是数组。
 */
export function fromQuestionResult(result: QuestionResult | QuestionAnswer[] | undefined): {
	answers: Record<string, string | string[]>;
	cancelled: boolean;
} {
	const items = Array.isArray(result) ? result : [];
	// 取消 / 超时 / null 都归一到同一个回包：模型据此知道「用户没答」，而不是拿到空对象却以为答了空。
	if (!result || !Array.isArray(result) || items.length === 0) return CANCELLED;

	const answers: Record<string, string | string[]> = {};
	for (const item of items) {
		const selected = Array.isArray(item.selected) ? item.selected : [];
		const custom = (item.custom ?? "").trim();
		if (custom) {
			answers[item.id] = selected.length > 0 ? [...selected, custom] : custom;
		} else if (selected.length === 1) {
			answers[item.id] = selected[0]!;
		} else {
			answers[item.id] = selected;
		}
	}
	return { answers, cancelled: false };
}
