/**
 * 不变量 2「端口闭合」的守卫：引擎与外界之间的通道恰好八个，新增必须改清单。
 *
 * 断言分三层：
 * 1. 清单本身（恰好八条、id 与设计稿 §四 的名称对齐）；
 * 2. 容器面（`ServiceMap` 的每个键都被端口认领，或登记为内部协作服务；`requires` 只引用已认领键）；
 * 3. 非容器端口（`Transcript` / `TurnEvent` / `Clock` / `IdFactory`）确实由 `index.ts` 对外导出。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { claimedServiceKeys, INTERNAL_SERVICES, KEEL_PORTS } from "../../keel-engine/src/ports.js";

const SRC_ROOT = resolve("keel-engine/src");
const DOC = resolve("docs/architecture-keel-engine-target.md");

function collectTsFiles(dir: string, acc: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) collectTsFiles(full, acc);
		else if (name.endsWith(".ts")) acc.push(full);
	}
	return acc;
}

/** 从源码里取 `interface ServiceMap { ... }` 的键（TS 接口没有运行时表示，只能读源）。 */
function serviceMapKeys(): string[] {
	const text = readFileSync(resolve("keel-engine/src/kernel/types.ts"), "utf8");
	const block = /interface ServiceMap \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
	return [...block.matchAll(/^\t(\w+):/gm)].map((m) => m[1]!);
}

/** 收集所有 `requires: [...]` 字面量（含跨行的）。 */
function requiredServiceKeys(): { file: string; keys: string[] }[] {
	const out: { file: string; keys: string[] }[] = [];
	for (const file of collectTsFiles(SRC_ROOT)) {
		const text = readFileSync(file, "utf8");
		for (const match of text.matchAll(/requires:\s*\[([^\]]*)\]/g)) {
			const keys = [...match[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
			if (keys.length > 0) out.push({ file: file.slice(SRC_ROOT.length + 1), keys });
		}
	}
	return out;
}

describe("keel-engine invariant 2: port closure", () => {
	it("declares exactly eight ports with the documented names", () => {
		expect(KEEL_PORTS).toHaveLength(8);
		expect(KEEL_PORTS.map((port) => port.id)).toEqual([
			"modelTransport",
			"executionBackend",
			"toolSource",
			"promptSlot",
			"middleware",
			"transcriptStore",
			"eventSink",
			"clockId",
		]);
		// 清单与设计稿必须同名：改名时两处一起改，避免文档漂移。
		// 文档里同一格可能是 `Clock` / `Id`（各自反引号），去反引号并压平空白后再比对。
		const doc = readFileSync(DOC, "utf8").replace(/`/g, "").replace(/\s+/g, " ");
		for (const port of KEEL_PORTS) {
			expect(doc, `设计稿 §四 缺少端口 ${port.docName}`).toContain(port.docName);
		}
	});

	it("claims every ServiceMap key (or registers it as an internal service)", () => {
		// 先证明解析器真的读到了东西：空集合会让这条守卫假绿。
		expect(serviceMapKeys().length).toBeGreaterThanOrEqual(5);
		const claimed = new Set([...claimedServiceKeys(), ...INTERNAL_SERVICES.map((s) => s.key)]);
		const unclaimed = serviceMapKeys().filter((key) => !claimed.has(key));
		expect(
			unclaimed,
			"新增 ServiceMap 键 = 新增一条对外通道：登记到 KEEL_PORTS，或在 INTERNAL_SERVICES 写清为什么不是端口。",
		).toEqual([]);
		// 反向：清单认领的键必须真的存在于 ServiceMap，防止改名后悬空。
		const existing = new Set(serviceMapKeys());
		expect(claimedServiceKeys().filter((key) => !existing.has(key))).toEqual([]);
	});

	it("keeps plugin requirements inside claimed service keys", () => {
		const entries = requiredServiceKeys();
		expect(entries.length).toBeGreaterThan(0);
		const claimed = new Set(claimedServiceKeys());
		const violations = requiredServiceKeys().filter((entry) => entry.keys.some((key) => !claimed.has(key)));
		expect(
			violations.map((v) => `${v.file}: ${v.keys.join(", ")}`),
			"插件只能依赖端口认领的服务（否则等于偷偷开了一条通道）。",
		).toEqual([]);
	});

	it("exports the non-service port contracts from the package entry", () => {
		const index = readFileSync(resolve("keel-engine/src/index.ts"), "utf8");
		const contracts = KEEL_PORTS.filter((port) => port.channel !== "service").flatMap((port) => port.contracts);
		for (const contract of contracts) {
			expect(index, `index.ts 未导出 ${contract}`).toMatch(new RegExp(`\\b${contract}\\b`));
		}
	});

	it("keeps every declared implementation path real", () => {
		for (const port of KEEL_PORTS) {
			for (const rel of port.implementedIn) {
				expect(() => statSync(resolve(SRC_ROOT, rel)), `${port.id} → ${rel} 不存在`).not.toThrow();
			}
		}
	});
});
