/**
 * 引擎装配计划：把"宿主具备什么"折成 `{ base 插件, patches, 工具源, 两道门 }`。
 *
 * 为什么独立：这份计划是**纯构造、无副作用**的，且有两个消费者——真正的 host 启动，以及
 * "host 还没起时"的能力面（`resolvePlannedServices`）。以前两处共用驱动里的同一个私有方法，
 * 于是装配细节（钩子顺序、门禁拓扑）与驱动的其余状态纠缠在一起，翻一处要读全类。
 *
 * 边界：只装配，不启动、不 dispose；所有宿主侧状态都通过 `ctx` 里的取数函数**按需**读取
 * （会话、host、模型、sink 都可能在计划创建之后才出现）。
 */
import {
	createDelegateModeGate,
	createHostToolSource,
	createPlanModeGate,
	type DelegateModeGate,
	type HostToolSource,
	type PlanModeGate,
	type PluginDef,
	type ProfilePatch,
} from "../../keel-engine/src/index.js";
import { isInsideRoots } from "../path-boundary.js";
import type { HostDelegatePolicy } from "../delegate-bridge.js";
import type { HostPlanModePolicy } from "../plan-mode-bridge.js";
import { CANCELLED, fromQuestionResult, toUiQuestions } from "./ask-user-bridge.js";
import type { ApprovalBridge } from "./keel-approval-bridge.js";
import { buildKeelProfile } from "./keel-profile.js";
import { collectHostToolEntries } from "./keel-host-tools.js";
import type { RemoteSshTarget } from "./keel-ssh-backend.js";
import { createRemoteBackendPlugin, type RemoteSshTransport } from "./keel-ssh-backend.js";
import { createSandboxBackendPlugin } from "./keel-sandbox-backend.js";
import { createTranscript } from "./keel-transcript.js";
import type { SubagentSinkBridge } from "./subagent-sink-bridge.js";
import type { KeelExternalTool } from "./keel-external-tool.js";
import type { InternalMcpToolDef } from "../universal/internal-mcp.js";
import type {
	AgentSession,
	ModelRef,
	ModelTransport,
	PluginHost,
	ToolCallContext,
	TranscriptLeaseRegistry,
} from "../../keel-engine/src/index.js";
import type { AgentEventSink } from "../universal/driver-base.js";
import type { ApprovalPreDecision } from "../../keel-engine/src/plugins/approval.js";

export interface KeelPlanContext {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly dataDir?: string;
	readonly transport?: ModelTransport;
	/** 远程工作区：给了就换 ssh 载体（宿主 SSH 服务由 `remoteBackend` 注入）。 */
	readonly remote?: RemoteSshTarget;
	/** 沙盒工作区根（给了就换沙盒载体：IO 受限 + exec 拒绝）。 */
	readonly sandboxRoot?: string;
	/** 取数函数（不是数组）：宿主工具可能在计划创建之后才到（`setInternalTools`）。 */
	readonly hostTools: () => readonly InternalMcpToolDef[];
	readonly externalTools?: (cwd: string) => readonly KeelExternalTool[];
	readonly planModePolicy?: HostPlanModePolicy;
	readonly delegateModePolicy?: HostDelegatePolicy;
	readonly approvalDecider?: (call: ToolCallContext) => ApprovalPreDecision;
	readonly approvals: ApprovalBridge;
	readonly subagents: SubagentSinkBridge;
	readonly leases: TranscriptLeaseRegistry;
	/** 下列取数函数都是**惰性**的：计划创建时这些对象可能还不存在。 */
	readonly session: () => AgentSession | null;
	readonly host: () => PluginHost | null;
	readonly model: () => ModelRef | null;
	readonly sink: () => AgentEventSink | null;
}

export interface KeelPlan {
	readonly base: readonly PluginDef[];
	readonly patches: readonly ProfilePatch[];
	readonly hostToolSource: HostToolSource;
	readonly planGate: PlanModeGate | null;
	readonly delegateGate: DelegateModeGate | null;
}

export function buildKeelPlan(ctx: KeelPlanContext): KeelPlan {
	const hostToolSource = createHostToolSource(() =>
		collectHostToolEntries({
			external: ctx.externalTools?.(ctx.cwd) ?? [],
			internal: ctx.hostTools(),
		}),
	);
	const planGate = ctx.planModePolicy
		? createPlanModeGate({ denial: ({ toolName, args }) => ctx.planModePolicy!.denial(toolName, args) })
		: null;
	const delegateGate = ctx.delegateModePolicy
		? createDelegateModeGate({ denial: ({ toolName, args }) => ctx.delegateModePolicy!.denial(toolName, args) })
		: null;
	const { base, patches } = buildKeelProfile({
		cwd: ctx.cwd,
		...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}),
		// 边界只认单源（`server/path-boundary.ts` → 「按 OS 顺序跟随链接」的 `isInsideRoots`）：
		// 引擎只定义端口，宿主绑判定；`..` 与工作区内的链接指向区外都会在这里被拒。
		pathGuard: (target) => isInsideRoots(target, [ctx.cwd]),
		...(ctx.remote ? { remoteBackend: createRemoteBackendPlugin(ctx.remote) } : {}),
		...(ctx.sandboxRoot && !ctx.remote
			? {
					sandboxBackend: createSandboxBackendPlugin({
						root: ctx.sandboxRoot,
						pathGuard: (target) => isInsideRoots(target, [ctx.sandboxRoot!]),
					}),
				}
			: {}),
		hostTransport: Boolean(ctx.transport),
		planGate,
		delegateGate,
		hostToolSource,
		hooks: {
			onPromoteTools: (_sessionId, names) => {
				ctx.session()?.promoteTools(names);
			},
			subagent: {
				getHost: () => ctx.host()!,
				getModel: () => ctx.model() ?? { provider: "pending", id: "default" },
				getCwd: () => ctx.cwd,
				// 子代理是一等 session：自己的转录（有 dataDir 就落盘）+ 父子边写进父日志。
				transcriptFor: ({ sessionId }) =>
					createTranscript({ dataDir: ctx.dataDir, sessionId, cwd: ctx.cwd, leases: ctx.leases }),
				parentTranscript: () => ctx.session()?.transcriptStore,
				callbacks: ctx.subagents.callbacks(() => ctx.session()?.id ?? ""),
			},
			decideApproval: (call) => ctx.approvals.decide(call),
			...(ctx.approvalDecider ? { predecideApproval: ctx.approvalDecider } : {}),
			askUser: async (questions, signal) => {
				const sink = ctx.sink();
				if (!sink?.onAskUserQuestions) return CANCELLED;
				return fromQuestionResult(await sink.onAskUserQuestions(toUiQuestions(questions), signal));
			},
		},
	});
	return { base, patches, hostToolSource, planGate, delegateGate };
}
