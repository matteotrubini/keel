import { Type } from "typebox";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	PI_HOST_OWNED_BUILTIN_EXTENSIONS,
	PI_SESSION_BUILTIN_EXTENSIONS,
	piAllBuiltinExtensions,
	piSessionBuiltinExtensions,
} from "../../server/core/runtime/adapters/sdk/pi-builtin-extensions.js";
import { openTurnSession } from "../../server/core/runtime/adapters/sdk/session-opener.js";
import { applyAgentToolsGating } from "../../server/core/runtime/tool-catalog.js";
import { getSdkBuiltinExtensionFactories } from "../../server/sdk-builtin-extensions.js";

/**
 * #1133：pi 1.8 起 `codemode` / `tool-search`（以及 `mcp`）都是**内置扩展**，只有 pi CLI 会把它们
 * 放进 `extensionFactories`。宿主不装时：会话里没有 `codemode` 也没有 `tool_search`，而 MCP 工具默认
 * 就是 `exposure: "codemode"`（与 pi 同口径）、`deferred` 又靠 `tool_search` —— 服务器连上了、工具
 * 注册了，模型却没有调用路径。
 *
 * 这组用例钉四件事：
 * 1. 清单只有一个来源（pi 自己的 `builtInExtensions`），宿主只决定装哪几个；
 * 2. 会话只装 `codemode` + `tool-search`（`mcp` 与 `llama.cpp` 都不装，行为面最小）；
 * 3. 真建会话后这两个工具确实在；
 * 4. 门控把 MCP 工具移出活跃集之后，**它们仍有调用路径**（这才是 `exposure` 的意义）。
 */

const tempDirs: string[] = [];
async function makeTempDir(prefix = "pi-builtin-ext-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}
afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("pi 内置扩展：清单单一来源", () => {
	it("清单来自 pi 自己的 builtInExtensions，宿主只剔除 mcp", async () => {
		const all = await piAllBuiltinExtensions();
		const names = all.map((entry) => entry.name);
		expect(names).toContain("codemode");
		expect(names).toContain("tool-search");
		expect(names).toContain("llama.cpp");
		for (const owned of PI_HOST_OWNED_BUILTIN_EXTENSIONS) expect(names).not.toContain(owned);
		for (const entry of all) {
			expect(entry.builtin).toBe(true);
			expect(typeof entry.factory).toBe("function");
		}
		// `replaceable` 是 pi 给的语义（第三方扩展注册同名工具/命令时顶替内置），别自己改口径。
		expect(all.find((entry) => entry.name === "codemode")?.replaceable).toBe(true);
	});

	it("会话只装 MCP 暴露语义那两个：codemode / tool-search", async () => {
		expect([...PI_SESSION_BUILTIN_EXTENSIONS].sort()).toEqual(["codemode", "tool-search"]);
		const session = await piSessionBuiltinExtensions();
		expect(session.map((entry) => entry.name).sort()).toEqual(["codemode", "tool-search"]);
		// 没捎带行为面：llama.cpp（模型 provider）与 mcp（宿主桥独占）都不在会话名单里。
		expect(session.map((entry) => entry.name)).not.toContain("llama.cpp");
		expect(session.map((entry) => entry.name)).not.toContain("mcp");
	});

	it("服务端库存投影与清单同源：列全部、同名同工厂、只多一个 hidden", async () => {
		const [all, inventory] = await Promise.all([piAllBuiltinExtensions(), getSdkBuiltinExtensionFactories()]);
		expect(inventory.map((entry) => entry.name)).toEqual(all.map((entry) => entry.name));
		for (const [index, entry] of inventory.entries()) {
			expect(entry.hidden).toBe(true);
			expect(entry.factory).toBe(all[index].factory);
		}
	});
});

describe("pi 内置扩展：真建会话", () => {
	it("会话里有 codemode / tool_search，且没有宿主接管的 mcp 扩展", async () => {
		const cwd = await makeTempDir();
		const agentDir = await makeTempDir();
		const opened = await openTurnSession({ cwd, agentDir });
		try {
			const session = opened.session as unknown as {
				getAllTools?: () => Array<{ name: string }>;
				getToolDefinition?: (name: string) => unknown;
			};
			const names = (session.getAllTools?.() ?? []).map((tool) => tool.name);
			expect(names).toContain("codemode");
			expect(names).toContain("tool_search");
			// pi 的 mcp 扩展会注册这几个资源工具；它没加载 = 连接方只有宿主桥，不会双连。
			expect(names).not.toContain("list_mcp_resources");
			expect(typeof session.getToolDefinition?.("codemode")).toBe("object");
		} finally {
			opened.dispose();
		}
	});

	/**
	 * MCP 工具从桥进来是 `customTools`（命名空间 `mcp__<服务器>`、默认 `codemode` 暴露）。
	 * 门控把非 `direct` 的它们从活跃集里拿掉是**故意的**：它们只能被 codemode 脚本 /
	 * tool_search 按需加载来调。这条用例钉住「拿掉之后确实还有路」。
	 */
	it("codemode / deferred 暴露的 MCP 工具被门控拿掉后仍有调用路径", async () => {
		const cwd = await makeTempDir();
		const agentDir = await makeTempDir();
		const mcpTool = (name: string, exposure: "codemode" | "deferred") => ({
			name,
			description: `${name} 描述`,
			parameters: Type.Unsafe<Record<string, unknown>>({ type: "object", properties: {} }),
			exposure,
			namespace: { name: "mcp__demo", description: "demo MCP" },
			execute: async () => "ok",
		});
		const opened = await openTurnSession({
			cwd,
			agentDir,
			customTools: [mcpTool("mcp__demo__echo", "codemode"), mcpTool("mcp__demo__slow", "deferred")],
		});
		try {
			const session = opened.session as unknown as Parameters<typeof applyAgentToolsGating>[0];
			applyAgentToolsGating(session, [], "standard");
			const active = session.getActiveToolNames();
			expect(active).toContain("codemode");
			// 有 `deferred` 时自动拉起 tool_search（否则按需加载没有入口）。
			expect(active).toContain("tool_search");
			expect(active).not.toContain("mcp__demo__echo");
			expect(active).not.toContain("mcp__demo__slow");
			// 用户关掉 codemode 开关就是真的关掉。
			applyAgentToolsGating(session, ["codemode"], "standard");
			expect(session.getActiveToolNames()).not.toContain("codemode");
		} finally {
			opened.dispose();
		}
	});
});
