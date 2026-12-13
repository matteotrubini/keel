/**
 * 子代理模型选择的单源策略（pi 引擎与 universal 引擎共用）。
 *
 * 优先级：`显式请求 (requestedModel / templateModel)` → `全局默认 (defaultModel)` → `派发者模型 (parentModel)`。
 * 失败语义（#1060 / #1079 / #1108）：
 * - 显式指定失败 → 抛错（fail-closed）；
 * - 继承来源（全局默认或派发者模型）失败 → 告警并继续向下回退；
 * - 空白或字面量 `"default"` 统一视作未指定，不传给 `setModel`。
 */

export type SubagentModelSource = "explicit" | "default" | "parent";

export interface SubagentModelSelectionInput {
	requestedModel?: string | null;
	templateModel?: string | null;
	defaultModel?: string | null;
	parentModel?: string | null;
}

export interface SubagentModelApplyResult {
	appliedModel: string | null;
	source: SubagentModelSource | null;
}

/** 归一化模型 ID：空白或字面量 `"default"` 均视作未指定（`null`）。 */
export function normalizeSubagentModelId(raw: string | null | undefined): string | null {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed === "default") return null;
	return trimmed;
}

export interface ApplySubagentModelPolicyOptions {
	input: SubagentModelSelectionInput;
	tryApply(modelId: string, source: SubagentModelSource): Promise<void>;
	onFallbackWarning(source: "default" | "parent", modelId: string, error: unknown): void;
}

/**
 * 按统一优先级与失败语义尝试应用子代理模型。
 * 返回最终生效的模型 ID 与来源；若全部未指定或非显式项均回退，则返回 `{ appliedModel: null, source: null }`。
 */
export async function applySubagentModelPolicy(
	opts: ApplySubagentModelPolicyOptions,
): Promise<SubagentModelApplyResult> {
	const { input, tryApply, onFallbackWarning } = opts;
	const explicitId = normalizeSubagentModelId(input.requestedModel) ?? normalizeSubagentModelId(input.templateModel);
	if (explicitId) {
		await tryApply(explicitId, "explicit");
		return { appliedModel: explicitId, source: "explicit" };
	}

	const defaultId = normalizeSubagentModelId(input.defaultModel);
	const parentId = normalizeSubagentModelId(input.parentModel);

	if (defaultId) {
		try {
			await tryApply(defaultId, "default");
			return { appliedModel: defaultId, source: "default" };
		} catch (error) {
			onFallbackWarning("default", defaultId, error);
		}
	}

	if (parentId && parentId !== defaultId) {
		try {
			await tryApply(parentId, "parent");
			return { appliedModel: parentId, source: "parent" };
		} catch (error) {
			onFallbackWarning("parent", parentId, error);
		}
	}

	return { appliedModel: null, source: null };
}
