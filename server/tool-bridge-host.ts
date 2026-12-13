import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BackgroundToolPort } from "./core/runtime/contracts/background.js";
import type { ServerLang } from "./i18n.js";
import { createAskQuestionTool, type AskUserPort } from "./core/runtime/adapters/tools/ask-question.js";
import { makeAgentBotTool } from "./device-center/bot-creation-tool.js";
import { makeBgTaskTool } from "./core/runtime/adapters/tools/bg-task.js";
import { makeBrowserPageTool, type PageCallRequest, type PageCallResult } from "./browser-page-tool.js";
import { makeBrowserScriptTool } from "./browser-script-tool.js";
import { makeBrowserDesignTool } from "./browser-design-tool.js";
import { makeLspTool } from "./lsp-tool.js";
import { makePatchTool } from "./patch-tool.js";
import { makePresentFilesTool } from "./present-files-tool.js";
import { makeScheduleTool } from "./schedule-agent-tool.js";
import { makeSkillTool, type SkillCatalogEntry } from "./skill-tool.js";
import type { SchedulerStore } from "./scheduler-tasks.js";
import { makeClaimFilesTool } from "./claim-files-tool.js";
import type { ClaimStore } from "./claim-store.js";
import { makeCanvasTool } from "./canvas/canvas-agent-tool.js";
import { makePersistentTerminalTools, type PersistentTerminalToolsOptions, type TerminalManager } from "./terminals.js";
import { makeWorktreeTool } from "./worktree-tool.js";
import { makeSandboxTool, type SandboxToolHost } from "./sandbox-tool.js";
import { makeMcpManageTool, type McpManageToolHost } from "./mcp-agent-tool.js";
import { makeEnginePluginTool } from "./engine-plugin-tool.js";
import { makePhoneTool } from "./phone-tool.js";
import { makeSubagentTool, type SubagentToolHost } from "./subagents.js";
import type { PhoneCallFn } from "./core/runtime/contracts/phone.js";
import { makeObsRecallTool } from "./obs-recall-tool.js";
import { makeMemoryTool, workspaceScopeForCwd, type MemoryService } from "./memory/index.js";

export interface KeelHostToolsOptions {
	cwd: string;
	ownerId: string;
	conversationId?: string;
	getLang: () => ServerLang;
	pageCall: (req: PageCallRequest, signal: { aborted?: boolean }, conversationId?: string) => Promise<PageCallResult>;
	background?: () => BackgroundToolPort | undefined;
	askUser?: AskUserPort;
	terminals?: TerminalManager;
	terminalOptions?: PersistentTerminalToolsOptions;
	/** 定时任务调度存储（宿主单源 `SchedulerStore`）；缺省 = 不注册 `schedule`。 */
	schedule?: { store: () => SchedulerStore | undefined; engine?: () => string | undefined };
	/** 技能目录（宿主发现：`.pi/skills` 等）；缺省 = 不注册 `skill`。 */
	skills?: () => SkillCatalogEntry[];
	/** 并行认领表（全局单源，与标准引擎共用）；缺省 = 不注册 `claim_files`。 */
	claimFiles?: { store: () => ClaimStore | undefined; title?: (conversationId?: string) => string };
	/** 取回被上下文打包层外置的工具输出（`sessionsDir` = agentDir/sessions）；缺省 = 不注册 `obs_recall`。 */
	obsRecall?: { sessionsDir: string; sessionFile?: () => string | undefined };
	/** 画布流水线编辑（只读 dataDir）；缺省 = 不注册 `canvas`。 */
	canvas?: { dataDir: string };
	/** 全局持久化记忆（进程单例 MemoryService）；缺省 = 不注册 `memory`。 */
	memory?: { service: MemoryService };
	/** Git 工作树（切工作树 = 换工作区，由本引擎会话落地）；缺省 = 不注册 `worktree`。 */
	worktree?: { getCwd: () => string; setCwd: (path: string) => Promise<void>; onChanged?: () => Promise<void> };
	/** 受管沙盒（注册表 / diff / 写回全在宿主）；缺省 = 不注册 `sandbox`。 */
	sandbox?: SandboxToolHost;
	/** MCP 配置（pi / DSH 各管各的，Claude/Codex 由 CLI 管 → 不传）；缺省 = 不注册 `mcp_manage`。 */
	mcpManage?: McpManageToolHost;
	/** 手机操控的发起端（会话自己的挂起表）；缺省 = 不注册 `phone`。 */
	phoneCall?: PhoneCallFn;
	/** 引擎自带插件行（DSH profile 组合树 + 我们自己的覆盖层）；缺省 = 不注册 `engine_plugin`。 */
	enginePlugin?: { dataDir: () => string; executablePath?: () => string | undefined };
	/**
	 * 宿主子代理：外部引擎通过 MCP 桥看到的**就是**标准引擎那个 `conversation`（同一份 schema、
	 * 同一套校验与回执），只是挂上 `hostBridge` 让说明写明「宿主侧模板 / keel 侧模型」，
	 * 免得模型把引擎原生子代理和它各派一次（issue #1079）。缺省 = 不注册。
	 */
	subagents?: SubagentToolHost;
}

export function buildKeelHostTools(options: KeelHostToolsOptions): ToolDefinition[] {
	const pageClient = {
		pageCall: (req: PageCallRequest, signal: { aborted?: boolean }, convId?: string) =>
			options.pageCall(req, signal, convId ?? options.conversationId),
	};
	return [
		...(options.askUser
			? [createAskQuestionTool({ waiter: options.askUser, conversationId: options.conversationId })]
			: []),
		...(options.terminals
			? makePersistentTerminalTools(options.terminals, options.cwd, options.getLang, options.terminalOptions)
			: []),
		makeBrowserPageTool(pageClient, options.conversationId),
		makeBrowserScriptTool(pageClient, options.conversationId),
		makeBrowserDesignTool(pageClient, options.conversationId),
		...(options.obsRecall ? [makeObsRecallTool(options.obsRecall)] : []),
		makePresentFilesTool(options.cwd, { getLang: options.getLang }),
		...(options.skills ? [makeSkillTool({ listSkills: options.skills }, options.getLang)] : []),
		makeLspTool({ cwd: options.cwd, ownerId: options.ownerId, lang: options.getLang }),
		makePatchTool({ cwd: options.cwd, ownerId: options.ownerId, lang: options.getLang }),
		makeAgentBotTool(),
		// 派单：所有引擎同一个工具，不再有宿主专属的第二个派单出口。
		...(options.subagents
			? [
					makeSubagentTool(options.subagents, options.getLang, () => options.conversationId, {
						hostBridge: true,
					}),
				]
			: []),
		makeBgTaskTool({
			background: options.background ?? (() => undefined),
			conversation: () => options.conversationId,
		}),
		...(options.claimFiles
			? [
					makeClaimFilesTool(
						{
							cwd: () => options.cwd,
							self: () => ({
								convId: options.conversationId ?? "",
								title: options.claimFiles?.title?.(options.conversationId) ?? "",
							}),
							store: options.claimFiles.store,
						},
						options.getLang,
					),
				]
			: []),
		...(options.canvas
			? [makeCanvasTool({ dataDir: options.canvas.dataDir, getCwd: () => options.cwd }, options.getLang)]
			: []),
		...(options.memory
			? [
					(() => {
						const wsScope = workspaceScopeForCwd(options.cwd);
						return makeMemoryTool(options.memory!.service, {
							defaultScope: wsScope,
							defaultScopes: [wsScope, "global"],
							caller: {
								kind: "agent",
								id: options.conversationId ?? options.ownerId,
								allowedScopes: ["global", wsScope],
							},
						});
					})(),
				]
			: []),
		// 引擎无关的宿主工具：工作树 / 沙盒（两件都要，标准引擎走同一支端口）。
		...(options.worktree
			? [
					makeWorktreeTool(
						{
							getCwd: options.worktree.getCwd,
							setCwd: options.worktree.setCwd,
							...(options.worktree.onChanged ? { onWorktreeChanged: options.worktree.onChanged } : {}),
						},
						options.getLang,
					),
				]
			: []),
		...(options.sandbox ? [makeSandboxTool(options.sandbox, options.getLang)] : []),
		// MCP 配置按引擎各接一份（pi / DSH）；Claude/Codex 不传，工具就不出现。
		...(options.mcpManage ? [makeMcpManageTool(options.mcpManage, options.getLang)] : []),
		// 引擎自带插件行（DSH profile）：组合树与覆盖层全在宿主，外部引擎经 MCP 桥调同一支。
		...(options.enginePlugin ? [makeEnginePluginTool(options.enginePlugin, options.getLang)] : []),
		...(options.phoneCall ? [makePhoneTool({ phoneCall: options.phoneCall }, options.conversationId)] : []),
		/**
		 * 定时任务：调度器只有一个（宿主 `SchedulerStore`），所以 `list` / `cancel` 与标准引擎看到的是
		 * 同一批任务。报告投回「建任务的那条对话」：对话开着时本引擎能唤醒它（`EngineSeatService.wakeConversation`）；
		 * 关掉就只能如实转无头执行（没有按转录恢复驱动通道的能力），所以 `resumable: false`。
		 */
		...(options.schedule
			? [
					makeScheduleTool(
						{
							store: options.schedule.store,
							cwd: () => options.cwd,
							activeConversationId: () => options.conversationId ?? "",
							executionSource: () => ({
								cwd: options.cwd,
								conversationId: options.conversationId ?? "",
								sessionFile: "",
							}),
							// 任务记住创建它的引擎：桥接进来的 claude / dsh / codex 不该在无头时悄悄换成 pi。
							engine: () => options.schedule?.engine?.(),
							delivery: "conversation",
							resumable: false,
						},
						undefined,
						options.getLang,
					),
				]
			: []),
	];
}

/**
 * 外部引擎（内部 MCP 桥）调工具时没有 pi 会话上下文：没有 run、没有 UI、也没有 `executeTool`。
 * 桥能真给出来的只有 cwd，但**必须给**——`conversation` 派单直接读 `ctx.cwd`
 *（`server/core/runtime/subagents.ts` 的 spawn），传 `undefined` 会在运行期炸成
 * `Cannot read properties of undefined (reading 'cwd')`（#1111，这坑从前挂在 `delegate_task` 上）。
 *
 * 边界：将来若要更多字段，应当改在**构造期**注入（如同 `makePresentFilesTool(options.cwd)`），
 * 别往这里补——桥后面没有那活会话。
 */
export function bridgeToolContext(cwd: string): ExtensionToolContext {
	return { cwd } as unknown as ExtensionToolContext;
}
