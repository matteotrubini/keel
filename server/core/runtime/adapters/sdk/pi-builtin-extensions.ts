import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCodemodeExtension, createToolSearchExtension } from "@earendil-works/pi-coding-agent";

/**
 * pi 内置扩展清单的**唯一来源**：从 pi 自己的 `dist/extensions/index.js: builtInExtensions` 读，
 * 宿主只决定「清单里哪些装进会话、哪些永远不装」——不另抄一张表。
 *
 * 为什么要装（issue #1133）：pi 1.8 起 `codemode` / `tool-search` / `mcp` 从内核搬成了**内置扩展**，
 * 只有 CLI 的 `main` 会把它们放进 `resourceLoaderOptions.extensionFactories`。宿主只调 SDK 建会话时
 * 一个都不传，于是会话里既没有 `codemode` 也没有 `tool_search`；而 MCP 工具的默认暴露方式就是
 * `exposure: "codemode"`（与 pi 同口径）、`deferred` 靠 `tool_search` 按需加载 —— 服务器连上了、
 * 工具也注册了，模型却没有任何调用路径。宿主侧的门控（`applyAgentToolsGating` 把非 `direct` 的
 * MCP 工具移出活跃集、有 `deferred` 时拉起 `tool_search`）与 `codemodeMode` 的 settingsManager
 * 覆盖也一直按「这两个工具存在」在写，缺的就是这一步装配。
 *
 * 只装这两个的理由：它们是 **MCP 暴露语义**的实现，属于本次修复的必要面。
 * - `mcp`：由宿主 MCP 桥独占连接（见本文件的宿主接管名单）。加载它会与桥重复连同一批
 *   服务器、抢注同名 `mcp__<server>__<tool>` 工具。
 * - `llama.cpp`：它注册的是模型 provider，与 MCP 无关；行为面另算，本次不捎带。
 */

export interface PiBuiltinExtension {
	name: string;
	factory: (pi: any) => void | Promise<void>;
	builtin: true;
	replaceable?: boolean;
}

/** 内置扩展里由宿主接管、会话里永远不加载的：连接层只留宿主 MCP 桥一个。 */
export const PI_HOST_OWNED_BUILTIN_EXTENSIONS: readonly string[] = ["mcp"];

/** 会话里真正装配的内置扩展名（pi 的清单里取交集；取不到就按兜底工厂装同名的）。 */
export const PI_SESSION_BUILTIN_EXTENSIONS: readonly string[] = ["codemode", "tool-search"];

/** pi 内置扩展的入口文件（`builtInExtensions` 只从这里导出，包 `exports` 没开这条子路径）。 */
export function resolvePiExtensionsIndexPath(): string | null {
	try {
		const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		const candidate = join(dirname(entry), "extensions", "index.js");
		if (existsSync(candidate)) return candidate;
	} catch {}
	return null;
}

/**
 * 深路径读不到（包换了产物布局、被打成单文件）时的兜底：根导出里能拿到的那两个。
 * `builtin: true` 的条目由 pi 的 package manager 解析 `builtin:<name>`，settings 的
 * `-builtin:<name>` 与 `--no-extensions` 照样能关。
 */
function fallbackFactories(): PiBuiltinExtension[] {
	return [
		{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
		{ name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
	];
}

let cached: Promise<PiBuiltinExtension[]> | null = null;

/** pi 自己广告的全部内置扩展（库存投影用；已剔除宿主接管的那些）。进程内只解析一次。 */
export function piAllBuiltinExtensions(): Promise<PiBuiltinExtension[]> {
	cached ??= load();
	return cached;
}

/** 会话该装的那几个内置扩展（会话名单与 pi 清单的交集）。 */
export async function piSessionBuiltinExtensions(): Promise<PiBuiltinExtension[]> {
	const all = await piAllBuiltinExtensions();
	return all.filter((entry) => PI_SESSION_BUILTIN_EXTENSIONS.includes(entry.name));
}

async function load(): Promise<PiBuiltinExtension[]> {
	const entries = await readPiBuiltins();
	return entries.filter((entry) => !PI_HOST_OWNED_BUILTIN_EXTENSIONS.includes(entry.name));
}

async function readPiBuiltins(): Promise<PiBuiltinExtension[]> {
	const indexPath = resolvePiExtensionsIndexPath();
	if (indexPath) {
		try {
			const mod = (await import(pathToFileURL(indexPath).href)) as {
				builtInExtensions?: Array<{ name?: unknown; factory?: unknown; replaceable?: unknown }>;
			};
			const list = Array.isArray(mod.builtInExtensions) ? mod.builtInExtensions : [];
			const entries = list
				.filter(
					(ext): ext is { name: string; factory: (pi: any) => void | Promise<void>; replaceable?: boolean } =>
						typeof ext?.name === "string" && ext.name.length > 0 && typeof ext.factory === "function",
				)
				.map((ext) => ({
					name: ext.name,
					factory: ext.factory,
					builtin: true as const,
					...(ext.replaceable === true ? { replaceable: true } : {}),
				}));
			if (entries.length > 0) return entries;
		} catch {}
	}
	return fallbackFactories();
}
