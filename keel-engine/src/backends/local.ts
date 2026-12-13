import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { PluginDef } from "../kernel/types.js";
import type {
	DirEntry,
	ExecOptions,
	ExecResult,
	ExecutionBackend,
	PathGuard,
	ShellResolver,
	ShellSpec,
} from "./types.js";

/** 与旧 pi 引擎 `server/bash-timeout.ts` 对齐：默认 120s，可用 `KEEL_BASH_TIMEOUT_SEC` 覆盖，上限 3600s。 */
const DEFAULT_BASH_TIMEOUT_SEC = 120;
const MAX_BASH_TIMEOUT_SEC = 3600;
/** 与旧 pi 引擎 `DEFAULT_MAX_BYTES` 对齐：单次命令输出上限 50KB。 */
const MAX_OUTPUT_BYTES = 50 * 1024;

/** 没有可用 shell 时的提示（英文：直接进模型上下文）。 */
const NO_SHELL_MESSAGE =
	"No shell available: install Git for Windows (or set KEEL_SHELL to a bash path). " +
	"The command was not executed; this engine never falls back to cmd.exe.";

/**
 * 没有任何显式 shell 时的平台默认：Windows 用 cmd.exe（只有独立 CLI 会走到这里），POSIX 用 /bin/sh。
 * 宿主（pi-web-ui）总会注入 `shell`，把整行命令交给真 bash。
 */
const platformShell: ShellResolver = (command) =>
	process.platform === "win32"
		? { file: "cmd.exe", args: ["/d", "/s", "/c", command] }
		: { file: "/bin/sh", args: ["-lc", command] };

/**
 * 子进程输出解码：整段字节一次性解（逐 chunk `toString("utf8")` 会在块边界劈开多字节字符）。
 * UTF-8 严格解 → GBK → latin1 的三级回退与宿主 `server/text-sniff.ts` 的 `decodeText` 同口径：
 * Windows 上 cmd.exe / 部分原生命令的 stderr 是 CP936 字节，按 UTF-8 强解就是一堆 U+FFFD。
 *
 * 注意两件事：① 判定必须在**整段**上做 —— 个别 GBK 双字节恰好是合法 UTF-8（`cfb5` = `ϵ`），
 * 切碎了判会把乱码当成功；② 绝不对单个 chunk 调用本函数。
 */
export function decodeExecOutput(bytes: Buffer): string {
	if (bytes.length === 0) return "";
	// 尾部残缺的多字节序列（被 50KB 截断）不算编码错误：最多回退 3 个字节再试。
	for (let cut = 0; cut < 4 && cut < bytes.length; cut++) {
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytes.length - cut));
		} catch {}
	}
	try {
		return new TextDecoder("gbk").decode(bytes);
	} catch {
		return bytes.toString("latin1");
	}
}

function resolveExecTimeoutMs(requestedMs?: number): number {
	if (typeof requestedMs === "number" && Number.isFinite(requestedMs) && requestedMs > 0) {
		return Math.min(Math.ceil(requestedMs), MAX_BASH_TIMEOUT_SEC * 1000);
	}
	const envSec = Number(process.env.KEEL_BASH_TIMEOUT_SEC);
	if (Number.isFinite(envSec) && envSec > 0) {
		return Math.min(Math.ceil(envSec), MAX_BASH_TIMEOUT_SEC) * 1000;
	}
	return DEFAULT_BASH_TIMEOUT_SEC * 1000;
}

/** 越界访问（fail-closed）：调用方不得捕获后重试，也不得当成空结果。 */
export class PathOutsideRootsError extends Error {
	readonly code = "path_outside_roots";
	readonly target: string;
	readonly cwd: string;

	constructor(target: string, cwd: string) {
		super(`Path "${target}" is outside the authorized workspace (${cwd}); refused (fail-closed)`);
		this.name = "PathOutsideRootsError";
		this.target = target;
		this.cwd = cwd;
	}
}

export interface LocalBackendOptions {
	/** 授权判定（必填）：宿主传单源判定，测试 / CLI 传显式策略。引擎不自带第二份实现。 */
	readonly pathGuard: PathGuard;
	/**
	 * 整行命令 → 启动目标。宿主注入（pi-web-ui 绑 `server/bg-tasks/shell.ts` 的 `resolveToolShell`，
	 * 与终端 / 后台任务共用同一份 Windows bash 候选单源）；不给则按平台默认（win32 = cmd.exe）。
	 */
	readonly shell?: ShellResolver;
}

export class LocalExecutionBackend implements ExecutionBackend {
	readonly kind = "local" as const;
	readonly cwd: string;
	private readonly pathGuard: PathGuard;
	private readonly shell: ShellResolver;

	constructor(cwd: string, options: LocalBackendOptions) {
		this.cwd = resolve(cwd);
		this.pathGuard = options.pathGuard;
		this.shell = options.shell ?? platformShell;
	}

	private resolvePath(target: string): string {
		const full = isAbsolute(target) ? target : resolve(this.cwd, target);
		if (!this.pathGuard(full)) throw new PathOutsideRootsError(full, this.cwd);
		return full;
	}

	async readFile(path: string): Promise<string> {
		return readFile(this.resolvePath(path), "utf8");
	}

	async writeFile(path: string, content: string): Promise<void> {
		const full = this.resolvePath(path);
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, content, "utf8");
	}

	async listDir(path = "."): Promise<readonly DirEntry[]> {
		const entries = await readdir(this.resolvePath(path), { withFileTypes: true });
		return entries
			.map<DirEntry>((e) => ({
				name: e.name,
				kind: e.isDirectory() ? "dir" : e.isFile() ? "file" : e.isSymbolicLink() ? "symlink" : "other",
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
		const spec: ShellSpec | null = this.shell(command);
		if (!spec) {
			// fail-closed：宁可不跑，也不拿 cmd.exe 硬跑 POSIX 命令再给出一屏乱码。
			return Promise.resolve({ exitCode: -1, stdout: "", stderr: NO_SHELL_MESSAGE, timedOut: false, aborted: false });
		}
		let cwd: string;
		try {
			cwd = opts.cwd ? this.resolvePath(opts.cwd) : this.cwd;
		} catch (error) {
			// 与 `exec` 的“永不 reject”契约保持一致：越界当一次失败的命令返回，错误对模型可见。
			const message = error instanceof Error ? error.message : String(error);
			return Promise.resolve({ exitCode: -1, stdout: "", stderr: message, timedOut: false, aborted: false });
		}
		const timeoutMs = resolveExecTimeoutMs(opts.timeoutMs);
		const signal = opts.signal;

		return new Promise<ExecResult>((resolveResult) => {
			if (signal?.aborted) {
				resolveResult({ exitCode: -1, stdout: "", stderr: "Aborted", timedOut: false, aborted: true });
				return;
			}

			const child = spawn(spec.file, [...spec.args], { cwd, stdio: ["ignore", "pipe", "pipe"] });

			// 输出先按**字节**收：解码必须等收完（见 `decodeExecOutput`），逐 chunk 转字符串会在
			// 块边界劈开多字节字符，也会把 CP936 字节当成 UTF-8 强解成乱码。
			let stdout: Buffer = Buffer.alloc(0);
			let stderr: Buffer = Buffer.alloc(0);
			let stdoutTruncated = false;
			let stderrTruncated = false;
			let timedOut = false;
			let aborted = false;
			let settled = false;

			const appendBounded = (cur: Buffer, chunk: Buffer): { next: Buffer; truncated: boolean } => {
				const combined = Buffer.concat([cur, chunk]);
				if (combined.length <= MAX_OUTPUT_BYTES) return { next: combined, truncated: false };
				// 与旧 pi 引擎 `bash` 行为一致：保留尾部最新输出
				return { next: combined.subarray(combined.length - MAX_OUTPUT_BYTES), truncated: true };
			};

			child.stdout.on("data", (buf: Buffer) => {
				const res = appendBounded(stdout, buf);
				stdout = res.next;
				if (res.truncated) stdoutTruncated = true;
			});
			child.stderr.on("data", (buf: Buffer) => {
				const res = appendBounded(stderr, buf);
				stderr = res.next;
				if (res.truncated) stderrTruncated = true;
			});

			const killChild = () => {
				try {
					child.kill("SIGTERM");
				} catch {}
			};

			const timer = setTimeout(() => {
				timedOut = true;
				killChild();
			}, timeoutMs);

			const onAbort = () => {
				aborted = true;
				killChild();
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			const finish = (exitCode: number) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				const finalStdout = decodeExecOutput(stdout);
				const finalStderr = decodeExecOutput(stderr);
				resolveResult({
					exitCode,
					stdout: stdoutTruncated ? `[...output truncated to last 50KB...]\n${finalStdout}` : finalStdout,
					stderr: stderrTruncated ? `[...stderr truncated to last 50KB...]\n${finalStderr}` : finalStderr,
					timedOut,
					aborted,
				});
			};

			child.on("error", (err) => {
				const message = Buffer.from(err.message, "utf8");
				stderr = stderr.length > 0 ? Buffer.concat([stderr, Buffer.from("\n"), message]) : message;
				finish(-1);
			});
			child.on("close", (code) => {
				finish(typeof code === "number" ? code : -1);
			});
		});
	}
}

export function createLocalBackendPlugin(cwd: string, options: LocalBackendOptions): PluginDef {
	return {
		id: "exec-backend",
		description: "Local filesystem and shell execution backend",
		provides: ["execBackend"],
		apply(ctx) {
			ctx.provide("execBackend", new LocalExecutionBackend(cwd, options));
		},
	};
}
