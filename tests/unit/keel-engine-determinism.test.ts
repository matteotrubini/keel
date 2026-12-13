/**
 * 重放可复现守卫（不变量 6 的另一半）：时间与 id 可注入，同脚本两次运行得到**逐字节相同**的日志。
 *
 * 为什么要有：只要 runtime 里还散着裸 `Date.now()` / `randomUUID()`，「恢复 / 分叉 / 压缩可重放」
 * 就永远只能靠「看起来一样」判断——日志里的 id 与时间每跑一次都不同，任何 diff 都会被噪声淹没。
 * 这里把引擎自己产生的字段全部接到注入的 clock/ids 上，用两次真实运行做字节比对。
 *
 * 边界：模型回包的时间戳归传输层（L0）；测试里把它也接到同一个 clock（生产由 SDK 打），
 * 这样比较的是整份日志而不是「只比较我们关心的字段」。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentSession,
	PiAiTransport,
	PluginHost,
	Transcript,
	sequentialIds,
	tickingClock,
	type Clock,
	type StreamChunk,
} from "../../keel-engine/src/index.js";
import { testKeelProfile } from "../helpers/keel-test-profile.js";

/** 把传输层 done chunk 的时间戳也接到同一个 clock（生产里这个时间戳由 SDK 打）。 */
function restamp(transport: PiAiTransport, clock: Clock): void {
	const orig = transport.stream.bind(transport);
	transport.stream = (req) => {
		const upstream = orig(req);
		return (async function* (): AsyncGenerator<StreamChunk> {
			for await (const chunk of upstream) {
				yield chunk.type === "done" ? { ...chunk, message: { ...chunk.message, timestamp: clock.now() } } : chunk;
			}
		})();
	};
}

describe("重放可复现：注入 clock / ids 后两次运行逐字节相同", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-determinism-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	async function runOnce(file: string): Promise<string> {
		const clock = tickingClock();
		const ids = sequentialIds("e");
		const faux = fauxProvider({ provider: "faux-det", models: [{ id: "m1", name: "Faux Det" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const transport = new PiAiTransport({ models });
		restamp(transport, clock);
		faux.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer two")]);

		// 用接上 clock 的 transport：禁用 profile 自带的那一行，再预注入（同 keel-driver 的接线方式）。
		const host = new PluginHost(testKeelProfile({ cwd: workspace }), [
			{ source: "test", disable: ["transport-pi-ai"] },
		]);
		host.preProvide("transport", transport);
		await host.start();

		const transcript = await Transcript.create(file, { sessionId: "det", cwd: workspace, clock, ids });
		const session = new AgentSession({ host, model: { provider: "faux-det", id: "m1" }, transcript, clock, ids });
		await session.submit("hello");
		await session.submit("again");
		await session.dispose();
		await host.dispose();

		return readFileSync(file, "utf8");
	}

	it("同一脚本 + 同一注入 → 日志逐字节相同（id、时间戳、header 全部一致）", async () => {
		const file = join(workspace, "transcripts", "det.jsonl");
		const first = await runOnce(file);
		const second = await runOnce(file);
		expect(second).toBe(first);
		// 注入真的生效了：id 走的是顺序工厂，不是随机 uuid。
		expect(first).toContain('"id":"e-1"');
		expect(first).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
	});

	it("不注入时仍然是系统时钟 / 随机 id（默认行为不变）", async () => {
		const transcript = Transcript.inMemory({ sessionId: "plain" });
		await transcript.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		const [entry] = transcript.getEntries();
		expect(entry.id).toMatch(/^[0-9a-f]{8}-/);
	});
});
