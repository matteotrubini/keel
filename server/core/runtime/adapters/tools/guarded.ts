import {
	createBashToolDefinition,
	createLocalBashOperations,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { withToolGuard, makeLateToolGuard, type AskApprovalFn, type ToolGuardHook } from "../../tool-guards.js";
import type { ApprovalRule } from "../../approval-rules.js";
import type { ServerLang } from "../../i18n.js";
import type { RemoteSdkOperationsFactory } from "../../contracts/remote-ops.js";
import type { BackgroundPort, BashAbortRegistry } from "../../contracts/background.js";
import { bgJobRow } from "../../bg-job-row.js";
import { resolveBackgroundTimeoutSec, withDefaultBashTimeout } from "./bash-timeout.js";
import { resolveShellPath } from "./bash-shell.js";
import { BASH_DESCRIPTION, BASH_PARAMETERS, BASH_PROMPT_GUIDELINES, BASH_PROMPT_SNIPPET } from "./bash-prompt.js";
import { applyHeadTail } from "./bash-output.js";

export interface GuardedToolOptions {
	cwd: string;
	getLang: () => ServerLang;
	askApproval: AskApprovalFn;
	getRoots?: () => string[];
	getRules?: () => ApprovalRule[] | undefined;
	isApprovalEnabled?: () => boolean;
	conversationId?: () => string | undefined;
	/** 对话级 bash 中止表（内核 `BashKills`）：缺省 = 没有可中止的句柄（`abortBash` 恒报没在跑）。 */
	bashKills?: BashAbortRegistry;
	/** 后台任务面（用于 `background: true` 与 `waitMs` 超时自动转后台）。 */
	background?: () => BackgroundPort | undefined;
	/**
	 * 终端接管 bash（设置 `terminalBash`）：宿主返回一个能替代内置 bash 的工具。
	 *
	 * 返回 `undefined`（设置关 / 没终端管理器）= 用 SDK 原生实现。两支共用同一份模型可见面与守卫，
	 * 只在「命令跑在哪」上不同；`persist` 只对终端那支有语义。
	 */
	terminalBash?: () => import("../../contracts/terminal-bash.js").TerminalBashTool | undefined;
	/**
	 * 插件 pre/post 守卫的来源（= 引擎钩子 `svc.toolGuard`，组合根在引擎建好后装上，所以要 getter 而不是值）。
	 * 缺省 / 返回 `undefined` = **没有守卫**（不是错误）：工具照旧执行，只是插件看不到这一次调用。
	 * 钩子抛错也不阻断执行（`withToolGuard` 内部 catch 成 allow）——插件坏掉不能把用户的操作卡死。
	 */
	guard?: () => ToolGuardHook | undefined;
}

/**
 * 对话级 bash 中止：SDK 内置 bash 的 `execute` 第三参就是 `AbortSignal`（abort 时 SDK 自己
 * `killProcessTree`），所以内核只需要「执行开始登记 / 结束注销」这一层，`abortBash` 就有真句柄可拉。
 *
 * 合成 signal 用的是 `AbortSignal.any([上游, 句柄])`：会话中止 / 用户 ESC 与「停掉这条命令」两路都要
 * 真杀掉进程树，任一方向到达都算数。注销放在 `finally`：成功、失败、被中止三条路都不会漏表。
 * 登记只覆盖**真正开始执行之后**这一段（审批等待不算「正在跑的命令」），所以这层包在审批闸里面。
 */
export function withBashAbortHandle(
	def: ToolDefinition,
	options: { kills: BashAbortRegistry; conversationId?: () => string | undefined },
): ToolDefinition {
	const run = def.execute as (...args: unknown[]) => unknown;
	return {
		...def,
		execute: (async (...args: unknown[]) => {
			const handle = options.kills.register(options.conversationId?.());
			if (!handle) return run(...args);
			const upstream = args[2];
			const signal = upstream instanceof AbortSignal ? AbortSignal.any([upstream, handle.signal]) : handle.signal;
			try {
				return await run(args[0], args[1], signal, args[3], args[4]);
			} finally {
				handle.release();
			}
		}) as ToolDefinition["execute"],
	};
}

/**
 * 「写盘前先认领」的提示词单源：`edit` / `write` 是模型真正动手改文件的那个点，认领表的触发点
 * 只能长在这里——`claim_files` 自己的 snippet 只说得清「有这个工具」，不说「什么时候轮到它」。
 *
 * 为什么归内核而不是宿主：这两个工具的定义在内核（`createGuardedBuiltinTools`），宿主插不进
 * `promptGuidelines`；而 `claim_files` 工具本体在宿主（`server/claim-files-tool.ts`）——
 * 两边共用一个工作目录、同一张认领表，文案却必须各说各的那一半，所以只共享一个常量。
 */
export const PARALLEL_CLAIM_EDIT_GUIDELINE =
	"In a shared project, claim the paths you are about to write (claim_files) so a parallel run can steer around you";

/** 给写盘类工具补上「先认领」一条（已有的 guidelines 原样保留、顺序不动）。 */
function withClaimGuidance<T extends { promptGuidelines?: readonly string[] }>(def: T): T {
	const existing = Array.isArray(def.promptGuidelines) ? def.promptGuidelines : [];
	if (existing.includes(PARALLEL_CLAIM_EDIT_GUIDELINE)) return def;
	return { ...def, promptGuidelines: [...existing, PARALLEL_CLAIM_EDIT_GUIDELINE] } as T;
}

/**
 * 内置 `bash` / `edit` 在 SDK 里是直接执行、没有审批钩子的（审批只能长在工具定义里）。
 * 这里用 SDK 自己的定义工厂重建同名工具，再过 `withToolGuard` 的审批闸，
 * 由 `customTools` 覆盖内置同名项（SDK 的 definitionRegistry 是 `set(name, …)`，自定义后写覆盖内置）。
 */
/**
 * 远程工作区的 SSH/SFTP 操作由宿主注入：非远程 cwd 或没注入时，三个工具都走本地实现
 * （老树同口径）。内核不认识 SSH，也不该认识。
 */
export function createGuardedBuiltinTools(
	options: GuardedToolOptions & { remoteOpsOf?: RemoteSdkOperationsFactory },
): ToolDefinition[] {
	// 远程工作区要用 SSH/SFTP 的文件与命令操作（宿主注入）；非远程或没注入就走本地实现（老树同口径）。
	const remoteOps = options.remoteOpsOf?.(options.cwd);
	// shellPath 必须从 `settings.json` 透传（issue #866）：不传时 SDK 只按 `%ProgramFiles%\Git`
	// 与 PATH 探测，Windows 上 Git 装在别处的用户每次 bash 都 "No bash shell found"。
	const baseBash = createBashToolDefinition(options.cwd, {
		operations: (remoteOps?.bash ?? createLocalBashOperations({ shellPath: resolveShellPath(options.cwd) })) as never,
	});
	/**
	 * 模型可见面单源（`bash-prompt.ts`，宿主 `server/tool-prompts.ts` 转出同一份）：
	 * SDK 自带的 description 写的是「no default timeout」，与实际「默认 120s」互相矛盾。
	 */
	const modelFace = {
		description: BASH_DESCRIPTION,
		promptSnippet: BASH_PROMPT_SNIPPET,
		promptGuidelines: BASH_PROMPT_GUIDELINES,
		parameters: BASH_PARAMETERS,
	};
	// 终端接管（`terminalBash`）：语义全在宿主实现里（PTY、哨兵、后台通知），这里不再包 execute。
	const terminalBash = options.terminalBash?.();
	const bash: ToolDefinition = terminalBash
		? // 宿主实现是 SDK 工具定义的形状（契约层不引 SDK，转型在这里做一次）。
			({ ...terminalBash, ...modelFace } as unknown as ToolDefinition)
		: {
				...(baseBash as ToolDefinition),
				...modelFace,
				execute: async (toolCallId, params, signal, onUpdate, ctx) => {
					const raw = (params ?? {}) as {
						command?: string;
						timeout?: number;
						background?: boolean;
						waitMs?: number;
						notificationTimeoutSec?: number;
						head?: number;
						tail?: number;
					};
					const bg = options.background?.();
					const command = String(raw.command ?? "").trim();
					// 后台任务 / 前台校准都走宿主单源（`bash-timeout.ts`）：后台「0 = 不限」、前台「缺省 120s」。
					const timeoutSec = resolveBackgroundTimeoutSec(raw.timeout);
					const notificationTimeoutSec =
						typeof raw.notificationTimeoutSec === "number" &&
						Number.isFinite(raw.notificationTimeoutSec) &&
						raw.notificationTimeoutSec > 0
							? Math.floor(raw.notificationTimeoutSec)
							: 0;

					if (raw.background === true) {
						if (!command) throw new Error("background=true requires a non-empty command");
						// 远程先判：不管本服务器有没有 background 端口，远程都走不通，别报成「这台服务器不支持」。
						if (remoteOps) {
							// 远程工作区没有宿主侧的进程监管（registry 只 spawn 本地进程）。这里必须给出**可执行的替代**，
							// 一句 "not supported" 只会让模型改走 "nohup … &" 然后彻底看不见输出。
							throw new Error(
								"background=true is not supported on remote SSH workspaces: background jobs are supervised on the host machine only. " +
									"Start long-lived remote processes detached yourself and keep a log (e.g. `nohup <command> > /tmp/<name>.log 2>&1 & echo $!`), then read that log; they do not appear under background tasks.",
							);
						}
						if (!bg?.startJob) throw new Error("background=true is unavailable on this server");
						const job = await bg.startJob({
							command,
							cwd: options.cwd,
							label: command,
							timeoutSec,
							notificationTimeoutSec,
							...(options.conversationId?.() ? { origin: options.conversationId() } : {}),
						});
						const text = [
							`Started in the background: job ${job.id}, pid ${job.pid}.`,
							`Log file: ${job.logPath}`,
							`Use bg_task(action="status"/"kill", jobId="${job.id}") to inspect or stop. You will be notified automatically when it exits.`,
							job.head ? `Captured output:\n${job.head}` : "(no output yet)",
						].join("\n");
						return {
							content: [{ type: "text", text }],
							details: {
								background: true,
								jobId: job.id,
								pid: job.pid,
								logPath: job.logPath,
								// 与 `bg_task` / `bg_servers` 同一种 job 行：面板「本对话的后台任务」只认这个形状。
								// 少了它，任务运行期间对话内列表与计数看不见它（只能等终态通知才出现）。
								job: bgJobRow(job),
							},
						} as never;
					}

					const waitMs =
						typeof raw.waitMs === "number" && Number.isFinite(raw.waitMs) && raw.waitMs > 0
							? Math.floor(raw.waitMs)
							: 0;
					// 远程没有宿主侧后台监管：静默落到前台阻塞会让模型把「30 分钟的服务」当「等 10 秒就转后台」，
					// 于是它以为任务在后台跑、实际这次调用会一直等到超时（输出也随超时丢掉）。
					if (waitMs > 0 && remoteOps) {
						throw new Error(
							"waitMs is not supported on remote SSH workspaces: the command runs in the foreground until it exits. Pass a larger timeout instead.",
						);
					}
					if (waitMs > 0 && bg?.runJobWithWait && !remoteOps) {
						if (!command) throw new Error("command must be non-empty");
						const res = await bg.runJobWithWait({
							command,
							cwd: options.cwd,
							label: command,
							timeoutSec,
							notificationTimeoutSec,
							waitMs,
							...(signal ? { signal } : {}),
							...(options.conversationId?.() ? { origin: options.conversationId() } : {}),
						});
						if (res.completed) {
							const exit = res.job.exitCode;
							const body = res.output.trim() || "(no output)";
							if (exit !== null && exit !== 0) {
								throw new Error(`Command exited with code ${exit}\n${body}`);
							}
							return {
								content: [{ type: "text", text: body }],
								details: { exitCode: exit ?? 0, jobId: res.job.id },
							} as never;
						}
						// 中止（ESC / 上层 abort）：进程已被收掉、记录也没留。这里绝不能回「已转后台」——
						// 那条任务不在面板里、也没有终态通知，细节还会把一条 stale 的 running 行写进转录。
						if (res.aborted) {
							return {
								content: [
									{
										type: "text",
										text: `Command aborted after waitMs=${waitMs}; the process was stopped and nothing is left in the background.`,
									},
								],
								details: { background: false, aborted: true, jobId: res.job.id },
							} as never;
						}
						const text = [
							`Command exceeded waitMs=${waitMs} and moved to background: job ${res.job.id}, pid ${res.job.pid}.`,
							`Log file: ${res.job.logPath}`,
							`Use bg_task(action="status"/"kill", jobId="${res.job.id}") to inspect or stop. You will be notified automatically when it exits.`,
							res.output.trim() ? `Captured output:\n${res.output.trim()}` : "(no output yet)",
						].join("\n");
						return {
							content: [{ type: "text", text }],
							details: {
								background: true,
								promoted: true,
								jobId: res.job.id,
								pid: res.job.pid,
								logPath: res.job.logPath,
								// 转后台那一刻起它就是正式任务：把 job 行一起交给转录，面板立刻有这一条。
								job: bgJobRow(res.job),
							},
						} as never;
					}

					// 默认硬超时在**唯一执行出口**补上：SDK 的 bash 是「无默认超时」，且 `timeout: 0` 会直接抛
					// `Invalid timeout`。不补这一层就是「文档写 120s、实际无限等，靠 20 分钟看门狗收尸」。
					const result = (await baseBash.execute(
						toolCallId,
						withDefaultBashTimeout(raw) as never,
						signal,
						onUpdate,
						ctx,
					)) as { content?: Array<{ type: string; text?: string }> };
					// `head` / `tail` 以前只存在于 schema 里（description 让模型别用 `| head`），实际没人实现。
					// 现在在唯一出口截断一次：模型只看首尾几行，整段日志留在详情里。
					if ((raw.head || raw.tail) && result?.content?.[0]?.text != null) {
						result.content[0].text = applyHeadTail(result.content[0].text, raw.head, raw.tail, options.getLang());
					}
					return result as never;
				},
			};
	const write = withClaimGuidance(
		createWriteToolDefinition(options.cwd, remoteOps ? { operations: remoteOps.write as never } : undefined),
	);
	const edit = withClaimGuidance(
		createEditToolDefinition(options.cwd, remoteOps ? { operations: remoteOps.edit as never } : undefined),
	);
	// 插件守卫只在宿主装了 `toolGuard` 时才包一层：没装 = 连包装都不加（不为「空守卫」付一层 await）。
	const guard = options.guard ? makeLateToolGuard(options.guard) : undefined;
	const common = {
		guard,
		conversationId: options.conversationId,
		getLang: options.getLang,
		cwd: options.cwd,
		getRoots: options.getRoots,
		getRules: options.getRules,
		isApprovalEnabled: options.isApprovalEnabled,
		askApproval: options.askApproval,
	};
	// 写盘类工具默认规则库已经覆盖（`approval-default-rules.ts` 的 `tools: ["write","edit","patch"]`），
	// 这里只是把它们的执行接到同一个审批闸上。bash 里面再套一层中止句柄登记（审批等完才开始算「在跑」）。
	const killableBash = options.bashKills
		? withBashAbortHandle(bash as ToolDefinition, {
				kills: options.bashKills,
				...(options.conversationId ? { conversationId: options.conversationId } : {}),
			})
		: (bash as ToolDefinition);
	const tools: ToolDefinition[] = [
		withToolGuard(killableBash, { ...common, toolName: "bash" }),
		withToolGuard(write as ToolDefinition, { ...common, toolName: "write" }),
		withToolGuard(edit as ToolDefinition, { ...common, toolName: "edit" }),
	];
	if (remoteOps) {
		if (remoteOps.read) {
			const read = createReadToolDefinition(options.cwd, { operations: remoteOps.read as never });
			tools.push(withToolGuard(read as ToolDefinition, { ...common, toolName: "read" }));
		}
		if (remoteOps.ls) {
			tools.push(createLsToolDefinition(options.cwd, { operations: remoteOps.ls as never }) as ToolDefinition);
		}
		if (remoteOps.find) {
			tools.push(createFindToolDefinition(options.cwd, { operations: remoteOps.find as never }) as ToolDefinition);
		}
		if (remoteOps.grepExecute) {
			const grepExecute = remoteOps.grepExecute;
			const baseGrep = createGrepToolDefinition(options.cwd);
			tools.push({
				...(baseGrep as ToolDefinition),
				execute: async (_toolCallId, params) => {
					const text = await grepExecute((params ?? {}) as Parameters<typeof grepExecute>[0]);
					return { content: [{ type: "text", text }], details: undefined } as never;
				},
			});
		}
		if (remoteOps.bash) {
			const powershell = createPowerShellToolDefinition(options.cwd, {
				operations: remoteOps.bash as never,
			}) as unknown as ToolDefinition & {
				execute: (...args: unknown[]) => Promise<unknown>;
			};
			tools.push({
				...powershell,
				// 远程 powershell 与 bash 同一处归一：SDK 对漏传 timeout 是「不限时」。
				execute: (id: unknown, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) =>
					powershell.execute(id, withDefaultBashTimeout((params ?? {}) as object) as never, signal, onUpdate, ctx),
			} as ToolDefinition);
		}
	}
	return tools;
}

export const GUARDED_BUILTIN_NAMES = ["bash", "write", "edit"] as const;
