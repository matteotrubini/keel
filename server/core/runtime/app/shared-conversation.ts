import type { DispatchSession } from "../engine-service.js";
import type { PageCallRequest, PageCallResult } from "../contracts/page.js";
import type { ServerMessage, UiState } from "../protocol.js";
import {
	buildSnapshotProduct,
	SnapshotChannel,
	snapshotContentKey,
	type SnapshotProduct,
} from "../domains/snapshots/index.js";
import type { ClientRuntime } from "./client-runtime.js";
import { isUnattendedClientId } from "../client-id-utils.js";

type FrameSender = (msg: ServerMessage) => void | boolean;

export interface SharedViewerEntry {
	ownerId: string;
	conversationId: string;
	readOnly: boolean;
	send: FrameSender;
}

function sharedOf(viewer: Pick<SharedViewerEntry, "ownerId" | "conversationId" | "readOnly">) {
	return { owner: viewer.ownerId, conversationId: viewer.conversationId, readOnly: viewer.readOnly };
}

/** 观众看到的初始内容：主人那份快照 + 一句「这是谁在共享」。 */
function productOf(viewer: SharedViewerEntry, state: UiState): SnapshotProduct {
	const { messages, ...light } = state;
	return buildSnapshotProduct({ ...light, sharedConversation: sharedOf(viewer) }, messages);
}

/**
 * 旁观共享会话注册表：把只读/协作旁观者管理与帧转发从 `CoreEngine` 中拆出，
 * 保持核心引擎文件体积受控，同时不绕过快照域的拼帧单源。
 */
export class SharedViewerRegistry {
	private readonly viewers = new Map<string, SharedViewerEntry>();
	/** 观众各自一份基线：转发也是「一个 sink 只会收到它还不持有的内容」。 */
	private readonly channels = new WeakMap<FrameSender, SnapshotChannel>();

	get size(): number {
		return this.viewers.size;
	}

	open(
		viewerId: string,
		ownerId: string,
		convId: string,
		send: FrameSender,
		runtimes: ReadonlyMap<string, ClientRuntime>,
		options?: { readOnly?: boolean },
	): boolean {
		const ownerRt = runtimes.get(ownerId);
		const state = ownerRt?.snapshotStateFor(convId);
		if (!state) return false;
		const readOnly = options?.readOnly !== false;
		const entry = { ownerId, conversationId: convId, readOnly, send };
		this.viewers.set(viewerId, entry);
		// 初始帧也过闸：观众手上没有基线→必然全量；之后的转发只补差异。
		this.pushTo(entry, productOf(entry, state));
		return true;
	}

	close(viewerId: string, runtimes: ReadonlyMap<string, ClientRuntime>): void {
		const entry = this.viewers.get(viewerId);
		if (!this.viewers.delete(viewerId)) return;
		// 基线跟观众走：同一条 `send` 再开一次共享时不能继承上一段的进度。
		if (entry) this.channels.delete(entry.send);
		runtimes.get(viewerId)?.publisher.flush({ forceFull: true });
	}

	cleanupClient(clientId: string, runtimes: ReadonlyMap<string, ClientRuntime>): void {
		this.viewers.delete(clientId);
		for (const [viewerId, viewer] of [...this.viewers.entries()]) {
			if (viewer.ownerId === clientId) {
				this.close(viewerId, runtimes);
			}
		}
	}

	target(
		viewerId: string,
		runtimes: ReadonlyMap<string, ClientRuntime>,
	): { conversationId: string; owner: DispatchSession; ownerClientId: string } | undefined {
		const viewer = this.viewers.get(viewerId);
		if (!viewer) return undefined;
		const ownerRt = runtimes.get(viewer.ownerId);
		if (!ownerRt) {
			this.viewers.delete(viewerId);
			return undefined;
		}
		return {
			conversationId: viewer.conversationId,
			owner: ownerRt.handlers(),
			ownerClientId: viewer.ownerId,
		};
	}

	/**
	 * 把**同一份内容**转给主人名下的旁观者：每个观众按自己的基线判全量/增量，
	 * 只是在 light 里多注一个 `sharedConversation`（所以内容键按注入后的 light 重算，
	 * 与观众手上那一帧同口径）。
	 */
	forwardSnapshot(clientId: string, product: SnapshotProduct, options: { force?: boolean } = {}): void {
		if (this.viewers.size === 0) return;
		for (const viewer of this.viewers.values()) {
			if (viewer.ownerId !== clientId) continue;
			if (product.conversationId !== viewer.conversationId) continue;
			const light = { ...product.light, sharedConversation: sharedOf(viewer) };
			this.channelFor(viewer.send).push(
				{ ...product, light, contentKey: snapshotContentKey(light) },
				(message) => this.deliverTo(viewer, message),
				options,
			);
		}
	}

	private pushTo(viewer: SharedViewerEntry, product: SnapshotProduct): void {
		this.channelFor(viewer.send).push(product, (message) => this.deliverTo(viewer, message), { force: true });
	}

	private channelFor(send: FrameSender): SnapshotChannel {
		let channel = this.channels.get(send);
		if (!channel) {
			channel = new SnapshotChannel();
			this.channels.set(send, channel);
		}
		return channel;
	}

	/** 观众 socket 抛错 / 背压 → 按「没送到」记账，基线不提交，下一帧补全量。 */
	private deliverTo(viewer: SharedViewerEntry, message: ServerMessage): boolean {
		try {
			return viewer.send(message) !== false;
		} catch {
			return false;
		}
	}
}

/** 后台/定时任务发起浏览器页内操作时，优先路由到在线且具备桥接能力的客户端，否则回退无头浏览器。 */
export async function dispatchBackgroundPageCall(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	req: PageCallRequest,
	signal: { aborted?: boolean },
	headlessPageCall?: (req: PageCallRequest, signal: { aborted?: boolean }) => Promise<PageCallResult>,
): Promise<PageCallResult> {
	for (const [cid, rt] of runtimes) {
		if (isUnattendedClientId(cid)) continue;
		if ((sockets.get(cid)?.size ?? 0) === 0) continue;
		const fn = rt.handlers().pageCall;
		if (!fn) continue;
		// 先以 1.5s 短超时探测在线客户端是否真的具备浏览器桥接能力（避免普通网页无扩展时干等 30s）。
		const probe = await fn(
			req.op === "status"
				? { ...req, timeoutMs: Math.min(req.timeoutMs ?? 1500, 1500) }
				: { op: "status", timeoutMs: 1500 },
			signal,
		);
		if (!probe.ok) continue;
		if (req.op === "status") return probe;
		return fn(req, signal);
	}
	if (headlessPageCall) {
		return headlessPageCall(req, signal);
	}
	return { ok: false, error: "No browser client connected" };
}

export function findScheduledConversationFile(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	ownerId: string,
	convId: string,
): string | undefined {
	const direct = runtimes.get(ownerId)?.registry.get(convId)?.meta.sessionFile;
	if (direct) return direct;
	if (ownerId.startsWith("scheduler:") && !ownerId.startsWith("scheduler:wake-")) {
		const wakeOwner = `scheduler:wake-${ownerId.slice("scheduler:".length)}`;
		return runtimes.get(wakeOwner)?.registry.get(convId)?.meta.sessionFile;
	}
	return undefined;
}

export interface ReleaseScheduledResult {
	status: "idle" | "released" | "running";
	title?: string;
	ownerId?: string;
	conversationId?: string;
}

export function releaseScheduledConversation(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	owner: { clientId: string; isStreaming: boolean; title?: string; conversationId?: string } | null | undefined,
	cleanupRuntime: (clientId: string, runtime: ClientRuntime) => void,
	notifyExternalRunning: () => void,
): ReleaseScheduledResult {
	if (!owner || !owner.clientId.startsWith("scheduler:")) {
		return { status: "idle" };
	}
	if (owner.isStreaming) {
		return {
			status: "running",
			title: owner.title,
			ownerId: owner.clientId,
			conversationId: owner.conversationId,
		};
	}
	const rt = runtimes.get(owner.clientId);
	if (rt) {
		cleanupRuntime(owner.clientId, rt);
		notifyExternalRunning();
	}
	return { status: "released", title: owner.title };
}

export function disposeAllCoreResources(state: {
	recordInterruptedRuns: () => void;
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>;
	offlineSince: Map<string, number>;
	askWaiters: Map<string, unknown>;
	approvalWaiters: Map<string, unknown>;
	runtimes: Map<string, ClientRuntime>;
	claims: { clear: () => void };
	senders: Map<string, FrameSender>;
	sockets: Map<string, Set<FrameSender>>;
	connectFrames: Map<string, () => void>;
	projectSource: { close: () => void };
}): void {
	state.recordInterruptedRuns();
	for (const timer of state.offlineTimers.values()) clearTimeout(timer);
	state.offlineTimers.clear();
	state.offlineSince.clear();
	state.askWaiters.clear();
	state.approvalWaiters.clear();
	for (const runtime of state.runtimes.values()) runtime.dispose();
	state.runtimes.clear();
	state.claims.clear();
	state.senders.clear();
	state.sockets.clear();
	state.connectFrames.clear();
	state.projectSource.close();
}
