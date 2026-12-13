/**
 * keel 的 Profile 装配计划（从 `keel-driver.ts` 抽出的纯组合）。
 *
 * 责任：决定插件树长什么样——基础七件套 + 一行 `insert`（工具检索、codemode、宿主工具源、
 * 两个模式门禁、子代理、审批、问卷），以及"宿主自带 transport 时禁掉引擎的 pi-ai 传输"。
 *
 * 为什么值得独立：装配顺序、门禁是否插入、宿主工具行的排位都是**契约**（错一位就是两个工具抢同一个名字，
 * 或者门禁没装却点亮能力位）。抽出来后给一份假 hooks 就能断言这些不变量，不必起真实会话。
 *
 * 边界：不启动 host、不读设置、不碰磁盘；副作用面（子会话、审批、问卷）全部以回调注入。
 */
import {
	createApprovalPlugin,
	createAskUserPlugin,
	createCodemodePlugin,
	createDefaultKeelPlugins,
	createSubagentPlugin,
	createToolSearchPlugin,
	type ApprovalPluginOptions,
	type AskUserPluginOptions,
	type HostToolSource,
	type ModeGate,
	type PathGuard,
	type PluginDef,
	type ProfilePatch,
	type ShellResolver,
	type SubagentPluginOptions,
} from "../../keel-engine/src/index.js";
import { resolveToolShell } from "../bg-tasks/shell.js";

export interface KeelProfileHooks {
	/** `tool_search` 提升按需工具时回投会话。 */
	readonly onPromoteTools: (sessionId: string, names: readonly string[]) => void;
	/** 子代理的一切（宿主 / 模型 / 转录 / 事件）由调用方给。 */
	readonly subagent: SubagentPluginOptions;
	/** 审批结论来源（宿主弹窗 / 规则）。 */
	readonly decideApproval: ApprovalPluginOptions["decide"];
	/** 规则库先判（能力 × 资源），未命中返回 null。 */
	readonly predecideApproval?: ApprovalPluginOptions["predecide"];
	/** 问卷投递（宿主 sink）。 */
	readonly askUser: AskUserPluginOptions["ask"];
}

export interface KeelProfileInput {
	readonly cwd: string;
	readonly agentDir?: string;
	/** 路径边界单源（`server/path-boundary.ts` → `isInsideRoots`）。 */
	readonly pathGuard: PathGuard;
	/** 整行命令 → 启动目标（默认走宿主单源 `bg-tasks/shell.ts` 的 `resolveToolShell`）。 */
	readonly shell?: ShellResolver;
	/** 宿主是否自带 transport（是则禁掉引擎自带的 pi-ai 传输行）。 */
	readonly hostTransport: boolean;
	readonly planGate: ModeGate | null;
	readonly delegateGate: ModeGate | null;
	readonly hostToolSource: HostToolSource;
	/**
	 * 远程工作区时整行替换执行载体（exec-backend → ssh）。不给就是本地载体。
	 * 用 replace 而不是 insert：两个载体同时在场会出现「读本地、执行远程」的半吊子。
	 */
	readonly remoteBackend?: PluginDef;
	/** 沙盒工作区：同样整行替换执行载体（IO 受限 + exec 拒绝）。与 `remoteBackend` 互斥。 */
	readonly sandboxBackend?: PluginDef;
	readonly hooks: KeelProfileHooks;
}

export function buildKeelProfile(input: KeelProfileInput): {
	base: readonly PluginDef[];
	patches: readonly ProfilePatch[];
} {
	const base = createDefaultKeelPlugins({
		cwd: input.cwd,
		pathGuard: input.pathGuard,
		// 整行命令交给宿主单源解析出来的真 bash（Windows 上候选顺序在 `server/windows-bash.ts`）。
		// 解析不到时 resolveToolShell 返回 null，引擎 fail-closed 报错，不回落 cmd.exe。
		shell: input.shell ?? resolveToolShell,
		transport: { agentDir: input.agentDir },
	});
	if (input.remoteBackend && input.sandboxBackend) {
		// 两个都替换同一行：静默取一个会让「远程工作区」或「沙盒」的边界承诺落空。
		throw new Error("exec-backend replaced twice: remoteBackend and sandboxBackend are mutually exclusive");
	}
	const backendOverride = input.remoteBackend ?? input.sandboxBackend;
	const patches: ProfilePatch[] = [
		{
			source: "keel-driver",
			...(backendOverride ? { replace: { "exec-backend": backendOverride } } : {}),
			...(input.hostTransport ? { disable: ["transport-pi-ai"] } : {}),
			insert: [
				createToolSearchPlugin({
					onPromote: (sessionId, names) => input.hooks.onPromoteTools(sessionId, names),
				}),
				createCodemodePlugin(),
				input.hostToolSource.plugin,
				// 门禁紧随工具源：它们只拦调用，不注册工具，排位在这里只影响 `host.dump()` 的可读性。
				...(input.planGate ? [input.planGate.plugin] : []),
				...(input.delegateGate ? [input.delegateGate.plugin] : []),
				createSubagentPlugin(input.hooks.subagent),
				createApprovalPlugin({
					decide: (call) => input.hooks.decideApproval(call),
					...(input.hooks.predecideApproval ? { predecide: input.hooks.predecideApproval } : {}),
				}),
				createAskUserPlugin({ ask: input.hooks.askUser }),
			],
		},
	];
	return { base, patches };
}
