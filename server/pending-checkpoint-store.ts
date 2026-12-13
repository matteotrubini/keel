/**
 * 「已登记、还没压」的模型自写 checkpoint 的 sidecar（`<sessionFile>.pending-compaction.json`）。
 *
 * 责任：把内核的 `pending`（`WeakMap`，进程一死就没）在磁盘上留一份，覆盖「工具返回 → 压缩开始」
 * 那几毫秒里的重启/崩溃。读回不自己执行压缩——执行只有一处（`runManualCompaction`），
 * 这里只负责「还欠一次压缩」这个事实（见 `manual-compaction.ts`）。
 *
 * 边界：不做重试、不做压缩；过期（>24h）或正文不合格的直接丢弃并返回 `undefined`。
 */
import { readFileSync, rmSync } from "node:fs";
import { writeJsonAtomic } from "./atomic-file.js";
import type { ManualCompactionRequest, PendingCheckpointStorePort } from "./core/runtime/app/manual-compaction.js";
import { validateProvidedSummary } from "./compact-context-tool.js";

const VERSION = 1;
/** 太老的 checkpoint 描述的是早就变了的现场，宁可丢：它的唯一价值就是「接得上刚才那一轮」。 */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

type SessionFile = string | null | undefined;

function sidecar(file: SessionFile): string | undefined {
	return file ? `${file}.pending-compaction.json` : undefined;
}

function isRequest(value: unknown): value is ManualCompactionRequest & { requestedAt: number } {
	if (typeof value !== "object" || value === null) return false;
	const r = value as Partial<ManualCompactionRequest & { requestedAt?: unknown; version?: unknown }>;
	return (
		r.version === VERSION &&
		typeof r.instructions === "string" &&
		typeof r.focus === "string" &&
		typeof r.summary === "string" &&
		typeof r.requestedAt === "number" &&
		Number.isFinite(r.requestedAt)
	);
}

export function createPendingCheckpointStore(now: () => number = Date.now): PendingCheckpointStorePort {
	return {
		async save(file, request) {
			const path = sidecar(file);
			if (!path) return;
			await writeJsonAtomic(path, { version: VERSION, requestedAt: now(), ...request });
		},

		take(file) {
			const path = sidecar(file);
			if (!path) return undefined;
			let raw: string;
			try {
				raw = readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
			// 读一次就算消费：留着的唯一理由是「下次打开会话补做」，消费过还留着只会压两遍。
			try {
				rmSync(path, { force: true });
			} catch {
				/* 删不掉不影响本次补做，下次 take 会再判一次 */
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				return undefined;
			}
			if (!isRequest(parsed)) return undefined;
			const {
				requestedAt,
				version: _version,
				...request
			} = parsed as ManualCompactionRequest & {
				requestedAt: number;
				version?: number;
			};
			if (now() - requestedAt > MAX_AGE_MS) return undefined;
			// 正文门禁与工具入口同一份判定：写进去时合格、读回来也必须合格，否则宁可重下一次。
			if (validateProvidedSummary(request.summary ?? "")) return undefined;
			return request;
		},

		clear(file) {
			const path = sidecar(file);
			if (!path) return;
			try {
				rmSync(path, { force: true });
			} catch {
				/* 清不掉只是多留一个过期文件，take 会按 TTL 丢弃 */
			}
		},
	};
}
