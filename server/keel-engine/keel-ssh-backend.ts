/**
 * 远程工作区（`ssh://user@host:port/path`）的**执行载体**：把宿主的 SSH 服务包成 `ExecutionBackend`。
 *
 * 为什么在宿主侧：SSH 连接、密钥、host key 校验、SFTP 通道全在 `server/remote-ssh-service.ts`
 * 有唯一实现。引擎只定义端口，宿主把它绑进来——这里**没有**第二个 SSH 实现。
 *
 * 边界规则（实践中唯一能做的）：远程路径按 POSIX 规范化后必须落在工作区根之内，越界 fail-closed。
 * 注意**不解析远程符号链接**（远程 `realpath` 代价高）：根内的链接可以指向根外，这一点与本地
 * backend 有差异，调用方（沙盒/委派）不能把远程边界当作隔离保证。
 */
import { posix } from "node:path";
import {
	PathOutsideRootsError,
	type DirEntry,
	type ExecOptions,
	type ExecResult,
	type ExecutionBackend,
	type PluginDef,
} from "../../keel-engine/src/index.js";

/** 宿主 SSH 服务里本载体需要的五个方法（窄口，便于测试注入）。 */
export interface RemoteSshTransport {
	execInWorkspace(
		uri: string,
		command: string,
		opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal },
	): Promise<{ stdout: string; stderr: string; exitCode: number }>;
	sftpReadFile(uri: string, remoteAbsPath: string, maxBytes?: number): Promise<{ data: Buffer; size: number }>;
	sftpWriteFile(
		uri: string,
		remoteAbsPath: string,
		content: Buffer | string,
		opts?: { createParents?: boolean; flag?: string; signal?: AbortSignal; timeoutMs?: number },
	): Promise<void>;
	sftpReaddir(
		uri: string,
		remoteAbsPath: string,
	): Promise<Array<{ name: string; type: "dir" | "file"; size: number; mtime: number }>>;
	sftpStat(
		uri: string,
		remoteAbsPath: string,
	): Promise<{ isDirectory: boolean; isFile: boolean; size: number; mtime: number }>;
}

export interface RemoteSshTarget {
	readonly uri: string;
	readonly root: string;
	readonly transport: RemoteSshTransport;
}

export interface RemoteSshBackendOptions {
	readonly uri: string;
	/** 远程工作区根（POSIX 绝对路径，已规范化）。 */
	readonly root: string;
	readonly transport: RemoteSshTransport;
}

export function createRemoteSshBackend(options: RemoteSshBackendOptions): ExecutionBackend {
	const { uri, transport } = options;
	const root = posix.normalize(options.root).replace(/\/+$/, "") || "/";

	const resolveInside = (target?: string): string => {
		const raw = target?.trim() || root;
		const abs = raw.startsWith("/") ? posix.normalize(raw) : posix.normalize(posix.join(root, raw));
		if (!isInsideRoot(abs, root)) throw new PathOutsideRootsError(abs, root);
		return abs;
	};

	return {
		kind: "ssh",
		cwd: root,
		async readFile(path: string): Promise<string> {
			const abs = resolveInside(path);
			const { data } = await transport.sftpReadFile(uri, abs);
			return data.toString("utf8");
		},
		async writeFile(path: string, content: string): Promise<void> {
			const abs = resolveInside(path);
			// createParents：`write` 工具写给新目录时不该要求调用方先 mkdir。
			await transport.sftpWriteFile(uri, abs, content, { createParents: true });
		},
		async listDir(path?: string): Promise<readonly DirEntry[]> {
			const abs = resolveInside(path);
			const entries = await transport.sftpReaddir(uri, abs);
			return entries.map((entry) => ({ name: entry.name, kind: entry.type === "dir" ? "dir" : "file" }));
		},
		async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
			// cwd 也要过闸：否则 `cd ..` 之外的路径参数能把命令带出工作区。
			const cwd = opts?.cwd ? resolveInside(opts.cwd) : root;
			try {
				const res = await transport.execInWorkspace(uri, command, {
					cwd,
					...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
					...(opts?.signal ? { signal: opts.signal } : {}),
				});
				return {
					exitCode: res.exitCode,
					stdout: res.stdout,
					stderr: res.stderr,
					timedOut: false,
					aborted: Boolean(opts?.signal?.aborted),
				};
			} catch (error) {
				// 传输层抛错（连接断、超时）：保留 exitCode 约定，错误进 stderr，别让上层区分两套形状。
				return {
					exitCode: 1,
					stdout: "",
					stderr: error instanceof Error ? error.message : String(error),
					timedOut: false,
					aborted: Boolean(opts?.signal?.aborted),
				};
			}
		},
	};
}

/** 词法边界（与 `isInsideRoots` 的本地区间同理，但不做 realpath：远程链接不解析）。 */
export function isInsideRoot(absolutePath: string, root: string): boolean {
	if (root === "/") return absolutePath.startsWith("/");
	return absolutePath === root || absolutePath.startsWith(`${root}/`);
}

/**
 * 宿主 SSH 服务 → 执行载体插件（整行替换 `exec-backend`）。
 *
 * 单独给插件形态，是为了让装配计划只用 `PluginDef` 说话：载体由谁实现与引擎无关。
 */
export function createRemoteBackendPlugin(target: RemoteSshTarget): PluginDef {
	return {
		// 必须是行 id：内核要求替换插件的 id 与目标行一致（`resolveProfile` 校验）。
		id: "exec-backend",
		description: "Remote SSH execution backend (sftp + exec over the host SSH service)",
		provides: ["execBackend"],
		apply(ctx) {
			ctx.provide("execBackend", createRemoteSshBackend(target));
		},
	};
}
