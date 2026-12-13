/**
 * 委派语义：后台派发（立即返回 + 完成通知）与取消。
 *
 * 为什么直测工具层：委派的关键约束是「工具返回不等于子会话结束」——只有把这两件事分开，
 * 侧栏卡片才能在父轮结束后继续活着。用挂起的 faux 响应把「还在跑」这一刻固定住。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	PluginHost,
	Transcript,
	createLocalBackendPlugin,
	createPiAiTransportPlugin,
	createPromptComposerPlugin,
	createSubagentPlugin,
	createToolRegistryPlugin,
	type ToolRegistry,
} from "../../keel-engine/src/index.js";

type FauxSetup = ReturnType<typeof fauxProvider> extends infer _ ? any : never;

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("keel subagent delegation", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "keel-delegate-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	async function setup(hang: boolean) {
		const faux = fauxProvider({ provider: "faux-del", models: [{ id: "m1", name: "Faux Del" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		if (hang) {
			// 永不 resolve：把「子会话还在跑」这一刻固定住，取消才有确定性。
			faux.setResponses([() => new Promise(() => {})]);
		} else {
			faux.setResponses([fauxAssistantMessage("subagent done")]);
		}

		const parentTranscript = await Transcript.create(join(dir, "parent.jsonl"), { sessionId: "s-parent", cwd: dir });
		const ends: Array<{ ok: boolean; summary: string }> = [];
		const started: string[] = [];
		let host: PluginHost;
		host = new PluginHost([
			createPiAiTransportPlugin({ models }),
			createToolRegistryPlugin(),
			createPromptComposerPlugin("You are keel."),
			createLocalBackendPlugin(dir, { pathGuard: () => true }),
			createSubagentPlugin({
				getHost: () => host,
				getModel: () => ({ provider: "faux-del", id: "m1" }),
				getCwd: () => dir,
				parentTranscript: () => parentTranscript,
				callbacks: {
					onStart: (info) => started.push(info.sessionId),
					onEnd: (info) => ends.push({ ok: info.ok, summary: info.summary }),
				},
			}),
		]);
		await host.start();
		const registry: ToolRegistry = host.get("tools");
		const execute = (name: string, args: Record<string, unknown>) =>
			registry.execute({
				name,
				callId: `c-${name}`,
				args,
				sessionId: "s-parent",
				signal: new AbortController().signal,
			});
		return { host, registry, parentTranscript, ends, started, execute };
	}

	it("returns immediately in background mode and reports completion separately", async () => {
		const { host, parentTranscript, ends, started, execute } = await setup(false);

		const spawn = await execute("spawn_subagent", { task: "check the repo", title: "Helper", background: true });
		expect(spawn.isError).toBeFalsy();
		const info = spawn.details as { subagentSessionId: string; background: boolean };
		expect(info.background).toBe(true);
		expect(started).toEqual([info.subagentSessionId]);

		// 工具已经返回，子会话可能仍在跑；完成时通过回调通知宿主（不等父轮）。
		await waitFor(() => ends.length === 1);
		expect(ends[0]).toEqual({ ok: true, summary: "subagent done" });

		// 父子边两条都落进父日志（end 边在回调之后写，等到齐再看）。
		const edgeTypes = () =>
			parentTranscript
				.getEntries()
				.flatMap((entry) => (entry.type === "custom" ? [entry.customType] : []))
				.filter((type) => type.startsWith("subagent."));
		await waitFor(() => edgeTypes().length === 2);
		expect(edgeTypes()).toEqual(["subagent.spawn", "subagent.end"]);

		await host.dispose();
	});

	it("cancels a running subagent by session id and rejects a second cancel", async () => {
		const { host, ends, execute } = await setup(true);

		const spawn = await execute("spawn_subagent", { task: "long job", background: true });
		const { subagentSessionId } = spawn.details as { subagentSessionId: string };

		const cancel = await execute("cancel_subagent", { sessionId: subagentSessionId });
		expect(cancel.isError).toBeFalsy();
		await waitFor(() => ends.length === 1);
		expect(ends[0]!.ok).toBe(false);

		// 已经不在了：再取消得到明确错误，而不是假装成功。
		const again = await execute("cancel_subagent", { sessionId: subagentSessionId });
		expect(again.isError).toBe(true);
		expect(String((again.content[0] as { text?: string }).text)).toContain("No running subagent");

		await host.dispose();
	});
});
