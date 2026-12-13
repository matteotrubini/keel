/**
 * 契约层守卫（设计稿步骤 1）：`server/core/contracts/` 只放**纯数据 + 纯函数**，任何一方都能引。
 *
 * 三件事必须成立，否则"契约包"会退化成第二个 `server/core/runtime`：
 * 1. 契约包内部只允许 `./` 相对引用（不许 node:*、不许 server、不许引擎、不许 SDK）；
 * 2. 旧路径是**真垫片**（只 re-export，不再放实现），否则两份实现又分叉；
 * 3. 两条路径拿到的是**同一个函数对象**（单源，不是复制）。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AGENT_TOOL_CATALOG as catalogFromContracts,
	ALL_AGENT_TOOL_ENTRIES as entriesFromContracts,
} from "../../server/core/contracts/tool-catalog.js";
import {
	AGENT_TOOL_CATALOG as catalogFromKeel,
	ALL_AGENT_TOOL_ENTRIES as entriesFromKeel,
} from "../../server/core/runtime/tool-catalog.js";
import {
	ENGINE_CAPABILITY_NAMES,
	deriveEngineCapabilities as deriveFromContracts,
} from "../../server/core/contracts/engine-capabilities.js";
import { deriveEngineCapabilities as deriveFromKeel } from "../../server/core/runtime/engine-capabilities.js";
import {
	CANVAS_TOOL_NAME as canvasFromContracts,
	LEGACY_TERMINAL_TOOL_NAMES as legacyFromContracts,
} from "../../server/core/contracts/tool-names.js";
import {
	CANVAS_TOOL_NAME as canvasFromKeel,
	LEGACY_TERMINAL_TOOL_NAMES as legacyFromKeel,
} from "../../server/core/runtime/tool-names.js";

const CONTRACTS_ROOT = resolve("server/core/contracts");
// `node:path` 是纯字符串逻辑（win32 / posix 两套实现都在里面），契约包允许它；
// 其余 node:* 一律禁止（fs / child_process / net / os / crypto 都带环境或副作用）。
const ALLOWED_NODE = new Set(["node:path"]);
const FORBIDDEN = [/(?:^|\/)server\//, /(?:^|\/)keel-engine\//, /@earendil-works\//, /(?:^|\/)web\//];

function contractFiles(dir: string, acc: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) contractFiles(full, acc);
		else if (entry.name.endsWith(".ts")) acc.push(full);
	}
	return acc;
}

describe("keel contracts package", () => {
	it("imports nothing but its own files", () => {
		const offenders: string[] = [];
		for (const file of contractFiles(CONTRACTS_ROOT)) {
			const text = readFileSync(file, "utf8");
			for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
				const spec = match[1]!;
				const external = !spec.startsWith("./");
				if (external && !ALLOWED_NODE.has(spec)) offenders.push(`${relative(CONTRACTS_ROOT, file)} → ${spec}`);
				else if (FORBIDDEN.some((pattern) => pattern.test(spec))) offenders.push(`${file} → ${spec}`);
			}
		}
		expect(offenders, "契约包只能引自己 + node:path：需要 IO / 宿主 / SDK 的东西不属于契约").toEqual([]);
	});

	it("keeps the old paths as pure re-export shims", () => {
		const shim = readFileSync("server/core/runtime/engine-capabilities.ts", "utf8");
		expect(shim).toContain('export * from "../../../server/core/contracts/engine-capabilities.js"');
		// 垫片里不许再有实现（出现 function/const 定义即说明有人把代码写回了旧路径）。
		expect(shim).not.toMatch(/export (?:function|const|class) /);

		const toolNamesShim = readFileSync("server/core/runtime/tool-names.ts", "utf8");
		expect(toolNamesShim).toContain('export * from "../../../server/core/contracts/tool-names.js"');
		expect(toolNamesShim).not.toMatch(/export (?:function|const|class) /);

		const catalogShim = readFileSync("server/core/runtime/tool-catalog.ts", "utf8");
		expect(catalogShim).toContain('export * from "../../../server/core/contracts/tool-catalog.js"');
		expect(catalogShim).not.toMatch(/export (?:function|const|class) /);
	});

	it("serves the same implementation through both paths (single source, not a copy)", () => {
		expect(deriveFromKeel).toBe(deriveFromContracts);
		// 工具目录整表搬过：同一条数组引用，不是复制。
		expect(catalogFromKeel).toBe(catalogFromContracts);
		expect(entriesFromKeel).toBe(entriesFromContracts);
		expect(canvasFromKeel).toBe(canvasFromContracts);
		expect(legacyFromKeel).toBe(legacyFromContracts);
	});

	it("keeps a derivation rule for every capability flag", () => {
		// 协议加一位而忘了写判据的兜底：这里把字段名钉住，`CAPABILITY_RULES` 必须同步。
		const flags = [
			"remoteSsh",
			"sandboxes",
			"workspaceRoots",
			"conversationRef",
			"pageRef",
			"presentFiles",
			"planMode",
			"delegateMode",
			"subagents",
			"toolPromptOverride",
			"lazyTools",
			"softCap",
			"treeFork",
			"messageEdit",
			"steer",
			"ephemeralChat",
		] as const;
		expect([...ENGINE_CAPABILITY_NAMES].sort()).toEqual([...flags].sort());
	});
});
