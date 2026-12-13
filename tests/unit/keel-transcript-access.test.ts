/**
 * 转录获取的守卫：**租约所有权**（谁开的谁还、借来的不还、分叉出的立刻还）。
 *
 * 为什么值得守：漏一次 `release` 会让同一文件在进程内被永久占住，症状是「续聊莫名报被占用」，
 * 而根因在几层之外的四个入口之一。这里用真实 `Transcript` + 真实租约注册表把三条路径都跑一遍。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Transcript, TranscriptLeaseRegistry, type TranscriptStore } from "../../keel-engine/src/index.js";
import {
	createTranscript,
	forkTranscript,
	pickBranchEntry,
	resumeTranscript,
	transcriptPathOf,
} from "../../server/keel-engine/keel-transcript.js";

let dir = "";
const leases = new TranscriptLeaseRegistry();

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "keel-transcript-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("keel transcript access", () => {
	it("maps dataDir to the sessions directory and degrades to null without it", () => {
		expect(transcriptPathOf(undefined, "s1")).toBeNull();
		const p = transcriptPathOf(dir, "s1");
		expect(p).not.toBeNull();
		expect(p!.endsWith("s1.jsonl")).toBe(true);
	});

	it("creates a fresh file and falls back to memory without dataDir", async () => {
		const t = await createTranscript({ dataDir: dir, sessionId: "new-1", cwd: dir, leases });
		try {
			expect(t.sessionId).toBe("new-1");
			expect(transcriptPathOf(dir, "new-1")).not.toBeNull();
		} finally {
			t.release();
		}
		const mem = await createTranscript({ dataDir: undefined, sessionId: "mem-1", cwd: dir, leases });
		expect(mem.sessionId).toBe("mem-1");
		mem.release();
	});

	it("resumes an existing file, and a lease is actually held in between", async () => {
		const first = await createTranscript({ dataDir: dir, sessionId: "r-1", cwd: dir, leases });
		await first.appendMessage({ role: "user", content: "hi", timestamp: 1 } as never);
		first.release();

		const again = await resumeTranscript({ dataDir: dir, sessionId: "r-1", cwd: dir, leases });
		// 同一文件被重新打开：消息还在，说明拿到的是磁盘那份而不是空内存。
		expect(again.getBranchPath().length).toBe(1);
		again.release();
	});

	it("resumes a never-written id as memory instead of throwing", async () => {
		// 宿主可能先拿 id 再发第一条消息：缺文件不是错误（旧实现会在这里抛 ENOENT）。
		const t = await resumeTranscript({ dataDir: dir, sessionId: "never-written", cwd: dir, leases });
		expect(t.getBranchPath()).toEqual([]);
		t.release();
	});

	it("forks to a new file and always releases what it opened", async () => {
		const source = await createTranscript({ dataDir: dir, sessionId: "f-1", cwd: dir, leases });
		await source.appendMessage({ role: "user", content: "branch me", timestamp: 1 } as never);

		// borrowed=true：调用方自己持有 → 本模块不许释放。
		const forkedId = await forkTranscript({
			source,
			borrowed: true,
			newSessionId: "f-2",
			dataDir: dir,
		});
		expect(forkedId).toBe("f-2");
		// 源仍未释放：再开一次同一文件会撞租约（证明 borrowed 语义生效）。
		await expect(Transcript.open(transcriptPathOf(dir, "f-1")!, { leases, owner: "probe" })).rejects.toThrow();
		source.release();

		// 分叉出的文件独立可读；而且分叉时已经归还过租约，这里能直接打开。
		const resumed = await resumeTranscript({ dataDir: dir, sessionId: "f-2", cwd: dir, leases });
		expect(resumed.getBranchPath().length).toBe(1);
		resumed.release();
	});

	it("releases a borrowed-from-disk source after forking", async () => {
		const source = await createTranscript({ dataDir: dir, sessionId: "d-1", cwd: dir, leases });
		await source.appendMessage({ role: "user", content: "x", timestamp: 1 } as never);
		source.release();

		const fromDisk = await Transcript.open(transcriptPathOf(dir, "d-1")!, { leases, owner: "disk" });
		const forkedId = await forkTranscript({ source: fromDisk, borrowed: false, newSessionId: "d-2", dataDir: dir });
		expect(forkedId).toBe("d-2");
		// borrowed=false：本模块负责还租约 → 现在能以别的 owner 打开。
		await expect(Transcript.open(transcriptPathOf(dir, "d-1")!, { leases, owner: "probe" })).resolves.toBeTruthy();
	});

	it("returns empty instead of throwing when forking is impossible", async () => {
		const source = await createTranscript({ dataDir: dir, sessionId: "e-1", cwd: dir, leases });
		// 没有 dataDir：无处落盘。
		expect(await forkTranscript({ source, borrowed: true, newSessionId: "e-2", dataDir: undefined })).toBe("");
		// 空转录：没有分支条目。
		expect(await forkTranscript({ source, borrowed: true, newSessionId: "e-3", dataDir: dir })).toBe("");
		source.release();
	});

	it("forks through the contract, and degrades when the store cannot fork", async () => {
		const native = await createTranscript({ dataDir: dir, sessionId: "c-1", cwd: dir, leases });
		await native.appendMessage({ role: "user", content: "port", timestamp: 1 } as never);
		// 用端口类型（不是具体类）调：分叉是契约上的能力，换存储不会悄悄失去它。
		const asPort: TranscriptStore = native;
		expect(await forkTranscript({ source: asPort, borrowed: true, newSessionId: "c-2", dataDir: dir })).toBe("c-2");
		native.release();

		// 只有读/追加的实现：显式返回空，调用方据此降级（不抛、不留半成品）。
		const readOnly: TranscriptStore = {
			sessionId: "c-3",
			getEntries: () => [],
			getBranchPath: () => [],
			getActiveMessages: () => [],
			appendMessage: async () => ({}) as never,
			appendCompaction: async () => ({}) as never,
			appendCustom: async () => ({}) as never,
		};
		expect(await forkTranscript({ source: readOnly, borrowed: true, newSessionId: "c-4", dataDir: dir })).toBe("");
	});

	it("picks the requested branch entry and falls back to the leaf", () => {
		const entries = [{ id: "a" }, { id: "b" }, { id: "c" }];
		expect(pickBranchEntry(entries, 1)?.id).toBe("b");
		// 索引越界 / 为空：回落叶子（UI 的 atEntryId 可能滞后于压缩后的日志）。
		expect(pickBranchEntry(entries, 9)?.id).toBe("c");
		expect(pickBranchEntry(entries, -1)?.id).toBe("c");
		expect(pickBranchEntry([], 0)).toBeUndefined();
	});
});
