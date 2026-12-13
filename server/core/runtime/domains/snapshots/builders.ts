import type { SandboxInfo, UiState, WorktreeInfo } from "../../protocol.js";
import type {
	SnapshotConversationView,
	SnapshotEnvView,
	SnapshotProduct,
	SnapshotView,
} from "../../contracts/snapshot-view.js";
import type { SnapshotProductBuilder } from "./publisher.js";
import { buildSnapshotProduct } from "./channel.js";

const EMPTY_STATS: UiState["stats"] = {
	totalMessages: 0,
	tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	cost: 0,
	contextUsage: { tokens: null, contextWindow: 0, percent: null },
};

/** 空对话也能出合法帧：域没接上的字段一律给「空值」而不是省略，客户端不用做缺字段兜底。 */
export function buildSnapshotState(rev: number, env: SnapshotEnvView, conv: SnapshotConversationView | null): UiState {
	const base: UiState = {
		clientId: env.clientId,
		cwd: env.cwd,
		sessionId: conv?.sessionId ?? "",
		conversationId: conv?.conversationId ?? "",
		rev,
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		queue: { steering: [], followUp: [] },
		tools: [],
		version: env.settingsVersion,
		piConfigured: env.piConfigured,
		piAgentInstalled: env.piAgentInstalled,
		stats: EMPTY_STATS,
		pendingQuestion: null,
		bot: null,
	};
	if (!conv)
		return {
			...base,
			workspaceRoots: env.workspaceRoots ? [...env.workspaceRoots] : undefined,
			...sandboxAndWorktree(env),
		};
	return {
		...base,
		...(env.workspaceRoots ? { workspaceRoots: [...env.workspaceRoots] } : {}),
		...(env.homeDir ? { homeDir: env.homeDir } : {}),
		...(env.desktopDir ? { desktopDir: env.desktopDir } : {}),
		...(env.capabilities ? { engineCapabilities: env.capabilities } : {}),
		...(conv.sessionFile ? { sessionFile: conv.sessionFile } : {}),
		// 临时对话标记：老实现 `isEphemeral` 每帧都带（提示条据此渲染），缺省 `false` 不省略。
		isEphemeral: conv.isEphemeral === true,
		// 计数投影：视图给了就用（宿主认得分类 / 软上限），没给就回落空值（`EMPTY_STATS`）。
		stats: conv.stats ?? EMPTY_STATS,
		messages: [...conv.messages],
		streamingMessage: conv.streamingMessage,
		isStreaming: conv.isStreaming,
		model: conv.model,
		thinkingLevel: conv.thinkingLevel,
		availableThinkingLevels: [...conv.availableThinkingLevels],
		queue: {
			steering: [...conv.steering],
			followUp: [...conv.followUp],
			...(conv.queueEntries ? { entries: conv.queueEntries } : {}),
		},
		...(conv.errorMessage ? { errorMessage: conv.errorMessage } : {}),
		...(conv.retry ? { retry: conv.retry } : {}),
		// 压缩横幅（#1042）：只在真在压缩时出键；老实现 `compaction: compactionBanner(conv.compaction)` 同一口径。
		...(conv.compaction ? { compaction: conv.compaction } : {}),
		...(conv.turnTiming ? { turnTiming: conv.turnTiming } : {}),
		...(conv.agentPreset ? { agentPreset: conv.agentPreset } : {}),
		permission: conv.permission ?? null,
		// 计划看板：恒出键（与老实现 `plan: planManager.getPlan(conv.id) ?? null` 同口径）。
		// 快照整体替换客户端 `state`，这里不给键就等于把 `plan_updated` 刚设上的计划抹掉。
		plan: conv.plan ?? null,
		planMode: conv.delegateMode !== undefined ? conv.planMode === true : false,
		delegateMode: conv.delegateMode === true,
		delegateConvId: conv.delegateConvId ?? null,
		...(conv.draft ? { draft: conv.draft } : {}),
		...(conv.pendingApprovals && conv.pendingApprovals.length > 0 ? { pendingApprovals: conv.pendingApprovals } : {}),
		...sandboxAndWorktree(env),
		pendingQuestion: conv.pendingQuestion ?? null,
		// 建议按钮：只在有内容时出键（旧帧形状不变）。
		...(conv.actionSuggestions && conv.actionSuggestions.length > 0
			? { actionSuggestions: conv.actionSuggestions }
			: {}),
		bot: conv.bot ?? null,
		...(conv.nativeCli ? { nativeCli: conv.nativeCli } : {}),
		tools: [...conv.tools],
	};
}

/** 沙盒 / 工作树：两个字段在协议里都是可空值，没值就不写键（旧帧形状逐字不变）。 */
function sandboxAndWorktree(env: SnapshotEnvView): { sandbox?: SandboxInfo | null; worktree?: WorktreeInfo | null } {
	return {
		...(env.sandbox !== undefined ? { sandbox: env.sandbox } : {}),
		...(env.worktree !== undefined ? { worktree: env.worktree } : {}),
	};
}

/**
 * 内容拼装：快照状态 → 交付产品（`light` + `messages`）。**不拼帧、不判全量/增量**——
 * 帧种类归宿主的出帧闸（`channel.ts`），每个 sink 一份基线。
 */
export function createSnapshotProductBuilder(getView: () => SnapshotView): SnapshotProductBuilder {
	return {
		product: (frame): SnapshotProduct => {
			const state = buildSnapshotState(frame.rev, getView().env, getView().conversation);
			const { messages, ...light } = state;
			return buildSnapshotProduct(light, messages);
		},
	};
}
