/**
 * windows-bash.ts — Windows 上「哪条 bash 可用 / 缺了怎么装」的唯一真相。
 *
 * 单源边界：候选**顺序**与 pinned 安装包（url + sha256）只写在这里；`ensure-bash.ts`（启动前置 PATH）、
 * `bg-tasks/shell.ts`（后台任务）、`terminals.ts`（终端面板）、`bin/postinstall.mjs`（npm 安装期下载）
 * 全部消费本模块，禁止各自再写一份候选表。
 *
 * 不处理的事：① Windows 上找不到 bash 时**不降级**到 cmd.exe —— 调用方拿 null 自行 fail-closed；
 * ② 不认 `WindowsApps\bash.exe`：那是 WSL 启动器，路径语义（`/mnt/c`）与 Git Bash 不同；
 * ③ 不探 `git var GIT_SHELL_PATH`（SDK `getShellConfig` 的第 3 步）—— 这里保持纯路径判定，
 * 非默认目录装的 Git 由 busybox 兜住，代价只是少一层 MSYS 环境。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveDefaultDataDir } from "../shared/data-dir.js";
import { writeAtomicSync } from "./atomic-file.js";
import { runProcess } from "./run-process.js";

/** busybox-w32（GPL-2.0）固定版本：升级必须同时换 url 与 sha256，否则安装期与运行期会各拿一份。 */
export const BUSYBOX_PIN = {
	url: "https://frippery.org/files/busybox/busybox-w64u-FRP-6354-g5f09fb446.exe",
	sha256: "36b266923fc5765b42f5f981319f39568498fba60b53ccf26e8fc1e575e2a9a9",
} as const;

const DOWNLOAD_TIMEOUT_MS = 60_000;
/** busybox 按 argv[0] 分发 applet，因此落地文件名必须是 `bash.exe`，不能是 `busybox.exe`。 */
const BASH_FILE = "bash.exe";
const BASH_LIKE = /(?:^|[\\/])(?:bash|sh|zsh|dash)(?:\.exe)?$/i;

export function windowsBashDir(dataDir: string = resolveDefaultDataDir()): string {
	return join(dataDir, "bin");
}

export function windowsBashPath(dataDir?: string): string {
	return join(windowsBashDir(dataDir), BASH_FILE);
}

/**
 * 候选顺序（不含存在性判定，测试直接守这张表）：
 * 用户显式 `KEEL_SHELL` → 桌面安装包随附 `KEEL_BUNDLED_BASH` → `SHELL`（bash 类）
 * → Git for Windows 三个常规落点 → 数据目录里的 busybox（npm 安装期 / 运行期下载）。
 */
export function bashCandidates(env: NodeJS.ProcessEnv = process.env, dataDir?: string): string[] {
	const pf = env.ProgramFiles;
	const pf86 = env["ProgramFiles(x86)"];
	const local = env.LOCALAPPDATA;
	return [
		env.KEEL_SHELL ?? "",
		env.KEEL_BUNDLED_BASH ?? "",
		env.SHELL ?? "",
		pf ? join(pf, "Git", "bin", BASH_FILE) : "",
		pf86 ? join(pf86, "Git", "bin", BASH_FILE) : "",
		local ? join(local, "Programs", "Git", "bin", BASH_FILE) : "",
		windowsBashPath(dataDir),
	].filter((candidate) => candidate !== "" && BASH_LIKE.test(candidate));
}

/** 第一条真实存在的候选；都给不出就返回 null（调用方 fail-closed，不回落 cmd.exe）。 */
export function resolveWindowsBash(
	env: NodeJS.ProcessEnv = process.env,
	exists: (path: string) => boolean = existsSync,
	dataDir?: string,
): string | null {
	for (const candidate of bashCandidates(env, dataDir)) {
		if (exists(candidate)) return candidate;
	}
	return null;
}

/** 真跑一次才算「可用」：损坏 / 被杀软隔离的 exe 与不存在的 exe 同样是不可用。 */
export async function verifyBash(path: string): Promise<boolean> {
	const probe = await runProcess({ cmd: path, args: ["-c", "echo keel-bash-ok"], timeoutMs: 15_000 });
	return probe.code === 0 && probe.stdout.includes("keel-bash-ok");
}

export type BashInstallResult =
	| { readonly ok: true; readonly path: string; readonly downloaded: boolean }
	| { readonly ok: false; readonly reason: string };

/**
 * 装一份 busybox bash（幂等）。`target` 已存在且自检通过 → 直接返回；下载失败必须把原因带出去，
 * 让安装期日志与运行期 UI 都能说清「为什么没有 bash」，而不是静默留空。
 */
export async function installWindowsBash(
	options: { readonly target?: string; readonly force?: boolean } = {},
): Promise<BashInstallResult> {
	if (process.platform !== "win32") return { ok: false, reason: "not-windows" };
	const target = options.target ?? windowsBashPath();
	if (!options.force && existsSync(target) && (await verifyBash(target))) {
		return { ok: true, path: target, downloaded: false };
	}
	let bytes: Buffer;
	try {
		const res = await fetch(BUSYBOX_PIN.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
		if (!res.ok) return { ok: false, reason: `http-${res.status}` };
		bytes = Buffer.from(await res.arrayBuffer());
	} catch (error) {
		return { ok: false, reason: `fetch-failed: ${error instanceof Error ? error.message : String(error)}` };
	}
	const digest = createHash("sha256").update(bytes).digest("hex");
	if (digest !== BUSYBOX_PIN.sha256) return { ok: false, reason: "sha256-mismatch" };
	try {
		writeAtomicSync(target, bytes);
	} catch (error) {
		return { ok: false, reason: `write-failed: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!(await verifyBash(target))) return { ok: false, reason: "self-test-failed" };
	return { ok: true, path: target, downloaded: true };
}
