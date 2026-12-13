import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEngineSessionRegistry } from "../../server/core/runtime/app/engine-sessions.js";
import { PluginToolsBinder } from "../../server/core/runtime/app/plugin-tools-binder.js";

/**
 * 定义归宿主的工具（`schedule` / `present_files` / `skill`）在标准引擎里的注册面。
 *
 * 回归的是「工具定义归宿主、内核只挂载」这条边界，以及三个容易做错的地方：
 * - 只有**普通主对话**注册（子代理 / Bot 私聊不是稳定的汇报/呈现地址）；
 * - 宿主没接端口时**一个空壳都不留**（设置里开关开着也无处可开，不能假装能用）；
 * - 组合根真的把端口接上了（漏接 = 工具永远不注册，开关变摆设）。
 */

type Ports = {
	schedule?: (ctx: any) => unknown;
	presentFiles?: (ctx: any) => unknown;
	skill?: (ctx: any) => unknown;
	browserScript?: (ctx: any, pageCall: any) => unknown;
	browserDesign?: (ctx: any, pageCall: any) => unknown;
	claimFiles?: (ctx: any) => unknown;
	canvas?: (ctx: any) => unknown;
	compactContext?: (ctx: any, sink: any) => unknown;
	worktree?: (ctx: any) => unknown;
	sandbox?: (ctx: any) => unknown;
	mcpManage?: (ctx: any) => unknown;
	phone?: (ctx: any, phoneCall: any) => unknown;
};

function baseDeps() {
	return {
		agentDir: "/tmp/agent-dir",
		cwd: "/tmp/work",
		clientId: "c1",
		stateStore: {
			getSettingsSnapshot: () => ({ toolLazyLoading: true, toolOnDemandTools: [] }) as any,
			subscribeSettings: () => () => {},
		} as any,
		chatModes: { planModeOf: () => false, delegateModeOf: () => false } as any,
		presets: { agentPresetOf: () => undefined, permissionOf: () => undefined } as any,
		bashKills: {} as any,
		askWaiter: {} as any,
		approvalWaiter: {} as any,
		transport: { send: vi.fn() } as any,
		pluginTools: new PluginToolsBinder(() => undefined),
		pluginToolFilter: () => ({ tools: [] }) as any,
		langOf: () => "zh",
		getRuntime: () => ({ roots: ["/tmp/work"], publisher: { request: vi.fn() }, registry: { list: () => [] } }) as any,
		getFaces: () => ({ background: {} }) as any,
	};
}

function registry(hostTools?: Ports) {
	return createEngineSessionRegistry({
		...(baseDeps() as any),
		...(hostTools ? { hostTools: hostTools as any } : {}),
	});
}

function names(r: ReturnType<typeof registry>, conv: any): string[] {
	const options = (r as unknown as { options: { customToolsFor: (conv: any) => Array<{ name?: string }> } }).options;
	return options.customToolsFor(conv).map((t) => t.name ?? "");
}

const userConv = {
	id: "u1",
	meta: { kind: "user", cwd: "/tmp/work", clientId: "c1", title: "主对话", sessionFile: "/sessions/u1.jsonl" },
	setCompaction: () => true,
};

describe("宿主工具注册（schedule / present_files / skill）", () => {
	it("宿主接了端口：普通主对话拿到三个工具，且端口收到 cwd / 对话 id / 客户端 id / 转录地址", () => {
		const schedule = vi.fn(() => ({ name: "schedule" }));
		const presentFiles = vi.fn(() => ({ name: "present_files" }));
		const skill = vi.fn(() => ({ name: "skill" }));
		const r = registry({ schedule, presentFiles, skill });
		const got = names(r, userConv);
		expect(got).toEqual(expect.arrayContaining(["schedule", "present_files", "skill"]));
		for (const fn of [schedule, presentFiles, skill]) {
			expect(fn).toHaveBeenCalledTimes(1);
			const ctx = (fn.mock.calls[0] as unknown as [any])[0];
			expect(ctx.cwd).toBe("/tmp/work");
			expect(ctx.conversationId).toBe("u1");
			expect(ctx.clientId).toBe("c1");
			// 转录地址延迟读：开会话那一刻可能还没落盘。
			expect(ctx.sessionFile()).toBe("/sessions/u1.jsonl");
		}
	});

	it("浏览器两件由宿主提供定义、共用内核的 pageCall", () => {
		const browserScript = vi.fn(() => ({ name: "browser_script" }));
		const browserDesign = vi.fn(() => ({ name: "browser_design" }));
		const got = names(registry({ browserScript, browserDesign }), userConv);
		expect(got).toEqual(expect.arrayContaining(["browser_page", "browser_script", "browser_design"]));
		expect(browserScript).toHaveBeenCalledTimes(1);
		expect(typeof (browserScript.mock.calls[0] as unknown as [any, any])[1]).toBe("function");
	});

	it("claim_files / canvas 是对话级：主对话与子代理都拿得到（子代理正是并行跑的那批）", () => {
		const claimFiles = vi.fn(() => ({ name: "claim_files" }));
		const canvas = vi.fn(() => ({ name: "canvas" }));
		const r = registry({ claimFiles, canvas });
		expect(names(r, userConv)).toEqual(expect.arrayContaining(["claim_files", "canvas"]));
		const sub = names(r, { id: "s1", meta: { kind: "subagent", cwd: "/tmp/work", clientId: "c1" } });
		expect(sub).toEqual(expect.arrayContaining(["claim_files", "canvas"]));
		// 认领表要拿到对话身份（互斥靠 convId，展示靠 title）
		const ctx = (claimFiles.mock.calls[0] as unknown as [any])[0];
		expect(ctx.conversationId).toBe("u1");
		expect(ctx.title).toBe("主对话");
	});

	it("compact_context 挂给主对话与子代理，登记请求会关上压缩门", () => {
		const enqueued: unknown[] = [];
		const compactContext = vi.fn((_ctx: any, sink: any) => {
			sink.enqueue({ instructions: "i", focus: "f" });
			enqueued.push(sink.stats());
			return { name: "compact_context" };
		});
		const r = registry({ compactContext });
		expect(names(r, userConv)).toContain("compact_context");
		expect(
			names(r, { id: "s1", meta: { kind: "subagent", cwd: "/tmp/work", clientId: "c1" }, setCompaction: () => true }),
		).toContain("compact_context");
		// sink 两件都通：体量估算（没开会话 = 0 条）与排队回调。
		expect(enqueued[0]).toEqual({ messageCount: 0, estimatedTokens: 0 });
	});

	it("plan_update 只挂主对话，执行时写进计划真源（handlers().updatePlan）", async () => {
		const updatePlan = vi.fn(() => ({ steps: [], activeStepId: null, updatedAt: 0 }));
		const r = createEngineSessionRegistry({
			...(baseDeps() as any),
			getRuntime: () =>
				({
					roots: ["/tmp/work"],
					publisher: { request: vi.fn() },
					registry: { list: () => [] },
					handlers: () => ({ updatePlan }),
				}) as any,
		});
		const tools = (r as unknown as { options: { customToolsFor: (c: any) => Array<any> } }).options.customToolsFor(
			userConv,
		);
		const plan = tools.find((t) => t.name === "plan_update");
		expect(plan).toBeDefined();
		await plan.execute("c1", { steps: [{ id: "1", title: "t", status: "pending" }] }, undefined, undefined, {});
		expect(updatePlan).toHaveBeenCalledWith([{ id: "1", title: "t", status: "pending" }], undefined, "u1");
		// 子代理不写父对话的计划。
		const subTools = (r as unknown as { options: { customToolsFor: (c: any) => Array<any> } }).options.customToolsFor({
			id: "s1",
			meta: { kind: "subagent", cwd: "/tmp/work", clientId: "c1" },
		});
		expect(subTools.map((t) => t.name)).not.toContain("plan_update");
	});

	it("communicate 挂给主对话与子代理（Bot 执行不参与）", () => {
		const bundle = {
			host: {} as never,
			endpointOf: () => ({ id: "x", cwd: "/tmp/work" }),
		};
		const r = createEngineSessionRegistry({
			...baseDeps(),
			communication: bundle as never,
		});
		const userNames = names(r, userConv);
		expect(userNames).toContain("communicate");
		const subNames = names(r, { id: "s1", meta: { kind: "subagent", cwd: "/tmp/work", clientId: "c1" } });
		expect(subNames).toContain("communicate");
	});

	it("子代理不注册（不是稳定的汇报/呈现地址）；Bot 私聊可挂 schedule、不挂 skill", () => {
		const r = registry({ schedule: () => ({ name: "schedule" }), skill: () => ({ name: "skill" }) });
		const sub = names(r, { id: "s1", meta: { kind: "subagent", cwd: "/tmp/work", clientId: "c1" } });
		expect(sub).not.toContain("schedule");
		expect(sub).not.toContain("skill");
		// Bot 私聊有固定会话（`meta.botId`）、定时任务可以把报告投回这条私聊，
		// 所以它是稳定地址，`schedule` 照挂；`skill`（技能目录）仍只属于普通主对话。
		const bot = names(r, { id: "b1", meta: { kind: "bot", botId: "bot-1", cwd: "/tmp/work", clientId: "c1" } });
		expect(bot).toContain("schedule");
		expect(bot).not.toContain("skill");
	});

	it("工作树 / 沙盒 / MCP / 手机：只对普通主对话注册，手机共用内核的发起端", () => {
		const worktree = vi.fn(() => ({ name: "worktree" }));
		const sandbox = vi.fn(() => ({ name: "sandbox" }));
		const mcpManage = vi.fn(() => ({ name: "mcp_manage" }));
		const phone = vi.fn(() => ({ name: "phone" }));
		const r = registry({ worktree, sandbox, mcpManage, phone });
		expect(names(r, userConv)).toEqual(expect.arrayContaining(["worktree", "sandbox", "mcp_manage", "phone"]));
		// 手机工具拿到内核递进来的发起端（与 `browser_page` 的 pageCall 同一手法）。
		expect(typeof (phone.mock.calls[0] as unknown as [any, any])[1]).toBe("function");
		// 沙盒审批口也随上下文递进去（写回 / 销毁要问用户）。
		expect(typeof (sandbox.mock.calls[0] as unknown as [any])[0].askApproval).toBe("function");
		// 子代理 / Bot 私聊不注册：它们不是稳定的「把工作区切到哪 / 把哪台手机交给谁」的地址。
		const sub = names(r, { id: "s1", meta: { kind: "subagent", cwd: "/tmp/work", clientId: "c1" } });
		expect(sub).not.toContain("worktree");
		expect(sub).not.toContain("sandbox");
		expect(sub).not.toContain("mcp_manage");
		expect(sub).not.toContain("phone");
		const bot = names(r, { id: "b1", meta: { kind: "bot", botId: "bot-1", cwd: "/tmp/work", clientId: "c1" } });
		expect(bot).not.toContain("worktree");
		expect(bot).not.toContain("phone");
	});

	it("组合根真的把工作树 / 沙盒 / MCP / 手机端口接上了", () => {
		const index = readFileSync(join(__dirname, "../..", "server/index.ts"), "utf8");
		for (const factory of ["makeWorktreeTool(", "makeSandboxTool(", "makeMcpManageTool(", "makePhoneTool("]) {
			expect(index, factory).toContain(factory);
		}
	});

	it("宿主没接端口：不注册（不留空壳工具）", () => {
		const got = names(registry(), userConv);
		expect(got).not.toContain("schedule");
		expect(got).not.toContain("present_files");
		expect(got).not.toContain("skill");
	});

	it("组合根真的把端口接上了（漏接 = 工具永远不注册，开关成摆设）", () => {
		const root = join(__dirname, "../..");
		const assembly = readFileSync(join(root, "server/core/runtime/app/client-assembly.ts"), "utf8");
		expect(assembly).toContain("hostTools: options.hostTools");
		const index = readFileSync(join(root, "server/index.ts"), "utf8");
		expect(index).toContain("makeScheduleTool(");
		expect(index).toContain("store: () => scheduler");
		expect(index).toContain("makePresentFilesTool(");
		expect(index).toContain("makeSkillTool(");
		expect(index).toContain("makeBrowserScriptTool(");
		expect(index).toContain("makeBrowserDesignTool(");
	});
});
