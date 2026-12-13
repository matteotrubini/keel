/**
 * keel 引擎的**真实模型端到端验收**（手工，不进 CI）。
 *
 * 为什么要有它：仓库里所有自动化都用 faux provider —— 验的是"接线与契约"，不是"真模型能不能干活"。
 * 这条脚本用真 transport 跑三轮最小任务（纯文本 / 工具执行 / 读改写），确认「能不能当默认引擎」
 * 这件事至少被真摸过一次。
 *
 * 用法：
 *   KEEL_MODEL="<provider>/<model>" [KEEL_AGENT_DIR=~/.pi/agent] npm run verify:keel-live
 *
 * 退出码：0 = 全部通过，1 = 有失败项，2 = 缺环境变量（跳过，不算失败）。
 * 成本：三轮极短对话（每轮上限 180s），不会读写仓库里的文件（临时工作区）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { KeelAgentDriver } from "../server/keel-engine/index.js";
import { PiAiTransport } from "../keel-engine/src/index.js";
import type { AgentEventSink } from "../server/universal/driver-base.js";

const modelId = (process.env.KEEL_MODEL ?? "").trim();
const agentDirRaw = (process.env.KEEL_AGENT_DIR ?? "").trim();
if (!modelId) {
	console.log("SKIPPED: set KEEL_MODEL (e.g. KEEL_MODEL=anthropic/claude-sonnet-4) and configure that provider.");
	console.log("  credentials come from <agentDir>/auth.json; set KEEL_AGENT_DIR if it is not ~/.pi/agent.");
	process.exit(2);
}
const expand = (p: string) => (p.startsWith("~") ? join(homedir(), p.slice(1)) : p);
// 默认用宿主的 agent 目录：引擎不传 agentDir 时不会去读任何 auth.json（会得到 0 个模型）。
const agentDir = agentDirRaw ? expand(agentDirRaw) : join(homedir(), ".pi", "agent");
if (agentDir && !existsSync(agentDir)) {
	console.error(`KEEL_AGENT_DIR does not exist: ${agentDir}`);
	process.exit(1);
}

const TURN_TIMEOUT_MS = 180_000;
const workspace = mkdtempSync(join(tmpdir(), "keel-live-"));
const results: { name: string; ok: boolean; detail: string }[] = [];
const record = (name: string, ok: boolean, detail = "") => results.push({ name, ok, detail });

const transport = new PiAiTransport({ agentDir });
const driver = new KeelAgentDriver(workspace, { transport });

/** 跑一轮：收集文本、工具结果、用量；超时即 abort（避免手工验证卡住）。 */
async function turn(prompt: string, options: { allowTools?: boolean } = {}) {
	let text = "";
	let usage = false;
	const toolEnds: Record<string, { output?: string; error?: string }> = {};
	const timer = setTimeout(() => driver.abort(), TURN_TIMEOUT_MS);
	const sink: AgentEventSink = {
		supportsApproval: true,
		// 真实模型会调工具：脚本自动批准，验的是"能不能跑通"，不是审批 UI。
		onApprovalRequest: (requestId) => void driver.respondApproval(requestId, "approve"),
		onTextDelta: (delta) => {
			text += delta;
		},
		onThinkingDelta: () => {},
		onToolStart: () => {},
		onToolEnd: (callId, res) => {
			toolEnds[callId] = res;
		},
		onUsageUpdate: () => {
			usage = true;
		},
		onTurnComplete: (payload) => {
			if (payload?.usage) usage = true;
		},
		onError: (error) => {
			if (!options.allowTools) throw error instanceof Error ? error : new Error(String(error));
		},
	};
	try {
		await driver.sendPrompt(prompt, undefined, sink);
	} finally {
		clearTimeout(timer);
	}
	return { text: text.trim(), usage, toolEnds };
}

try {
	const models = await driver.listModels();
	record(
		"models discovered",
		models.length > 0,
		models.length > 0
			? `${models.length} models`
			: `0 models — configure a provider key in ${agentDir ?? "<default agentDir>"}/auth.json`,
	);
	const known = models.some((m) => m.id === modelId);
	record(
		"model resolves",
		known,
		known
			? modelId
			: `${modelId} not in list (e.g. ${models
					.slice(0, 3)
					.map((m) => m.id)
					.join(", ")})`,
	);
	if (known) {
		await driver.setModel(modelId);

		const plain = await turn("Reply with exactly one word and nothing else: pong");
		record("plain turn answers", /\bpong\b/i.test(plain.text), plain.text.slice(0, 60) || "(empty)");
		record("usage reported", plain.usage, plain.usage ? "usage event seen" : "no usage event");

		const tool = await turn("Use the bash tool to run `echo keel-live-ok`, then quote its exact stdout.");
		const toolText = Object.values(tool.toolEnds)
			.map((r) => r.output ?? r.error ?? "")
			.join("\n");
		record(
			"tool executes",
			toolText.includes("keel-live-ok"),
			toolText.split("\n")[0]?.slice(0, 60) ?? "(no tool call)",
		);

		const file = await turn(
			"Use the write tool to create `verify.txt` with content `ok`, then read it back with the read tool and say done.",
		);
		const written = existsSync(join(workspace, "verify.txt"))
			? readFileSync(join(workspace, "verify.txt"), "utf8").trim()
			: "";
		record("file roundtrip", written === "ok", written ? `content=${JSON.stringify(written)}` : "verify.txt missing");
		void file;
	}
} catch (error) {
	record("run", false, error instanceof Error ? error.message : String(error));
} finally {
	try {
		await driver.dispose();
	} catch {}
	rmSync(workspace, { recursive: true, force: true });
}

for (const row of results) console.log(`${row.ok ? "✓" : "✗"} ${row.name}${row.detail ? ` — ${row.detail}` : ""}`);
const failed = results.filter((row) => !row.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
	console.error("\nLive model verification FAILED");
	process.exit(1);
}
console.log("Live model verification passed");
process.exit(0);
