/**
 * 端口（组件与外界之间唯一的缝）。
 *
 * 组件只认这些接口，不认识 fs、不认识 SDK、不认识宿主：
 * 换成内存实现就能把整个组件跑在单测里，不需要 mock 框架。
 */
import type {
	Block,
	ConversationRecord,
	ConversationSummary,
	EngineCapability,
	EngineId,
	MessageRecord,
	SinkPlan,
	Refusal,
	SinkReceipt,
	SourceSessionMeta,
	VerifyOutcome,
} from "./types.js";

export interface FileStat {
	size: number;
	mtimeMs: number;
}

/**
 * 最小文件系统面：组件里所有落盘都走它。
 *
 * `readLines` 是流式的——transcript 可能几十 MB，整份读进来是内存事故。
 * `uniqTmp` + `rename` 是提交语义：写 tmp，验证通过才 rename。
 */
export interface FilePort {
	stat(path: string): Promise<FileStat | null>;
	readLines(path: string): AsyncIterable<string>;
	/** 整份读（归档要**原样字节**：逐行重组会改变换行与尾空行）。 */
	readFile(path: string): Promise<string>;
	writeFile(path: string, data: string): Promise<void>;
	uniqTmp(path: string): Promise<string>;
	rename(from: string, to: string): Promise<void>;
	rm(path: string): Promise<void>;
	mkdirp(path: string): Promise<void>;
	listDir(path: string): Promise<{ name: string; isDir: boolean }[]>;
}

export interface ConversationStore {
	load(id: string): Promise<ConversationRecord | null>;
	save(record: ConversationRecord): Promise<void>;
	list(query?: { scope?: string; limit?: number }): Promise<ConversationSummary[]>;
	delete(id: string): Promise<void>;
}

/**
 * 引擎数据根（`claude` → `~/.claude/projects`、`codex` → `~/.codex/sessions`、`pi` → `<agentDir>/sessions`）。
 *
 * 只回答「这台机器上它住哪」，文件名与目录约定属于适配器自己的格式知识——两处都放就会漂移。
 * 返回 `null` = 这台机器上没有它（该引擎只能 handoff）。
 */
export interface TranscriptLocator {
	rootFor(engine: EngineId): string | null;
}

export interface ReadContext {
	/** 该引擎的数据根；`null` = 这台机器上没有它，适配器返回空列表。 */
	root: string | null;
	/** 读文件只有一个入口（流式、有上限）；适配器不直接碰 fs。 */
	files: FilePort;
	/** 中止信号：长转录的解析要能被叫停。 */
	signal?: AbortSignal;
}

export interface ConversationSource {
	/** 便宜 peek：读头几行 + stat，不整份解析。 */
	list(limit: number, ctx: ReadContext): Promise<SourceSessionMeta[]>;
	read(meta: SourceSessionMeta, ctx: ReadContext): AsyncIterable<MessageRecord>;
}

export interface PlanContext {
	/** 引擎数据根；`null` 时适配器必须返回 `null`（不可写）。 */
	root: string | null;
	/** 同 (会话, 目标引擎) 的历史目标 id：有就复用，保证幂等。 */
	existingSessionId?: string;
}

export interface SinkContext extends PlanContext {
	/** 本次写入的临时路径（`rename` 之前唯一允许写的目标）。 */
	tmpPath: string;
	files: FilePort;
}

export interface VerifyContext {
	root: string | null;
	files: FilePort;
	/** 要读回的文件：**提交前是 tmp 路径**，别读最终落点（那时还不存在）。 */
	path: string;
}

export interface ConversationSink {
	capabilities: Omit<EngineCapability, "id">;
	/** 只算不写：落点、将丢什么、预算、警告。`null` = 这个目标引擎写不了。 */
	plan(record: ConversationRecord, ctx: PlanContext): Promise<SinkPlan | null>;
	/** 写到 `ctx.tmpPath`；返回的 `targetPath` 仍是最终落点（提交由编排层做）。 */
	write(record: ConversationRecord, plan: SinkPlan, ctx: SinkContext): Promise<SinkReceipt>;
	/**
	 * R 级（还原）：把归档里带过来的**原样字节**落到目标位置。
	 * 只有「目标引擎 == 产生这份转录的引擎」才该实现——别的引擎的原生格式我们不合成。
	 */
	restore?(
		transcript: BundledTranscript,
		record: ConversationRecord,
		ctx: { root: string | null; files: FilePort; tmpPath: string },
	): Promise<SinkReceipt | null>;
	/** 缺省实现：`source.read` 读回内容比对（推荐不覆盖）。 */
	verify?(receipt: SinkReceipt, record: ConversationRecord, ctx: VerifyContext): Promise<VerifyOutcome>;
}

export interface EngineAdapter {
	id: EngineId;
	source?: ConversationSource;
	sink?: ConversationSink;
}

export interface EngineCatalog {
	list(): EngineAdapter[];
	get(id: EngineId): EngineAdapter | undefined;
	source(id: EngineId): ConversationSource | undefined;
	sink(id: EngineId): ConversationSink | undefined;
	capabilities(): EngineCapability[];
}

/** 归档里随行带上的一份原生转录：`restore` 级的素材，必须原样字节。 */
export interface BundledTranscript {
	engine: EngineId;
	sessionId: string;
	text: string;
}

export interface BundleManifest {
	formatVersion: number;
	minReaderVersion: number;
	/** 导出时的承载引擎；导入时据此决定 restore 还是 synthesize。 */
	engine: EngineId;
	sessionId?: string;
	title: string;
	scope: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	messages: number;
	/** `full` = 带原生转录（同引擎可无损恢复）；`condensed` = 只有规范日志。 */
	exportFidelity: "full" | "condensed";
}

export interface BundleContents {
	manifest: BundleManifest;
	/** 规范记录（消息从 `messages.jsonl` 装回）。 */
	record: ConversationRecord;
	transcripts: BundledTranscript[];
}

export interface BundleCodec {
	/** `manifest` 只需给覆盖项：引擎 / 标题 / cwd / 计数都从记录推导。 */
	encode(input: {
		manifest?: Partial<BundleManifest>;
		record: ConversationRecord;
		transcripts?: readonly BundledTranscript[];
		password?: string;
	}): Promise<Uint8Array>;
	decode(bytes: Uint8Array, options?: { password?: string }): Promise<BundleContents>;
}

export interface DigestComposer {
	/** 有界交接摘要：不含上一次交接的产物（防「摘要的摘要」）。 */
	compose(record: ConversationRecord, options: { target: EngineId; maxChars?: number }): string;
}

export interface ConversationPorts {
	store: ConversationStore;
	locator: TranscriptLocator;
	engines: EngineCatalog;
	files: FilePort;
	digest: DigestComposer;
	bundle: BundleCodec;
}

/** 三个可选回调：对应「准入 / 定制 / 修正」，都是参数，不是事件表。 */
export interface ConversationHooks {
	/** 准入：返回拒绝即中止，一个字节都不写。 */
	beforeWrite?(request: { id: string; target: EngineId }): Promise<Refusal | undefined>;
	/** 定制：给交接摘要追加宿主素材（工作树 / PR 引用 / 未完成目标）。 */
	composeDigest?(base: string, ctx: { record: ConversationRecord; target: EngineId }): Promise<string>;
	/** 修正：目标引擎的私有块字段（`raw` 的最后一公里）。 */
	normalizeBlock?(block: Block, engine: EngineId): Block;
}

/** 组件内部传导用的上下文：编排层组装，适配器只读。 */
export interface RuntimeContext {
	ports: ConversationPorts;
	hooks: ConversationHooks;
}
