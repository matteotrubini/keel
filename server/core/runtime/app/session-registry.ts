import type { Conversation } from "../kernel/conversation/index.js";
import { openTurnSession, type OpenedSession } from "../adapters/sdk/index.js";
import type { PromptRenderHost } from "../contracts/prompt-render.js";
import type { RequestReminder } from "../adapters/sdk/request-reminder.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import { transcriptPlacementOf } from "../domains/sessions/placement.js";
import type { TranscriptClaims, TranscriptLease, TranscriptOwner } from "./transcript-claims.js";

export interface SessionRegistryOptions {
	agentDir: string;
	/** 本 registry 属于哪个客户端（转录 claim 的 owner 维度）。缺省 = 不启用 claim。 */
	clientId?: string;
	/** 引擎级转录所有权表：同一份转录跨 runtime 只允许一个持有者。缺省 = 不启用（测试/旧装配）。 */
	claims?: TranscriptClaims;
	/** 数据目录（用于把 `ssh://` 远程工作区映射到本地会话镜像目录）。 */
	dataDir?: string;
	/** 开会话时注册哪些工具；由装载域算出，注册表不做默认值。 */
	toolsFor?(conversation: Conversation): readonly string[] | undefined;
	/** 开会话时注册哪些自定义工具；由 app 层按对话装配。 */
	customToolsFor?(conversation: Conversation): readonly unknown[] | undefined;
	/**
	 * 这条对话的每轮尾部提醒（宿主现算，例如并行认领简报）：缺省 = 不挂 `context` 钩子；
	 * 返回 `undefined` 的对话这一轮不追加。**开会话时算一次，内容在每轮请求时现算**。
	 */
	requestReminderFor?(conversation: Conversation): RequestReminder | undefined;
	/** Bot 私聊转录的存放目录（单源在宿主侧：`<agentDir>/bot-sessions/<botId>`）。 */
	botSessionDir?(botId: string): string | undefined;
	/** 会话打开时绑定 Bot 身份与转录锚点（停用/降级/孤儿拦截/重绑锚点）。 */
	bindBotSession?(conversation: Conversation, opened: OpenedSession): Promise<void>;
	prepare?(conversation: Conversation): Promise<void>;
	/**
	 * 这条对话开会话时要绑的扩展 UI 上下文（`UiBridgePort.uiContextFor` 的结果）：缺省 = 不绑扩展。
	 * `conv.meta.kind === "subagent"` 传 `undefined`（headless：dialog 立刻 `null`，不等浏览器）。
	 */
	uiContextOf?(conversation: Conversation): unknown;
	onOpened?(conversation: Conversation, opened: OpenedSession): void;
	onClosed?(conversationId: string): void;
	onTransferred?(sourceRegistry: SessionRegistry, sourceId: string, targetId: string): void;
	onSessionFile?(conversation: Conversation, sessionFile: string): void;
	/** 注册表把所有会话都关掉之后（客户端断开）：长生命周期的订阅在这里收口。 */
	onCloseAll?(): void;
	/** 门控重放（计划/审查者模式拨开关之后）：活动集的写口在 app 层，注册表只负责转发。 */
	replayToolGating?(conversationId?: string): void;
}

export class SessionUnavailableError extends Error {
	readonly code = "session_unavailable";

	constructor(conversationId: string, reason: string) {
		super(`conversation ${conversationId} cannot open a session: ${reason}`);
		this.name = "SessionUnavailableError";
	}
}

/** 同一份转录已被别的客户端持有：调用方必须 fail-closed，绝不能回落再开一份。 */
export class SessionHeldError extends Error {
	readonly code = "session_held";
	readonly owner: TranscriptOwner;

	constructor(owner: TranscriptOwner) {
		super("session file is already held by another client");
		this.name = "SessionHeldError";
		this.owner = owner;
	}
}

interface RegisteredSession {
	opened: OpenedSession;
	lease?: TranscriptLease;
}

/**
 * 按对话持有的 SDK 会话：建/开一个、换掉旧的、退役时释放。
 * 相位闸在这里复述一次（fail-closed 先于开会话）：退役中的对话不会因为调用顺序而被重新拉起来。
 */
export class SessionRegistry {
	private readonly byConversation = new Map<string, RegisteredSession>();
	private readonly inFlight = new Map<string, Promise<OpenedSession>>();
	private disposed = false;
	private readonly options: SessionRegistryOptions;
	/** 提示词覆写端口（宿主渲染正文）：缺省 = 内核不改提示词。 */
	private promptRender: PromptRenderHost | undefined;

	constructor(options: SessionRegistryOptions) {
		this.options = options;
	}

	/**
	 * 挂上提示词覆写通道（宿主面装配时接一次，之后开的会话都带）：只存引用，不开会话、不改任何默认值。
	 * 已经开着的会话不回溯：扩展在 `createAgentSessionServices` 那一刻定下，改它就等于重建会话。
	 */
	attachPromptRender(host: PromptRenderHost | undefined): void {
		this.promptRender = host;
	}

	has(conversationId: string): boolean {
		return this.byConversation.has(conversationId);
	}

	get(conversationId: string): OpenedSession | undefined {
		return this.byConversation.get(conversationId)?.opened;
	}

	/** 模式开关拨完之后的门控重放（会话没开就什么也不做：开会话时 `onOpened` 会重放一次）。 */
	replayToolGating(conversationId?: string): void {
		this.options.replayToolGating?.(conversationId);
	}

	transferFrom(other: SessionRegistry, sourceId: string, targetId: string): OpenedSession | undefined {
		const entry = other.byConversation.get(sourceId);
		if (!entry) return undefined;
		// 目标这边已经有会话了 = 这次搬迁没真正发生（或已经搬过）：**不覆盖**。
		// 覆盖会把一份活着的、正在跑的会话换成空壳（过户回滚时在跑的那一轮就此蒸发）。
		if (this.byConversation.has(targetId)) return undefined;
		const { opened } = entry;
		const claims = this.options.claims ?? other.options.claims;
		const fromClient = other.options.clientId;
		const toClient = this.options.clientId;
		let nextLease = entry.lease;
		if (opened.sessionFile && claims && fromClient && toClient) {
			const toOwner: TranscriptOwner = { clientId: toClient, conversationId: targetId };
			// 所有权和会话一起搬：任何一刻只有一个 writer。搬不动就留在原处，让调用方回滚。
			if (entry.lease) {
				nextLease = entry.lease.transferTo(toOwner, opened);
			} else {
				const moved = claims.transferOrAdopt(
					opened.sessionFile,
					{ clientId: fromClient, conversationId: sourceId },
					toOwner,
					opened,
				);
				if (moved) {
					const adopted = claims.adopt(opened.sessionFile, toOwner, opened);
					if (adopted.ok) nextLease = adopted.lease;
				} else {
					nextLease = undefined;
				}
			}
			if (!nextLease) {
				// 所有权搬不动 = 目标/第三方已经持有：不能只搬 session 不搬所有权，交给过户回滚。
				throw new SessionHeldError(
					claims.ownerOf(opened.sessionFile) ?? { clientId: fromClient, conversationId: sourceId },
				);
			}
		}
		other.byConversation.delete(sourceId);
		this.byConversation.set(targetId, { opened, lease: nextLease });
		// 先搬（目标侧把该接的资源接过去），再让**来源**收口：`onTransferred` 只把要搬的搬走，
		// 搬不走的那部分（宿主 UI 上下文里的 statuses / widgets、残留订阅 / claim）必须由来源释放 ——
		// 否则它们在来源里没有任何人会再碰（来源注册表已经没有这条对话，`close()` 也找不到条目）。
		this.options.onTransferred?.(other, sourceId, targetId);
		other.options.onClosed?.(sourceId);
		return opened;
	}

	async ensure(conv: Conversation, options?: { cwd?: string }): Promise<OpenedSession> {
		const existing = this.byConversation.get(conv.id);
		if (existing) {
			const owner = this.ownerOf(conv);
			if (owner && conv.meta.sessionFile && this.options.claims) {
				const adopted = this.options.claims.adopt(conv.meta.sessionFile, owner, existing.opened);
				if (!adopted.ok) throw new SessionHeldError(adopted.owner);
				existing.lease ??= adopted.lease;
			}
			return existing.opened;
		}
		const pending = this.inFlight.get(conv.id);
		if (pending) return pending;
		const promise = this.openWithClaim(conv, options).finally(() => {
			if (this.inFlight.get(conv.id) === promise) this.inFlight.delete(conv.id);
		});
		this.inFlight.set(conv.id, promise);
		return promise;
	}

	/** 只有「已存在的转录」才在打开前抢 claim；空白对话落盘后由 `openAndRegister` 补登记。 */
	private async openWithClaim(conv: Conversation, options?: { cwd?: string }): Promise<OpenedSession> {
		const file = conv.meta.sessionFile;
		const owner = this.ownerOf(conv);
		const claims = this.options.claims;
		if (!file || !owner || !claims) return this.openAndRegister(conv, options);
		const claimed = await claims.claim(file, owner, () => this.openAndRegister(conv, options));
		if (!claimed.ok) throw new SessionHeldError(claimed.owner);
		const entry = this.byConversation.get(conv.id);
		if (entry && !entry.lease) entry.lease = claimed.lease;
		return claimed.value as OpenedSession;
	}

	private ownerOf(conv: Conversation): TranscriptOwner | undefined {
		const clientId = this.options.clientId;
		return clientId ? { clientId, conversationId: conv.id } : undefined;
	}

	private async openAndRegister(conv: Conversation, options?: { cwd?: string }): Promise<OpenedSession> {
		if (this.disposed || !conv.acceptsTurns) {
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		await this.options.prepare?.(conv);
		if (this.disposed || !conv.acceptsTurns) {
			this.options.onClosed?.(conv.id);
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		const sessionCwd = resolveWorkspaceSessionDir(this.options.dataDir, options?.cwd ?? conv.meta.cwd);
		// 转录放哪只问对话自己（单源 `transcriptPlacementOf`）：bot 目录 / 内存 / 项目历史目录都由它裁定。
		const placement = transcriptPlacementOf(
			conv,
			this.options.botSessionDir ? { botSessionDir: this.options.botSessionDir } : {},
		);
		// 每轮提醒只在「这条对话真有」的时候才进选项：没给 = 适配器一个扩展都不挂。
		const requestReminder = this.options.requestReminderFor?.(conv);
		const opened = await openTurnSession({
			// 远程工作区的 SDK 会话目录与 cwd 分离（`cwd` 是 URI，会话落本地镜像目录）。
			cwd: sessionCwd,
			agentDir: this.options.agentDir,
			placement,
			sessionFile: conv.meta.sessionFile,
			tools: this.options.toolsFor?.(conv),
			customTools: this.options.customToolsFor?.(conv),
			...(requestReminder ? { requestReminder } : {}),
			...(this.options.uiContextOf ? { uiContext: this.options.uiContextOf(conv) } : {}),
			// 派发出来的（`subagent` / `child`）提示词完全由 loader 的模板槽位决定，组合模板不接进去
			// （老实现 `pi-webui-persona` 钩子里的 `if (apply) return undefined` 同一语义）。
			...(this.promptRender && !conv.isRun
				? {
						promptRender: {
							...this.promptRender,
							conversationId: conv.id,
							botId: () => conv.meta.botId,
						},
					}
				: {}),
		});
		if (this.disposed || !conv.acceptsTurns) {
			opened.dispose();
			this.options.onClosed?.(conv.id);
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		if (opened.sessionFile && opened.sessionFile !== conv.meta.sessionFile) {
			conv.setSessionFile(opened.sessionFile);
			this.options.onSessionFile?.(conv, opened.sessionFile);
		}
		// 空白对话开会话前没有文件可 claim；落盘后立刻补登记，挡住别的 runtime 再开同一份。
		const owner = this.ownerOf(conv);
		let lease: TranscriptLease | undefined;
		if (opened.sessionFile && owner && this.options.claims) {
			const adopted = this.options.claims.adopt(opened.sessionFile, owner, opened);
			if (!adopted.ok) {
				opened.dispose();
				throw new SessionHeldError(adopted.owner);
			}
			if (!adopted.joined) lease = adopted.lease;
		}
		const cleanupFailure = () => {
			lease?.release();
			opened.dispose();
			this.options.onClosed?.(conv.id);
		};
		try {
			if (this.options.bindBotSession) await this.options.bindBotSession(conv, opened);
		} catch (error) {
			cleanupFailure();
			throw error;
		}
		if (this.disposed || !conv.acceptsTurns) {
			cleanupFailure();
			throw new SessionUnavailableError(conv.id, this.disposed ? "disposed" : `phase ${conv.phase}`);
		}
		this.byConversation.set(conv.id, { opened, lease });
		this.options.onOpened?.(conv, opened);
		return opened;
	}

	close(conversationId: string): void {
		const entry = this.byConversation.get(conversationId);
		if (!entry) return;
		this.byConversation.delete(conversationId);
		entry.lease?.release();
		try {
			entry.opened.dispose();
		} finally {
			this.options.onClosed?.(conversationId);
		}
	}

	closeAll(): void {
		this.disposed = true;
		for (const id of this.byConversation.keys()) this.close(id);
		const clientId = this.options.clientId;
		if (clientId) this.options.claims?.releaseClient(clientId);
		this.options.onCloseAll?.();
	}

	openCount(): number {
		return this.byConversation.size;
	}
}
