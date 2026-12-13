/**
 * 沙盒工作区的**执行载体**：文件工具锁在受管副本里，执行一律拒绝。
 *
 * 依据 [`docs/architecture-sandbox.md`](../../docs/architecture-sandbox.md)：
 * 「没有操作系统隔离后端时，不允许通过宿主 shell、解释器、任意代码或未知工具执行副作用；
 * 各执行引擎必须在执行前具备同等拒绝能力。」
 *
 * 所以这里的语义是**有意的半能力**：`kind: "sandbox"` 的 IO 走 `LocalExecutionBackend`（受管根 + `PathGuard`），
 * `exec` 直接抛 `SandboxExecRefusedError`。将来有 OS 隔离载体（容器 / microVM）时，注入 `exec` 即可整行替换，
 * 不需要改上层：能力位只认 `backends` 里有没有 `"sandbox"`。
 *
 * 边界：不分配沙盒目录、不做生命周期（创建 / 应用 / 重置归 `server/sandbox-service.ts`）；
 * 也不假装隔离——它只保证「读不到副本外、也执行不了任何命令」。
 */
import {
	LocalExecutionBackend,
	SandboxExecRefusedError,
	type ExecOptions,
	type ExecResult,
	type ExecutionBackend,
	type PathGuard,
	type PluginDef,
	type ShellResolver,
} from "../../keel-engine/src/index.js";

export interface SandboxBackendOptions {
	/** 受管沙盒根（`SandboxManager.getByCwd(cwd).path`）。 */
	readonly root: string;
	/** 路径边界：通常绑 `isInsideRoots(target, [root])`。 */
	readonly pathGuard: PathGuard;
	readonly shell?: ShellResolver;
	/**
	 * 将来有 OS 隔离载体时注入（容器 / microVM / 受限 runner）。
	 * 不给 = 拒绝执行，这是当前的正确行为。
	 */
	readonly exec?: (command: string, opts: ExecOptions) => Promise<ExecResult>;
}

export function createSandboxBackend(options: SandboxBackendOptions): ExecutionBackend {
	// IO 直接复用本地实现：同一套读写语义 + 同一份路径边界，不另写第二份文件逻辑。
	const io = new LocalExecutionBackend(options.root, {
		pathGuard: options.pathGuard,
		...(options.shell ? { shell: options.shell } : {}),
	});
	return {
		kind: "sandbox",
		cwd: options.root,
		readFile: (path) => io.readFile(path),
		writeFile: (path, content) => io.writeFile(path, content),
		listDir: (path) => io.listDir(path),
		async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
			if (!options.exec) throw new SandboxExecRefusedError(options.root);
			return options.exec(command, opts ?? {});
		},
	};
}

/** 宿主 SSH/沙盒两种载体都走「整行替换 `exec-backend`」这条唯一入口。 */
export function createSandboxBackendPlugin(options: SandboxBackendOptions): PluginDef {
	return {
		// 必须是行 id：内核要求替换插件的 id 与目标行一致（`resolveProfile` 校验）。
		id: "exec-backend",
		description:
			"Sandbox execution backend (file tools confined to the managed copy; exec refused without an OS-isolated runner)",
		provides: ["execBackend"],
		apply(ctx) {
			ctx.provide("execBackend", createSandboxBackend(options));
		},
	};
}
