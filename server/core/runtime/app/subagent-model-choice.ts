/**
 * 子代理的模型与思考强度选择（从 `subagent-runtime.ts` 切出来守住 600 行预算；装配仍在运行时那边）。
 *
 * 顺序固定：`显式请求 → 模板 → 全局默认 → 派发者`；模型必须先于思考强度落到 SDK 会话上，
 * 这样思考强度才能按新模型能力收敛。
 */
import type { SubagentSpawnSpec, SubagentTemplateInfo } from "../domains/subagents/host.js";
import { parseModelId } from "../domains/models/project-memory.js";
import { applySubagentModelPolicy, normalizeSubagentModelId } from "../subagent-model-policy.js";
import type { TurnCapableSession } from "../contracts/session.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { SessionRegistry } from "./session-registry.js";

export interface SubagentModelChoiceDeps {
	runtime: ClientRuntime;
	sessions: SessionRegistry;
	/** 模板清单的单源投影（只留启用项）。 */
	templateRows(): readonly SubagentTemplateInfo[];
	sendWarning(text: string, textEn: string): void;
}

export interface SubagentModelChoice {
	applyModel(
		session: TurnCapableSession,
		ownerRuntime: ClientRuntime,
		parentId: string,
		spec: SubagentSpawnSpec,
	): Promise<void>;
	applyThinkingLevel(session: TurnCapableSession, parentId: string, spec: SubagentSpawnSpec): void;
}

export function createSubagentModelChoice(deps: SubagentModelChoiceDeps): SubagentModelChoice {
	const { runtime, sessions } = deps;
	const templateOf = (spec: SubagentSpawnSpec): SubagentTemplateInfo | undefined =>
		spec.templateName ? deps.templateRows().find((row) => row.name === spec.templateName) : undefined;
	const defaultModelOf = (ownerRuntime: ClientRuntime): string =>
		ownerRuntime.options.stateStore?.()?.getSettingsSnapshot(ownerRuntime.clientId)?.subagentDefaultModel?.trim() ||
		runtime.options.stateStore?.()?.getSettingsSnapshot(runtime.clientId)?.subagentDefaultModel?.trim() ||
		"";

	/**
	 * 失败语义（#1060）：
	 * - **显式指定**（`spec.model` 或模板的 `model`）解析不到 → 抛错，让派发失败，调用方拿到确定信号；
	 * - **继承来的默认值**（全局默认模型或派发者模型）解析不到 → warning + 跟随派发者模型（非退化）。
	 */
	const applyModel = async (
		session: TurnCapableSession,
		ownerRuntime: ClientRuntime,
		parentId: string,
		spec: SubagentSpawnSpec,
	): Promise<void> => {
		if (!session.setModel) return;
		const parentSession = (ownerRuntime.options.sessions ?? sessions).get(parentId)?.session;
		const resolve = ownerRuntime.options.resolveModel ?? runtime.options.resolveModel;
		const resolveOrThrow = async (wantedId: string, isExplicit: boolean) => {
			const parsed = parseModelId(wantedId);
			const resolved = parsed && resolve ? await resolve(parsed.provider, parsed.id) : undefined;
			if (!resolved) {
				if (isExplicit) {
					if (!parsed) {
						throw new Error(
							`子代理指定的模型 id 缺少供应商前缀：${wantedId}（应写成 provider/model，例如 liteLLM/${wantedId}）` +
								`\nSubagent model id is missing the provider prefix: ${wantedId} (expected format: provider/model, e.g. liteLLM/${wantedId})`,
						);
					}
					throw new Error(
						`子代理指定的模型不存在或供应商未注册：${wantedId}（用 /models 确认可用模型）` +
							`\nSubagent model not found or provider not registered: ${wantedId} (use /models to list available models)`,
					);
				}
				const err = new Error(`unavailable:${wantedId}`);
				err.name = "SubagentDefaultModelUnavailableError";
				throw err;
			}
			try {
				await session.setModel!(resolved);
			} catch (error) {
				if (isExplicit) {
					const reason = error instanceof Error ? error.message : String(error);
					throw new Error(
						`子代理指定的模型设置失败：${wantedId}（${reason}）` +
							`\nFailed to apply the requested subagent model: ${wantedId} (${reason})`,
					);
				}
				throw error;
			}
		};

		const result = await applySubagentModelPolicy({
			input: {
				requestedModel: normalizeSubagentModelId(spec.model),
				templateModel: normalizeSubagentModelId(templateOf(spec)?.model),
				defaultModel: normalizeSubagentModelId(defaultModelOf(ownerRuntime)),
			},
			tryApply: (wantedId, source) => resolveOrThrow(wantedId, source === "explicit"),
			onFallbackWarning: (_source, wantedId, error) => {
				if (error instanceof Error && error.name === "SubagentDefaultModelUnavailableError") {
					deps.sendWarning(
						`子代理默认模型不可用（将尝试跟随主对话）：${wantedId}`,
						`Subagent default model unavailable, falling back to parent: ${wantedId}`,
					);
					return;
				}
				const reason = error instanceof Error ? error.message : String(error);
				deps.sendWarning(
					`子代理模型设置失败（将尝试跟随主对话）：${wantedId}（${reason}）`,
					`Failed to set subagent model, falling back to parent: ${wantedId} (${reason})`,
				);
			},
		});
		if (result.appliedModel) return;

		if (!parentSession?.model) return;
		try {
			await session.setModel(parentSession.model);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			deps.sendWarning(
				`子代理继承主对话模型失败（将按默认模型运行）：${reason}`,
				`Failed to inherit parent model for subagent, keeping default: ${reason}`,
			);
		}
	};

	/**
	 * 子代理的思考强度：`显式请求 → 模板档位 → 派发者当前档位`（老实现 `agent-service.ts:2038` 同序）。
	 * 超出模型能力的档位由 SDK 自己收敛（`setThinkingLevel` 自带 clamp），收敛不算失败、不得发告警。
	 */
	const applyThinkingLevel = (session: TurnCapableSession, parentId: string, spec: SubagentSpawnSpec): void => {
		const parentLevel = runtime.options.sessions?.get(parentId)?.session.thinkingLevel;
		const wanted = spec.thinking?.trim() || templateOf(spec)?.thinkingLevel?.trim() || parentLevel;
		if (!wanted) return;
		try {
			session.setThinkingLevel?.(wanted);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			deps.sendWarning(
				`子代理思考强度设置失败（将按当前档位运行）：${wanted}（${reason}）`,
				`Failed to set subagent thinking level, keeping the current one: ${wanted} (${reason})`,
			);
		}
	};

	return { applyModel, applyThinkingLevel };
}
