/**
 * 转录条目的**信封 schema**（契约）：树形 append-only 日志的条目形状与版本号。
 *
 * 为什么在契约包：同一条日志要由三方读写——keel-native 写入、重放投影、以及"导入其它引擎历史"的
 * 适配器。信封（type / id / parentId / timestamp / schemaVersion）是它们之间唯一的公共语言；
 * **消息体**是各引擎自己的事，所以这里用泛型 `TMessage` 承载，不绑死任何一家的 CoreMessage。
 *
 * 边界：纯形状与版本常量，零 IO、零运行时行为。读写、租约、分叉属于实现（`keel-engine/src/runtime/transcript.ts`）。
 */

/** 当前 schema 版本。不认识版本的读取方必须 fail-closed（不做"尽力解析"）。 */
export const TRANSCRIPT_SCHEMA_VERSION = 1;

export interface TranscriptHeader {
	readonly type: "header";
	readonly schemaVersion: number;
	readonly sessionId: string;
	readonly cwd?: string;
	readonly parentSession?: string;
	readonly createdAt: number;
}

export interface TranscriptMessageEntry<TMessage = unknown> {
	readonly type: "message";
	readonly id: string;
	readonly parentId: string | null;
	readonly message: TMessage;
	readonly timestamp: number;
}

export interface TranscriptCompactionEntry {
	readonly type: "compaction";
	readonly id: string;
	readonly parentId: string | null;
	readonly summary: string;
	/** 压缩后从哪一条消息起保留（`null` 表示仅保留摘要）。 */
	readonly keepFromId: string | null;
	readonly timestamp: number;
}

export interface TranscriptCustomEntry {
	readonly type: "custom";
	readonly id: string;
	readonly parentId: string | null;
	readonly customType: string;
	readonly data: unknown;
	readonly timestamp: number;
}

export type TranscriptEntry<TMessage = unknown> =
	TranscriptMessageEntry<TMessage> | TranscriptCompactionEntry | TranscriptCustomEntry;

/** 条目判别（`type` 字段是判别的唯一依据；未知类型一律当 `custom` 读取，见各实现）。 */
export function isTranscriptMessageEntry<TMessage>(
	entry: TranscriptEntry<TMessage>,
): entry is TranscriptMessageEntry<TMessage> {
	return entry.type === "message";
}

/** 一条日志的首行必须是 header，且版本号必须与 `TRANSCRIPT_SCHEMA_VERSION` 一致。 */
export function isSupportedTranscriptHeader(value: unknown): value is TranscriptHeader {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.type === "header" && record.schemaVersion === TRANSCRIPT_SCHEMA_VERSION;
}
