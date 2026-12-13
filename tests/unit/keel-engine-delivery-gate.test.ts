/**
 * 投递门守卫（不变量 4）：`(相位, 投递类型) → run / steer / queue / reject` 是唯一判据。
 *
 * 为什么要有这条守卫：入站路径一多，每条都自己判一次「现在能不能投」，就会有几条不认识新的门
 * （压缩、退役），于是 steer 塞进一轮永远不存在的队列里、完成通知谎报「已通知」。
 * 这里把 15 个格子钉成表，并从真实会话跑一遍四个结论（run / steer / queue / reject）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentSession,
	DELIVERY_KINDS,
	DELIVERY_PHASES,
	PiAiTransport,
	PluginHost,
	SessionRetiredError,
	deliveryMode,
	type CoreMessage,
	type DeliveryVerdict,
	type SessionPhase,
	type SubmitMode,
} from "../../keel-engine/src/index.js";
import { testKeelProfile } from "../helpers/keel-test-profile.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

const here = dirname(fileURLToPath(import.meta.url));
const SESSION_SOURCE = resolve(here, "../../keel-engine/src/runtime/session.ts");

/** 判据表（可执行规格）：相位 × 投递类型。 */
const EXPECTED: Record<SessionPhase, Record<SubmitMode, DeliveryVerdict>> = {
	idle: { prompt: "run", steer: "run", follow_up: "run" },
	running: { prompt: "queue", steer: "steer", follow_up: "queue" },
	compacting: { prompt: "queue", steer: "queue", follow_up: "queue" },
	retiring: { prompt: "reject", steer: "reject", follow_up: "reject" },
	retired: { prompt: "reject", steer: "reject", follow_up: "reject" },
};

function flush(): Promise<void> {
	return new Promise((r) => setTimeout(r, 0));
}

/** 等一个外部条件成立（有界），避免用「睡一会儿」这种赌时序的写法。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor: timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("投递门：判据表", () => {
	it("15 个格子与表一致（性质测试：相位 × 投递类型全组合）", () => {
		for (const phase of DELIVERY_PHASES) {
			for (const kind of DELIVERY_KINDS) {
				expect(deliveryMode(phase, kind), `${phase} × ${kind}`).toBe(EXPECTED[phase][kind]);
			}
		}
	});

	it("只有退役相位拒收，且对每种投递都一样（没有旁路开关）", () => {
		for (const phase of DELIVERY_PHASES) {
			const verdicts = DELIVERY_KINDS.map((kind) => deliveryMode(phase, kind));
			const rejected = verdicts.every((v) => v === "reject");
			expect(rejected, phase).toBe(phase === "retiring" || phase === "retired");
		}
	});

	it("steer 只在真有一轮在跑时才成立（其余落 run / queue，不是静默丢弃）", () => {
		expect(deliveryMode("running", "steer")).toBe("steer");
		expect(deliveryMode("idle", "steer")).toBe("run");
		expect(deliveryMode("compacting", "steer")).toBe("queue");
	});
});

describe("投递门：真实会话的四种结论", () => {
	let workspace: string;
	const modelRef = { provider: "faux-gate", id: "m1" };

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-gate-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	/**
	 * 真实 Profile（tools / promptComposer / transport 齐全），只把「第一次模型请求」闸住，
	 * 用来把会话稳定钉在 running 相位；后续请求放行。
	 */
	async function createHost() {
		const faux = fauxProvider({ provider: "faux-gate", models: [{ id: "m1", name: "Faux Gate" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const transport = host.get("transport") as PiAiTransport;
		const seen: Array<readonly CoreMessage[]> = [];
		let open: () => void = () => {};
		const gate = new Promise<void>((r) => {
			open = r;
		});
		const orig = transport.stream.bind(transport);
		transport.stream = ((req) => {
			seen.push(req.messages);
			const wait = seen.length === 1 ? gate : Promise.resolve();
			return (async function* () {
				await wait;
				yield* orig(req);
			})();
		}) as typeof transport.stream;

		return { faux, host, seen, release: () => open() };
	}

	it("reject：退役后三种投递一律 SessionRetiredError（绝不静默丢弃）", async () => {
		const { host } = await createHost();
		const session = new AgentSession({ host, model: modelRef });
		await session.dispose();
		expect(session.currentPhase).toBe("retired");
		for (const mode of DELIVERY_KINDS) {
			await expect(session.submit("late", mode)).rejects.toBeInstanceOf(SessionRetiredError);
		}
		await host.dispose();
	});

	it("steer：插话立刻回执，并且真的被这一轮回答（不是孤儿消息）", async () => {
		const { faux, host, seen, release } = await createHost();
		faux.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer to steer")]);
		const session = new AgentSession({ host, model: modelRef, maxSteps: 4 });

		const first = session.submit("hello");
		expect(session.currentPhase).toBe("running");
		const steered = await session.submit("please add tests", "steer");
		expect(steered.steps).toBe(0);
		expect(steered.addedMessages).toHaveLength(1);

		release();
		await first;

		// 模型确实在后续请求里看到了插话，并且这一轮真的给出了回答。
		const sawSteer = seen
			.slice(1)
			.some((msgs) => msgs.some((m) => JSON.stringify(m.content).includes("please add tests")));
		expect(sawSteer).toBe(true);
		const assistants = session.getMessages().filter((m) => m.role === "assistant");
		expect(assistants).toHaveLength(2);

		await host.dispose();
	});

	it("queue（running）：普通提示词排队，本轮收尾后自动起下一轮", async () => {
		const { faux, host, release } = await createHost();
		faux.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer two")]);
		const session = new AgentSession({ host, model: modelRef, maxSteps: 4 });

		const first = session.submit("hello");
		let queuedDone = false;
		const queued = session.submit("next topic", "prompt").then((r) => {
			queuedDone = true;
			return r;
		});
		await flush();
		expect(queuedDone).toBe(false);

		release();
		await first;
		const result = await queued;
		expect(queuedDone).toBe(true);
		expect(result.finalMessage?.role).toBe("assistant");
		expect(JSON.stringify(session.getMessages())).toContain("next topic");

		await host.dispose();
	});

	it("queue（compacting）：压缩期间不投递，压缩结束后单一排空点放行", async () => {
		const { faux, host, release } = await createHost();
		faux.setResponses([fauxAssistantMessage("after compaction")]);
		const session = new AgentSession({ host, model: modelRef, maxSteps: 4 });

		let releaseCompact: () => void = () => {};
		const gate = new Promise<void>((r) => {
			releaseCompact = r;
		});
		const compacting = session.compact(async (messages) => {
			await gate;
			return messages;
		});
		expect(session.currentPhase).toBe("compacting");

		let done = false;
		const queued = session.submit("during compaction", "steer").then((r) => {
			done = true;
			return r;
		});
		await flush();
		expect(done).toBe(false);

		releaseCompact();
		await compacting;
		// 压缩结束后排空点起的那一轮也要放行（门闸只适用于本用例的第一个模型请求）。
		release();
		await queued;
		expect(done).toBe(true);
		expect(JSON.stringify(session.getMessages())).toContain("during compaction");

		await host.dispose();
	});

	it("submit 只有一条判据：会话里不再手写相位比较", () => {
		const source = readFileSync(SESSION_SOURCE, "utf8");
		const submitBody = source.slice(source.indexOf("submit(input:"), source.indexOf("async compact("));
		expect(submitBody).toContain("deliveryMode(this.phase, mode)");
		expect(submitBody).not.toContain('this.phase === "running" && mode === "steer"');
		expect(submitBody).not.toContain('this.phase !== "idle"');
	});
});

describe("投递门：宿主轮中注入走同一条门", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-gate-driver-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	it("KeelAgentDriver.steer：跑着的一轮 → injected（模型真的看到）；空闲 → idle 不偷开新轮", async () => {
		const faux = fauxProvider({ provider: "faux-steer", models: [{ id: "m1", name: "Faux Steer" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const transport = new PiAiTransport({ models });

		const seen: Array<readonly CoreMessage[]> = [];
		let open: () => void = () => {};
		const gate = new Promise<void>((r) => {
			open = r;
		});
		const orig = transport.stream.bind(transport);
		transport.stream = ((req) => {
			seen.push(req.messages);
			const wait = seen.length === 1 ? gate : Promise.resolve();
			return (async function* () {
				await wait;
				yield* orig(req);
			})();
		}) as typeof transport.stream;

		faux.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer to steer")]);
		const driver = new KeelAgentDriver(workspace, { transport });
		await driver.setModel("faux-steer/m1");
		const sink: AgentEventSink = {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: (err) => {
				throw new Error(String(err));
			},
		};

		const turn = driver.sendPrompt("hello", undefined, sink);
		// 引擎真正开始跑一轮的信号：第一次模型请求已经发出（此刻正卡在门闸上）。
		await waitFor(() => seen.length === 1);
		expect(await driver.steer("steer me please")).toBe("injected");
		open();
		await turn;

		const sawSteer = seen
			.slice(1)
			.some((msgs) => msgs.some((m) => JSON.stringify(m.content).includes("steer me please")));
		expect(sawSteer).toBe(true);

		// 已经空闲：注入没有可插的对象，必须报 idle，让宿主回落正常投递（绝不能偷开一轮）。
		expect(await driver.steer("too late")).toBe("idle");

		await driver.dispose();
	});
});
