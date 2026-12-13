import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentSession,
	PluginHost,
	Transcript,
	TranscriptHeldError,
	TranscriptLeaseRegistry,
	UnsupportedTranscriptVersionError,
} from "../../keel-engine/src/index.js";
import { testKeelProfile } from "../helpers/keel-test-profile.js";

describe("keel-engine P3: tree JSONL transcript, leases, fork, and overflow compaction", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "keel-engine-p3-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function createFauxSetup() {
		const faux = fauxProvider({ provider: "faux-p3", models: [{ id: "m1", name: "Faux P3" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, models, modelRef: { provider: "faux-p3", id: "m1" } };
	}

	it("persists messages to JSONL, enforces single-writer lease, and restores history on reopen", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);

		const leases = new TranscriptLeaseRegistry();
		const file = join(tmpDir, "session.jsonl");
		const transcript = await Transcript.create(file, { cwd: tmpDir, leases, owner: "client-A" });

		// Second writer claiming the same file must fail-closed with TranscriptHeldError.
		await expect(Transcript.open(file, { leases, owner: "client-B" })).rejects.toBeInstanceOf(TranscriptHeldError);

		const host = new PluginHost(testKeelProfile({ cwd: tmpDir, transport: { models } }));
		await host.start();

		const session = new AgentSession({ host, model: modelRef, transcript });
		await session.submit("hello 1");
		await session.submit("hello 2");
		await session.dispose();

		// Dispose releases lease so another client can reopen and restore full history.
		expect(leases.ownerOf(file)).toBeUndefined();
		const reopened = await Transcript.open(file, { leases, owner: "client-B" });
		const restored = reopened.getActiveMessages();
		expect(restored).toHaveLength(4);
		expect(restored[0]!.role).toBe("user");
		expect(restored[0]!.content).toBe("hello 1");
		expect(restored[3]!.role).toBe("assistant");
		expect(restored[3]!.content[0]).toEqual({ type: "text", text: "second reply" });

		reopened.release();
		await host.dispose();
	});

	it("rejects unsupported future schemaVersion (fail-closed) without touching file bytes", async () => {
		const file = join(tmpDir, "future.jsonl");
		const original = `${JSON.stringify({ type: "header", schemaVersion: 99, sessionId: "s-future", createdAt: 1 })}\n`;
		writeFileSync(file, original, "utf8");

		await expect(Transcript.open(file)).rejects.toBeInstanceOf(UnsupportedTranscriptVersionError);
		expect(readFileSync(file, "utf8")).toBe(original);
	});

	it("forks a branch into a new file without modifying a single byte of the source transcript", async () => {
		const sourceFile = join(tmpDir, "source.jsonl");
		const branchFile = join(tmpDir, "branch.jsonl");

		const src = await Transcript.create(sourceFile, { cwd: tmpDir });
		const e1 = await src.appendMessage({ role: "user", content: "step 1", timestamp: 1 });
		const e2 = await src.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "reply 1" }],
			stopReason: "stop",
			timestamp: 2,
		});
		await src.appendMessage({ role: "user", content: "step 2 (later)", timestamp: 3 });

		const sourceBytesBefore = readFileSync(sourceFile, "utf8");
		const forked = await src.fork(e2.id, branchFile);

		expect(readFileSync(sourceFile, "utf8")).toBe(sourceBytesBefore);
		expect(forked.sessionId).not.toBe(src.sessionId);
		expect(forked.getActiveMessages()).toHaveLength(2);
		expect(forked.getEntries()[0]!.id).toBe(e1.id);
		expect(forked.currentLeafId).toBe(e2.id);

		// Reopening branch file verifies durability on disk.
		forked.release();
		const reopened = await Transcript.open(branchFile);
		expect(reopened.getActiveMessages()).toHaveLength(2);
		reopened.release();
		src.release();
	});

	it("supports ephemeral in-memory transcripts and promotes them cleanly via persistTo()", async () => {
		const mem = Transcript.inMemory({ cwd: tmpDir });
		await mem.appendMessage({ role: "user", content: "ephemeral thought", timestamp: 10 });
		expect(mem.path).toBeNull();

		const persistedFile = join(tmpDir, "promoted.jsonl");
		await mem.persistTo(persistedFile);
		expect(mem.path).toBe(persistedFile);

		const reopened = await Transcript.open(persistedFile);
		expect(reopened.getActiveMessages()).toHaveLength(1);
		expect(reopened.getActiveMessages()[0]!.content).toBe("ephemeral thought");
		reopened.release();
		mem.release();
	});

	it("automatically compacts on context overflow, persists compaction node, retries once, and restores summary", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			// Turn 1: normal reply
			fauxAssistantMessage("Initial analysis complete."),
			// Turn 2 attempt 1: triggers provider context overflow
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
			}),
			// Compactor call: returns concise summary
			fauxAssistantMessage("Summary: completed initial analysis."),
			// Turn 2 retry after compaction: succeeds
			fauxAssistantMessage("Continued after compaction!"),
		]);

		const file = join(tmpDir, "compact.jsonl");
		const transcript = await Transcript.create(file, { cwd: tmpDir });
		const host = new PluginHost(
			testKeelProfile({
				cwd: tmpDir,
				transport: { models },
				compactor: { keepRecent: 1 },
			}),
		);
		await host.start();

		const session = new AgentSession({ host, model: modelRef, transcript });
		await session.submit("Analyze the repo");
		const res2 = await session.submit("Now continue");

		expect(res2.overflow).toBe(false);
		expect(res2.finalMessage?.stopReason).toBe("stop");
		expect(res2.finalMessage?.content[0]).toEqual({ type: "text", text: "Continued after compaction!" });

		await session.dispose();

		// Reopening transcript must reconstruct context starting from the persisted compaction summary.
		const reopened = await Transcript.open(file);
		const restored = reopened.getActiveMessages();
		expect(restored[0]!.role).toBe("user");
		expect(String(restored[0]!.content)).toContain("Summary: completed initial analysis.");
		expect(restored[restored.length - 1]!.content[0]).toEqual({
			type: "text",
			text: "Continued after compaction!",
		});

		reopened.release();
		await host.dispose();
	});
});
