/**
 * 责任：把「树与树之间的依赖」钉成可执行契约——**方向违规 0 容忍、存量耦合按预算只减不增**，
 * 这样任何一棵树（尤其是引擎）都能被整体删除而不连带打断别人。
 *
 * 边界：只解析相对 import（`from "./x"`、`import("./x")`、副作用 `import "x"`）。别名（`@/…`）、
 * 变量形式的动态导入、裸包名一律不计——它们由 tsconfig / package.json 决定，不属于「树内互撕」。
 *
 * 判据（与 `docs/architecture-keel-engine-target.md` 的三条公理同源）：
 * - `ALLOWED`  = 允许的边（薄契约层 + 明确的产品依赖方向）。
 * - `BUDGET`   = 方向上是欠债、但今天已有存量：只许降；降到明显低于预算时守卫会要求下调数字。
 * - 其余一律 0：出现即红。
 *
 * P1–P3（`docs/architecture-packages-retirement.md`）：契约层、对话内核、产品运行时已全部搬进
 * `server/core/{contracts,conversation,runtime}`，`packages/` 目录已不存在。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 扫描根目录（只列顶层，子目录递归）。新增根目录必须登记，否则「矩阵不许过期」用例会红。 */
const SCAN_ROOTS = [
	"keel-engine",
	"server",
	"web",
	"desktop",
	"mobile",
	"browser",
	"shared",
	"extensions",
	"launcher",
	"durable",
	"native",
	"pipelines",
	"plugin-sdk",
] as const;

/** 矩阵里允许出现的树名。`server/core/contracts` 与 `server/core` 各自算一层，不并入 `server`。 */
const KNOWN_TREES = new Set([
	"keel-engine",
	"core-contracts",
	"core",
	"server",
	"web",
	"desktop",
	"mobile",
	"browser",
	"shared",
	"extensions",
	"launcher",
	"durable",
	"native",
	"pipelines",
	"plugin-sdk",
	".",
	"..",
]);

/** 允许的边（无预算、方向正确）。`from → to`。 */
const ALLOWED = new Set([
	// 引擎只认识契约层——这是「换代时可整体删除」的全部依赖。
	"keel-engine → core-contracts",
	// 共享契约层只认识自己。
	"core → core-contracts",
	"core → shared",
	// 宿主（server）驱动引擎、消费产品运行时；方向正确。
	"server → core",
	"server → core-contracts",
	"server → keel-engine",
	"server → shared",
	"server → plugin-sdk",
	// 前端只认识契约层与产品协议。
	"web → core",
	"web → core-contracts",
	"web → shared",
	"web → browser",
	// 桌面壳复用浏览器实现与共享类型。
	"desktop → browser",
	"desktop → shared",
	"desktop → core",
	// 手机壳复用 web 的组件与协议。
	"mobile → web",
	"mobile → shared",
	"mobile → core",
	// 内置浏览器复用应用样式（CSS 资源，无逻辑耦合）。
	"browser → web",
	// 扩展只认识契约层。
	"extensions → core-contracts",
	"extensions → shared",
]);

/**
 * 欠债预算（`from → to` → 允许的最大条数）。**只许降**：
 * 减少后请顺手把数字改小；守卫会在「预算比现实高出太多」时提醒（见最后一个用例）。
 */
const BUDGET: Record<string, number> = {
	// web 直接 import 服务端运行时值（应为 0）：下沉到 `server/core/` 或契约层。
	"web → server": 64,
	// 桌面壳直接 import 服务端模块（应为 0）：走协议或下沉。
	"desktop → server": 3,
	// 浏览器运行时 import 服务端模块（应为 0）。
	"browser → server": 1,
	// `from ".."` 形态的越界引用（无树前缀）。
	"server → ..": 1,
};

/** 运行时（非类型）耦合的单独预算：类型边不占额度，值导入才占。 */
const RUNTIME_BUDGET: Record<string, number> = {
	"web → server": 53,
};

/** 引擎出边必须落在这个集合里：删掉宿主/产品树，引擎仍能单独编译。 */
const ENGINE_ALLOWED_OUT = new Set(["core-contracts"]);

interface Edge {
	readonly key: string;
	readonly from: string;
	readonly to: string;
	readonly count: number;
	readonly runtime: number;
	readonly samples: string[];
}

function treeOf(relPath: string): string {
	const p = relPath.split("\\").join("/");
	// 共享契约层：引擎/前端/宿主都可依赖（比产品运行时更薄的一层）。
	if (p.startsWith("server/core/contracts/")) return "core-contracts";
	// 产品运行时与对话内核。
	if (p.startsWith("server/core/")) return "core";
	if (p.startsWith("server/")) return "server";
	return p.split("/")[0] ?? ".";
}

function collectFiles(relDir: string, out: string[] = []): string[] {
	let entries;
	try {
		entries = readdirSync(join(ROOT, relDir), { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		if (e.name === "node_modules" || e.name.startsWith(".")) continue;
		const rel = posix.join(relDir, e.name);
		if (e.isDirectory()) collectFiles(rel, out);
		else if (rel.endsWith(".ts") || rel.endsWith(".tsx")) out.push(rel);
	}
	return out;
}

/** 逐行扫相对 import；`import type` / `export type` 记为类型边（不算运行时耦合）。 */
function scan(): Map<string, Edge> {
	const edges = new Map<string, Edge>();
	for (const root of SCAN_ROOTS) {
		for (const file of collectFiles(root)) {
			const src = readFileSync(join(ROOT, file), "utf8");
			for (const line of src.split("\n")) {
				// `from` 与副作用导入、`import("…")` 都要算：漏掉后者等于给越界留后门。
				const m = line.match(/(?:from|\bimport)\s*\(?\s*"(\.[^"]+)"/);
				if (!m) continue;
				const resolved = posix.normalize(posix.join(posix.dirname(file), m[1])).replace(/\.(js|ts|tsx)$/, "");
				const from = treeOf(file);
				const to = treeOf(resolved);
				if (from === to) continue;
				const key = `${from} → ${to}`;
				const isType = /^\s*(import|export)\s+type\b/.test(line);
				const cur = edges.get(key) ?? { key, from, to, count: 0, runtime: 0, samples: [] as string[] };
				edges.set(key, {
					key,
					from,
					to,
					count: cur.count + 1,
					runtime: cur.runtime + (isType ? 0 : 1),
					samples: cur.samples.length < 3 ? [...cur.samples, `${file}: ${m[1]}`] : cur.samples,
				});
			}
		}
	}
	return edges;
}

const EDGES = scan();
const EDGE_LIST = [...EDGES.values()].sort((a, b) => b.count - a.count);
const fmt = (e: Edge) => `${e.key} × ${e.count}（运行时 ${e.runtime}） 例：${e.samples.join(" | ")}`;

describe("树与树的依赖：方向违规为零、存量只减不增", () => {
	it("未登记的树：每条边两端的名字都必须在 KNOWN_TREES 里（矩阵不许过期）", () => {
		const unknown = EDGE_LIST.filter((e) => !KNOWN_TREES.has(e.from) || !KNOWN_TREES.has(e.to));
		expect(unknown.map(fmt)).toEqual([]);
	});

	it("非法方向：既不在 ALLOWED 也不在 BUDGET 的边必须为零", () => {
		const illegal = EDGE_LIST.filter((e) => !ALLOWED.has(e.key) && BUDGET[e.key] === undefined);
		expect(illegal.map(fmt)).toEqual([]);
	});

	it("引擎出边只有契约层：删掉宿主与产品树，keel-engine 仍能单独编译", () => {
		const out = EDGE_LIST.filter((e) => e.from === "keel-engine" && !ENGINE_ALLOWED_OUT.has(e.to));
		expect(out.map(fmt)).toEqual([]);
		// 反向：引擎只能被宿主驱动，不能被产品运行时/前端 import（方向反了就无法替换引擎）。
		const inbound = EDGE_LIST.filter((e) => e.to === "keel-engine" && e.from !== "server");
		expect(inbound.map(fmt)).toEqual([]);
	});

	it("欠债预算：每条都不敢超过登记值（只减不增）", () => {
		const over = EDGE_LIST.filter((e) => {
			const cap = BUDGET[e.key];
			return cap !== undefined && e.count > cap;
		}).map((e) => `${e.key} 实际 ${e.count} > 预算 ${BUDGET[e.key]}`);
		expect(over).toEqual([]);
	});

	it("预算漂移：预算比现实高出 50% 以上就要求下调（否则欠债表会变成装饰）", () => {
		const stale = Object.entries(BUDGET)
			.map(([key, cap]) => {
				const actual = EDGES.get(key)?.count ?? 0;
				return { key, cap, actual, slack: cap - actual };
			})
			.filter((r) => r.slack > Math.max(3, r.cap * 0.5))
			.map((r) => `${r.key}：预算 ${r.cap} / 实际 ${r.actual} —— 请把预算下调到 ${r.actual}`);
		expect(stale).toEqual([]);
	});

	it("运行时耦合单独记账：web → server 的值导入不许因类型导入而下调预算", () => {
		const edge = EDGES.get("web → server");
		expect(edge?.runtime ?? 0).toBeLessThanOrEqual(RUNTIME_BUDGET["web → server"] ?? 0);
	});
});
