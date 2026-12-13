/**
 * 延迟加载划分单源守卫（docs/single-source-remediation.md §四 P4）。
 *
 * `tool-catalog.ts` 的 `partitionLazyTools` 注释早就写着「所有调用方共用同一划分」，
 * 实际上 `pendingLazyToolNames`（load_tools 目录）与 `lazyLoadingDisabledTools`（门控禁用名单）
 * 各自又写了一遍 `(all ∩ onDemand) - neverLazy - loaded`。三处任何一处改口径，
 * 就会出现「目录里看得到、加载时被门控拦下」或者反过来。
 *
 * 现在两个旧入口都是薄适配；本守卫用**等价性**钉住它们（同输入必须同输出），
 * 再钉住「划分的循环只写在一处」。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { lazyLoadingDisabledTools, partitionLazyTools } from "../../server/core/runtime/tool-catalog.js";
import { pendingLazyToolNames } from "../../server/core/runtime/domains/tools/lazy-load.js";
import { isNeverLazyTool, LAZY_CORE_TOOL_NAMES, LOAD_TOOLS_TOOL_NAME } from "../../server/core/runtime/tool-names.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PARTITION_SOURCE = join(ROOT, "server/core/runtime/tool-catalog.ts");

const ALL = [LOAD_TOOLS_TOOL_NAME, ...LAZY_CORE_TOOL_NAMES, "web_search", "schedule", "browser_page", "memory"];
const ON_DEMAND = ["web_search", "schedule", "browser_page", "memory", "gone_plugin_tool"];

describe("延迟加载划分：单源", () => {
	it("pendingLazyToolNames 与 partition.pending 等价（active 只会是已加载/常驻项）", () => {
		const partition = partitionLazyTools({ all: ALL, allowed: ALL, onDemand: ON_DEMAND, loaded: ["schedule"] });
		const pending = pendingLazyToolNames({
			all: ALL,
			// 正常态：active = 常驻 + 已加载，里面不会有 pending 项。
			active: [...partition.resident, ...partition.loadedLazy],
			onDemand: ON_DEMAND,
			loaded: new Set(["schedule"]),
		});
		expect(pending).toEqual(partition.pending);
		expect(pending).toEqual(["web_search", "browser_page", "memory"]);
	});

	it("过渡态（active 里出现了未加载的名单项）：已激活的不再列成可加载", () => {
		const partition = partitionLazyTools({ all: ALL, allowed: ALL, onDemand: ON_DEMAND, loaded: [] });
		const pending = pendingLazyToolNames({
			all: ALL,
			active: ["web_search"],
			onDemand: ON_DEMAND,
			loaded: new Set(),
		});
		expect(partition.pending).toEqual(["web_search", "schedule", "browser_page", "memory"]);
		expect(pending).toEqual(["schedule", "browser_page", "memory"]);
	});

	it("lazyLoadingDisabledTools 与 partition.pending 等价（含 only / core 入参）", () => {
		const partition = partitionLazyTools({ all: ALL, allowed: ALL, onDemand: ON_DEMAND, loaded: ["schedule"] });
		expect(lazyLoadingDisabledTools(ALL, ["schedule"], undefined, ON_DEMAND)).toEqual(partition.pending);
		// 不传 only = 所有可按需的工具都要算（核心 4 件套与 load_tools 除外）。
		expect(lazyLoadingDisabledTools(ALL, [])).toEqual(["web_search", "schedule", "browser_page", "memory"]);
		// 自定义 core：核心里多一个，就不该被禁用。
		expect(lazyLoadingDisabledTools(ALL, [], [...LAZY_CORE_TOOL_NAMES, "web_search"], ON_DEMAND)).not.toContain(
			"web_search",
		);
	});

	it("常驻 / 已加载 / 孤儿名单项的划分口径", () => {
		const part = partitionLazyTools({ all: ALL, allowed: ALL, onDemand: ON_DEMAND, loaded: ["schedule"] });
		for (const core of LAZY_CORE_TOOL_NAMES) expect(part.resident).toContain(core);
		expect(part.resident).toContain(LOAD_TOOLS_TOOL_NAME);
		expect(part.loadedLazy).toEqual(["schedule"]);
		// 孤儿（库存里没有）不会出现在任何一堆里。
		expect([...part.resident, ...part.pending, ...part.loadedLazy]).not.toContain("gone_plugin_tool");
		for (const n of [...part.resident, ...part.pending, ...part.loadedLazy])
			expect(isNeverLazyTool(n)).toBe(part.resident.includes(n));
	});

	it("划分的循环只写在 partitionLazyTools 里（两个旧入口是薄适配）", () => {
		const text = readFileSync(PARTITION_SOURCE, "utf8");
		expect(text.match(/const pending: string\[\] = \[\];/g)?.length ?? 0).toBe(1);
		for (const rel of ["server/core/runtime/domains/tools/lazy-load.ts", "server/core/runtime/tool-catalog.ts"]) {
			const src = readFileSync(join(ROOT, rel), "utf8");
			if (rel.endsWith("lazy-load.ts"))
				expect(src, "pendingLazyToolNames 必须调 partition").toContain("partitionLazyTools(");
		}
		expect(text).toContain("return partitionLazyTools({");
	});
});
