import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { PiAiTransport } from "../../keel-engine/src/index.js";
import { KeelAgentDriver, type KeelExternalTool } from "../../server/keel-engine/index.js";

describe("keel-engine Wave 2: QuickJS codemode + host MCP bridge + subagents + settings gating", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-engine-w2-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function createFauxTransport() {
		const faux = fauxProvider({ provider: "faux-w2", models: [{ id: "m1", name: "Faux W2" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, transport: new PiAiTransport({ models }) };
	}

	it("executes codemode-exposed host MCP tools inside QuickJS WASM sandbox without inlining them", async () => {
		const { faux, transport } = createFauxTransport();
		const seenInlineTools: string[][] = [];
		const origStream = transport.stream.bind(transport);
		transport.stream = (req) => {
			seenInlineTools.push(req.tools.map((t) => t.name));
			return origStream(req);
		};

		const hostMcpTool: KeelExternalTool = {
			name: "mcp__calc__add",
			description: "Add two numbers",
			namespace: { name: "mcp__calc" },
			exposure: "codemode",
			parameters: {
				type: "object",
				properties: { a: { type: "number" }, b: { type: "number" } },
				required: ["a", "b"],
			},
			async execute(_callId, params) {
				const sum = Number(params.a) + Number(params.b);
				return { content: [{ type: "text", text: String(sum) }] };
			},
		};

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"codemode",
						{
							code: `
								const r1 = await tools.mcp__calc__add({ a: 19, b: 23 });
								return "sum=" + r1;
							`,
						},
						{ id: "cm1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("The sum is 42."),
		]);

		const driver = new KeelAgentDriver(workspace, {
			dataDir: workspace,
			transport,
			getExternalTools: () => [hostMcpTool],
		});
		await driver.setModel("faux-w2/m1");

		let codemodeOut = "";
		await driver.sendPrompt("add 19 and 23 via codemode", undefined, {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: (callId, res) => {
				if (callId === "cm1") codemodeOut = res.output ?? res.error ?? "";
			},
			onTurnComplete: () => {},
			onError: (e) => {
				throw new Error(String(e));
			},
		});

		// codemode-exposed MCP tool is NOT inlined into model tool declarations, but works inside QuickJS!
		expect(seenInlineTools[0]).toContain("codemode");
		expect(seenInlineTools[0]).not.toContain("mcp__calc__add");
		expect(codemodeOut).toContain("sum=42");

		await driver.dispose();
	});

	it("spawns isolated subagent, streams progress to onSubagentSpawned, and respects disabledAgentTools", async () => {
		const { faux, transport } = createFauxTransport();
		const seenToolsPerCall: string[][] = [];
		const origStream = transport.stream.bind(transport);
		transport.stream = (req) => {
			seenToolsPerCall.push(req.tools.map((t) => t.name));
			return origStream(req);
		};

		faux.setResponses([
			// Parent step 1: spawn a read-only subagent
			fauxAssistantMessage(
				[fauxToolCall("spawn_subagent", { title: "Researcher", task: "Check status", readOnly: true }, { id: "sub1" })],
				{ stopReason: "toolUse" },
			),
			// Subagent step 1: returns summary
			fauxAssistantMessage("Subagent report: all systems nominal."),
			// Parent step 2: final answer
			fauxAssistantMessage("Parent received subagent report."),
		]);

		const driver = new KeelAgentDriver(workspace, {
			dataDir: workspace,
			transport,
			getDisabledTools: () => ["bash"],
		});
		await driver.setModel("faux-w2/m1");

		const subagentStates: string[] = [];
		const subagentDeltas: string[] = [];
		let subResult = "";

		await driver.sendPrompt("delegate research", undefined, {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: (callId, res) => {
				if (callId === "sub1") subResult = res.output ?? res.error ?? "";
			},
			onTurnComplete: () => {},
			onError: (e) => {
				throw new Error(String(e));
			},
			onSubagentSpawned: (info) => {
				subagentStates.push(info.state?.state ?? "unknown");
				return {
					onState: (s) => subagentStates.push(s.state?.state ?? "unknown"),
					onTextDelta: (d) => subagentDeltas.push(d),
					onThinkingDelta: () => {},
					onToolStart: () => {},
					onToolEnd: () => {},
				};
			},
		});

		// Parent respected disabledAgentTools: ["bash"]
		expect(seenToolsPerCall[0]).not.toContain("bash");
		// Subagent was readOnly and did not have spawn_subagent or write
		expect(seenToolsPerCall[1]).not.toContain("spawn_subagent");
		expect(seenToolsPerCall[1]).not.toContain("write");
		expect(seenToolsPerCall[1]).toContain("read");

		expect(subResult).toContain("Subagent report: all systems nominal.");
		expect(subagentStates).toEqual(["running", "completed"]);
		expect(subagentDeltas.join("")).toContain("Subagent report: all systems nominal.");

		await driver.dispose();
	});

	it("enforces native settings (promptMode, codemodeMode=only, toolLazyLoading, proactive softCapTokens) and zero overlap with old pi engine", async () => {
		// Guard: neither keel-engine/ nor server/keel-engine/ imports server/core/runtime/ or pi-coding-agent.
		const checkDir = (dir: string) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const full = join(dir, entry.name);
				if (entry.isDirectory()) checkDir(full);
				else if (entry.isFile() && entry.name.endsWith(".ts")) {
					const text = readFileSync(full, "utf8");
					expect(text).not.toMatch(/from\s+["'][^"']*server\/core\/runtime\//);
					expect(text).not.toMatch(/from\s+["']@earendil-works\/pi-(?:coding-agent|agent-core)/);
				}
			}
		};
		checkDir(resolve("keel-engine/src"));
		checkDir(resolve("server/keel-engine"));

		const { faux, transport } = createFauxTransport();
		const captured: Array<{ system: string; tools: string[] }> = [];
		const origStream = transport.stream.bind(transport);
		transport.stream = (req) => {
			captured.push({ system: req.systemPrompt, tools: req.tools.map((t) => t.name) });
			return origStream(req);
		};

		faux.setResponses([
			// Turn 1 triggers proactive softCapTokens compaction first, then answers!
			fauxAssistantMessage("Proactive summary."),
			fauxAssistantMessage("Answer after soft-cap compaction."),
		]);

		const driver = new KeelAgentDriver(workspace, {
			dataDir: workspace,
			transport,
			getSettings: () => ({
				promptMode: "replace",
				customSystemPrompt: "CUSTOM_KEEL_SOUL_ONLY",
				codemodeMode: "only",
				softCapTokens: 1,
				autoCompactionInstructions: "Keep bullet points",
			}),
		});
		await driver.setModel("faux-w2/m1");

		await driver.sendPrompt("hello with soft cap", undefined, {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: (e) => {
				throw new Error(String(e));
			},
		});

		// Call 0 was proactive compactor call, Call 1 was the actual turn.
		expect(captured.length).toBe(2);
		expect(captured[1]!.system).toContain("CUSTOM_KEEL_SOUL_ONLY");
		expect(captured[1]!.system).not.toContain("You are Keel, a focused coding assistant.");
		expect(captured[1]!.tools).toContain("codemode");
		expect(captured[1]!.tools).not.toContain("bash");
		expect(captured[1]!.tools).not.toContain("write");

		// System prompt editor preview must populate non-empty defaults, effective prompt, and tools schema.
		const preview = driver.getPromptPreview();
		expect(preview.promptSourceDefaults.soul).toContain("# Core Engineering Principles");
		expect(preview.promptSourceDefaults.cwd).toContain(workspace.replace(/\\/g, "/"));
		expect(preview.effectiveSystemPrompt).toBe("CUSTOM_KEEL_SOUL_ONLY");
		expect(preview.toolsSchema).toContain("## codemode");

		// When toolLazyLoading is enabled, {{tools}} lists ONLY on-demand tools (not always-on tools).
		driver.applySettingsSnapshot({
			toolLazyLoading: true,
			toolOnDemandTools: ["edit", "bash"],
		});
		const lazyPreview = driver.getPromptPreview();
		expect(lazyPreview.promptSourceDefaults.tools).toContain("On-demand tools");
		expect(lazyPreview.promptSourceDefaults.tools).toContain("- edit:");
		expect(lazyPreview.promptSourceDefaults.tools).toContain("- bash:");
		expect(lazyPreview.promptSourceDefaults.tools).not.toContain("- read:");

		await driver.dispose();
	});

	it("discovers global agentDir (AGENTS.md / APPEND_SYSTEM.md) and project AGENTS.md into context and append slots", async () => {
		const fakeAgentDir = join(workspace, "agent-dir");
		const fakeProjectDir = join(workspace, "proj");
		mkdirSync(fakeAgentDir, { recursive: true });
		mkdirSync(fakeProjectDir, { recursive: true });
		writeFileSync(join(fakeAgentDir, "AGENTS.md"), "GLOBAL_RULE_MARKER", "utf8");
		writeFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "GLOBAL_APPEND_MARKER", "utf8");
		writeFileSync(join(fakeProjectDir, "AGENTS.md"), "PROJECT_RULE_MARKER", "utf8");

		const { transport } = createFauxTransport();
		const driver = new KeelAgentDriver(fakeProjectDir, {
			dataDir: workspace,
			agentDir: fakeAgentDir,
			transport,
		});

		const preview = driver.getPromptPreview();
		expect(preview.promptSourceDefaults.context).toContain("GLOBAL_RULE_MARKER");
		expect(preview.promptSourceDefaults.context).toContain("PROJECT_RULE_MARKER");
		expect(preview.promptSourceDefaults.append).toContain("GLOBAL_APPEND_MARKER");
		expect(preview.effectiveSystemPrompt).toContain("GLOBAL_RULE_MARKER");
		expect(preview.effectiveSystemPrompt).toContain("PROJECT_RULE_MARKER");
		expect(preview.effectiveSystemPrompt).toContain("GLOBAL_APPEND_MARKER");

		// Skills discovery + disabledSkills filtering
		const skillDir = join(fakeAgentDir, "skills", "demo-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: demo-skill\ndescription: Demo skill description\n---\nBody",
			"utf8",
		);
		const skills = await driver.getSkills();
		expect(skills.map((s) => s.name)).toContain("demo-skill");
		expect(driver.getPromptPreview().promptSourceDefaults.skills).toContain("demo-skill");

		driver.applySettingsSnapshot({ disabledSkills: ["demo-skill"] });
		expect(driver.getPromptPreview().promptSourceDefaults.skills).not.toContain("demo-skill");

		// setCwd switches project context cleanly
		const proj2 = join(workspace, "proj2");
		mkdirSync(proj2, { recursive: true });
		writeFileSync(join(proj2, "AGENTS.md"), "PROJECT_TWO_RULES", "utf8");
		driver.setCwd(proj2);
		const preview2 = driver.getPromptPreview();
		expect(preview2.promptSourceDefaults.context).toContain("PROJECT_TWO_RULES");
		expect(preview2.promptSourceDefaults.context).not.toContain("PROJECT_RULE_MARKER");

		await driver.dispose();
	});
});
