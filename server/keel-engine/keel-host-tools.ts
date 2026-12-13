/**
 * 宿主工具 → 引擎 `HostToolEntry` 的翻译（插件 / 项目 MCP / 宿主内置，两条来路一份实现）。
 *
 * 为什么独立：这是"外部怎么长成工具"的唯一映射点，`exposure` 的默认值（MCP 命名空间进 codemode、
 * 其余直接声明）与"内容块拍平成文本"都只该有一份；以前埋在驱动里，任何一处改动都会静默改变
 * 模型看到的工具面。
 *
 * 边界：只做形状转换与错误收口，不判定"该不该给"（筛选在宿主工具桥，引擎侧另有 `resolveDisabledTools`）。
 */
import { textResult } from "../../keel-engine/src/index.js";
import type { HostToolEntry, ToolExposure } from "../../keel-engine/src/index.js";
import type { InternalMcpToolDef } from "../universal/internal-mcp.js";
import type { KeelExternalTool } from "./keel-external-tool.js";

function mapExternalExposure(exp?: KeelExternalTool["exposure"]): ToolExposure {
	if (exp === "direct" || exp === "model-only") return "direct";
	if (exp === "deferred" || exp === "codemode" || exp === "hidden") return exp;
	return "codemode";
}

/** 插件 / 项目 MCP 工具 → 宿主工具源条目（内容块拍平成文本，与旧手写桥逐字节一致）。 */
export function externalToolEntry(ext: KeelExternalTool): HostToolEntry {
	// 两个分支只在「默认值」上不同：MCP 命名空间下的工具默认进 codemode，其余直接声明。
	const absentExposure: ToolExposure = ext.namespace?.name?.startsWith("mcp__") ? "codemode" : "direct";
	return {
		name: ext.name,
		description: ext.description || ext.label || ext.name,
		parameters: ext.parameters ?? { type: "object", properties: {} },
		namespace: ext.namespace?.name ?? (ext.pluginId ? `plugin__${ext.pluginId}` : "host"),
		exposure: ext.exposure ? mapExternalExposure(ext.exposure) : absentExposure,
		...(ext.promptGuidelines?.length ? { promptGuideline: ext.promptGuidelines.join(" ") } : {}),
		async run(args, execCtx) {
			try {
				const raw = await ext.execute(execCtx.callId, args, execCtx.signal);
				if (typeof raw === "string") return textResult(raw);
				if (raw && typeof raw === "object" && "content" in raw) {
					const content = (raw as { content?: unknown }).content;
					if (Array.isArray(content)) {
						const text = content
							.map((c) =>
								c && typeof c === "object" && "text" in c && typeof (c as { text?: unknown }).text === "string"
									? (c as { text: string }).text
									: "",
							)
							.filter(Boolean)
							.join("\n");
						return textResult(text || JSON.stringify(raw), Boolean((raw as { isError?: boolean }).isError));
					}
				}
				return textResult(JSON.stringify(raw ?? "ok"));
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return textResult(`External tool "${ext.name}" failed: ${msg}`, true);
			}
		},
	};
}

/** 宿主内置工具（经进程内 ToolSource 下发）→ 宿主工具源条目。 */
export function internalToolEntry(tool: InternalMcpToolDef): HostToolEntry {
	return {
		name: tool.name,
		description: tool.description || tool.name,
		parameters: tool.inputSchema,
		// 与内部 MCP 通道同形：宿主内置工具在模型眼里就是 `host` 命名空间下的原生工具。
		namespace: "host",
		async run(args, execCtx) {
			const res = await tool.execute(args, execCtx.signal);
			return textResult(res.error ?? res.output ?? "", Boolean(res.error));
		},
	};
}

/** 合并两条来路：插件/项目 MCP 优先（更具体），宿主内置工具同名不覆盖前者。 */
export function collectHostToolEntries(input: {
	readonly external: readonly KeelExternalTool[];
	readonly internal: readonly InternalMcpToolDef[];
}): HostToolEntry[] {
	const entries: HostToolEntry[] = [];
	for (const ext of input.external) {
		if (!ext?.name) continue;
		entries.push(externalToolEntry(ext));
	}
	for (const tool of input.internal) {
		if (!tool?.name) continue;
		entries.push(internalToolEntry(tool));
	}
	return entries;
}
