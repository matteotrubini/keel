import type { ConversationId, SessionFile } from "../../contracts/ids.js";
import { acceptsTurns } from "./phase.js";
import type { ConversationMeta, ConversationPhase } from "./types.js";

export class ConversationRegistryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConversationRegistryError";
	}
}

export interface ConversationRegistryOptions<T> {
	/**
	 * 「还活着」判定：同一份转录已由一条活着的对话持有时，`add()` fail-closed（#1040）。
	 * 缺省见 `defaultIsLive`：带 `phase` 的聚合按相位，其余一律算活的（宁可挡住重复打开，
	 * 也不能静默摘掉旧对话的 `sessionFile`、留一行没转录的空壳）。
	 */
	isLive?(conv: T): boolean;
}

/** 缺省活养判定：相位语言只住 kernel（`acceptsTurns`），不认识 `phase` 的形状按「活」处理。 */
function defaultIsLive(conv: { phase?: unknown }): boolean {
	return typeof conv.phase === "string" ? acceptsTurns(conv.phase as ConversationPhase) : true;
}

/**
 * 对话身份的唯一持有者：id → 记录、会话文件 → id、当前活动对话。
 * 只做身份与索引，不认识 SDK、不发帧、不碰磁盘。
 */
export class ConversationRegistry<T extends { meta: ConversationMeta }> {
	private readonly byId = new Map<ConversationId, T>();
	private readonly sessionFileIndex = new Map<SessionFile, ConversationId>();
	private readonly isLive: (conv: T) => boolean;
	private active = "";
	private seq = 0;

	constructor(options: ConversationRegistryOptions<T> = {}) {
		this.isLive = options.isLive ?? (defaultIsLive as (conv: T) => boolean);
	}

	add(conv: T): T {
		const id = conv.meta.id;
		if (!id) throw new ConversationRegistryError("conversation id is required");
		if (this.byId.has(id)) throw new ConversationRegistryError(`conversation ${id} already registered`);
		// 同一份转录不许有两个活着的持有者（#1040）：静默顶掉只会留下一行没 `sessionFile`
		// 的空壳 + 一行顶着默认标题的副本。要重开的路径先 `bySessionFile()` 复用，或显式退役旧的。
		const file = conv.meta.sessionFile;
		const holder = file ? this.byId.get(this.sessionFileIndex.get(file) ?? "") : undefined;
		if (file && holder && holder.meta.id !== id && this.isLive(holder)) {
			throw new ConversationRegistryError(`session file ${file} is already held by conversation ${holder.meta.id}`);
		}
		this.byId.set(id, conv);
		if (file) this.bindSessionFile(id, file);
		return conv;
	}

	get(id: ConversationId): T | undefined {
		return this.byId.get(id);
	}

	require(id: ConversationId): T {
		const conv = this.byId.get(id);
		if (!conv) throw new ConversationRegistryError(`conversation ${id} is not registered`);
		return conv;
	}

	has(id: ConversationId): boolean {
		return this.byId.has(id);
	}

	remove(id: ConversationId): T | undefined {
		const conv = this.byId.get(id);
		if (!conv) return undefined;
		this.byId.delete(id);
		if (conv.meta.sessionFile && this.sessionFileIndex.get(conv.meta.sessionFile) === id) {
			this.sessionFileIndex.delete(conv.meta.sessionFile);
		}
		if (this.active === id) this.active = "";
		return conv;
	}

	activate(id: ConversationId): T {
		const conv = this.require(id);
		this.active = id;
		return conv;
	}

	/** 显式停用当前活动对话（不指定继任者；由调用方按产品语义选择下一个）。 */
	clearActive(): void {
		this.active = "";
	}

	activeId(): ConversationId | "" {
		return this.active;
	}

	activeConv(): T | undefined {
		return this.active ? this.byId.get(this.active) : undefined;
	}

	/**
	 * 同一会话文件只允许一个活动对话。
	 * 返回**被顶掉的对话 id**（`undefined` = 没顶掉谁）：静默摘掉别人的 `sessionFile`
	 * 正是 #1040 的现场，调用方拿到它必须收尾（提示 / 退役 / 复用），别再无声无息。
	 */
	bindSessionFile(id: ConversationId, file: SessionFile): ConversationId | undefined {
		const prev = this.sessionFileIndex.get(file);
		let displaced: ConversationId | undefined;
		if (prev && prev !== id) {
			const previous = this.byId.get(prev);
			if (previous && previous.meta.sessionFile === file) delete previous.meta.sessionFile;
			displaced = prev;
		}
		this.sessionFileIndex.set(file, id);
		const conv = this.byId.get(id);
		if (conv) conv.meta.sessionFile = file;
		return displaced;
	}

	unbindSessionFile(id: ConversationId): void {
		const conv = this.byId.get(id);
		const file = conv?.meta.sessionFile;
		if (conv) delete conv.meta.sessionFile;
		if (file && this.sessionFileIndex.get(file) === id) this.sessionFileIndex.delete(file);
	}

	bySessionFile(file: SessionFile): T | undefined {
		const id = this.sessionFileIndex.get(file);
		return id ? this.byId.get(id) : undefined;
	}

	nextSeq(): number {
		return ++this.seq;
	}

	list(): readonly T[] {
		return [...this.byId.values()];
	}

	size(): number {
		return this.byId.size;
	}
}
