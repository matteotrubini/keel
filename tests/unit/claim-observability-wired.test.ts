import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 认领表的**接线棘轮**：这一支曾经整体是「只写不读」的死路——
 *
 * - `matchClaims`（触碰集 × 认领表）写好了，但生产代码 0 处调用，只有单测在调；
 * - `extractTouches`（触碰集）同样只有单测；
 * - 同项目并行提醒只发给 UI（`web/src/state/chat/reducer`），模型永远看不到；
 * - 于是模型调 `claim_files` 是纯支出零收益，认领表长期不增长（实盘只有一条 owner 的 12 条记录）。
 *
 * 结果：工具肉眼可见、`defaultOn: true`、开关开着，但**没有任何读侧出口** ——「AI 看不见」的另一半。
 * 这里用静态接线断言把它钉住：任何一环被摘掉，测试当场红。
 */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function read(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

function stripComments(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

/** 生产源码（server/ 与 server/core/runtime/），不含单测：禁把「只有测试在调」当接线。 */
function productionSources(): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules") continue;
				walk(full);
			} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
				out.push(full);
			}
		}
	};
	walk(join(ROOT, "server"));
	walk(join(ROOT, "server/core/runtime"));
	return out;
}

/** 认领链的读侧工具函数必须真的被生产代码 import（定义文件本身不算）。 */
function callersOf(fn: string, defineFile: string): string[] {
	const re = new RegExp(`\\b${fn}\\b`);
	return productionSources()
		.filter((file) => !file.endsWith(defineFile))
		.filter((file) => re.test(stripComments(readFileSync(file, "utf8"))))
		.map((file) => file.replace(ROOT, ""));
}

describe("并行认领的读侧接线（防「只写不读」复发）", () => {
	it("matchClaims / extractTouches 都有生产调用点", () => {
		expect(callersOf("matchClaims", join("server", "claim-store.ts"))).not.toEqual([]);
		expect(callersOf("extractTouches", join("server/core/runtime/conversation-touches.ts"))).not.toEqual([]);
	});

	it("宿主把认领简报接进 claimReminder 端口（同一份 ClaimStore）", () => {
		const index = stripComments(read("server/index.ts"));
		expect(index).toContain("claimReminder:");
		expect(index).toContain("claimBriefingText({");
		// 读侧只有一条路（`refreshClaimsForTurn`）：同一份表 + 顺带收掉本对话上一轮的遗留。
		expect(index).toContain("refreshClaimsForTurn(claimStore");
		// 简报与工具必须读同一个认领表实例：各建一份 = 并行互斥当场失效。
		expect(index.match(/store: \(\) => claimStore/g)?.length ?? 0).toBeGreaterThan(0);
	});

	it("换轮收尾有实现：本对话上一轮的认领在下一轮开始时释放（不是「run end 自动释放」的空承诺）", () => {
		const tool = stripComments(read("server/claim-files-tool.ts"));
		const fn = tool.slice(tool.indexOf("export function refreshClaimsForTurn"));
		expect(fn).toContain("store.release(cwd, convId)");
		expect(fn).toContain("ownerConvId !== convId");
		const universal = stripComments(read("server/universal/universal-session.ts"));
		expect(universal).toContain("refreshClaimsForTurn(this.claimStore?.()");
	});

	it("内核把端口转成每轮提醒（engine-sessions → registry → 适配器扩展）", () => {
		const sessions = stripComments(read("server/core/runtime/app/engine-sessions.ts"));
		expect(sessions).toContain("hostTools?.claimReminder");
		expect(sessions).toContain("requestReminderFor");

		const registry = stripComments(read("server/core/runtime/app/session-registry.ts"));
		expect(registry).toContain("requestReminderFor?(conversation");
		expect(registry).toContain("{ requestReminder }");

		const opener = stripComments(read("server/core/runtime/adapters/sdk/session-opener.ts"));
		expect(opener).toContain("createRequestReminderExtension");
		expect(opener).toContain("opts.requestReminder");
	});

	it("端口契约只有一处声明（HostToolPorts.claimReminder 返回每轮提醒）", () => {
		const contract = stripComments(read("server/core/runtime/contracts/host-tools.ts"));
		expect(contract).toContain("claimReminder?(ctx: HostToolMountContext & { title: string }): HostRequestReminder");
	});

	it("触发点：claim_files 声明 promptGuidelines，写盘工具带「先认领」那一条", () => {
		const tool = read("server/claim-files-tool.ts");
		expect(tool).toContain("promptGuidelines: [...CLAIM_FILES_PROMPT_GUIDELINES]");
		expect(tool).toContain("CLAIM_FILES_PROMPT_GUIDELINES");

		// 写盘工具真实创建处只有 `adapters/tools/guarded.ts`：`edit` / `write` 都必须过这一层。
		const guarded = stripComments(read("server/core/runtime/adapters/tools/guarded.ts"));
		expect(guarded).toContain("PARALLEL_CLAIM_EDIT_GUIDELINE");
		expect(guarded).toContain("withClaimGuidance(\n\t\tcreateWriteToolDefinition");
		expect(guarded).toContain("withClaimGuidance(\n\t\tcreateEditToolDefinition");
	});

	it("认领简报只在「别人的认领或并行运行者」存在时才说话（不许每轮都灌一段空话）", () => {
		const tool = stripComments(read("server/claim-files-tool.ts"));
		const fn = tool.slice(tool.indexOf("export function claimBriefingText"));
		expect(fn).toContain("if (others.length === 0 && peers.length === 0) return undefined");
		// 惰性触碰集：没有别人的认领时一次都不扫消息。
		expect(fn).toContain("input.touches?.()");
	});
});

// 只为了让「目录不存在」立刻炸掉（拿不到文件时上面几条会静默通过）。
describe("接线断言的前置条件", () => {
	it("生产源码扫描能拿到文件", () => {
		expect(productionSources().length).toBeGreaterThan(200);
		for (const rel of [
			"server/index.ts",
			"server/core/runtime/app/engine-sessions.ts",
			"server/core/runtime/app/session-registry.ts",
			"server/core/runtime/adapters/sdk/session-opener.ts",
			"server/core/runtime/contracts/host-tools.ts",
		]) {
			expect(statSync(join(ROOT, rel)).isFile()).toBe(true);
		}
	});
});
