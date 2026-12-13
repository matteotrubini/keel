/**
 * 扩展清单的「库存投影」：pi 内置扩展**清单本身**在
 * `server/core/runtime/adapters/sdk/pi-builtin-extensions.ts`（会话装配用的是同一份，不能另抄一张表）。
 * 这里只做投影差异：库存里的内置扩展一律 `hidden`（前端置灰、不可单独启停），并给出宿主接管、
 * 会话里永不加载的那几个名字。
 *
 * 注意口径差异：**库存列 pi 广告的全部内置扩展**（`llama.cpp` 等也在内），**会话只装
 * 会话名单里的那两个 MCP 暴露语义扩展**（见 `pi-builtin-extensions.ts` 与 `session-opener.ts`）。
 */
import {
	PI_HOST_OWNED_BUILTIN_EXTENSIONS,
	piAllBuiltinExtensions,
	resolvePiExtensionsIndexPath,
} from "./core/runtime/adapters/sdk/pi-builtin-extensions.js";

export interface SdkExtensionFactoryEntry {
	name: string;
	factory: (pi: any) => void | Promise<void>;
	builtin?: boolean;
	replaceable?: boolean;
	hidden?: boolean;
}

export function resolveSdkExtensionsIndexPath(): string | null {
	return resolvePiExtensionsIndexPath();
}

export async function getSdkBuiltinExtensionFactories(): Promise<SdkExtensionFactoryEntry[]> {
	const entries = await piAllBuiltinExtensions();
	return entries.map((entry) => ({ ...entry, hidden: true }));
}

/** 宿主接管的 pi 内置扩展（`mcp`）：由 `server/mcp-bridge.ts` 负责连接，会话里不加载。 */
export const SDK_DISABLED_BUILTIN_EXTENSIONS: string[] = [...PI_HOST_OWNED_BUILTIN_EXTENSIONS];
