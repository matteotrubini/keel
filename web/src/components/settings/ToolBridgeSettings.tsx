import { useMemo, useState } from "react";
import { useT } from "../../i18n";
import { HostIcon } from "../../host-icon";
import { getAgentToolEntry } from "../../../../server/core/runtime/tool-catalog";
import { applyFlowState } from "../../tool-inventory";
import type { ToolBridgeSettingsPatch, UiBridgedToolInfo, UiToolBridgeConfig, UiToolBridgeState } from "../../types";
import { HintTip } from "../HintTip";
import { ToggleRow } from "./ToggleRow";

const GROUPS = [
	{ source: "host", titleKey: "toolBridgeHostTools" },
	{ source: "plugin", titleKey: "toolBridgePluginTools" },
	{ source: "engine", titleKey: "toolBridgeNativeTools" },
] as const;

const SOURCE_LABEL_KEYS = {
	host: "toolBridgeSourceHost",
	plugin: "toolBridgeSourcePlugin",
	engine: "toolBridgeSourceNative",
} as const;

export function isToolBridgeToolEnabled(tool: UiBridgedToolInfo, config: UiToolBridgeConfig): boolean {
	if (tool.source === "engine") return true;
	const disabled = tool.source === "host" ? config.disabledHostTools : config.disabledPluginTools;
	return !disabled.includes(tool.name);
}

export function toggleToolBridgeTool(
	tool: UiBridgedToolInfo,
	enabled: boolean,
	state: UiToolBridgeState,
): ToolBridgeSettingsPatch {
	if (tool.source === "engine") {
		return {
			engine: state.engine,
			enabled: state.enabled,
			disabledHostTools: [...state.disabledHostTools],
			disabledPluginTools: [...state.disabledPluginTools],
		};
	}
	const next = applyFlowState(tool.name, enabled ? "resident" : "off", {
		disabled: new Set(state.disabledHostTools),
		disabledPlugin: new Set(state.disabledPluginTools),
		onDemand: new Set(),
		isPlugin: tool.source === "plugin",
	});
	return {
		engine: state.engine,
		enabled: state.enabled,
		disabledHostTools: next.disabled,
		disabledPluginTools: next.disabledPlugin,
	};
}

export function setToolBridgeToolsEnabled(
	tools: readonly UiBridgedToolInfo[],
	enabled: boolean,
	state: UiToolBridgeState,
): ToolBridgeSettingsPatch {
	let next: ToolBridgeSettingsPatch = {
		engine: state.engine,
		enabled: state.enabled,
		disabledHostTools: [...state.disabledHostTools],
		disabledPluginTools: [...state.disabledPluginTools],
	};
	for (const tool of tools) {
		if (tool.source === "engine") continue;
		next = toggleToolBridgeTool(tool, enabled, {
			...state,
			disabledHostTools: next.disabledHostTools ?? state.disabledHostTools,
			disabledPluginTools: next.disabledPluginTools ?? state.disabledPluginTools,
		});
	}
	return next;
}

export function ToolBridgeSettings({
	state,
	onPatch,
}: {
	state: UiToolBridgeState;
	onPatch: (patch: ToolBridgeSettingsPatch) => void;
}) {
	const t = useT();
	const [query, setQuery] = useState("");
	const normalizedQuery = query.trim().toLowerCase();
	const filtered = useMemo(
		() =>
			state.tools.filter((tool) => {
				if (!normalizedQuery) return true;
				return [tool.name, tool.label, tool.description, tool.pluginId].some((value) =>
					value?.toLowerCase().includes(normalizedQuery),
				);
			}),
		[state.tools, normalizedQuery],
	);
	const fullPatch = (patch: Partial<ToolBridgeSettingsPatch> = {}): ToolBridgeSettingsPatch => ({
		engine: state.engine,
		enabled: state.enabled,
		disabledHostTools: [...state.disabledHostTools],
		disabledPluginTools: [...state.disabledPluginTools],
		...patch,
	});

	return (
		<div className="tool-bridge-settings">
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">
						{t("toolBridgeTitle")}
						<HintTip text={t("toolBridgeDesc")} />
					</div>
					<div className="set-row-desc">{t("toolBridgeDesc")}</div>
				</div>
			</div>
			{!state.supported && <p className="set-catalog-hint warn">{t("toolBridgeUnsupported")}</p>}
			{state.blockedReason && <p className="set-catalog-hint warn">{state.blockedReason}</p>}
			<ToggleRow
				title={t("internalMcpEnabled")}
				tip={t("toolBridgeMasterDesc")}
				enabled={state.enabled}
				disabled={!state.supported}
				onToggle={() => onPatch(fullPatch({ enabled: !state.enabled }))}
			/>
			<p className="set-catalog-hint">{t("toolBridgeExternalMcpNote")}</p>
			<div className="toolflow-search">
				<span>
					<HostIcon name="search" />
				</span>
				<input
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder={t("settingsToolFlowSearch")}
				/>
				{query && (
					<button type="button" className="tpl-chip" onClick={() => setQuery("")}>
						×
					</button>
				)}
			</div>
			{filtered.length === 0 && <p className="set-empty">{query ? t("toolBridgeNoMatches") : t("toolBridgeEmpty")}</p>}
			{GROUPS.map((group) => {
				const items = filtered.filter((tool) => tool.source === group.source);
				if (items.length === 0) return null;
				const enabledCount = items.filter((tool) => isToolBridgeToolEnabled(tool, state)).length;
				return (
					<div className="toolflow-cat" key={group.source}>
						<div className="toolflow-chead">
							<b>{t(group.titleKey)}</b>
							<span className="sub">{t("toolBridgeEnabledCount", { count: enabledCount, total: items.length })}</span>
							{group.source !== "engine" && (
								<span className="ops">
									<button
										type="button"
										className="tpl-chip"
										disabled={!state.supported}
										onClick={() => onPatch(setToolBridgeToolsEnabled(items, true, state))}
									>
										{t("toolFlowAllOn")}
									</button>
									<button
										type="button"
										className="tpl-chip"
										disabled={!state.supported}
										onClick={() => onPatch(setToolBridgeToolsEnabled(items, false, state))}
									>
										{t("settingsBulkAllOff")}
									</button>
								</span>
							)}
						</div>
						<div className="toolflow-flow toolflow-flow--wide">
							{items.map((tool) => {
								const enabled = isToolBridgeToolEnabled(tool, state);
								const entry = getAgentToolEntry(tool.name);
								const description = entry?.descKey
									? t(entry.descKey as never)
									: tool.description || t(SOURCE_LABEL_KEYS[tool.source]);
								const origin = tool.source === "plugin" ? tool.pluginId : undefined;
								const native = tool.source === "engine";
								const interactive = !native && state.supported;
								return (
									<div
										key={tool.name}
										role={interactive ? "button" : undefined}
										tabIndex={interactive ? 0 : -1}
										aria-disabled={interactive ? undefined : true}
										aria-pressed={native ? undefined : enabled}
										className="toolflow-chip"
										data-s={enabled ? "resident" : "off"}
										onClick={interactive ? () => onPatch(toggleToolBridgeTool(tool, !enabled, state)) : undefined}
										onKeyDown={(event) => {
											if (!interactive || (event.key !== "Enter" && event.key !== " ")) return;
											event.preventDefault();
											onPatch(toggleToolBridgeTool(tool, !enabled, state));
										}}
									>
										<div className="nm" data-tip={tool.name} title={description}>
											<span className="dot" />
											<span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{tool.name}</span>
										</div>
										<div className="st">
											<span className="st-text">
												{native
													? t("toolBridgeNativeState")
													: `${enabled ? t("settingsEnabled") : t("settingsDisabled")} · ${origin || description}`}
											</span>
										</div>
									</div>
								);
							})}
						</div>
					</div>
				);
			})}
		</div>
	);
}
