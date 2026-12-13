import { keelFallbackCapabilities } from "./keel-capabilities.js";
import { hostDelegatePolicy } from "../delegate-bridge.js";
import { hostPlanModePolicy } from "../plan-mode-bridge.js";
import type { ClientStateStore } from "../client-state.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { EngineSeatService } from "../universal/engine-seat-service.js";
import { KeelAgentDriver, type KeelExternalTool } from "./keel-driver.js";

/**
 * 独立 `keel` 引擎的 EngineService 实现（一等原生能力，零依赖旧 `pi` 引擎的 `server/core/runtime/`）。
 * 通过 `pluginToolsProvider` 自动挂载宿主 `mcp.json` 与插件工具，并直连设置页全部工具/上下文/提示词/审批配置。
 */
export class KeelAgentService extends EngineSeatService {
	constructor(opts: {
		cwd: string;
		dataDir: string;
		agentDir?: string;
		stateStore?: ClientStateStore;
		backgroundTasks?: BackgroundTaskService;
		internalMcpUrl?: () => string | null;
		/**
		 * 远程工作区解析（宿主单源）：给了就按返回结果换 SSH 执行载体。
		 * 放在回调里是因为 `server/keel-engine/**` 不许 import `server/core/runtime/*`（远程 URI 解析在那边）。
		 */
		remoteFor?: (cwd: string) => import("./keel-ssh-backend.js").RemoteSshTarget | null;
		/**
		 * 沙盒工作区识别（宿主单源 `SandboxManager`）：返回受管根就换沙盒载体。
		 * 注入而不是在这里 new：`server/keel-engine/**` 不碰沙盒生命周期，只收一个窄口。
		 */
		sandboxRootFor?: (cwd: string) => string | null;
		/** 审批规则库（宿主单源）：命中 allow/deny 就不弹窗。 */
		approvalDecider?: (
			call: import("../../keel-engine/src/index.js").ToolCallContext,
		) => { readonly action: "allow" | "deny"; readonly reason?: string } | null;
	}) {
		let serviceRef: KeelAgentService | null = null;
		super({
			cwd: opts.cwd,
			dataDir: opts.dataDir,
			agentDir: opts.agentDir,
			stateStore: opts.stateStore,
			backgroundTasks: opts.backgroundTasks,
			internalMcpUrl: opts.internalMcpUrl,
			engine: "keel",
			createDriver: (cwd: string) => {
				const remote = opts.remoteFor?.(cwd) ?? null;
				const sandboxRoot = remote ? null : (opts.sandboxRootFor?.(cwd) ?? null);
				return new KeelAgentDriver(cwd, {
					dataDir: opts.dataDir,
					agentDir: opts.agentDir,
					...(remote ? { remote } : {}),
					...(sandboxRoot ? { sandbox: { root: sandboxRoot } } : {}),
					getExternalTools: (targetCwd) => (serviceRef?.pluginToolsProvider?.(targetCwd) ?? []) as KeelExternalTool[],
					getSettings: () => opts.stateStore?.getSettings("__default__"),
					// 计划模式的产品语义（什么算只读、提示词说什么）在宿主侧单源，驱动只收窄口。
					planModePolicy: hostPlanModePolicy,
					delegateModePolicy: hostDelegatePolicy,
					...(opts.approvalDecider ? { approvalDecider: opts.approvalDecider } : {}),
				});
			},
			capabilities: keelFallbackCapabilities(),
		});
		serviceRef = this;
	}
}
