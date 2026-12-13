export interface DirEntry {
	readonly name: string;
	readonly kind: "file" | "dir" | "symlink" | "other";
}

export interface ExecOptions {
	readonly cwd?: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

/** 启动目标：`file` + 完整 argv。Windows 上由宿主给成 bash（`cmd.exe /d /s /c` 那套只留给独立 CLI）。 */
export interface ShellSpec {
	readonly file: string;
	readonly args: readonly string[];
}

/**
 * 整行命令 → 启动目标。**返回 null 表示本机没有可用 shell**：调用方必须把这件事报给模型，
 * 禁止回落 `cmd.exe`（`&&` / POSIX 路径 / 管道语义会静默错，2026-12 的乱码就是它的表症）。
 */
export type ShellResolver = (command: string) => ShellSpec | null;

export interface ExecResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	readonly aborted: boolean;
}

/**
 * 路径边界策略：目标（已拼成绝对路径）是否在授权根内。
 *
 * 引擎**只定义端口、不自带实现**——“什么算区内”涉及链接穿透与 `..` 语义，全仓单源是
 * `server/core/runtime/path-boundary.ts`（`isInsideRoots`）。宿主把它绑进来，测试传显式策略；
 * 引擎里再写一份词法比较就是第二个真相。
 */
export type PathGuard = (absolutePath: string) => boolean;

/**
 * 执行载体抽象：将文件系统与命令执行剥离出工具定义。
 * 切换本地 / SSH 远程 / Docker 沙盒时，只需在 Profile 里整行 replace `exec-backend`。
 *
 * 契约：**实现方必须在路径入口强制边界**（`readFile` / `writeFile` / `listDir` / `exec.cwd`），
 * 越界一律 fail-closed 报错，而不是静默降级或“尽力而为”。
 */
export interface ExecutionBackend {
	readonly kind: "local" | "ssh" | "sandbox";
	readonly cwd: string;
	readFile(path: string): Promise<string>;
	writeFile(path: string, content: string): Promise<void>;
	listDir(path?: string): Promise<readonly DirEntry[]>;
	exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
}
