/**
 * 会话门控的「设置变更判定」三件套（从 `engine-sessions.ts` 搬出的纯函数）。
 *
 * 三个判定只吃 `before` / `after` 两份设置快照，不碰会话、运行时与宿主：搬出来是为了让
 * `engine-sessions.ts` 回到 `core-boundaries` 的 600 行以内，判定口径一字未改。
 */
import type { ClientSettings } from "../settings-schema.js";

/** 门控相关的设置键（老实现 `applySharedSettings` 的 `changed(...)` 同一批）。 */
export const gatingKeysChanged = (before: Partial<ClientSettings>, after: Partial<ClientSettings>): boolean =>
	(
		[
			"disabledAgentTools",
			"toolOnDemandTools",
			"disabledPluginTools",
			"disabledPlugins",
			"toolPromptOverrides",
			"toolLazyLoading",
			"terminalToolsEnabled",
			"questionnaireEnabled",
		] as const
	).some((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));

export const pluginKeysChanged = (before: Partial<ClientSettings>, after: Partial<ClientSettings>): boolean =>
	(["disabledPluginTools", "disabledPlugins"] as const).some(
		(key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
	);

export const compactionKeysChanged = (before: Partial<ClientSettings>, after: Partial<ClientSettings>): boolean =>
	before.softCapTokens !== after.softCapTokens ||
	JSON.stringify(before.softCapByModel) !== JSON.stringify(after.softCapByModel);
