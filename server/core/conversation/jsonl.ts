/** JSONL 读写的小工具：组件里所有 transcript 的解析只走这里（一次口径、一次上限）。 */
import { LIMITS } from "./types.js";
import type { FilePort } from "./ports.js";

export function parseJsonLine(line: string): Record<string, unknown> | undefined {
	const trimmed = line.trim();
	if (!trimmed) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

export interface ReadJsonLinesOptions {
	/** 字节上限，默认 {@link LIMITS.transcriptBytes}。 */
	maxBytes?: number;
}

/**
 * 逐行流式解析。坏行静默跳过——外部引擎的 transcript 允许半行/坏行，
 * 一行坏掉不该让整份会话读不出来。
 *
 * 回调返回 `false` 提前结束（列表 peek 拿到需要的信息就停）。
 */
export async function readJsonLines(
	files: FilePort,
	path: string,
	onValue: (value: Record<string, unknown>) => boolean | void,
	options: ReadJsonLinesOptions = {},
): Promise<void> {
	const maxBytes = options.maxBytes ?? LIMITS.transcriptBytes;
	let read = 0;
	for await (const line of files.readLines(path)) {
		read += Buffer.byteLength(line) + 1;
		if (read > maxBytes) return;
		const value = parseJsonLine(line);
		if (!value) continue;
		if (onValue(value) === false) return;
	}
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** 时间归一：秒（10 位以内）自动乘 1000，字符串走 `Date.parse`。 */
export function toMillis(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value > 10_000_000_000 ? Math.floor(value) : Math.floor(value * 1000);
	}
	if (typeof value === "string" && value.trim()) {
		const numeric = Number(value);
		if (Number.isFinite(numeric) && numeric > 0) return toMillis(numeric);
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : 0;
	}
	return 0;
}

/** 单行 JSON（不换行、不做美化：transcript 一行一条，换行会毁掉格式）。 */
export function jsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}
