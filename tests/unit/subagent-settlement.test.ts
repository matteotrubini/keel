import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentSettlement } from "../../server/core/runtime/app/subagent-settlement.js";
import { createSubagentNotices } from "../../server/core/runtime/subagent-notices.js";
import { SubagentLedger } from "../../server/core/runtime/subagent-ledger.js";
import { SubagentRegistry } from "../../server/core/runtime/domains/subagents/registry.js";
import type { ClientRuntime } from "../../server/core/runtime/app/client-runtime.js";

/**
 * 终态收口的契约：一次跃迁只写一次终态、只产生一笔通知；`complete` 与轮次结束重复收口
 * 不会变成两条通知（#1120），`prompt` 不会被摘要覆盖（续跑要它）。
 */

const cleanups: { flush(): Promise<void>; dir: string }[] = [];

function setup(setupRun?: { notifyOnDone?: boolean | "manual" }) {
	const dir = mkdtempSync(join(tmpdir(), "keel-settlement-"));
	const ledger = new SubagentLedger(dir);
	cleanups.push({ flush: () => ledger.flush(), dir });
	const registry = new SubagentRegistry({ now: () => Date.now() });
	const delivered: { parentId: string; text: string }[] = [];
	const notices = createSubagentNotices({
		now: () => Date.now(),
		deliver: async (parentId, text) => {
			delivered.push({ parentId, text });
		},
		markNotified: (runId) => ledger.markNotified(runId),
		markNotifyFailed: (runId, reason) => ledger.markNotifyFailed(runId, reason),
		isNoticeSettled: (runId) => {
			const record = ledger.read(runId);
			return record?.notifiedAt !== undefined || record?.notifyError !== undefined;
		},
		warn: () => {},
	});
	const settlement = createSubagentSettlement({
		registry,
		ledgerFor: () => ledger,
		announce: (_owner, parentId, item) => notices.announce({ parentId, isDisposed: () => false, item }),
		now: () => Date.now(),
	});
	const owner = {
		cwd: "/work",
		isDisposed: () => false,
		registry: { get: () => undefined },
	} as unknown as ClientRuntime;
	const spawn = (id: string, notifyOnDone: boolean | "manual" | undefined = true) => {
		registry.register({
			id,
			parentId: "parent",
			title: `任务 ${id}`,
			type: "general",
			prompt: "原始任务",
			...(notifyOnDone === undefined ? {} : { notifyOnDone }),
		});
		ledger.upsert({
			runId: id,
			parentRunId: "parent",
			cwd: "/work",
			type: "general",
			title: `任务 ${id}`,
			prompt: "原始任务",
			state: "running",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			bootId: "",
			persisted: false,
		});
	};
	spawn("sa-1", setupRun?.notifyOnDone ?? true);
	return { ledger, registry, settlement, owner, delivered, spawn };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
});
afterEach(async () => {
	vi.useRealTimers();
	for (const entry of cleanups.splice(0)) {
		await entry.flush().catch(() => {});
		rmSync(entry.dir, { recursive: true, force: true });
	}
});

describe("子代理终态收口：一次跃迁，一份事实", () => {
	it("done：注册表、账本、通知三处都只落一次；摘要不覆盖 prompt", async () => {
		const { ledger, registry, settlement, owner, delivered } = setup();
		settlement.settle(owner, "sa-1", { state: "done", output: "摘要是这段" });
		await vi.advanceTimersByTimeAsync(400);

		expect(registry.get("sa-1")?.state).toBe("done");
		const record = ledger.read("sa-1");
		expect(record?.state).toBe("done");
		expect(record?.outputTail).toBe("摘要是这段");
		expect(record?.prompt).toBe("原始任务");
		expect(record?.notifiedAt).toBeDefined();
		expect(delivered).toHaveLength(1);
		expect(delivered[0]?.text).toContain("**sa-1**");
	});

	it("complete 之后迟到的失败：不翻账、不再发一条", async () => {
		const { ledger, settlement, owner, delivered } = setup();
		settlement.settle(owner, "sa-1", { state: "done", output: "完成" });
		await vi.advanceTimersByTimeAsync(400);
		settlement.settle(owner, "sa-1", { state: "failed", error: "trailing turn failed" });
		await vi.advanceTimersByTimeAsync(400);

		expect(ledger.read("sa-1")?.state).toBe("done");
		expect(delivered).toHaveLength(1);
	});

	it("stop 之后迟到的 complete：账本保持 canceled，也不通知", async () => {
		const { ledger, registry, settlement, owner, delivered } = setup();
		settlement.settle(owner, "sa-1", { state: "stopped" });
		settlement.settle(owner, "sa-1", { state: "done", output: "自己说完成了" });
		await vi.advanceTimersByTimeAsync(400);
		expect(registry.get("sa-1")?.state).toBe("stopped");
		expect(ledger.read("sa-1")?.state).toBe("canceled");
		expect(delivered).toEqual([]);
	});

	it("notifyOnDone:false：账本照常收口，但不通知父对话", async () => {
		const { ledger, settlement, owner, delivered } = setup({ notifyOnDone: false });
		settlement.settle(owner, "sa-1", { state: "done", output: "完成" });
		await vi.advanceTimersByTimeAsync(400);
		expect(ledger.read("sa-1")?.state).toBe("done");
		expect(delivered).toEqual([]);
	});

	it("stop：账本写 canceled，永不通知", async () => {
		const { ledger, registry, settlement, owner, delivered } = setup();
		settlement.settle(owner, "sa-1", { state: "stopped" });
		await vi.advanceTimersByTimeAsync(400);
		expect(registry.get("sa-1")?.state).toBe("stopped");
		expect(ledger.read("sa-1")?.state).toBe("canceled");
		expect(delivered).toEqual([]);
	});

	it("派发即失败：账本收口，但父对话已经拿到同步报错，不再补通知", async () => {
		const { ledger, settlement, owner, delivered, spawn } = setup();
		spawn("sa-2");
		settlement.settle(owner, "sa-2", { state: "failed", error: "model unavailable" }, { notify: false });
		await vi.advanceTimersByTimeAsync(400);
		expect(ledger.read("sa-2")?.state).toBe("failed");
		expect(ledger.read("sa-2")?.error).toBe("model unavailable");
		expect(delivered).toEqual([]);
	});
});
