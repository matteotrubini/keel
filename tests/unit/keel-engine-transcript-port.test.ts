/**
 * `TranscriptStore` 端口的可替换性守卫（设计稿步骤 4 的前提）。
 *
 * 为什么现在值得守：`AgentSession` 以前直接依赖具体的 `Transcript` 类，于是「换存储」只能是改类。
 * 端口收窄后，任何满足七个方法的实现都能跑一轮会话——这里用一个手写实现证明它不是装饰：
 * 会话照常跑完、消息经过端口落进这个实现、`getActiveMessages()` 反过来驱动下一轮。
 *
 * 边界：端口管读分支 + 追加；落盘与租约属于实现。**分叉是端口上的可选能力**（`fork?`）——
 * 不能分叉的实现显式缺席，宿主据此降级，而不是换了存储之后才发现分支按钮没反应。
 */
import { describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentSession,
	Transcript,
	PluginHost,
	createLocalBackendPlugin,
	createPiAiTransportPlugin,
	createPromptComposerPlugin,
	createToolRegistryPlugin,
	projectMessages,
	type CoreMessage,
	type TranscriptCompactionEntry,
	type TranscriptCustomEntry,
	type TranscriptEntry,
	type TranscriptMessageEntry,
	type TranscriptStore,
} from "../../keel-engine/src/index.js";

/** 最小实现：数组存放，getActiveMessages 走同一份 `projectMessages`（与 keel-native 同源）。 */
class ArrayStore implements TranscriptStore {
	readonly sessionId = "custom-store";
	private readonly entries: TranscriptEntry[] = [];
	private seq = 0;

	getEntries(): readonly TranscriptEntry[] {
		return this.entries;
	}

	getBranchPath(): TranscriptEntry[] {
		return [...this.entries];
	}

	getActiveMessages(): CoreMessage[] {
		return projectMessages(this.entries);
	}

	async appendMessage(message: CoreMessage): Promise<TranscriptMessageEntry> {
		const entry: TranscriptMessageEntry = {
			type: "message",
			id: `m${++this.seq}`,
			parentId: this.entries.at(-1)?.id ?? null,
			message,
			timestamp: message.timestamp,
		};
		this.entries.push(entry);
		return entry;
	}

	async appendCompaction(summary: string, keepFromId: string | null): Promise<TranscriptCompactionEntry> {
		const entry: TranscriptCompactionEntry = {
			type: "compaction",
			id: `c${++this.seq}`,
			parentId: this.entries.at(-1)?.id ?? null,
			summary,
			keepFromId,
			timestamp: 0,
		};
		this.entries.push(entry);
		return entry;
	}

	async appendCustom(customType: string, data: unknown): Promise<TranscriptCustomEntry> {
		const entry: TranscriptCustomEntry = {
			type: "custom",
			id: `x${++this.seq}`,
			parentId: this.entries.at(-1)?.id ?? null,
			customType,
			data,
			timestamp: 0,
		};
		this.entries.push(entry);
		return entry;
	}
}

describe("keel transcript store port", () => {
	it("runs a real turn against a hand-written store", async () => {
		const faux = fauxProvider({ provider: "faux-store", models: [{ id: "m1", name: "Faux Store" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("stored reply")]);

		const host = new PluginHost([
			createPiAiTransportPlugin({ models }),
			createToolRegistryPlugin(),
			createPromptComposerPlugin("You are keel."),
			createLocalBackendPlugin(process.cwd(), { pathGuard: () => true }),
		]);
		await host.start();

		const store = new ArrayStore();
		const appends = vi.spyOn(store, "appendMessage");
		const session = new AgentSession({
			id: "s-store",
			cwd: process.cwd(),
			host,
			model: { provider: "faux-store", id: "m1" },
			transcript: store,
		});

		const result = await session.submit("hello");
		expect(result.aborted).toBe(false);

		// 消息确实经过端口写进这个实现：用户消息 + 助手回复。
		expect(appends).toHaveBeenCalled();
		const roles = store.getEntries().flatMap((entry) => (entry.type === "message" ? [entry.message.role] : []));
		expect(roles).toEqual(["user", "assistant"]);
		expect(JSON.stringify(store.getActiveMessages())).toContain("stored reply");
		// 端口实现里没有落盘/租约/分叉，会话不该要求它们。
		expect(session.transcriptStore).toBe(store);

		await session.dispose();
		await host.dispose();
	});

	it("declares fork as an optional capability instead of hiding it in the implementation", async () => {
		// 1) keel-native 提供它：契约层能直接分叉（不需要转型成具体类）。
		const native = Transcript.inMemory({ sessionId: "cap-1", cwd: process.cwd() });
		await native.appendMessage({ role: "user", content: "x", timestamp: 1 } as never);
		const store: TranscriptStore = native;
		expect(typeof store.fork).toBe("function");

		// 2) 手写实现没有它：缺席即可（宿主看到 undefined 就降级，不会抛）。
		const handwritten: TranscriptStore = new ArrayStore();
		expect(handwritten.fork).toBeUndefined();
	});

	it("keeps the keel-native Transcript as one valid implementation", async () => {
		const { Transcript } = await import("../../keel-engine/src/index.js");
		const store: TranscriptStore = Transcript.inMemory({ sessionId: "s-native" });
		expect(store.sessionId).toBe("s-native");
		expect(store.getActiveMessages()).toEqual([]);
	});
});
