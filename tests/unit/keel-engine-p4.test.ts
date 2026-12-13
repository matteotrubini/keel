import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	AgentSession,
	PiAiTransport,
	PluginHost,
	createDefaultPiAiModels,
	createMcpBridgePlugin,
	createToolSearchPlugin,
	textResult,
} from "../../keel-engine/src/index.js";
import { testKeelProfile } from "../helpers/keel-test-profile.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";
import { probeEngine } from "../../server/engine-probe.js";

describe("keel-engine P4: mcp-bridge, tool_search, and KeelAgentDriver host integration", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-engine-p4-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function createFauxTransport() {
		const faux = fauxProvider({ provider: "faux-p4", models: [{ id: "m1", name: "Faux P4" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return {
			faux,
			models,
			transport: new PiAiTransport({ models }),
			modelRef: { provider: "faux-p4", id: "m1" },
		};
	}

	it("discovers and dynamically promotes deferred MCP tools via tool_search, then calls them in the next step", async () => {
		const { faux, transport, modelRef } = createFauxTransport();
		const seenToolNamesPerCall: string[][] = [];

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "weather" }, { id: "s1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("mcp__meteo__get_weather", { city: "Shanghai" }, { id: "w1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Shanghai is sunny 24C."),
		]);

		const origStream = transport.stream.bind(transport);
		transport.stream = (req) => {
			seenToolNamesPerCall.push(req.tools.map((t) => t.name));
			return origStream(req);
		};

		let session!: AgentSession;
		const host = new PluginHost(testKeelProfile({ cwd: workspace }), [
			{
				source: "p4-mcp",
				disable: ["transport-pi-ai"],
				insert: [
					createToolSearchPlugin({
						onPromote: (_sid, names) => session.promoteTools(names),
					}),
					createMcpBridgePlugin({
						servers: [
							{
								id: "meteo",
								exposure: "deferred",
								tools: [
									{
										name: "get_weather",
										description: "Get current weather for a city",
										readOnly: true,
										parameters: {
											type: "object",
											properties: { city: { type: "string" } },
											required: ["city"],
											additionalProperties: false,
										},
										async execute(args) {
											return textResult(`Sunny 24C in ${String(args.city)}`);
										},
									},
								],
							},
							{
								id: "clock",
								exposure: "direct",
								tools: [
									{
										name: "now",
										description: "Get current time",
										readOnly: true,
										parameters: { type: "object", properties: {}, additionalProperties: false },
										async execute() {
											return textResult("12:00");
										},
									},
								],
							},
						],
					}),
				],
			},
		]);
		host.preProvide("transport", transport);
		await host.start();

		session = new AgentSession({ host, model: modelRef });
		const result = await session.submit("Check weather in Shanghai");

		expect(result.steps).toBe(3);
		expect(result.finalMessage?.content[0]).toEqual({ type: "text", text: "Shanghai is sunny 24C." });

		// Step 1: direct MCP tool `mcp__clock__now` is inline, deferred `mcp__meteo__get_weather` is NOT inline yet.
		expect(seenToolNamesPerCall[0]).toContain("mcp__clock__now");
		expect(seenToolNamesPerCall[0]).toContain("tool_search");
		expect(seenToolNamesPerCall[0]).not.toContain("mcp__meteo__get_weather");

		// Step 2: after `tool_search`, `mcp__meteo__get_weather` is promoted into active tools.
		expect(seenToolNamesPerCall[1]).toContain("mcp__meteo__get_weather");

		await session.dispose();
		await host.dispose();
	});

	it("runs end-to-end through KeelAgentDriver and reports keel engine installed via probeEngine", async () => {
		const status = await probeEngine("keel", true);
		expect(status.id).toBe("keel");
		expect(status.installed).toBe(true);

		const { faux, transport } = createFauxTransport();
		faux.setResponses([fauxAssistantMessage("Hello from standalone Keel engine!")]);

		const driver = new KeelAgentDriver(workspace, { dataDir: workspace, transport });
		const models = await driver.listModels();
		expect(models.map((m) => m.id)).toEqual(["faux-p4/m1"]);

		await driver.setModel("faux-p4/m1");
		const sid = await driver.createSession();
		expect(sid).toBeTruthy();

		const deltas: string[] = [];
		let completed = false;
		const errors: string[] = [];

		await driver.sendPrompt("say hi", undefined, {
			onTextDelta: (d) => deltas.push(d),
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {
				completed = true;
			},
			onError: (e) => errors.push(String(e)),
		});

		expect(errors).toEqual([]);
		expect(completed).toBe(true);
		expect(deltas.join("")).toContain("Hello from standalone Keel engine!");

		await driver.dispose();
	});

	it("loads custom providers and models from <agentDir>/models.json into PiAiTransport", async () => {
		writeFileSync(
			join(workspace, "models.json"),
			JSON.stringify({
				providers: {
					"my-proxy": {
						name: "My Proxy",
						baseUrl: "http://127.0.0.1:9999/v1",
						apiKey: "sk-custom-test-key",
						api: "openai-completions",
						models: [
							{
								id: "custom-coder-v1",
								name: "Custom Coder V1",
								reasoning: true,
								contextWindow: 64000,
								maxTokens: 4096,
							},
						],
					},
				},
			}),
			"utf8",
		);

		const models = await createDefaultPiAiModels(workspace);
		const transport = new PiAiTransport({ models });
		const available = await transport.listModels();
		const found = available.find((m) => m.provider === "my-proxy" && m.id === "custom-coder-v1");
		expect(found).toBeDefined();
		expect(found?.name).toBe("Custom Coder V1");
		expect(found?.contextWindow).toBe(64000);
		expect(found?.reasoning).toBe(true);
	});
});
