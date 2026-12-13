/**
 * keel 会话的**创建与工具策略**（从 `keel-driver.ts` 抽出的纯逻辑 + 一个薄工厂）。
 *
 * 为什么独立：这两件事是"引擎里关掉了哪些工具"的唯一判据，也是最容易被第二道门改歪的地方——
 * 宿主工具的上游已经按同一份配置筛过一次，引擎侧再筛一次就得**严格排除宿主工具**，
 * 否则 `toolBridgeByEngine.keel` 一旦与全局设置分叉，就会出现「设置页开着、引擎里关掉」的谎。
 *
 * 边界：不读设置存储、不启动插件；`settings` 由调用方给（可结构化成 `KeelPolicySettings`）。
 */
import {
	AgentSession,
	type ModelRef,
	type PluginHost,
	type ThinkingLevel,
	type ToolPolicy,
	type Transcript,
} from "../../keel-engine/src/index.js";

/** 策略只关心设置里这几项（`KeelRuntimeSettings` 结构性满足它）。 */
export interface KeelPolicySettings {
	readonly disabledAgentTools?: readonly string[];
	readonly disabledPluginTools?: readonly string[];
	readonly toolLazyLoading?: boolean;
	readonly toolOnDemandTools?: readonly string[];
	readonly codemodeMode?: string;
}

/**
 * 引擎侧禁用名单：只对**引擎原生工具**成立（宿主工具由上游筛过，这里必须放行）。
 * 三个来源去重：设置里的 agent 工具 / 插件工具 / 宿主额外禁用。
 */
export function resolveDisabledTools(input: {
	readonly settings: KeelPolicySettings;
	readonly hostToolNames: readonly string[];
	readonly extraDisabled?: readonly string[];
}): string[] {
	const hostNames = new Set(input.hostToolNames);
	return [
		...new Set([
			...(input.settings.disabledAgentTools ?? []),
			...(input.settings.disabledPluginTools ?? []),
			...(input.extraDisabled ?? []),
		]),
	].filter((name) => !hostNames.has(name));
}

/** 工具策略：禁用 + 延迟加载 + codemode-only（`AgentSession.setPolicy` 的输入）。 */
export function buildToolPolicy(input: {
	readonly settings: KeelPolicySettings;
	readonly disabled: readonly string[];
}): ToolPolicy {
	const onDemand = input.settings.toolLazyLoading ? [...(input.settings.toolOnDemandTools ?? [])] : [];
	const codemodeOnly = input.settings.codemodeMode === "only";
	return {
		...(input.disabled.length > 0 ? { disabled: [...input.disabled] } : {}),
		...(onDemand.length > 0 ? { onDemand } : {}),
		...(codemodeOnly ? { codemodeOnly: true } : {}),
	};
}

export interface KeelSessionInput {
	readonly id: string;
	readonly cwd: string;
	readonly host: PluginHost;
	/** 尚未解析出模型时给 `null`：会话会以 `pending/default` 起（后续 `setModel` 会补上）。 */
	readonly model: ModelRef | null;
	readonly thinkingLevel?: ThinkingLevel;
	readonly transcript: Transcript;
	readonly policy: ToolPolicy;
	readonly getContextSettings: () => {
		readonly softCapTokens?: number;
		readonly autoCompactionInstructions?: string;
	};
}

/** 建会话并把策略一次落齐（策略晚到会让首轮工具面与设置不一致）。 */
export function createKeelSession(input: KeelSessionInput): AgentSession {
	const session = new AgentSession({
		id: input.id,
		cwd: input.cwd,
		host: input.host,
		model: input.model ?? { provider: "pending", id: "default" },
		thinkingLevel: input.thinkingLevel,
		transcript: input.transcript,
		getContextSettings: input.getContextSettings,
	});
	session.setPolicy(input.policy);
	return session;
}
