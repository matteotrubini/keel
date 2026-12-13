import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { CoreMessage } from "../transport/types.js";
import { projectMessages } from "./replay.js";
import { systemClock, systemIds, type Clock, type IdFactory } from "./clock.js";
import {
	TRANSCRIPT_SCHEMA_VERSION,
	isSupportedTranscriptHeader,
	type TranscriptCompactionEntry,
	type TranscriptCustomEntry,
	type TranscriptHeader,
	type TranscriptMessageEntry as SchemaMessageEntry,
} from "../../../server/core/contracts/transcript-schema.js";

export {
	TRANSCRIPT_SCHEMA_VERSION,
	isSupportedTranscriptHeader,
	type TranscriptCompactionEntry,
	type TranscriptCustomEntry,
	type TranscriptHeader,
};

/** 时间 / id 注入（可选）：不传就是系统时钟与随机 id。 */
export interface TranscriptIoOptions {
	readonly clock?: Clock;
	readonly ids?: IdFactory;
}

function resolveIo(options: TranscriptIoOptions): { clock: Clock; ids: IdFactory } {
	return { clock: options.clock ?? systemClock, ids: options.ids ?? systemIds };
}

/** 消息条目在**本实现**里的体：keel 的 `CoreMessage`（信封形状来自契约包）。 */
export type TranscriptMessageEntry = SchemaMessageEntry<CoreMessage>;
export type TranscriptEntry = TranscriptMessageEntry | TranscriptCompactionEntry | TranscriptCustomEntry;

export class UnsupportedTranscriptVersionError extends Error {
	readonly code = "unsupported_transcript_version";
	readonly foundVersion: unknown;

	constructor(filePath: string, foundVersion: unknown) {
		super(
			`Unsupported transcript schemaVersion (${String(foundVersion)}) in "${filePath}"; expected ${TRANSCRIPT_SCHEMA_VERSION} (fail-closed)`,
		);
		this.name = "UnsupportedTranscriptVersionError";
		this.foundVersion = foundVersion;
	}
}

export class TranscriptHeldError extends Error {
	readonly code = "transcript_held";
	readonly filePath: string;
	readonly owner: string;

	constructor(filePath: string, owner: string) {
		super(`Transcript "${filePath}" is already held by owner "${owner}"`);
		this.name = "TranscriptHeldError";
		this.owner = owner;
		this.filePath = filePath;
	}
}

export interface TranscriptLease {
	readonly filePath: string;
	readonly owner: string;
	transfer(newOwner: string): TranscriptLease;
	release(): void;
}

/**
 * 进程级转录写入租约表：同一转录文件同一时刻至多一个活跃写者，防止多会话/多客户端并发写坏同一文件。
 */
export class TranscriptLeaseRegistry {
	private readonly holders = new Map<string, string>();

	ownerOf(filePath: string): string | undefined {
		return this.holders.get(resolve(filePath));
	}

	claim(filePath: string, owner: string): TranscriptLease {
		const key = resolve(filePath);
		const existing = this.holders.get(key);
		if (existing && existing !== owner) {
			throw new TranscriptHeldError(key, existing);
		}
		this.holders.set(key, owner);

		let released = false;
		const makeLease = (currentOwner: string): TranscriptLease => ({
			filePath: key,
			owner: currentOwner,
			transfer: (newOwner: string) => {
				if (released || this.holders.get(key) !== currentOwner) {
					throw new TranscriptHeldError(key, this.holders.get(key) ?? "<released>");
				}
				this.holders.set(key, newOwner);
				released = true;
				return makeLease(newOwner);
			},
			release: () => {
				if (released) return;
				released = true;
				if (this.holders.get(key) === currentOwner) {
					this.holders.delete(key);
				}
			},
		});
		return makeLease(owner);
	}
}

function serializeLine(obj: TranscriptHeader | TranscriptEntry): string {
	return `${JSON.stringify(obj)}\n`;
}

function parseHeader(rawLine: string, filePath: string): TranscriptHeader {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawLine);
	} catch {
		throw new UnsupportedTranscriptVersionError(filePath, "corrupt-header");
	}
	if (!parsed || typeof parsed !== "object") {
		throw new UnsupportedTranscriptVersionError(filePath, "invalid-header");
	}
	const rec = parsed as Record<string, unknown>;
	if (rec.type !== "header" || rec.schemaVersion !== TRANSCRIPT_SCHEMA_VERSION || typeof rec.sessionId !== "string") {
		throw new UnsupportedTranscriptVersionError(filePath, rec.schemaVersion);
	}
	return parsed as TranscriptHeader;
}

/**
 * 树形 JSONL 转录（参考 Pi 的追加写树结构，内置版本门禁、写入租约、无损分叉与内存转正）：
 * - 每条条目挂在 `parentId` 上，当前活跃分支由 `leafId` 指向；
 * - 压缩节点（`compaction`）追加在树上，不破坏历史；恢复上下文时自动从最近压缩点拼接摘要 + 尾消息。
 */
/**
 * 转录端口：`AgentSession` 只需要这几件事（读当前分支 / 追加消息、压缩、自定义条目）。
 * 有了它，换存储（内存、keel-native、其它引擎的历史导入）不用动运行时。
 *
 * `fork` 是**可选能力**：分叉是宿主可见能力（侧栏"从这轮分叉"），留在具体实现里会让"换存储
 * 就悄悄失去分叉"。所以它进端口，但保持可选：不能分叉的实现显式缺席，调用方据此降级（返回空）。
 * 落盘与租约仍是实现细节（`options` 只露 `sessionId`）。
 */
export interface TranscriptStore {
	readonly sessionId: string;
	getEntries(): readonly TranscriptEntry[];
	getBranchPath(targetLeafId?: string | null): TranscriptEntry[];
	getActiveMessages(): CoreMessage[];
	appendMessage(message: CoreMessage): Promise<TranscriptMessageEntry>;
	appendCompaction(summary: string, keepFromId: string | null): Promise<TranscriptCompactionEntry>;
	appendCustom(customType: string, data: unknown): Promise<TranscriptCustomEntry>;
	/**
	 * 把 `leafId` 那条分支写进一份新存储并返回它。`sessionId` 是**期望的新会话 id**：
	 * 文件名由 id 推出（`<id>.jsonl`），实现若自行铸 id 会产生"文件与头部 id 不一致"的断头。
	 */
	fork?(leafId: string, targetFile: string, options?: { readonly sessionId?: string }): Promise<TranscriptStore>;
	/** 可选：带租约的实现在这里释放写租约（内存实现没有）。 */
	release?(): void;
}
export class Transcript implements TranscriptStore {
	private header: TranscriptHeader;
	private readonly entries: TranscriptEntry[] = [];
	private readonly byId = new Map<string, TranscriptEntry>();
	private leafId: string | null = null;
	private filePath: string | null;
	private lease: TranscriptLease | null;

	private readonly clock: Clock;
	private readonly ids: IdFactory;

	private constructor(
		header: TranscriptHeader,
		filePath: string | null,
		lease: TranscriptLease | null,
		io: { clock: Clock; ids: IdFactory },
	) {
		this.header = header;
		this.filePath = filePath;
		this.lease = lease;
		this.clock = io.clock;
		this.ids = io.ids;
	}

	static inMemory(options: TranscriptIoOptions & { sessionId?: string; cwd?: string } = {}): Transcript {
		const io = resolveIo(options);
		const header: TranscriptHeader = {
			type: "header",
			schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
			sessionId: options.sessionId ?? io.ids.next(),
			...(options.cwd ? { cwd: options.cwd } : {}),
			createdAt: io.clock.now(),
		};
		return new Transcript(header, null, null, io);
	}

	static async create(
		filePath: string,
		options: TranscriptIoOptions & {
			sessionId?: string;
			cwd?: string;
			parentSession?: string;
			leases?: TranscriptLeaseRegistry;
			owner?: string;
		} = {},
	): Promise<Transcript> {
		const abs = resolve(filePath);
		const io = resolveIo(options);
		// 没有租约表就不该消耗 id：id 是引擎产出的确定性资源，白拿一个会让日志对不上。
		const lease = options.leases ? options.leases.claim(abs, options.owner ?? io.ids.next()) : null;
		const header: TranscriptHeader = {
			type: "header",
			schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
			sessionId: options.sessionId ?? io.ids.next(),
			...(options.cwd ? { cwd: options.cwd } : {}),
			...(options.parentSession ? { parentSession: options.parentSession } : {}),
			createdAt: io.clock.now(),
		};
		try {
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, serializeLine(header), "utf8");
			return new Transcript(header, abs, lease, io);
		} catch (error) {
			lease?.release();
			throw error;
		}
	}

	static async open(
		filePath: string,
		options: TranscriptIoOptions & { leases?: TranscriptLeaseRegistry; owner?: string } = {},
	): Promise<Transcript> {
		const abs = resolve(filePath);
		let exists = false;
		try {
			exists = (await stat(abs)).isFile();
		} catch {
			exists = false;
		}
		if (!exists) {
			throw new Error(`Transcript file does not exist (fail-closed): ${abs}`);
		}

		const raw = await readFile(abs, "utf8");
		const lines = raw
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		if (lines.length === 0) {
			throw new UnsupportedTranscriptVersionError(abs, "empty");
		}
		// 版本门禁优先于租约与写入：看不懂的版本直接拒读，一个字节都不改。
		const header = parseHeader(lines[0]!, abs);

		const io = resolveIo(options);
		// 没有租约表就不该消耗 id：id 是引擎产出的确定性资源，白拿一个会让日志对不上。
		const lease = options.leases ? options.leases.claim(abs, options.owner ?? io.ids.next()) : null;

		const transcript = new Transcript(header, abs, lease, io);
		for (let i = 1; i < lines.length; i++) {
			const entry = JSON.parse(lines[i]!) as TranscriptEntry;
			transcript.entries.push(entry);
			transcript.byId.set(entry.id, entry);
			transcript.leafId = entry.id;
		}
		return transcript;
	}

	get sessionId(): string {
		return this.header.sessionId;
	}

	get path(): string | null {
		return this.filePath;
	}

	get currentLeafId(): string | null {
		return this.leafId;
	}

	getEntries(): readonly TranscriptEntry[] {
		return this.entries;
	}

	/** 沿着 `leafId → root` 返回当前分支上的完整条目路径（根在前，叶在后）。 */
	getBranchPath(targetLeafId: string | null = this.leafId): TranscriptEntry[] {
		const path: TranscriptEntry[] = [];
		const seen = new Set<string>();
		let curId = targetLeafId;
		while (curId) {
			if (seen.has(curId)) break;
			seen.add(curId);
			const entry = this.byId.get(curId);
			if (!entry) break;
			path.push(entry);
			curId = entry.parentId;
		}
		path.reverse();
		return path;
	}

	/**
	 * 从当前分支重建喂给模型的消息数组：**唯一实现是 `projectMessages`（重放单源）**——
	 * 实时会话与离线重放走同一条路，恢复 / 分叉才不会和跑起来的样子分家。
	 */
	getActiveMessages(): CoreMessage[] {
		return projectMessages(this.getBranchPath());
	}

	async appendMessage(message: CoreMessage): Promise<TranscriptMessageEntry> {
		const entry: TranscriptMessageEntry = {
			type: "message",
			id: this.ids.next(),
			parentId: this.leafId,
			message,
			timestamp: message.timestamp,
		};
		await this.appendEntry(entry);
		return entry;
	}

	async appendCompaction(summary: string, keepFromId: string | null): Promise<TranscriptCompactionEntry> {
		const entry: TranscriptCompactionEntry = {
			type: "compaction",
			id: this.ids.next(),
			parentId: this.leafId,
			summary,
			keepFromId,
			timestamp: this.clock.now(),
		};
		await this.appendEntry(entry);
		return entry;
	}

	async appendCustom(customType: string, data: unknown): Promise<TranscriptCustomEntry> {
		const entry: TranscriptCustomEntry = {
			type: "custom",
			id: this.ids.next(),
			parentId: this.leafId,
			customType,
			data,
			timestamp: this.clock.now(),
		};
		await this.appendEntry(entry);
		return entry;
	}

	/** 内存临时会话转正落盘：把全部条目一次性写入目标文件并获取租约。 */
	async persistTo(
		targetFile: string,
		options: { leases?: TranscriptLeaseRegistry; owner?: string } = {},
	): Promise<string> {
		if (this.filePath) {
			throw new Error(`Transcript is already persisted at "${this.filePath}"`);
		}
		const abs = resolve(targetFile);
		const lease = options.leases ? options.leases.claim(abs, options.owner ?? this.ids.next()) : null;
		const payload = serializeLine(this.header) + this.entries.map(serializeLine).join("");
		try {
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, payload, "utf8");
			this.filePath = abs;
			this.lease = lease;
			return abs;
		} catch (error) {
			lease?.release();
			throw error;
		}
	}

	/**
	 * 事务性分叉：只拷贝 `root → leafId` 这条路径写进一份全新 `.jsonl`，原文件一个字节不动。
	 */
	async fork(
		leafId: string,
		targetFile: string,
		options: { leases?: TranscriptLeaseRegistry; owner?: string; sessionId?: string } = {},
	): Promise<Transcript> {
		if (!this.byId.has(leafId)) {
			throw new Error(`Cannot fork: leafId "${leafId}" not found in transcript`);
		}
		const branch = this.getBranchPath(leafId);
		if (branch.length === 0) {
			throw new Error(`Cannot fork: branch path for "${leafId}" is empty`);
		}
		const abs = resolve(targetFile);
		const lease = options.leases ? options.leases.claim(abs, options.owner ?? this.ids.next()) : null;
		const header: TranscriptHeader = {
			type: "header",
			schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
			// 调用方给了 id 就必须用：文件名由 id 推出（`<id>.jsonl`），回落内部 id 会让「按 id 续聊」找不到文件。
			sessionId: options.sessionId ?? this.ids.next(),
			...(this.header.cwd ? { cwd: this.header.cwd } : {}),
			...(this.filePath ? { parentSession: this.filePath } : {}),
			createdAt: this.clock.now(),
		};
		const payload = serializeLine(header) + branch.map(serializeLine).join("");
		try {
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, payload, "utf8");
			const forked = new Transcript(header, abs, lease, { clock: this.clock, ids: this.ids });
			for (const entry of branch) {
				forked.entries.push(entry);
				forked.byId.set(entry.id, entry);
				forked.leafId = entry.id;
			}
			return forked;
		} catch (error) {
			lease?.release();
			throw error;
		}
	}

	release(): void {
		this.lease?.release();
		this.lease = null;
	}

	private async appendEntry(entry: TranscriptEntry): Promise<void> {
		if (this.filePath) {
			await appendFile(this.filePath, serializeLine(entry), "utf8");
		}
		this.entries.push(entry);
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
	}
}
