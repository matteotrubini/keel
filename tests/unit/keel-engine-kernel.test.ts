import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { MissingServiceError, PluginHost, type PluginDef } from "../../keel-engine/src/index.js";

function collectTsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectTsFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

describe("keel-engine L1 micro-kernel", () => {
	it("resolves plugin dependencies topologically and disposes effects in reverse order", async () => {
		const log: string[] = [];

		const consumer: PluginDef = {
			id: "consumer",
			requires: ["alpha"],
			apply(ctx) {
				log.push(`start:consumer:${String(ctx.get("alpha"))}`);
				ctx.effect(() => {
					log.push("dispose:consumer");
				});
			},
		};
		const provider: PluginDef = {
			id: "provider",
			provides: ["alpha"],
			apply(ctx) {
				log.push("start:provider");
				ctx.provide("alpha", "v1");
				ctx.effect(() => {
					log.push("dispose:provider");
				});
			},
		};

		// Deliberately register consumer before provider to verify topological ordering.
		const host = new PluginHost([consumer, provider]);
		await host.start();
		expect(log).toEqual(["start:provider", "start:consumer:v1"]);

		await host.dispose();
		expect(log).toEqual(["start:provider", "start:consumer:v1", "dispose:consumer", "dispose:provider"]);
		expect(host.has("alpha")).toBe(false);
	});

	it("supports declarative insert, replace, disable patches and records audit info in dump()", async () => {
		const baseA: PluginDef = {
			id: "svc-a",
			provides: ["a"],
			apply(ctx) {
				ctx.provide("a", "base");
			},
		};
		const baseB: PluginDef = {
			id: "svc-b",
			provides: ["b"],
			apply(ctx) {
				ctx.provide("b", "base-b");
			},
		};
		const replacedA: PluginDef = {
			id: "svc-a",
			provides: ["a"],
			apply(ctx) {
				ctx.provide("a", "replaced");
			},
		};
		const extraC: PluginDef = {
			id: "svc-c",
			requires: ["a"],
			provides: ["c"],
			apply(ctx) {
				ctx.provide("c", `from-${String(ctx.get("a"))}`);
			},
		};

		const host = new PluginHost(
			[baseA, baseB],
			[
				{
					source: "user-overlay",
					replace: { "svc-a": replacedA },
					disable: ["svc-b"],
					insert: [extraC],
				},
			],
		);
		await host.start();

		expect(host.get("a")).toBe("replaced");
		expect(host.has("b")).toBe(false);
		expect(host.get("c")).toBe("from-replaced");

		const dump = host.dump();
		expect(dump.plugins.find((p) => p.id === "svc-a")?.replacedBy).toBe("user-overlay");
		expect(dump.plugins.find((p) => p.id === "svc-b")?.enabled).toBe(false);
		expect(dump.plugins.find((p) => p.id === "svc-b")?.disabledBy).toBe("user-overlay");
		expect(dump.plugins.find((p) => p.id === "svc-c")?.source).toBe("user-overlay");

		await host.dispose();
	});

	it("fails fast on missing required services, circular dependencies, and rolls back on startup error", async () => {
		const missingHost = new PluginHost([
			{
				id: "broken",
				requires: ["nonexistent"],
				apply() {},
			},
		]);
		await expect(missingHost.start()).rejects.toThrow(MissingServiceError);
		await expect(missingHost.start()).rejects.toThrow(/"nonexistent" is not available/);

		const cycleHost = new PluginHost([
			{ id: "p1", provides: ["s1"], requires: ["s2"], apply() {} },
			{ id: "p2", provides: ["s2"], requires: ["s1"], apply() {} },
		]);
		await expect(cycleHost.start()).rejects.toThrow(/Circular plugin dependency/);

		let cleaned = false;
		const rollbackHost = new PluginHost([
			{
				id: "first",
				provides: ["ok"],
				apply(ctx) {
					ctx.provide("ok", true);
					ctx.effect(() => {
						cleaned = true;
					});
				},
			},
			{
				id: "second",
				requires: ["ok"],
				apply() {
					throw new Error("boom");
				},
			},
		]);
		await expect(rollbackHost.start()).rejects.toThrow("boom");
		expect(cleaned).toBe(true);
	});

	it("enforces invariant 1: kernel/ and runtime/ never touch fs / child_process / net", () => {
		const srcRoot = resolve("keel-engine/src");
		// 端口实现允许 IO：keel-native 的 TranscriptStore 就住在 runtime（写自己的 .jsonl）。
		const PORT_IMPLEMENTATIONS = new Set(["runtime/transcript.ts"]);
		const forbidden = /from\s+["']node:(?:fs|fs\/promises|child_process|net)["']/;
		const offenders: string[] = [];
		for (const file of collectTsFiles(srcRoot)) {
			const rel = relative(srcRoot, file).replace(/\\/g, "/");
			if (!(rel.startsWith("kernel/") || rel.startsWith("runtime/"))) continue;
			if (PORT_IMPLEMENTATIONS.has(rel)) continue;
			if (forbidden.test(readFileSync(file, "utf8"))) offenders.push(rel);
		}
		expect(
			offenders,
			"IO 只能住在端口实现里（backends/ · transport/ · sources/ · TranscriptStore）；runtime/ 与 kernel/ 保持纯。",
		).toEqual([]);
	});

	it("keeps context discovery out of runtime (它是端口实现，不是内核)", () => {
		const runtimeContext = readFileSync(resolve("keel-engine/src/runtime/context-files.ts"), "utf8");
		expect(runtimeContext).not.toContain("node:fs");
		expect(runtimeContext).not.toContain("discoverPromptContextFiles(");
		const source = readFileSync(resolve("keel-engine/src/sources/context-fs.ts"), "utf8");
		expect(source).toContain("export function discoverPromptContextFiles");
	});

	it("enforces L0 single-source dependency boundary: only pi-ai-transport imports @earendil-works/pi-ai", () => {
		const srcRoot = resolve("keel-engine/src");
		const files = collectTsFiles(srcRoot);
		const piAiImporters: string[] = [];
		const forbiddenImporters: string[] = [];

		for (const file of files) {
			const rel = relative(srcRoot, file).replace(/\\/g, "/");
			const text = readFileSync(file, "utf8");
			if (/from\s+["']@earendil-works\/pi-ai(?:\/[^"']*)?["']/.test(text)) piAiImporters.push(rel);
			if (/from\s+["']@earendil-works\/pi-(?:coding-agent|agent-core)(?:\/[^"']*)?["']/.test(text)) {
				forbiddenImporters.push(rel);
			}
		}

		expect(piAiImporters).toEqual(["transport/pi-ai-transport.ts"]);
		expect(forbiddenImporters).toEqual([]);
	});

	it("supports ctx.fork() tree scopes with local service shadowing and cascading dispose", async () => {
		const log: string[] = [];
		const host = new PluginHost([
			{
				id: "root-svc",
				provides: ["shared"],
				apply(ctx) {
					ctx.provide("shared", "root-val");
					ctx.effect(() => {
						log.push("dispose:root-svc");
					});
				},
			},
		]);
		await host.start();

		const sessionCtx = host.fork("session:1");
		sessionCtx.provide("shared", "session-override");
		sessionCtx.effect(() => {
			log.push("dispose:session");
		});

		const turnCtx = sessionCtx.fork("turn:1");
		turnCtx.effect(() => {
			log.push("dispose:turn");
		});

		expect(host.get("shared")).toBe("root-val");
		expect(sessionCtx.get("shared")).toBe("session-override");
		expect(turnCtx.get("shared")).toBe("session-override");

		await sessionCtx.dispose();
		expect(sessionCtx.disposed).toBe(true);
		expect(turnCtx.disposed).toBe(true);
		expect(log).toEqual(["dispose:turn", "dispose:session"]);
		expect(host.get("shared")).toBe("root-val");

		await host.dispose();
		expect(log).toEqual(["dispose:turn", "dispose:session", "dispose:root-svc"]);
	});

	it("supports strongly-typed bail (short-circuit) and waterfall (pipeline) events with scope cleanup", async () => {
		const host = new PluginHost([]);
		await host.start();

		const scopeA = host.fork("scopeA");
		const scopeB = host.fork("scopeB");

		const bailVisited: string[] = [];
		scopeA.onBail("tool:before_exec", ({ toolName }) => {
			bailVisited.push(`A:${toolName}`);
			if (toolName === "rm") return { allow: false, reason: "blocked by A" };
			return undefined;
		});
		scopeB.onBail("tool:before_exec", ({ toolName }) => {
			bailVisited.push(`B:${toolName}`);
			return { allow: false, reason: "blocked by B" };
		});

		const blockedByA = await host.bail("tool:before_exec", {
			sessionId: "s1",
			toolName: "rm",
			args: {},
		});
		expect(blockedByA).toEqual({ allow: false, reason: "blocked by A" });
		expect(bailVisited).toEqual(["A:rm"]);

		scopeA.onWaterfall("prompt:compose", (v) => ({
			...v,
			systemPrompt: `${v.systemPrompt}\n[A]`,
		}));
		scopeB.onWaterfall("prompt:compose", (v) => ({
			...v,
			systemPrompt: `${v.systemPrompt}\n[B]`,
		}));

		const composed = await host.waterfall("prompt:compose", {
			sessionId: "s1",
			systemPrompt: "base",
		});
		expect(composed.systemPrompt).toBe("base\n[A]\n[B]");

		// 释放 scopeA 后，其 bail 与 waterfall 监听器自动移除
		await scopeA.dispose();
		const afterDispose = await host.waterfall("prompt:compose", {
			sessionId: "s1",
			systemPrompt: "base",
		});
		expect(afterDispose.systemPrompt).toBe("base\n[B]");

		await host.dispose();
	});

	it("supports dynamic ctx.inject() reactive mounting, replacement cleanup, and scope teardown", async () => {
		const events: string[] = [];
		const host = new PluginHost([
			{
				id: "reactive-consumer",
				apply(ctx) {
					ctx.inject(["dynamicSvc"], (subCtx) => {
						const val = String(subCtx.get("dynamicSvc"));
						events.push(`mount:${val}`);
						subCtx.effect(() => {
							events.push(`unmount:${val}`);
						});
					});
				},
			},
		]);
		await host.start();
		expect(events).toEqual([]);

		// 父级作用域提供服务：子作用域上的 inject 回调自动挂载
		const subA = host.fork("providerA");
		subA.inject(["dynamicSvc"], (subCtx) => {
			const val = String(subCtx.get("dynamicSvc"));
			events.push(`mount:subA:${val}`);
			subCtx.effect(() => {
				events.push(`unmount:subA:${val}`);
			});
		});

		const envA = host.fork("envA");
		envA.inject(["dynamicSvc"], (subCtx) => {
			const val = String(subCtx.get("dynamicSvc"));
			events.push(`mount:envA:${val}`);
			subCtx.effect(() => {
				events.push(`unmount:envA:${val}`);
			});
		});
		envA.provide("dynamicSvc", "v1");
		await Promise.resolve();
		await Promise.resolve();
		expect(events).toEqual(["mount:envA:v1"]);

		// envA 释放后，挂载在其上的 inject 子作用域自动清理
		await envA.dispose();
		await Promise.resolve();
		await Promise.resolve();
		expect(events).toEqual(["mount:envA:v1", "unmount:envA:v1"]);

		// 同理在 subA 上直接提供新实现也会触发重建
		subA.provide("dynamicSvc", "v2");
		await Promise.resolve();
		await Promise.resolve();
		expect(events).toEqual(["mount:envA:v1", "unmount:envA:v1", "mount:subA:v2"]);

		await host.dispose();
		expect(events).toEqual(["mount:envA:v1", "unmount:envA:v1", "mount:subA:v2", "unmount:subA:v2"]);
	});
});
