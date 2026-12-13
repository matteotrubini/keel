/**
 * 子代理「一等 session」的引擎侧守卫（设计稿步骤 5）：独立转录 + 独立计量 + 父子边写进父日志。
 *
 * 为什么直测这一层：宿主侧栏的卡片、重启后的回读、成本结算全都依赖这三件事。
 * 只要其中一件退化成「同一条日志里的两段对话」或「计量混在父会话里」，UI 与账目就都对不上。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	AgentSession,
	PluginHost,
	Transcript,
	createLocalBackendPlugin,
	createPromptComposerPlugin,
	createSubagentPlugin,
	createToolRegistryPlugin,
	projectMessages,
} from "../../keel-engine/src/index.js";
import { createPiAiTransportPlugin } from "../../keel-engine/src/index.js";

function fauxTransport() {
	const faux = fauxProvider({ provider: "faux-sub", models: [{ id: "m1", name: "Faux Sub" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	// 第一轮回子代理的答复，第二轮回父会话的答复。
	faux.setResponses([
		// 父第 1 步：派出子代理；子代理跑一轮；父收到汇报后收尾。
		fauxAssistantMessage([fauxToolCall("spawn_subagent", { title: "Helper", task: "check status" }, { id: "sub1" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("subagent done"),
		fauxAssistantMessage("parent done"),
	]);
	return { plugin: createPiAiTransportPlugin({ models }), faux };
}

describe("keel subagent as a first-class session", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "keel-subagent-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("gives the child its own transcript, meter, and writes spawn/end edges into the parent log", async () => {
		const { plugin } = fauxTransport();
		const parentTranscript = await Transcript.create(join(dir, "parent.jsonl"), {
			sessionId: "s-parent",
			cwd: dir,
		});
		const childFile = join(dir, "sub-1.jsonl");
		const ends: Array<{ ok: boolean; steps?: number; usage?: { inputTokens: number } }> = [];

		const host = new PluginHost([
			plugin,
			createToolRegistryPlugin(),
			createPromptComposerPlugin("You are keel."),
			createLocalBackendPlugin(dir, { pathGuard: () => true }),
			createSubagentPlugin({
				getHost: () => host,
				getModel: () => ({ provider: "faux-sub", id: "m1" }),
				getCwd: () => dir,
				transcriptFor: ({ sessionId }) => Transcript.create(childFile, { sessionId, cwd: dir }),
				parentTranscript: () => parentTranscript,
				callbacks: {
					onEnd: (info) =>
						ends.push({
							ok: info.ok,
							...(info.steps !== undefined ? { steps: info.steps } : {}),
							...(info.usage ? { usage: info.usage } : {}),
						}),
				},
			}),
		]);
		await host.start();
		const session = new AgentSession({
			id: "s-parent",
			cwd: dir,
			host,
			model: { provider: "faux-sub", id: "m1" },
			transcript: parentTranscript,
		});

		const result = await session.submit("delegate the check");
		expect(result.aborted).toBe(false);

		// 1. 子代理自己的转录落盘，且有真实消息（不是父日志里的一段）。
		const child = await Transcript.open(childFile, {});
		expect(child.sessionId).not.toBe("s-parent");
		expect(child.getActiveMessages().length).toBeGreaterThan(0);
		expect(JSON.stringify(child.getActiveMessages())).toContain("subagent done");

		// 2. 父子边写在父日志里（custom 条目），消息投影不受影响。
		const edges = parentTranscript
			.getEntries()
			.flatMap((entry) => (entry.type === "custom" ? [entry] : []))
			.filter((entry) => entry.customType === "subagent.spawn" || entry.customType === "subagent.end");
		expect(edges.map((edge) => edge.customType)).toEqual(["subagent.spawn", "subagent.end"]);
		expect((edges[0]!.data as { childSessionId: string }).childSessionId).toBe(child.sessionId);
		expect((edges[1]!.data as { ok: boolean }).ok).toBe(true);
		expect(projectMessages(parentTranscript.getEntries())).not.toContain("subagent.spawn");

		// 3. 子代理的计量独立于父会话，并在 onEnd 里报出来。
		expect(ends).toHaveLength(1);
		expect(ends[0]!.ok).toBe(true);
		expect(ends[0]!.steps).toBeGreaterThan(0);
		expect(ends[0]!.usage?.inputTokens).toBeGreaterThan(0);

		// 4. 落盘内容确实是一份可重放的日志。
		expect(readFileSync(childFile, "utf8").trim().split("\n").length).toBeGreaterThan(2);

		await session.dispose();
		await host.dispose();
	});
});
