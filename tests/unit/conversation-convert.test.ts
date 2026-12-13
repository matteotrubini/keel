import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	createClaudeAdapter,
	createCodexAdapter,
	createConversationHost,
	createFixedLocator,
	createMemoryFiles,
	createMemoryStore,
	isHandoffProduct,
	type ConversationRecord,
	type EngineAdapter,
} from "../../server/core/conversation/index.js";

const ROOT = { claude: "/roots/claude", codex: "/roots/codex" };

function record(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
	return {
		schemaVersion: 1,
		id: "conv-1",
		title: "转换探针",
		scope: "proj-a",
		cwd: "/work/proj-a",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		messages: [
			{ id: "m0", role: "user", at: 1_700_000_000_000, blocks: [{ type: "text", text: "把构建修好" }] },
			{
				id: "m1",
				role: "assistant",
				at: 1_700_000_000_001,
				blocks: [
					{ type: "thinking", thinking: "先看日志" },
					{ type: "toolCall", id: "call-1", name: "bash", argumentsText: '{"command":"npm run build"}' },
				],
			},
			{
				id: "m2",
				role: "tool",
				at: 1_700_000_000_002,
				toolCallId: "call-1",
				blocks: [
					{ type: "toolResult", callId: "call-1" },
					{ type: "text", text: "build failed: TS2345" },
				],
			},
			{ id: "m3", role: "assistant", at: 1_700_000_000_003, blocks: [{ type: "text", text: "改完了" }] },
		],
		provenance: { engine: "pi" },
		...overrides,
	};
}

function hash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function setup(engineAdapters: readonly EngineAdapter[] = [createClaudeAdapter(), createCodexAdapter()]) {
	const store = createMemoryStore([record()]);
	const files = createMemoryFiles();
	const host = createConversationHost({
		ports: { store, files, locator: createFixedLocator(ROOT) },
		engines: engineAdapters,
	});
	return { host, store, files };
}

describe("转换：plan → 写 tmp → 读回验证 → rename", () => {
	it("synthesize 到 claude：落点由会话 cwd 决定，记录换引擎并留回执", async () => {
		const { host, files } = setup();
		const preview = await host.plan("conv-1", "claude");
		expect(preview.mode).toBe("synthesize");
		expect(preview.targetPath).toBe(`/roots/claude/-work-proj-a/${preview.targetSessionId}.jsonl`);
		// thinking 不被合成进 Claude 转录（无签名的回放会被引擎拒载），所以要如实计数。
		expect(preview.dropped.thinking).toBe(1);

		const result = await host.convert("conv-1", "claude");
		expect(result.outcome).toBe("converted");
		expect(result.mode).toBe("synthesize");
		expect(files.text(preview.targetPath ?? "")).toBeTruthy();

		const after = await host.get("conv-1");
		expect(after?.provenance.engine).toBe("claude");
		expect(after?.provenance.driverSessionId).toBe(preview.targetSessionId);
		expect(after?.provenance.migrations).toHaveLength(1);
		expect(after?.provenance.migrations?.[0].dropped.thinking).toBe(1);
		await host.dispose();
	});

	it("幂等：连续两次搬到同一引擎复用目标会话，不产生第二份文件", async () => {
		const { host, files } = setup();
		const first = await host.convert("conv-1", "claude");
		const second = await host.convert("conv-1", "claude");
		expect(second.receipt?.targetSessionId).toBe(first.receipt?.targetSessionId);
		expect(files.paths().filter((path) => path.endsWith(".jsonl"))).toHaveLength(1);
		await host.dispose();
	});

	it("验证不过 → 降级 handoff：写原因、种下摘要、不留 tmp", async () => {
		const brokenSink: EngineAdapter = {
			id: "claude",
			source: createClaudeAdapter().source,
			sink: {
				capabilities: { native: true, blocks: {} },
				async plan(rec, ctx) {
					return {
						engine: "claude",
						targetPath: `${ctx.root}/broken.jsonl`,
						targetSessionId: "broken-session",
						mode: "synthesize",
						dropped: { thinking: 0, toolCalls: 0, toolResults: 0, images: 0 },
						messages: rec.messages.length,
						approxBytes: 0,
						warnings: [],
					};
				},
				async write(_rec, plan, ctx) {
					// 写一份读不回来的东西（源适配器读不出任何消息）。
					await ctx.files.writeFile(ctx.tmpPath, "not a transcript at all\n");
					return {
						engine: "claude",
						targetPath: plan.targetPath,
						targetSessionId: plan.targetSessionId,
						bytes: 20,
						messages: 0,
						dropped: { thinking: 0, toolCalls: 0, toolResults: 0, images: 0 },
					};
				},
			},
		};
		const { host, files } = setup([brokenSink]);
		const result = await host.convert("conv-1", "claude");

		expect(result.mode).toBe("handoff");
		expect(result.receipt?.reason).toBe("verify-failed");
		expect(result.handoffContext).toContain("交接摘要");
		expect(files.paths()).toEqual([]); // 目标文件与 tmp 都不留
		const after = await host.get("conv-1");
		expect(after?.messages.some(isHandoffProduct)).toBe(true);
		expect(after?.provenance.driverSessionId).toBeUndefined();
		await host.dispose();
	});

	it("写入抛错 → 记录字节级不变、不留 tmp、错误照抛", async () => {
		const throwing: EngineAdapter = {
			id: "claude",
			source: createClaudeAdapter().source,
			sink: {
				capabilities: { native: true, blocks: {} },
				async plan(rec, ctx) {
					return {
						engine: "claude",
						targetPath: `${ctx.root}/boom.jsonl`,
						targetSessionId: "boom",
						mode: "synthesize",
						dropped: { thinking: 0, toolCalls: 0, toolResults: 0, images: 0 },
						messages: rec.messages.length,
						approxBytes: 0,
						warnings: [],
					};
				},
				async write(_rec, plan, ctx) {
					await ctx.files.writeFile(ctx.tmpPath, "partial");
					throw new Error("disk on fire");
				},
			},
		};
		const { host, store, files } = setup([throwing]);
		const before = hash(await store.load("conv-1"));

		await expect(host.convert("conv-1", "claude")).rejects.toThrow(/disk on fire/);
		expect(hash(await store.load("conv-1"))).toBe(before);
		expect(files.paths()).toEqual([]);
		await host.dispose();
	});

	it("宿主策略拒绝 → one byte 都不写", async () => {
		const store = createMemoryStore([record()]);
		const files = createMemoryFiles();
		const host = createConversationHost({
			ports: { store, files, locator: createFixedLocator(ROOT) },
			engines: [createClaudeAdapter()],
			hooks: {
				beforeWrite: async () => ({ reason: "read-only workspace" }),
			},
		});
		const before = hash(await store.load("conv-1"));
		const result = await host.convert("conv-1", "claude");
		expect(result.outcome).toBe("refused");
		expect(result.reason).toBe("read-only workspace");
		expect(hash(await store.load("conv-1"))).toBe(before);
		expect(files.paths()).toEqual([]);
		await host.dispose();
	});

	it("目标引擎没有数据根 / 没有写实现 → handoff（原因可分辨）", async () => {
		const noRoot = createConversationHost({
			ports: { store: createMemoryStore([record()]), files: createMemoryFiles(), locator: createFixedLocator({}) },
			engines: [createClaudeAdapter()],
		});
		const unavailable = await noRoot.convert("conv-1", "claude");
		expect(unavailable.mode).toBe("handoff");
		expect(unavailable.receipt?.reason).toBe("engine-unavailable");
		await noRoot.dispose();

		const readOnlyEngine: EngineAdapter = { id: "claude", source: createClaudeAdapter().source };
		const noSink = createConversationHost({
			ports: { store: createMemoryStore([record()]), files: createMemoryFiles(), locator: createFixedLocator(ROOT) },
			engines: [readOnlyEngine],
		});
		const missing = await noSink.convert("conv-1", "claude");
		expect(missing.mode).toBe("handoff");
		expect(missing.receipt?.reason).toBe("no-sink");
		await noSink.dispose();
	});

	it("handoff 不嵌套：后面的摘要里不再出现前面摘要的内容", async () => {
		const { host } = setup([]);
		await host.convert("conv-1", "codex");
		await host.convert("conv-1", "claude");
		await host.convert("conv-1", "codex");

		const seeds = (await host.get("conv-1"))?.messages.filter(isHandoffProduct) ?? [];
		expect(seeds).toHaveLength(3);
		const textOf = (seed: (typeof seeds)[number]): string =>
			seed.blocks.map((block) => (block.type === "text" ? block.text : "")).join("");

		const [first, second, third] = seeds.map(textOf);
		expect(third).not.toContain(first);
		expect(third).not.toContain(second);
		// 摘要是「有界」的：不会因为搬了三次就线性变长。
		expect(third.length).toBeLessThan(first.length * 1.2);
		await host.dispose();
	});

	it("codex 目标：落点含日期分片，工具结果以 function_call_output 落盘", async () => {
		const { host, files } = setup();
		const preview = await host.plan("conv-1", "codex");
		expect(preview.targetPath).toMatch(/^\/roots\/codex\/\d{4}\/\d{2}\/\d{2}\/rollout-.+\.jsonl$/);
		const result = await host.convert("conv-1", "codex");
		expect(result.mode).toBe("synthesize");
		const body = files.text(preview.targetPath ?? "") ?? "";
		expect(body).toContain('"type":"session_meta"');
		expect(body).toContain("function_call_output");
		await host.dispose();
	});
});
