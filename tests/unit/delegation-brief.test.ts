/**
 * 派单 brief 的单源（`server/core/runtime/delegation-brief.ts`）与 `conversation` 的接入点。
 * 覆盖三件事：六段校验（含「brief 必须点名模板」）、提示词渲染、以及不进 spawn 主路径。
 */
import { describe, expect, it, vi } from "vitest";
import {
	buildDelegationPrompt,
	normalizeDelegationBrief,
	validateDelegationBrief,
} from "../../server/core/runtime/delegation-brief.js";
import { makeSubagentTool, type SubagentSnapshot, type SubagentToolHost } from "../../server/core/runtime/subagents.js";
import { testSettleWaiter } from "../helpers/subagent-settle.js";

const BRIEF = {
	task: "Evaluate the caching strategy for the new API layer in detail.",
	expected_outcome: "A ranked list of options with trade-offs and a recommendation.",
	required_tools: "read, grep",
	must_do: "Read the API layer code first; cite file paths.",
	must_not_do: "Do not edit files; analysis only.",
	context: "Repo uses layered architecture; see AGENTS.md.",
};

function setup(usableTemplates: string[] = ["oracle"]) {
	const children = new Map<string, SubagentSnapshot>();
	const spawn = vi.fn(async (prompt: string, type: string, _cwd: string, templateName?: string) => {
		const id = `sa-${children.size + 1}`;
		children.set(id, {
			convId: id,
			executionId: `exec-${id}`,
			parentId: "parent",
			type,
			title: templateName ?? "child",
			prompt,
			state: "running",
			streaming: true,
			messageCount: 0,
			output: "",
		});
		return id;
	});
	const host: SubagentToolHost = {
		spawnSubagent: spawn as unknown as SubagentToolHost["spawnSubagent"],
		getSubagent: (id) => children.get(id),
		listSubagents: () => [...children.values()],
		steerSubagent: vi.fn(async () => ({ state: "queued" as const })),
		stopSubagent: vi.fn(async () => {}),
		handoffSubagent: vi.fn(async () => {}),
		listTemplates: () => usableTemplates.map((name) => ({ name, description: name })),
		isTemplateUsable: (name: string) => usableTemplates.includes(name),
		waitForSubagentSettle: testSettleWaiter(),
	};
	const tool = makeSubagentTool(
		host,
		() => "en",
		() => "parent",
	);
	const call = (params: unknown) => tool.execute!("call", params as never, undefined, undefined, { cwd: "." } as any);
	return { call, spawn };
}

const textOf = (result: unknown): string =>
	((result as { content?: Array<{ type: string; text?: string }> }).content ?? [])
		.map((c) => (c.type === "text" ? (c.text ?? "") : ""))
		.join("\n");

describe("delegation brief — 纯函数", () => {
	it("脏参数不抛错：null / 非字符串字段一律归一成空串", () => {
		expect(normalizeDelegationBrief(null).task).toBe("");
		expect(normalizeDelegationBrief({ task: 42, must_do: "x" })).toMatchObject({ task: "", must_do: "x" });
	});

	it("六段齐全才放行；TASK 太短要点名是哪一段", () => {
		expect(validateDelegationBrief(BRIEF)).toBeNull();
		const tooShort = validateDelegationBrief({ ...BRIEF, task: "look at cache" })!;
		expect(tooShort).toContain("TASK");
		expect(tooShort).toContain("20");
	});

	it("提示词带模板名与六段标题，末尾收口要求先验证再汇报", () => {
		const prompt = buildDelegationPrompt(BRIEF, "oracle", "en");
		for (const heading of [
			"## TASK",
			"## EXPECTED OUTCOME",
			"## REQUIRED TOOLS",
			"## MUST DO",
			"## MUST NOT DO",
			"## CONTEXT",
		]) {
			expect(prompt).toContain(heading);
		}
		expect(prompt.startsWith("# oracle: ")).toBe(true);
		expect(prompt).not.toMatch(/\{[\w.]+\}/);
	});
});

describe("conversation(action=spawn) 的 brief 分支", () => {
	it("brief + template → 结构化提示词进子代理，type 标记为 delegate", async () => {
		const { call, spawn } = setup();
		const result = await call({ action: "spawn", template: "oracle", brief: BRIEF });
		expect(spawn).toHaveBeenCalledTimes(1);
		const [prompt, type, , templateName] = spawn.mock.calls[0]!;
		expect(prompt).toContain("## MUST NOT DO");
		expect(prompt).toContain(BRIEF.must_not_do);
		expect(type).toBe("delegate");
		expect(templateName).toBe("oracle");
		expect(textOf(result)).toContain("sa-1");
	});

	it("brief 必须点名模板：内置模板里就有叫 delegate 的，不能靠 type 回落", async () => {
		// `delegate` 确实是内置模板名（`subagent-templates.ts`），所以这条回落最容易静默生效。
		const { call, spawn } = setup(["oracle", "delegate"]);
		const result = await call({ action: "spawn", brief: BRIEF });
		expect(spawn).not.toHaveBeenCalled();
		expect(textOf(result)).toContain("template");
	});

	it("brief 不合格 → 打回且不启动子代理", async () => {
		const { call, spawn } = setup();
		const result = await call({ action: "spawn", template: "oracle", brief: { ...BRIEF, must_not_do: "" } });
		expect(spawn).not.toHaveBeenCalled();
		expect(textOf(result)).toContain("MUST NOT DO");
	});

	it("brief 与扇出互斥：tasks[] 各自给 prompt", async () => {
		const { call, spawn } = setup();
		const result = await call({ action: "spawn", brief: BRIEF, tasks: [{ prompt: "a task here" }] });
		expect(spawn).not.toHaveBeenCalled();
		expect(textOf(result)).toContain("brief");
	});

	it("不给 brief 时 prompt 路径完全不受影响（自由派单与无模板派发照旧）", async () => {
		const { call, spawn } = setup();
		await call({ action: "spawn", prompt: "free-form work" });
		const [prompt, type, , templateName] = spawn.mock.calls[0]!;
		expect(prompt).toBe("free-form work");
		expect(type).toBe("general");
		expect(templateName).toBeUndefined();
	});
});
