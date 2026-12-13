/**
 * 提示词组装的单测：它现在是纯函数（`server/keel-engine/keel-prompt.ts`），不需要启动会话就能测。
 *
 * 这里守的是「设置 → 提示词」的口径：替换模式、追加模式、禁用 token、延迟加载目录、上下文/技能区块。
 * 这些以前埋在 1017 行的驱动里，只能靠端到端用例间接覆盖。
 */
import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../../keel-engine/src/index.js";
import { buildKeelPrompt, collectPromptToolSnapshot } from "../../server/keel-engine/keel-prompt.js";

const FALLBACK = [
	{ name: "read", description: "Read UTF-8 text content of a file." },
	{ name: "write", description: "Create or overwrite a UTF-8 file." },
	{ name: "bash", description: "Execute a shell command in the workspace." },
	{ name: "codemode", description: "Execute async JS in a QuickJS WASM sandbox." },
	{ name: "tool_search", description: "Search and activate deferred tools." },
];

const CONTEXT = {
	contextFiles: [{ path: "/repo/AGENTS.md", content: "项目专属指令：不要用 lodash。" }],
	appendFiles: ["追加指令：回复用中文。"],
};

const SKILLS = [
	{ name: "last30days", description: "Research the last 30 days.", filePath: "/repo/.pi/skills/last30days" },
];

describe("keel prompt assembly", () => {
	it("filters the tool snapshot by policy when the registry is absent", () => {
		const snapshot = collectPromptToolSnapshot({
			policy: { disabled: ["bash"], onDemand: ["tool_search"], codemodeOnly: true },
			fallback: FALLBACK,
		});
		// fallback 的快照是全量（片段目录用），生效 schema 只留 codemode/tool_search 且尊重禁用。
		expect(snapshot.known).toEqual(FALLBACK);
		expect(snapshot.active.map((t) => t.name)).toEqual(["codemode"]);
	});

	it("prefers the live registry over the fallback descriptions", () => {
		const registry = new ToolRegistry();
		registry.register({
			name: "read",
			description: "live read",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			capabilities: ["fs:read"],
			execute: async () => ({ content: [] }),
		});
		registry.register({
			name: "write",
			description: "live write",
			parameters: { type: "object", properties: {} },
			capabilities: ["fs:write"],
			execute: async () => ({ content: [] }),
		});
		const snapshot = collectPromptToolSnapshot({
			registry,
			policy: { disabled: ["write"] },
			fallback: FALLBACK,
		});
		expect(snapshot.known.map((t) => t.description)).toEqual(["live read", "live write"]);
		expect(snapshot.active.map((t) => t.name)).toEqual(["read"]);
	});

	it("renders context / skills / tools into the default template", () => {
		const snapshot = collectPromptToolSnapshot({ policy: {}, fallback: FALLBACK });
		const state = buildKeelPrompt({ settings: {}, cwd: "/repo", tools: snapshot, context: CONTEXT, skills: SKILLS });

		expect(state.effectiveSystemPrompt).toContain("不要用 lodash");
		expect(state.effectiveSystemPrompt).toContain("追加指令：回复用中文。");
		expect(state.effectiveSystemPrompt).toContain("last30days");
		expect(state.effectiveSystemPrompt).toContain("Current working directory: /repo");
		expect(state.promptSourceDefaults.tools).toContain("read");
		expect(state.toolsSchema).toContain("## read");
		expect(state.promptSourceDefaults.context).toContain("AGENTS.md");
	});

	it("honors promptMode=replace, custom prompts, and disabled tokens", () => {
		const snapshot = collectPromptToolSnapshot({ policy: {}, fallback: FALLBACK });
		const replaced = buildKeelPrompt({
			settings: { promptMode: "replace", customSystemPrompt: "只用这一句。" },
			cwd: "/repo",
			tools: snapshot,
			context: CONTEXT,
			skills: SKILLS,
		});
		expect(replaced.effectiveSystemPrompt).toBe("只用这一句。");

		const appended = buildKeelPrompt({
			settings: { customSystemPrompt: "补充一句。" },
			cwd: "/repo",
			tools: snapshot,
			context: CONTEXT,
			skills: SKILLS,
		});
		expect(appended.effectiveSystemPrompt.endsWith("补充一句。")).toBe(true);
		expect(appended.effectiveSystemPrompt).toContain("不要用 lodash");

		const noContext = buildKeelPrompt({
			settings: { promptDisabled: ["context"] },
			cwd: "/repo",
			tools: snapshot,
			context: CONTEXT,
			skills: SKILLS,
		});
		expect(noContext.effectiveSystemPrompt).not.toContain("不要用 lodash");
	});

	it("passes lazy tool catalogs through to the section texts", () => {
		const snapshot = collectPromptToolSnapshot({ policy: {}, fallback: FALLBACK });
		const state = buildKeelPrompt({
			settings: { toolLazyLoading: true, toolOnDemandTools: ["tool_search", "bash"] },
			cwd: "/repo",
			disabledTools: ["bash"],
			tools: snapshot,
			context: CONTEXT,
			skills: SKILLS,
		});
		// 目录里只能出现未被禁用的按需工具。
		expect(state.promptSourceDefaults.tools).toContain("tool_search");
		expect(state.promptSourceDefaults.tools).not.toContain("bash");
	});
});
