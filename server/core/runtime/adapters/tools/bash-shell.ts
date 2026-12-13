/**
 * bash 工具的 shell 解析（issue #866）：**与 pi CLI 读同一份配置**。
 *
 * SDK 的 `createLocalBashOperations()` 在不传 `shellPath` 时只按 `%ProgramFiles%\Git` 与 PATH 探测；
 * 而 CLI 读的是 `settings.json` 的 `shellPath`（全局 agent 目录 + 项目 `.pi/settings.json`）。
 * 于是 Windows 上 Git 装在非默认路径的用户，在 Web 端每次 bash 都 "No bash shell found"。
 *
 * 这段解析原来住在 `server/bash-tool.ts`（旧 bash 工具封装，生产已不 import），真正的执行路径
 * `adapters/tools/guarded.ts` 反而没接上 —— 现在归这里，由 guarded 在**建工具时**解析一次。
 */
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";

/** `settings.json` 里配置的解释器；没配 / 读不出来返回 undefined（交回 SDK 默认探测）。 */
export function resolveShellPath(cwd: string): string | undefined {
	try {
		return SettingsManager.create(cwd, getAgentDir()).getShellPath();
	} catch {
		return undefined;
	}
}
