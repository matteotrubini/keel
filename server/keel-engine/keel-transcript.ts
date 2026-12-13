/**
 * keel 会话的**转录获取**（新建 / 续聊 / 读取 / 分叉）——驱动的四个入口共用这一份。
 *
 * 为什么独立：这里全是**租约所有权**的细节（谁开的谁释放、借来的不许释放、分叉出的立刻还），
 * 以前散在 `createSession` / `resumeSession` / `forkSession` / 子代理 `transcriptFor` 四处，
 * 任何一处漏 `release` 都会让同一文件在进程内被永久占住。
 *
 * 边界：只决定"用哪个文件、拿不拿得到转录"，不建 session、不写业务事件；
 * `release()` 由持有者调用（本模块只对**自己开的**那份负责）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Transcript, type TranscriptLeaseRegistry, type TranscriptStore } from "../../keel-engine/src/index.js";

/** 有 `dataDir` 才落盘；没有就是纯内存转录（宿主没给持久目录）。 */
export function transcriptPathOf(dataDir: string | undefined, sessionId: string): string | null {
	if (!dataDir) return null;
	return join(dataDir, "keel-sessions", `${sessionId}.jsonl`);
}

export interface TranscriptOptions {
	readonly dataDir: string | undefined;
	readonly cwd: string;
	readonly leases: TranscriptLeaseRegistry;
}

/** 新会话：文件不存在时创建（`create` 对已存在的文件会失败，故只给全新 id 用）。 */
export async function createTranscript(opts: TranscriptOptions & { readonly sessionId: string }): Promise<Transcript> {
	const file = transcriptPathOf(opts.dataDir, opts.sessionId);
	return file
		? Transcript.create(file, {
				sessionId: opts.sessionId,
				cwd: opts.cwd,
				leases: opts.leases,
				owner: opts.sessionId,
			})
		: Transcript.inMemory({ sessionId: opts.sessionId, cwd: opts.cwd });
}

/** 续聊：文件在就打开，不在就退回内存（`resumeSession` 允许续一个尚不存在的新 id）。 */
export async function resumeTranscript(opts: TranscriptOptions & { readonly sessionId: string }): Promise<Transcript> {
	const file = transcriptPathOf(opts.dataDir, opts.sessionId);
	// 只有真的存在才打开：`resumeSession` 也用于「预留一个 id」，缺文件不是错误。
	return file && existsSync(file)
		? Transcript.open(file, { leases: opts.leases, owner: opts.sessionId })
		: Transcript.inMemory({ sessionId: opts.sessionId, cwd: opts.cwd });
}

/**
 * 分叉：把 `source` 的分支路径复制到新文件。
 *
 * 返回新会话 id；做不到时返回 `""`（没 dataDir / 分支为空 / 索引越界）。
 * `source` 是**借来的**（调用方自己的 session 转录）时不释放；自己开的必须在 `finally` 里还。
 */
export async function forkTranscript(input: {
	/** 端口类型（不是具体类）：不能分叉的实现靠 `fork?` 缺席显式降级。 */
	readonly source: TranscriptStore;
	readonly borrowed: boolean;
	readonly newSessionId: string;
	readonly dataDir: string | undefined;
	readonly atEntryId?: number;
}): Promise<string> {
	const targetFile = transcriptPathOf(input.dataDir, input.newSessionId);
	const fork = input.source.fork;
	if (!targetFile || !fork) return "";
	try {
		const targetEntry = pickBranchEntry(input.source.getBranchPath(), input.atEntryId);
		if (!targetEntry) return "";
		const forked = await fork.call(input.source, targetEntry.id, targetFile, { sessionId: input.newSessionId });
		const forkedId = forked.sessionId;
		// 分叉出的转录只是个"写完就走"的副本：立刻归还，否则新会话打开时租约还在自己手里。
		forked.release?.();
		return forkedId;
	} finally {
		if (!input.borrowed) input.source.release?.();
	}
}

/** 分叉前按索引挑条目：越界回落最后一条（UI 的 `atEntryId` 可能滞后于压缩后的日志）。 */
export function pickBranchEntry<Entry extends { readonly id: string }>(
	entries: readonly Entry[],
	atEntryId?: number,
): Entry | undefined {
	if (typeof atEntryId === "number" && atEntryId >= 0 && atEntryId < entries.length) return entries[atEntryId];
	return entries[entries.length - 1];
}
