/**
 * 「终端接管 bash」的接线守卫（设置 `terminalBash` 必须真的有实现）。
 *
 * 现场：这段分流原本在宿主 `agent-service`，随该文件删除而丢失 —— 设置、preset 字段、
 * 11 份语言包、UI 开关全都还在，**实现却没人调用**（`persist` 因此也变成一句空话）。
 * 这组用例钉住三件事：
 *   1. 设置关 / 没有终端管理器 → 退回原生 bash（返回 `undefined`，不造半死工具）；
 *   2. 设置开 → 拿到的是宿主终端实现的 bash（工具面与模型可见面由内核统一覆盖）；
 *   3. 接线本身不许再断（宿主建工厂 + 内核 guarded 取用，两处都在）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createCoreTerminalBash, terminalBashDoneNote } from "../../server/core-terminal-bash-adapter.js";
import { BASH_PARAMETERS } from "../../server/tool-prompts.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 只提供 `makeTerminalBashTool` 用到的那几个方法的替身。 */
function fakeTerminalManager() {
	return {
		list: () => [{ id: "ai-bash", running: true }],
		endCursor: () => 10,
		read: () => ({ data: "done\n", cursor: 10, running: false, exitCode: 0, commandPending: false }),
		write: vi.fn(),
		watchOutput: () => () => {},
		create: () => ({ id: "ai-bash" }),
	} as never;
}

function request(over: Record<string, unknown> = {}) {
	return {
		clientId: "client-1",
		conversationId: "conv-1",
		cwd: process.cwd(),
		manager: fakeTerminalManager(),
		kills: new Set<AbortController>(),
		lang: () => "en" as const,
		deliverNote: async () => {},
		...over,
	} as never;
}

describe("终端接管 bash：设置关 = 原生，设置开 = 终端实现", () => {
	it("设置没开时不接管（退回 SDK 原生 bash）", () => {
		const factory = createCoreTerminalBash({ getSettings: () => ({ terminalBash: false }) });
		expect(factory(request())).toBeUndefined();
	});

	it("拿不到终端管理器时也退回原生（不造半死工具）", () => {
		const factory = createCoreTerminalBash({ getSettings: () => ({ terminalBash: true }) });
		expect(factory(request({ manager: undefined }))).toBeUndefined();
	});

	it("设置开着时返回一个 bash 工具，参数面与原生同一份", () => {
		const factory = createCoreTerminalBash({ getSettings: () => ({ terminalBash: true }) });
		const tool = factory(request());
		expect(tool).toBeTruthy();
		expect(tool!.name).toBe("bash");
		// 参数 schema 共用一份（`persist` 只对终端那支有语义）。
		const params = tool!.parameters as { properties: Record<string, unknown> };
		expect(Object.keys(params.properties)).toEqual(
			Object.keys((BASH_PARAMETERS as { properties: Record<string, unknown> }).properties),
		);
	});

	it("后台命令结束的系统消息：退出码 + 最后输出（空输出给占位）", () => {
		const note = terminalBashDoneNote({ terminalId: "ai-bash", command: "npm run dev", exitCode: 3 }, "boom\n");
		expect(note).toContain("ai-bash");
		expect(note).toContain("退出码 3");
		expect(note).toContain("boom");
		expect(terminalBashDoneNote({ terminalId: "ai-bash", command: "x", exitCode: null }, "   ")).toContain(
			"（无输出）",
		);
	});
});

describe("接线不许再断（源码守卫）", () => {
	it("宿主建工厂、内核 guarded 取用", () => {
		const index = readFileSync(join(ROOT, "server", "index.ts"), "utf8");
		expect(index).toContain("terminalBash: createCoreTerminalBash(");
		const sessions = readFileSync(join(ROOT, "server/core/runtime/app/engine-sessions.ts"), "utf8");
		expect(sessions).toContain("terminalBashOption(deps, conv,");
		const wiring = readFileSync(join(ROOT, "server/core/runtime/app/terminal-bash-wiring.ts"), "utf8");
		expect(wiring).toContain("faces.terminalBash");
		expect(wiring).toContain("noteConversation");
		const guarded = readFileSync(join(ROOT, "server/core/runtime/adapters/tools/guarded.ts"), "utf8");
		expect(guarded).toContain("options.terminalBash?.()");
	});
});
