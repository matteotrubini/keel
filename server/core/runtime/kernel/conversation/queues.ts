import {
	createQueuedEntry,
	reconcileQueuedEntries,
	removeQueuedEntry,
	toQueuedPromptItems,
	type QueuedMessageEntry,
} from "../../queue-utils.js";
import type { QueuedPromptItem } from "../../protocol.js";

export type QueueKind = "steer" | "followUp";

export interface ConversationQueueView {
	steering: string[];
	followUp: string[];
	entries: {
		steering: QueuedPromptItem[];
		followUp: QueuedPromptItem[];
	};
}

export interface QueueEntryOptions {
	id?: string;
	clientId?: string;
	images?: QueuedMessageEntry["images"];
	attachments?: QueuedMessageEntry["attachments"];
	createdAt?: number;
}

export interface PendingQueueToken {
	readonly kind: QueueKind;
	readonly text: string;
	readonly opts?: QueueEntryOptions;
	matchedEntryId?: string;
	disposed?: boolean;
}

/**
 * 一个对话的两条排队（steer / followUp）。增删规则单源在 `queue-utils.ts`，
 * 这里只负责「按 kind 分开持有」、SDK `queue_update` 旁路载荷绑定与出队顺序。
 */
export class ConversationQueues {
	private readonly lists: Record<QueueKind, QueuedMessageEntry[]> = { steer: [], followUp: [] };
	private readonly reconciledIds = new Set<string>();
	private readonly pendingPayloads: Record<QueueKind, PendingQueueToken[]> = { steer: [], followUp: [] };
	private rewriteDepth = 0;
	private deferred: Partial<Record<QueueKind, readonly string[]>> = {};

	enqueue(kind: QueueKind, text: string, opts?: QueueEntryOptions): QueuedMessageEntry {
		const entry = createQueuedEntry(text, opts);
		this.lists[kind] = [...this.lists[kind], entry];
		return entry;
	}

	/**
	 * 旁路载荷登记：在调用 SDK 入队前先登记富载荷（`clientId` / 图片 / 附件）。
	 * SDK 发出 `queue_update` 时直接消费并绑定到新建条目；若 SDK 未发 `queue_update`，
	 * 再由 `confirmQueued` 消费并兜底入队，确保绝对单源、不重复。
	 */
	registerPending(kind: QueueKind, text: string, opts?: QueueEntryOptions): PendingQueueToken {
		const token: PendingQueueToken = { kind, text, opts };
		this.pendingPayloads[kind].push(token);
		return token;
	}

	discardPending(token: PendingQueueToken): void {
		token.disposed = true;
		const list = this.pendingPayloads[token.kind];
		const idx = list.indexOf(token);
		if (idx >= 0) list.splice(idx, 1);
	}

	/**
	 * 确认入队：若 `queue_update` 已认领并绑定了对应的 `PendingQueueToken`，直接返回该条目；
	 * 若尚未绑定（如未发 `queue_update` 的适配器），再由 `confirmQueued` 兜底入队。
	 */
	confirmQueued(
		kind: QueueKind,
		text: string,
		opts?: QueueEntryOptions,
		token?: PendingQueueToken,
	): QueuedMessageEntry {
		if (token) {
			this.discardPending(token);
			if (token.matchedEntryId) {
				const existing = this.lists[kind].find((entry) => entry.id === token.matchedEntryId);
				if (existing) return existing;
			}
			return this.enqueue(kind, text, opts);
		}
		const list = this.lists[kind];
		const matchIndex = list.findIndex((entry) => this.reconciledIds.has(entry.id) && entry.text === text);
		if (matchIndex < 0) return this.enqueue(kind, text, opts);
		const existing = list[matchIndex]!;
		this.reconciledIds.delete(existing.id);
		const hydrated = createQueuedEntry(text, {
			...opts,
			id: existing.id,
			createdAt: existing.createdAt,
		});
		this.lists[kind] = [...list.slice(0, matchIndex), hydrated, ...list.slice(matchIndex + 1)];
		return hydrated;
	}

	/**
	 * 以 SDK 的 `queue_update` 为准对齐镜像（#1055）：文本相同的条目沿用原条目（保住 id/图片/附件），
	 * 多出来的新建、少了的丢弃——镜像从此有内容，「撤回」才定位得到。
	 */
	sync(kind: QueueKind, texts: readonly string[]): void {
		const pool = [...this.lists[kind]];
		this.lists[kind] = texts.map((text) => {
			const at = pool.findIndex((entry) => entry.text === text);
			if (at >= 0) return pool.splice(at, 1)[0]!;
			return createQueuedEntry(text);
		});
	}

	remove(kind: QueueKind, query: { id?: string; text?: string; index?: number }): QueuedMessageEntry | undefined {
		const before = this.lists[kind];
		const after = removeQueuedEntry(before, query);
		if (after.length === before.length) return undefined;
		this.lists[kind] = after;
		const removed = before.find((entry) => !after.includes(entry));
		if (removed) this.reconciledIds.delete(removed.id);
		return removed;
	}

	/** 出队用于投递：先取队列再交给调用方，队列立刻变空（返回副本）。 */
	take(kind: QueueKind): QueuedMessageEntry[] {
		const taken = this.lists[kind];
		for (const entry of taken) this.reconciledIds.delete(entry.id);
		this.lists[kind] = [];
		return taken;
	}

	clear(kind?: QueueKind): void {
		if (kind) {
			for (const entry of this.lists[kind]) this.reconciledIds.delete(entry.id);
			this.lists[kind] = [];
			this.pendingPayloads[kind] = [];
			return;
		}
		this.reconciledIds.clear();
		this.lists.steer = [];
		this.lists.followUp = [];
		this.pendingPayloads.steer = [];
		this.pendingPayloads.followUp = [];
	}

	/** SDK clearQueue 会同步发出空 queue_update：重投前用捕获的完整条目恢复本地事实。 */
	replace(kind: QueueKind, entries: readonly QueuedMessageEntry[]): void {
		for (const entry of this.lists[kind]) this.reconciledIds.delete(entry.id);
		this.lists[kind] = [...entries];
	}

	entries(kind: QueueKind): readonly QueuedMessageEntry[] {
		return this.lists[kind];
	}

	texts(kind: QueueKind): string[] {
		return this.lists[kind].map((entry) => entry.text);
	}

	/**
	 * SDK clearQueue + 逐条重投期间，中间的 queue_update 只是重建过程。
	 * 暂存最后状态，等完整幸存序列投回后一次对账，避免同文条目错配图片。
	 */
	beginRewrite(): void {
		this.rewriteDepth += 1;
	}

	endRewrite(): boolean {
		if (this.rewriteDepth === 0) throw new Error("queue rewrite is not active");
		this.rewriteDepth -= 1;
		if (this.rewriteDepth > 0) return false;
		const deferred = this.deferred;
		this.deferred = {};
		let changed = false;
		for (const kind of ["steer", "followUp"] as const) {
			const texts = deferred[kind];
			if (texts) changed = this.applyReconcile(kind, texts) || changed;
		}
		return changed;
	}

	/** SDK 的 queue_update 只有文本：按顺序合并，保留同文不同图的完整载荷。 */
	reconcile(kind: QueueKind, texts: readonly string[]): boolean {
		if (this.rewriteDepth > 0) {
			this.deferred[kind] = [...texts];
			return false;
		}
		return this.applyReconcile(kind, texts);
	}

	private applyReconcile(kind: QueueKind, texts: readonly string[]): boolean {
		const before = this.lists[kind];
		const after = reconcileQueuedEntries(before, texts);
		if (after.length === before.length && after.every((entry, index) => entry === before[index])) return false;
		const beforeIds = new Set(before.map((entry) => entry.id));
		const afterIds = new Set(after.map((entry) => entry.id));
		for (const entry of before) {
			if (!afterIds.has(entry.id)) this.reconciledIds.delete(entry.id);
		}
		const pending = this.pendingPayloads[kind];
		const boundAfter = after.map((entry) => {
			if (beforeIds.has(entry.id)) return entry;
			const tokenIdx = pending.findIndex((p) => !p.disposed && !p.matchedEntryId && p.text === entry.text);
			if (tokenIdx >= 0) {
				const token = pending.splice(tokenIdx, 1)[0]!;
				token.matchedEntryId = entry.id;
				if (token.opts) {
					return createQueuedEntry(entry.text, {
						...token.opts,
						id: entry.id,
						createdAt: entry.createdAt,
					});
				}
				return entry;
			}
			this.reconciledIds.add(entry.id);
			return entry;
		});
		this.lists[kind] = boundAfter;
		return true;
	}

	/** 快照唯一投影：文本字段保留旧客户端兼容，entries 是结构化事实源。 */
	view(): ConversationQueueView {
		return {
			steering: this.texts("steer"),
			followUp: this.texts("followUp"),
			entries: {
				steering: toQueuedPromptItems(this.entries("steer")),
				followUp: toQueuedPromptItems(this.entries("followUp")),
			},
		};
	}

	size(kind: QueueKind): number {
		return this.lists[kind].length;
	}

	total(): number {
		return this.lists.steer.length + this.lists.followUp.length;
	}
}
