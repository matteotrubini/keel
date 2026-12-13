import { isNativeCliEngineId } from "./core/runtime/engine-catalog.js";
import { defaultDisabledAgentTools, normalizeDisabledAgentTools } from "./core/runtime/tool-catalog.js";
import { normalizeDisabledPluginTools } from "./core/runtime/settings-normalize.js";
import type { ToolBridgeEngineId, ToolBridgeSettingsPatch, UiToolBridgeConfig } from "./protocol.js";
import type { ClientSettings } from "./core/runtime/settings-schema.js";

export const TOOL_BRIDGE_ENGINES: readonly ToolBridgeEngineId[] = [
	"claude",
	"codex",
	"agy",
	"opencode",
	"dsh",
	"durable",
];

export function isToolBridgeEngineId(value: unknown): value is ToolBridgeEngineId {
	return isNativeCliEngineId(value) && value !== "pi";
}

function bridgePluginNames(value: unknown): string[] {
	return normalizeDisabledPluginTools(value).filter((name) => !name.startsWith("mcp__"));
}

export function normalizeToolBridgeConfig(value: unknown, fallback: UiToolBridgeConfig): UiToolBridgeConfig {
	const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
		disabledHostTools:
			raw.disabledHostTools === undefined
				? [...fallback.disabledHostTools]
				: normalizeDisabledAgentTools(raw.disabledHostTools),
		disabledPluginTools:
			raw.disabledPluginTools === undefined
				? [...fallback.disabledPluginTools]
				: bridgePluginNames(raw.disabledPluginTools),
	};
}

export function normalizeToolBridgeByEngine(
	value: unknown,
	fallback: UiToolBridgeConfig,
): Partial<Record<ToolBridgeEngineId, UiToolBridgeConfig>> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const raw = value as Record<string, unknown>;
	const out: Partial<Record<ToolBridgeEngineId, UiToolBridgeConfig>> = {};
	for (const engine of TOOL_BRIDGE_ENGINES) {
		if (!Object.hasOwn(raw, engine)) continue;
		out[engine] = normalizeToolBridgeConfig(raw[engine], fallback);
	}
	return out;
}

export function legacyToolBridgeConfig(settings?: Partial<ClientSettings> | null): UiToolBridgeConfig {
	return {
		enabled: settings?.internalMcpEnabled !== false,
		disabledHostTools:
			settings?.disabledAgentTools === undefined
				? defaultDisabledAgentTools()
				: normalizeDisabledAgentTools(settings.disabledAgentTools),
		disabledPluginTools: bridgePluginNames(settings?.disabledPluginTools),
	};
}

export function resolveToolBridgeConfig(
	settings: Partial<ClientSettings> | null | undefined,
	engine: ToolBridgeEngineId,
): UiToolBridgeConfig {
	const fallback = legacyToolBridgeConfig(settings);
	return normalizeToolBridgeConfig(settings?.toolBridgeByEngine?.[engine], fallback);
}

export function mergeToolBridgeConfig(current: UiToolBridgeConfig, patch: ToolBridgeSettingsPatch): UiToolBridgeConfig {
	return normalizeToolBridgeConfig(patch, current);
}
