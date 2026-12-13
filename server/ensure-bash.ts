/**
 * ensure-bash.ts — 启动期的 bash 前置（PATH + 幂等安装），解析与安装细节在 `windows-bash.ts`。
 *
 * 职责：Windows 上把 `${dataDir}/bin` 前置进 PATH（于是 SDK `getShellConfig` 的「PATH 上的 bash.exe」
 * 一步能命中 busybox），并在缺 bash 时**单飞**装一份。
 * 边界：失败只记一条日志、不抛 —— 装不上时命令执行走调用方的 fail-closed，绝不悄悄降级到 cmd.exe。
 */
import { delimiter } from "node:path";
import {
	bashCandidates,
	installWindowsBash,
	resolveWindowsBash,
	windowsBashDir,
	windowsBashPath,
} from "./windows-bash.js";

export { bashCandidates, resolveWindowsBash, windowsBashDir, windowsBashPath };

/** 兼容旧调用：装了 Git Bash（或任一条已配置的 bash）就算有。 */
export function hasGitBash(): boolean {
	return resolveWindowsBash() !== null;
}

/**
 * PATH 前置：必须同步做完，否则首个 bash 工具调用与安装赛跑。
 * 只在路径不在 PATH 里时插一次，避免子进程继承出一串重复项。
 */
export function prependWindowsBashToPath(env: NodeJS.ProcessEnv = process.env): string {
	const dir = windowsBashDir();
	const current = env.PATH ?? env.Path ?? "";
	if (!current.split(delimiter).includes(dir)) env.PATH = `${dir}${delimiter}${current}`;
	return env.PATH ?? "";
}

let pending: Promise<string | null> | null = null;

/** 单飞：并发调用共享同一个下载（曾经每次 `void ensureWindowsBash()` 都各自下载一遍）；失败允许下次重试。 */
export function ensureWindowsBash(): Promise<string | null> {
	if (process.platform !== "win32") return Promise.resolve(null);
	pending ??= (async () => {
		const ready = resolveWindowsBash();
		if (ready) return ready;
		const result = await installWindowsBash();
		if (result.ok) {
			console.log(`[bash] installed busybox bash: ${result.path}`);
			return result.path;
		}
		console.warn(
			`[bash] no bash available (${result.reason}); command execution will refuse until Git for Windows is installed or KEEL_SHELL is set`,
		);
		pending = null;
		return null;
	})();
	return pending;
}
