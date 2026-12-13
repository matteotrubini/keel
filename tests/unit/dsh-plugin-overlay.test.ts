import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DSH_ACP_PROFILE,
	dshOverlayPatch,
	dshOverlayPath,
	effectiveRows,
	parseDshDumpConfig,
	readDshOverlay,
	writeDshOverlay,
} from "../../server/dsh-plugin-overlay.js";

const DUMP = `# == @deepseek-ai/dsh-base
- id: tool-plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager/tools'
  disabled: true
- id: plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager'
  disabled: !!js '!ctx.get(''profileContext'')'
# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-acp-app
- id: hmr
  name: '@deepseek-ai/dsh-hmr'
  disabled: true
  config:
    root: []
- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: !!js dshHomePath('sessions')
`;

describe("parseDshDumpConfig", () => {
	it("reads ids, names, disabled flags and the layer that printed them", () => {
		const rows = parseDshDumpConfig(DUMP);
		expect(rows.map((r) => r.id)).toEqual([
			"tool-plugin-manager",
			"plugin-manager",
			"hmr",
			"session-persistence-jsonl",
		]);
		expect(rows[0]).toMatchObject({ name: "@deepseek-ai/dsh-plugin-manager/tools", disabled: true });
		expect(rows[1]?.source).toBe("@deepseek-ai/dsh-base");
		expect(rows[2]?.source).toBe("@deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-acp-app");
		// `disabled: !!js ...` is an expression, not `true`: only a literal true counts as off.
		expect(rows[1]?.disabled).toBe(false);
		// Rows without a `disabled` key are on.
		expect(rows[3]?.disabled).toBe(false);
	});

	it("ignores nested config entries so a group's children are not reported as rows", () => {
		const rows = parseDshDumpConfig(`- id: agent-presets\n  name: p\n  config:\n    - id: inner\n      name: q\n`);
		expect(rows).toEqual([{ id: "agent-presets", name: "p", disabled: false }]);
	});

	it("returns an empty list for garbage", () => {
		expect(parseDshDumpConfig("")).toEqual([]);
		expect(parseDshDumpConfig("not: a tree")).toEqual([]);
	});
});

describe("dsh overlay", () => {
	let dataDir = "";
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "keel-dsh-overlay-"));
	});
	afterEach(async () => {
		await rm(dataDir, { recursive: true, force: true });
	});

	it("treats a missing or broken file as 'no overrides'", async () => {
		expect(await readDshOverlay(dataDir)).toEqual([]);
		const file = dshOverlayPath(dataDir);
		await mkdir(join(dataDir, "dsh"), { recursive: true });
		await writeFile(file, "{ not json");
		expect(await readDshOverlay(dataDir)).toEqual([]);
		await writeFile(file, JSON.stringify({ id: "x", disabled: true }));
		expect(await readDshOverlay(dataDir)).toEqual([]);
	});

	it("round-trips rows, dedupes by id and drops malformed entries", async () => {
		await writeDshOverlay(dataDir, [
			{ id: "b", disabled: true },
			{ id: "a", disabled: false },
			{ id: "b", disabled: false },
			{ id: "", disabled: true },
		]);
		expect(await readDshOverlay(dataDir)).toEqual([
			{ id: "a", disabled: false },
			{ id: "b", disabled: false },
		]);
		const raw = await readFile(dshOverlayPath(dataDir), "utf8");
		expect(raw.endsWith("\n")).toBe(true);
	});

	it("hands the patch layer exactly the rows we stored", async () => {
		await writeDshOverlay(dataDir, [{ id: "hmr", disabled: false }]);
		expect(dshOverlayPatch(await readDshOverlay(dataDir))).toEqual([{ id: "hmr", disabled: false }]);
		expect(dshOverlayPatch([])).toEqual([]);
	});

	it("merges the base tree with our overrides", () => {
		const rows = effectiveRows(parseDshDumpConfig(DUMP), [{ id: "hmr", disabled: false }]);
		expect(rows.find((r) => r.id === "hmr")).toMatchObject({ disabled: false, overridden: true });
		expect(rows.find((r) => r.id === "tool-plugin-manager")).toMatchObject({ disabled: true, overridden: false });
	});
});

it("boots the same profile name the CLI abbreviation uses", () => {
	expect(DSH_ACP_PROFILE).toBe("acp");
});

describe("engine_plugin 审批口径", () => {
	it("改开关要问一句，纯 list 不问", async () => {
		const { DEFAULT_APPROVAL_RULES } = await import("../../server/core/runtime/approval-default-rules.js");
		const { evaluateApprovalRules } = await import("../../server/core/runtime/approval-rules.js");
		const rules = DEFAULT_APPROVAL_RULES.filter((rule) => rule.enabled);
		const toggle = evaluateApprovalRules(rules, "engine_plugin", { action: "disable", id: "hmr" }, "/tmp", ["/tmp"]);
		expect(toggle.action).toBe("ask");
		expect(toggle.matchedRule?.id).toBe("builtin.engine-plugin.toggle");
		const readOnly = evaluateApprovalRules(rules, "engine_plugin", { action: "list" }, "/tmp", ["/tmp"]);
		expect(readOnly.action).toBe("none");
	});
});
