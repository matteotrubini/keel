/**
 * 后台任务 / 工具执行的**启动目标解析**（单源）：一行命令 → 用哪个 shell、带什么 argv。
 *
 * Windows 上 bash 的候选顺序与安装全部来自 `server/windows-bash.ts`；本模块只决定
 * 「命令怎么交给它」。`pickJobShell()` 保留 `ComSpec` 兜底（后台任务宁可降级也要跑），
 * 而 `resolveToolShell()` 给工具执行用**不降级**语义：没有 bash 返回 null，调用方报错而不是拿 cmd 硬跑。
 */
import { existsSync } from "node:fs";
import { resolveWindowsBash } from "../windows-bash.js";

const BASH_LIKE_SHELL = /(?:^|[\\/])(?:bash|sh|zsh|dash)(?:\.exe)?$/i;

/** 唯一非 bash 兜底（只给后台任务）：POSIX 恒有 shell，Windows 才是 cmd.exe。 */
function fallbackShell(): string {
	return process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : existsSync("/bin/sh") ? "/bin/sh" : "sh";
}

/** 可用的 bash；没有返回 null。工具执行拿 null 即 fail-closed（不回落 cmd.exe）。 */
export function pickBashShell(): string | null {
	if (process.platform !== "win32") return existsSync("/bin/bash") ? "/bin/bash" : fallbackShell();
	return resolveWindowsBash();
}

/** 后台任务的启动 shell：bash 优先，实在没有才退回 ComSpec（不让任务直接跑不起来）。 */
export function pickJobShell(): string {
	return pickBashShell() ?? fallbackShell();
}

/** 整行命令 → spawn 目标。bash 类 shell 用 `-c`；cmd.exe 用 `/d /s /c`（不经 Node 的 shell:true，引号可预期）。 */
export function bootCommand(command: string, shell = pickJobShell()): { file: string; args: string[] } {
	if (process.platform !== "win32" || BASH_LIKE_SHELL.test(shell)) return { file: shell, args: ["-c", command] };
	return { file: shell, args: ["/d", "/s", "/c", command] };
}

/** 工具执行（keel 引擎 bash）：没有 bash 就**不给**启动目标，让模型看到明确错误。 */
export function resolveToolShell(command: string): { file: string; args: string[] } | null {
	const shell = pickBashShell();
	return shell ? bootCommand(command, shell) : null;
}
