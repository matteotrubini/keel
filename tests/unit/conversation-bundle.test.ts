import { describe, expect, it } from "vitest";
import {
	BUNDLE_FORMAT_VERSION,
	BundleError,
	createClaudeAdapter,
	createConversationHost,
	createDefaultBundleCodec,
	createFixedLocator,
	createMemoryFiles,
	createMemoryStore,
	type ConversationRecord,
} from "../../server/core/conversation/index.js";

const ROOT = { claude: "/roots/claude", codex: "/roots/codex" };

function record(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
	return {
		schemaVersion: 1,
		id: "conv-1",
		title: "归档探针",
		scope: "proj-a",
		cwd: "/work/proj-a",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		messages: [
			{ id: "m0", role: "user", at: 1_700_000_000_000, blocks: [{ type: "text", text: "把构建修好" }] },
			{ id: "m1", role: "assistant", at: 1_700_000_000_001, blocks: [{ type: "text", text: "改完了" }] },
		],
		provenance: { engine: "pi" },
		...overrides,
	};
}

function setup() {
	const store = createMemoryStore([record()]);
	const files = createMemoryFiles();
	const host = createConversationHost({
		ports: { store, files, locator: createFixedLocator(ROOT) },
		engines: [createClaudeAdapter()],
	});
	return { host, store, files };
}

/** 手搓一个只有头部的归档：用来打版本闸门（不依赖编码器的内部实现）。 */
function headerOnly(minReaderVersion: number): Uint8Array {
	const header = Buffer.from(
		JSON.stringify({
			formatVersion: BUNDLE_FORMAT_VERSION,
			minReaderVersion,
			cipher: 0,
			createdAt: 0,
			manifest: {
				engine: "pi",
				title: "",
				scope: "",
				cwd: "",
				createdAt: 0,
				updatedAt: 0,
				messages: 0,
				exportFidelity: "condensed",
			},
			entries: [],
		}),
		"utf8",
	);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(header.byteLength, 0);
	return new Uint8Array(Buffer.concat([Buffer.from("CVBNDL01", "ascii"), length, header]));
}

describe("归档编解码（双表示容器）", () => {
	const codec = createDefaultBundleCodec(() => 1_700_000_000_000);

	it("往返：会话头与规范日志都原样读回，没有转录就是 condensed", async () => {
		const bytes = await codec.encode({ record: record(), transcripts: [] });
		const back = await codec.decode(bytes);
		expect(back.manifest.exportFidelity).toBe("condensed");
		expect(back.manifest.engine).toBe("pi");
		expect(back.record.messages.map((message) => message.id)).toEqual(["m0", "m1"]);
		expect(back.transcripts).toEqual([]);
	});

	it("带原生转录时标 full，字节原样带回", async () => {
		const text = '{"type":"user","message":{"role":"user","content":"hi"}}\n';
		const bytes = await codec.encode({
			manifest: {} as never,
			record: record(),
			transcripts: [{ engine: "claude", sessionId: "sid-1", text }],
		});
		const back = await codec.decode(bytes);
		expect(back.manifest.exportFidelity).toBe("full");
		expect(back.transcripts[0]).toEqual({ engine: "claude", sessionId: "sid-1", text });
	});

	it("篡改一个字节 → 校验失败（半个文件比没有文件更坏）", async () => {
		const bytes = await codec.encode({ record: record(), transcripts: [] });
		bytes[bytes.byteLength - 3] = bytes[bytes.byteLength - 3] ^ 0xff;
		await expect(codec.decode(bytes)).rejects.toBeInstanceOf(BundleError);
	});

	it("版本闸门：读不了就明确拒绝，不做半懂不懂的解析", async () => {
		await expect(codec.decode(headerOnly(BUNDLE_FORMAT_VERSION + 1))).rejects.toMatchObject({
			code: "BUNDLE_VERSION_UNSUPPORTED",
		});
	});

	it("口令：缺口令 / 错口令 / 对口令", async () => {
		const bytes = await codec.encode({ record: record(), transcripts: [], password: "s3cret" });
		await expect(codec.decode(bytes)).rejects.toMatchObject({ code: "BUNDLE_PASSWORD_REQUIRED" });
		await expect(codec.decode(bytes, { password: "wrong" })).rejects.toMatchObject({ code: "BUNDLE_PASSWORD_WRONG" });
		const back = await codec.decode(bytes, { password: "s3cret" });
		expect(back.record.id).toBe("conv-1");
	});
});

describe("归档进出：导出 → 导入", () => {
	it("同引擎可还原（R 级）：转录字节原样落地，记录挂上 driverSessionId", async () => {
		const { host, files } = setup();
		const converted = await host.convert("conv-1", "claude");
		expect(converted.mode).toBe("synthesize");
		const transcriptPath = converted.receipt?.targetPath ?? "";

		const bytes = await host.exportBundle("conv-1");
		// 换一个干净的库，但保留同一个磁盘卷：模拟「搬到另一台机器后导进来」。
		const fresh = createConversationHost({
			ports: { store: createMemoryStore(), files, locator: createFixedLocator(ROOT) },
			engines: [createClaudeAdapter()],
		});
		const imported = await fresh.importBundle(bytes);

		expect(imported.mode).toBe("restore");
		expect(imported.engine).toBe("claude");
		expect(imported.receipt?.targetSessionId).toBe(converted.receipt?.targetSessionId);
		expect(files.text(transcriptPath)).toBeTruthy();

		const restored = await fresh.get(imported.id);
		expect(restored?.provenance.engine).toBe("claude");
		expect(restored?.provenance.driverSessionId).toBe(converted.receipt?.targetSessionId);
		await host.dispose();
		await fresh.dispose();
	});

	it("只带规范日志的归档 → handoff（不假装能还原）", async () => {
		const { host } = setup();
		await host.convert("conv-1", "claude");
		const bytes = await host.exportBundle("conv-1", { includeTranscript: false });
		const fresh = createConversationHost({
			ports: { store: createMemoryStore(), files: createMemoryFiles(), locator: createFixedLocator(ROOT) },
			engines: [createClaudeAdapter()],
		});
		const imported = await fresh.importBundle(bytes);
		expect(imported.mode).toBe("handoff");
		expect(imported.reason).toBe("no-bundled-transcript");
		expect(imported.handoffContext).toContain("交接摘要");
		await host.dispose();
		await fresh.dispose();
	});

	it("目标机器没有该引擎的适配器 → 记录仍然落地，只是只能交接", async () => {
		const { host } = setup();
		await host.convert("conv-1", "claude");
		const bytes = await host.exportBundle("conv-1");

		const bare = createConversationHost({
			ports: { store: createMemoryStore(), files: createMemoryFiles(), locator: createFixedLocator({}) },
			engines: [],
		});
		const imported = await bare.importBundle(bytes);
		expect(imported.mode).toBe("handoff");
		expect(imported.reason).toBe("no-sink");
		expect(await bare.get(imported.id)).not.toBeNull();
		await host.dispose();
		await bare.dispose();
	});

	it("id 撞车不覆盖本地会话：重排 id 并留下原 id", async () => {
		const { host, store } = setup();
		const bytes = await host.exportBundle("conv-1");
		const imported = await host.importBundle(bytes);

		expect(imported.id).not.toBe("conv-1");
		expect(imported.remappedFrom).toBe("conv-1");
		expect((await host.list()).length).toBe(2);
		expect(await store.load("conv-1")).not.toBeNull();
		await host.dispose();
	});

	it("加密归档走同一条链路", async () => {
		const { host, store } = setup();
		const bytes = await host.exportBundle("conv-1", { password: "s3cret" });
		const fresh = createConversationHost({
			ports: { store: createMemoryStore(), files: createMemoryFiles(), locator: createFixedLocator(ROOT) },
			engines: [createClaudeAdapter()],
		});
		await expect(fresh.importBundle(bytes)).rejects.toMatchObject({ code: "BUNDLE_PASSWORD_REQUIRED" });
		const imported = await fresh.importBundle(bytes, { password: "s3cret" });
		expect(imported.engine).toBe("pi");
		expect(store.size()).toBe(1);
		await host.dispose();
		await fresh.dispose();
	});
});
