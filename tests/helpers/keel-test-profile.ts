/**
 * 单测专用 Profile：路径**无边界**（显式策略 `() => true`）。
 *
 * 为什么不用引擎默认值：边界判定涉及链接穿透与 `..` 语义，全仓只有一份实现
 * （`server/core/runtime/path-boundary.ts`），所以 `createDefaultKeelPlugins()` 要求调用方**显式**给出
 * 策略。产品链路传单源的 `isInsideRoots`（见 `server/keel-engine/keel-driver.ts`），
 * 单测要跑「工具能真的读写临时目录」就只能自己声明「这里不设边界」。
 */
import {
	createDefaultKeelPlugins,
	type DefaultKeelProfileOptions,
	type PluginDef,
} from "../../keel-engine/src/index.js";

export function testKeelProfile(options: Omit<DefaultKeelProfileOptions, "pathGuard">): readonly PluginDef[] {
	return createDefaultKeelPlugins({ ...options, pathGuard: () => true });
}
