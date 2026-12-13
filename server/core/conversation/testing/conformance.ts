/**
 * 一致性测试包：**每个引擎适配器都要跑同一组断言**。
 *
 * 这是这套设计能撑住二十个引擎的前提——`source` / `sink` 是契约，不是约定俗成；
 * 靠人肉 review 每条适配器的边界情况，迟早会出现「读得出来、写不回去」。
 *
 * 用法（宿主或适配器作者自己的测试里）：
 * ```ts
 * const report = await runAdapterConformance(createClaudeAdapter(), { files, root, record });
 * expect(report.failed).toEqual([]);
 * ```
 */
import type { ConversationSource, EngineAdapter, FilePort } from "../ports.js";
import type { ConversationRecord, MessageRecord, SourceSessionMeta } from "../types.js";

export interface ConformanceEnv {
	files: FilePort;
	/** 该引擎的数据根（测试里指向临时目录/内存卷）。 */
	root: string;
	/** 一份合法的规范记录：至少包含 user + assistant 各一条。 */
	record: ConversationRecord;
}

export interface ConformanceReport {
	passed: string[];
	failed: { check: string; detail: string }[];
}

function base(at: number, id: string, role: MessageRecord["role"], blocks: MessageRecord["blocks"]): MessageRecord {
	return { id, role, at, blocks };
}

function probeRecord(record: ConversationRecord): ConversationRecord {
	return {
		...record,
		messages: [
			base(record.createdAt, "conformance-0", "user", [{ type: "text", text: "conformance 探针：请检查这条能否往返" }]),
			base(record.createdAt + 1, "conformance-1", "assistant", [{ type: "text", text: "收到，这是一条辅助回复。" }]),
		],
	};
}

function signature(message: MessageRecord): string {
	return `${message.role}|${message.blocks
		.map((block) => {
			if (block.type === "text") return `text:${String((block as { text?: unknown }).text ?? "")}`;
			if (block.type === "toolCall") return `call:${String((block as { name?: unknown }).name ?? "")}`;
			if (block.type === "toolResult") return `result:${String((block as { callId?: unknown }).callId ?? "")}`;
			return block.type;
		})
		.join("|")}`;
}

async function readAll(
	source: ConversationSource,
	files: FilePort,
	root: string,
	meta: SourceSessionMeta,
): Promise<MessageRecord[]> {
	const out: MessageRecord[] = [];
	for await (const message of source.read(meta, { root, files })) out.push(message);
	return out;
}

export async function runAdapterConformance(adapter: EngineAdapter, env: ConformanceEnv): Promise<ConformanceReport> {
	const report: ConformanceReport = { passed: [], failed: [] };
	const pass = (check: string): void => {
		report.passed.push(check);
	};
	const fail = (check: string, detail: string): void => {
		report.failed.push({ check, detail });
	};

	// A1：数据根不存在时 list 返回空且不抛（不能把「没装引擎」伪装成「读崩了」）。
	if (adapter.source) {
		try {
			const missing = await adapter.source.list(5, { root: `${env.root}/__absent__`, files: env.files });
			if (missing.length === 0) pass("A1 空数据根返回空列表");
			else fail("A1 空数据根返回空列表", `expected [], got ${missing.length} items`);
		} catch (error) {
			fail("A1 空数据根返回空列表", error instanceof Error ? error.message : String(error));
		}
	}

	// A5：没有 sink 的适配器不许偷偷写库。
	if (!adapter.sink) {
		pass("A5 无 sink 适配器声明为只读");
		return report;
	}
	if (!adapter.source) {
		fail("A5 无 source 的适配器无法验证写回", "sink 必须配一个 source 才能验回读");
		return report;
	}

	const record = probeRecord(env.record);
	const plan = await adapter.sink.plan(record, { root: env.root });
	if (!plan) {
		fail("A0 plan 可用", "plan returned null on an available root");
		return report;
	}
	pass("A0 plan 可用");

	// A6：plan 是纯函数——同输入两次结果一致，且没有任何磁盘副作用。
	const before = await env.files.listDir(env.root);
	const again = await adapter.sink.plan(record, { root: env.root });
	const after = await env.files.listDir(env.root);
	if (again && again.targetPath === plan.targetPath && before.length === after.length) pass("A6 plan 纯函数");
	else fail("A6 plan 纯函数", "plan produced a different target or wrote to disk");

	// A2：写 → 读回，前缀块级等价。
	const tmp = await env.files.uniqTmp(plan.targetPath);
	const receipt = await adapter.sink.write(record, plan, { root: env.root, tmpPath: tmp, files: env.files });
	await env.files.rename(tmp, plan.targetPath);
	const readBack = await readAll(adapter.source, env.files, env.root, {
		engine: adapter.id,
		externalId: receipt.targetSessionId,
		title: record.title,
		cwd: record.cwd,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		sourcePath: plan.targetPath,
	});
	if (readBack.length === 0) {
		fail("A2 写后读回非空", "read back nothing");
	} else if (signature(readBack[0]) === signature(record.messages[0])) {
		pass("A2 写后读回前缀等价");
	} else {
		fail("A2 写后读回前缀等价", `expected ${signature(record.messages[0])} got ${signature(readBack[0])}`);
	}

	// A3：孤儿工具结果被丢弃，孤儿工具调用被补桩。
	const orphan: ConversationRecord = {
		...record,
		id: `${record.id}-orphan`,
		messages: [
			base(record.createdAt, "orphan-0", "user", [{ type: "text", text: "探针" }]),
			base(record.createdAt + 1, "orphan-1", "assistant", [{ type: "toolCall", id: "call-a", name: "read" }]),
			base(record.createdAt + 2, "orphan-2", "tool", [
				{ type: "toolResult", callId: "call-a" },
				{ type: "text", text: "ok" },
			]),
			base(record.createdAt + 3, "orphan-3", "tool", [
				{ type: "toolResult", callId: "call-nowhere" },
				{ type: "text", text: "orphan" },
			]),
			base(record.createdAt + 4, "orphan-4", "assistant", [{ type: "toolCall", id: "call-b", name: "write" }]),
		],
	};
	const orphanPlan = await adapter.sink.plan(orphan, {
		root: env.root,
		existingSessionId: `${receipt.targetSessionId}-o`,
	});
	if (!orphanPlan) {
		fail("A3 孤儿修复", "plan returned null for orphan probe");
	} else {
		const orphanTmp = await env.files.uniqTmp(orphanPlan.targetPath);
		const orphanReceipt = await adapter.sink.write(orphan, orphanPlan, {
			root: env.root,
			tmpPath: orphanTmp,
			files: env.files,
		});
		await env.files.rename(orphanTmp, orphanPlan.targetPath);
		const orphanRead = await readAll(adapter.source, env.files, env.root, {
			engine: adapter.id,
			externalId: orphanReceipt.targetSessionId,
			title: orphan.title,
			cwd: orphan.cwd,
			createdAt: orphan.createdAt,
			updatedAt: orphan.updatedAt,
			sourcePath: orphanPlan.targetPath,
		});
		const callIds = new Set<string>();
		const resultIds = new Set<string>();
		for (const message of orphanRead) {
			for (const block of message.blocks) {
				if (block.type === "toolCall") callIds.add(String((block as { id?: unknown }).id ?? ""));
				if (block.type === "toolResult") resultIds.add(String((block as { callId?: unknown }).callId ?? ""));
			}
		}
		const orphanLeak = [...resultIds].filter((id) => !callIds.has(id));
		const unanswered = [...callIds].filter((id) => !resultIds.has(id));
		if (orphanLeak.length === 0 && unanswered.length === 0) pass("A3 孤儿修复");
		else
			fail(
				"A3 孤儿修复",
				`orphan results: ${orphanLeak.join(",") || "-"}; unanswered calls: ${unanswered.join(",") || "-"}`,
			);
	}

	// A4：时间戳严格递增（引擎按时间排序，并列会打乱轮次）。
	const times = readBack.map((message) => message.at);
	const monotonic = times.every((at, index) => index === 0 || at > times[index - 1]);
	if (monotonic) pass("A4 时间戳严格递增");
	else fail("A4 时间戳严格递增", times.join(","));

	return report;
}
