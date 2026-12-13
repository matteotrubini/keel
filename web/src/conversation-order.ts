import { useSyncExternalStore } from "react";
import { apiFetch, requestJson } from "./api-client";
import { normalizeSessionPathKey as normalize } from "./path-key";
import { sessionIdentityKeys } from "./session-identity";

export interface ConversationOrderTarget {
	id?: string;
	sessionId?: string | null;
	sessionFile?: string | null;
	path?: string;
	parentId?: string;
	/** 最近活动时间（引擎输出也会推高它）：只用来「首次落位/兜底」，不能拿来排序。 */
	modified?: number;
	/** 用户创作时间（最后一条用户消息 / 带时间的改名）：排序只看它，缺省回落 `modified`。 */
	editedAt?: number;
}

interface Position {
	key: number;
	/** 排序键：用户创作时间（见 `editedAt`）。 */
	orderedAt: number;
	promoted: number;
	sessionId?: string;
	parent?: Position;
}

const PROMOTED_STORAGE_KEY = "pi-web-ui:conv-order-promoted:v1";

export const conversationOrderScope = (engine = "pi", cwd: string) => JSON.stringify([engine, normalize(cwd)]);

export class ConversationOrder {
	private positions = new Map<string, Position>();
	private initialized = new Set<string>();
	private nextKey = 0;
	private version = 0;
	private listeners = new Set<() => void>();
	private submittedEvents = new Set<string>();
	private persistedPromoted = new Map<string, number>();
	/** 渲染期学到的别名只打脏标记：同步写 sessionStorage 不能发生在渲染里。 */
	private persistedDirty = false;

	constructor(private readonly onPersist?: () => void) {
		this.restorePromoted();
	}

	private writeSessionCache() {
		try {
			if (typeof sessionStorage === "undefined") return;
			while (this.persistedPromoted.size > 512) {
				this.persistedPromoted.delete(this.persistedPromoted.keys().next().value!);
			}
			sessionStorage.setItem(
				PROMOTED_STORAGE_KEY,
				JSON.stringify({ version: this.version, entries: [...this.persistedPromoted.entries()] }),
			);
		} catch {}
	}

	private restorePromoted() {
		try {
			if (typeof sessionStorage === "undefined") return;
			const raw = sessionStorage.getItem(PROMOTED_STORAGE_KEY);
			if (!raw) return;
			const parsed = JSON.parse(raw) as { version?: number; entries?: [string, number][] };
			if (typeof parsed.version === "number" && parsed.version > this.version) {
				this.version = parsed.version;
			}
			if (Array.isArray(parsed.entries)) {
				for (const [key, val] of parsed.entries) {
					if (typeof key === "string" && typeof val === "number" && val > 0) {
						this.persistedPromoted.set(key, val);
					}
				}
			}
		} catch {}
	}

	private savePromoted() {
		this.writeSessionCache();
		this.onPersist?.();
	}

	/**
	 * 只登记「要落盘」，真正的写盘交给 flush（debounce）。`remember()` 会在渲染期被调用，
	 * 那里写 sessionStorage / 发 PUT 就是「读路径带副作用」：渲染被丢弃、StrictMode 双跑都会改变状态。
	 */
	private markPersistedDirty() {
		this.persistedDirty = true;
		this.onPersist?.();
	}

	/** debounce 出口调用：把渲染期登记的持久值一次性写回 sessionStorage。 */
	persistSessionCacheIfDirty() {
		if (!this.persistedDirty) return;
		this.writeSessionCache();
	}

	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	getSnapshot = () => this.version;

	private aliases(scope: string, target: ConversationOrderTarget): string[] {
		// 身份单源（`session-identity.ts`）：排序与左栏去重必须用同一套键。
		// 以前这里自己写一份 `session:`/`file:` 规则，在「裸 token 当 path」（universal 底座）
		// 与「从规范文件名推导 uuid」两个边角上与单源分叉：同一条会话在运行/历史两种表示下
		// 会各自排一个位置，表现就是切一次表示就跳一下。
		// 命名空间保持原样（`conversation:` / `session:` / `file:`）：已落盘的顺序键不能失效。
		// 「占位 sessionId」（引擎先拿对话 id 当 sessionId）不当会话身份：它永远不会匹配任何转录，
		// 落了盘只会白占 512 名额（真实身份到了之后会再合并到同一个位置）。
		const idKey = target.id ? normalize(target.id) : "";
		return sessionIdentityKeys(target)
			.filter((key) => !(idKey && key.startsWith("sid:") && key.slice(4) === idKey))
			.map(
				(key) =>
					`${scope}:${key.startsWith("conv:") ? `conversation:${key.slice(5)}` : key.startsWith("sid:") ? `session:${key.slice(4)}` : key}`,
			);
	}

	private remember(scope: string, target: ConversationOrderTarget): Position {
		const aliases = this.aliases(scope, target);
		const candidates = aliases.flatMap((key) => this.positions.get(key) ?? []);
		const realTargetSessionId =
			target.sessionId && (!target.id || normalize(target.sessionId) !== normalize(target.id))
				? normalize(target.sessionId)
				: undefined;
		const sessionId = realTargetSessionId ?? candidates.find((entry) => entry.sessionId)?.sessionId;
		const known = [
			...new Set(candidates.filter((entry) => !sessionId || !entry.sessionId || entry.sessionId === sessionId)),
		].sort((a, b) => a.key - b.key);
		const orderedAt = target.editedAt ?? target.modified ?? Date.now();
		const position: Position = known[0] ?? { key: this.nextKey++, orderedAt, promoted: 0 };
		if (position.promoted === 0 && this.persistedPromoted.size > 0) {
			for (const key of aliases) {
				const saved = this.persistedPromoted.get(key);
				if (saved && saved > position.promoted) position.promoted = saved;
			}
		}
		if (sessionId) position.sessionId = sessionId;
		// **排序键只接受「用户创作时间」**（`editedAt`，老引擎回落 `modified`）：`modified` 在会话摘要里是
		// 「最近活动」，引擎输出 / 工具结果 / 回合收尾都会把它推高 —— 多个对话同时跑时，按它排序就是
		// 「谁刚吐了一段谁跳到最上面」，用户来回切换时会看到左栏自己重排。
		const edited = target.editedAt ?? target.modified;
		if (edited != null) {
			if ((!this.initialized.has(scope) && position.promoted === 0) || edited > position.orderedAt) {
				position.orderedAt = edited;
			}
		}
		for (const duplicate of known.slice(1)) {
			position.promoted = Math.max(position.promoted, duplicate.promoted);
			for (const [key, entry] of this.positions) {
				if (entry === duplicate) this.positions.set(key, position);
				if (entry.parent === duplicate) entry.parent = position;
			}
		}
		for (const key of aliases) this.positions.set(key, position);
		if (position.promoted > 0) {
			let addedPersistentAlias = false;
			for (const key of aliases) {
				if ((this.persistedPromoted.get(key) ?? 0) < position.promoted) {
					this.persistedPromoted.delete(key);
					this.persistedPromoted.set(key, position.promoted);
					if (!key.includes("]:conversation:")) addedPersistentAlias = true;
				}
			}
			// **只打脏标记**：`remember()` 会在渲染期被调用（`buildProjectTreeModel` 在 `useMemo` 里跑），
			// 这里同步写盘就是「渲染被丢弃也会改状态」。以前这条路径直接调 `savePromoted()`，
			// 于是「发送时还不知道转录路径、历史帧到了才学到 `file:` 别名」这个最常见的序列
			// 每次都会在渲染期同步落一次盘。真正写盘只走 debounce 出口。
			if (addedPersistentAlias) this.markPersistedDirty();
		}
		if (target.parentId) {
			position.parent = this.positions.get(`${scope}:conversation:${target.parentId}`);
		} else if (target.id) {
			delete position.parent;
		}
		this.promoteAncestors(position);
		return position;
	}

	private promoteAncestors(position: Position) {
		const visited = new Set<Position>();
		for (let parent = position.parent; parent && !visited.has(parent); parent = parent.parent) {
			visited.add(parent);
			parent.promoted = Math.max(parent.promoted, position.promoted);
			if (position.promoted > 0) {
				parent.orderedAt = Math.max(parent.orderedAt, position.orderedAt);
			}
		}
	}

	observe(scope: string, targets: readonly ConversationOrderTarget[], complete = true) {
		for (const target of targets) this.remember(scope, target);
		if (complete && targets.length > 0) this.initialized.add(scope);
	}

	sort<T>(scope: string, items: readonly T[], targetOf: (item: T) => ConversationOrderTarget, initialize = true): T[] {
		const entries = items.map((item) => ({ item, target: targetOf(item) }));
		this.observe(
			scope,
			entries.map((entry) => entry.target),
			initialize,
		);
		const ranked = entries.map(({ item, target }) => ({ item, position: this.remember(scope, target) }));
		ranked.sort(
			(a, b) =>
				b.position.orderedAt - a.position.orderedAt ||
				b.position.promoted - a.position.promoted ||
				a.position.key - b.position.key,
		);
		return ranked.map(({ item }) => item);
	}

	key(scope: string, target: ConversationOrderTarget): number {
		return this.remember(scope, target).key;
	}

	promote(scope: string, target: ConversationOrderTarget, eventId?: string) {
		const position = this.remember(scope, target);
		if (eventId) {
			const key = JSON.stringify([scope, target.sessionId || target.id, eventId]);
			if (this.submittedEvents.has(key)) return;
			this.submittedEvents.add(key);
			if (this.submittedEvents.size > 512) this.submittedEvents.delete(this.submittedEvents.values().next().value!);
		}
		position.promoted = ++this.version;
		position.orderedAt = Math.max(position.orderedAt, Date.now());
		for (const key of this.aliases(scope, target)) {
			this.persistedPromoted.delete(key);
			this.persistedPromoted.set(key, position.promoted);
		}
		this.savePromoted();
		this.promoteAncestors(position);
		for (const listener of this.listeners) listener();
	}

	exportPersistentState(): { version: number; entries: [string, number][] } {
		const entries = [...this.persistedPromoted.entries()]
			.filter(([key, val]) => !key.includes("]:conversation:") && val > 0)
			.sort((a, b) => a[1] - b[1])
			.slice(-512);
		return { version: this.version, entries };
	}

	hydrate(data: { version?: number; entries?: [string, number][] } | null | undefined): boolean {
		if (!data) return false;
		let changed = false;
		if (typeof data.version === "number" && Number.isFinite(data.version) && data.version > this.version) {
			this.version = Math.floor(data.version);
		}
		if (Array.isArray(data.entries)) {
			for (const pair of data.entries) {
				if (!Array.isArray(pair) || pair.length < 2) continue;
				const [key, val] = pair;
				if (typeof key !== "string" || !key || key.includes("]:conversation:")) continue;
				if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) continue;
				if ((this.persistedPromoted.get(key) ?? 0) < val) {
					this.persistedPromoted.delete(key);
					this.persistedPromoted.set(key, val);
					changed = true;
				}
				if (val > this.version) this.version = Math.floor(val);
			}
		}
		for (const [key, pos] of this.positions) {
			const saved = this.persistedPromoted.get(key);
			if (saved && saved > pos.promoted) {
				pos.promoted = saved;
				this.promoteAncestors(pos);
				changed = true;
			}
		}
		if (changed) {
			this.writeSessionCache();
			for (const listener of this.listeners) listener();
		}
		return changed;
	}

	clear() {
		this.positions.clear();
		this.initialized.clear();
		this.submittedEvents.clear();
		this.persistedPromoted.clear();
		try {
			if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(PROMOTED_STORAGE_KEY);
		} catch {}
		this.nextKey = 0;
		this.version++;
		for (const listener of this.listeners) listener();
	}
}

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncPending = false;
let loadPromise: Promise<void> | null = null;

function flushConversationOrderSync(keepalive = false) {
	if (syncTimer) {
		clearTimeout(syncTimer);
		syncTimer = null;
	}
	// 渲染期只打了脏标记：把那一批持久值在这里（唯一写盘出口）落下。
	conversationOrder.persistSessionCacheIfDirty();
	if (!syncPending || typeof window === "undefined") return;
	syncPending = false;
	const payload = conversationOrder.exportPersistentState();
	if (payload.entries.length === 0 && payload.version === 0) return;
	void apiFetch("/api/conversation-order", {
		method: "PUT",
		body: payload,
		...(keepalive ? { keepalive: true } : {}),
	}).catch(() => {});
}

function scheduleConversationOrderSync() {
	if (typeof window === "undefined") return;
	syncPending = true;
	if (syncTimer) clearTimeout(syncTimer);
	syncTimer = setTimeout(() => {
		syncTimer = null;
		flushConversationOrderSync(false);
	}, 200);
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", () => flushConversationOrderSync(true));
}

export function loadConversationOrderFromServer(): Promise<void> {
	if (typeof window === "undefined") return Promise.resolve();
	if (loadPromise) return loadPromise;
	loadPromise = requestJson<{ version?: number; entries?: [string, number][] }>("/api/conversation-order")
		.then((data) => {
			conversationOrder.hydrate(data);
		})
		.catch(() => {})
		.finally(() => {
			loadPromise = null;
		});
	return loadPromise;
}

export const conversationOrder = new ConversationOrder(scheduleConversationOrderSync);

export function recordUserPrompt(
	state: { engine?: string; cwd: string; conversationId: string; sessionId?: string; sessionFile?: string },
	conversations: readonly (ConversationOrderTarget & { cwd: string })[],
	eventId?: string,
) {
	const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]));
	const active = byId.get(state.conversationId);
	const target = {
		...active,
		id: state.conversationId,
		sessionId: state.sessionId || active?.sessionId,
		sessionFile: state.sessionFile || active?.sessionFile,
	};
	const ancestry: ConversationOrderTarget[] = [target];
	const visited = new Set([target.id]);
	let root = active;
	while (root?.parentId && !visited.has(root.parentId)) {
		const parent = byId.get(root.parentId);
		if (!parent) break;
		visited.add(root.parentId);
		ancestry.push(parent);
		root = parent;
	}
	const targetCwd = root?.cwd ?? state.cwd;
	// 只记**项目作用域**（`("all", 项目 cwd)`）：左栏按项目混排所有引擎，读的就是这一个。
	// 以前同一个发送还往 `(engine, cwd)` 写一份，没有任何渲染方读它，却会把持久化表的 512 名额翻倍。
	const allScope = conversationOrderScope("all", targetCwd);
	conversationOrder.observe(allScope, ancestry, false);
	conversationOrder.promote(allScope, target, eventId);
}

export function useConversationOrderVersion(): number {
	return useSyncExternalStore(conversationOrder.subscribe, conversationOrder.getSnapshot);
}
