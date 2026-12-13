import type { TransportPort } from "../contracts/ports.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { ProjectSource } from "../adapters/state/index.js";
import { pushProjects } from "../domains/projects/index.js";
import { refreshSessions, sessionListLimitOf } from "../domains/history/index.js";
import type { ModelPusher } from "../domains/models/index.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { DEFAULT_CONV_TITLE } from "../agent-formatters.js";
import type { ServerMessage, SessionSummary } from "../protocol.js";
import type { NativeCliPort } from "../contracts/native-cli.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import type { TerminalHost } from "../domains/terminals/index.js";
import type { ClientFrames, ClientRuntime } from "./client-runtime.js";

/** Build the `ClientFrames` push surface for a connected `ClientRuntime`. */
export function buildClientFrames(opts: {
	transport: TransportPort;
	stateStore: SettingsStorePort;
	clientId: string;
	runtime: ClientRuntime;
	projectSource: ProjectSource;
	modelPusher: ModelPusher;
}): ClientFrames {
	const { transport, stateStore, clientId, runtime, projectSource, modelPusher } = opts;
	let settingsFramePush: (() => void) | undefined;
	const pushSessionsFor = async (targetCwd: string): Promise<void> => {
		// 客户端请求过这个项目后，回合收尾才知道该自动补推哪一份历史列表。
		runtime.noteSessionsRequested(targetCwd);
		// 「解析不出会话目录」= 这次没有答案，不是「这个项目没有历史」（#1132）：
		// 空帧是**权威答案**，客户端收到就会把已渲染的历史行清掉。真没有历史的项目走的是
		// `scanHistory` 的空目录分支（`entries: []`），两种语义不能共用一条出口。
		const { root, matchCwd } = runtime.historyScanFor(targetCwd);
		if (!root) return;
		const pinned = { isPinned: (owner: string, file: string) => stateStore.isSessionPinned(owner, file) };
		// 条数是前端 `list_sessions.limit` 按项目设的（`setSessionListLimit`）：帧出口只按它截断，`hasMore` 跟着算。
		const limit = sessionListLimitOf(runtime.sessionLimits, targetCwd);
		// 同一项目可能同时有两轮扫盘（回合收尾的补推 + 用户展开触发的 list_sessions）：
		// 取一个代次，出帧前由帧层自己判「还有没有更新的答案已经发出去了」。
		const generation = runtime.beginSessionScan(targetCwd);
		const result = await refreshSessions({
			root,
			...(matchCwd ? { matchCwd } : {}),
			cwd: targetCwd,
			transport,
			state: runtime.historyState(),
			limit,
			isCurrent: () => runtime.shouldDeliverSessionFrame(targetCwd, generation),
			...pinned,
		});
		const scanState = runtime.historyState();
		for (const [file, state] of result.states) scanState.set(file, state);
		// `skipped` = 读不到目录；`!sent` = 通道关了 / 被更新的扫描顶掉。两种都没帧：
		// 这里也不能把「已下发」记忆清空 —— 否则 `hasSentHistoryRow` 会把已落盘的对话判回 `open`。
		if (!result.sent) return;
		runtime.noteSessionFrameDelivered(targetCwd, generation);
		if (
			runtime.noteSentHistoryFiles(
				targetCwd,
				result.entries.map((entry) => entry.sessionFile),
			)
		) {
			runtime.pushConversations();
		}
	};
	const frames: ClientFrames = {
		pushSettings: () => settingsFramePush?.(),
		pushDefaultModel: () => {
			const modelId = stateStore.getDefaultModel("pi") ?? null;
			if (!transport.isClosed()) transport.send({ type: "default_model", modelId });
		},
		pushProjects: async () => {
			await pushProjects({ transport, clientId, cwd: runtime.cwd, source: projectSource });
		},
		refreshSessions: async () => {
			if (!runtime.cwd) return;
			await pushSessionsFor(runtime.cwd);
		},
		// 侧栏展开非当前项目或钉子落在目标项目时，按 targetCwd 扫对应的会话目录并推帧。
		refreshSessionsFor: async (targetCwd: string) => {
			// 两个分支的根与归属过滤都由 `historyScanFor(targetCwd)` 定：不再分「当前项目走 historyRoot、
			// 其他项目走 historyRootFor」（两份解析就有两套口径）。
			await pushSessionsFor(targetCwd);
		},
		patchSession: (patch: { cwd: string; path: string; name?: string; pinned?: boolean; session?: SessionSummary }) => {
			if (!transport.isClosed()) transport.send({ type: "session_patched", ...patch });
		},
		listModels: () => {
			void modelPusher.push();
		},
	};
	return Object.assign(frames, {
		bindSettingsPush: (push: (() => void) | undefined) => {
			settingsFramePush = push;
		},
	});
}

/** Auto-title a newly created conversation from the first user prompt line. */
export function applyPromptAutoTitle(conv: Conversation, text: string): void {
	if ((conv.meta.title === "新对话" || conv.meta.title === "New Chat") && text.trim()) {
		const first = text.trim().split("\n")[0].trim();
		const clean = first.length > 30 ? `${first.slice(0, 30)}…` : first;
		if (clean) conv.rename(clean, Date.now());
	}
}

export function restoreTranscriptTitle(conv: Conversation, transcriptTitle: string | undefined, now: number): boolean {
	if (conv.meta.kind !== "user" || !conv.meta.sessionFile || conv.meta.title !== DEFAULT_CONV_TITLE) return false;
	if (!transcriptTitle || transcriptTitle === DEFAULT_CONV_TITLE) return false;
	conv.rename(transcriptTitle, now);
	return true;
}

/** Flush the owning runtime and any cross-client peer holding the conversation. */
export function flushConversationAndPeer(
	runtime: ClientRuntime,
	conv: Conversation,
	findRuntime?: (clientId: string) => ClientRuntime | undefined,
): void {
	runtime.publisher.flush({ forceFull: true });
	runtime.pushConversations();
	const currentClientId = conv.meta.clientId;
	if (currentClientId && currentClientId !== runtime.clientId) {
		const target = findRuntime?.(currentClientId);
		if (target) {
			target.publisher.flush({ forceFull: true });
			target.pushConversations();
		}
	}
}

export interface CoreNativeCliSinks {
	/** 每对话一支的终端管理器（宿主 `TerminalManager`）；`cwd` 只用于懒建时定工作区根。 */
	terminalOf(conversationId: string, cwd?: string): unknown;
	/** 出帧（宿主事件驱动的帧：`native_cli_event` / `native_cli_prompt_submitted`）。 */
	emit(msg: ServerMessage): void;
	/** 状态/归属变了：刷快照 + 推 `conversations` 帧。 */
	publish(): void;
	/** 历史列表重扫（标题写回 / 新转录落盘之后）。 */
	refreshSessions(): void;
	renameConversation?(conversationId: string, title: string): void;
	/** 「继承当前对话模型」开关：客户端设置里的开关 + 当前对话的模型，两者都只有宿主知道。 */
	inheritModel(preset: string): { provider: string; id: string } | undefined;
	/** 手机通知（手机不在浏览器里，只能由引擎级回调送出去）；缺省 = 不推手机。 */
	notifyMobile?(event: Omit<MobileNotificationEvent, "clientId">): void;
}

/** Build the optional `nativeCli` host port for a `ClientRuntime`. */
export function buildNativeCliPort(opts: {
	factory:
		| ((deps: {
				terminalOf: (conversationId: string, cliCwd?: string) => ReturnType<TerminalHost["managerFor"]>;
				emit: (msg: any) => void;
				publish: () => void;
				refreshSessions: () => void;
				renameConversation: (conversationId: string, title: string) => void;
				inheritModel: (preset: string) => { provider: string; id: string } | undefined;
				notifyMobile?: (event: Omit<MobileNotificationEvent, "clientId">) => void;
		  }) => NativeCliPort)
		| undefined;
	terminalHost: TerminalHost;
	cwd: string;
	transport: TransportPort;
	runtime: ClientRuntime;
	frames: ClientFrames;
	stateStore: SettingsStorePort;
	clientId: string;
	activeSessionModel: () => { provider: string; id: string } | undefined;
	notifyMobile?: (event: MobileNotificationEvent) => void;
}): NativeCliPort | undefined {
	const {
		factory,
		terminalHost,
		cwd,
		transport,
		runtime,
		frames,
		stateStore,
		clientId,
		activeSessionModel,
		notifyMobile,
	} = opts;
	return factory?.({
		terminalOf: (conversationId, cliCwd) => terminalHost.managerFor(conversationId, cliCwd ?? cwd),
		emit: (msg) => {
			if (!transport.isClosed()) transport.send(msg);
		},
		publish: () => {
			if (runtime.isDisposed()) return;
			runtime.publisher.request();
			runtime.pushConversations();
		},
		refreshSessions: () => void frames.refreshSessions(),
		renameConversation: (conversationId, title) => runtime.registry.get(conversationId)?.rename(title),
		inheritModel: (preset) => {
			const inherit = stateStore.getSettingsSnapshot(clientId).nativeCliInheritModel as
				Record<string, boolean | undefined> | undefined;
			if (!inherit?.[preset]) return undefined;
			return activeSessionModel();
		},
		...(notifyMobile
			? {
					notifyMobile: (event) => notifyMobile({ ...event, clientId }),
				}
			: {}),
	});
}
