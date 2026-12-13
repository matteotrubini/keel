import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreUiBridges, createCoreUiBridge } from "../../server/core-ui-bridge-adapter.js";
import { WebUIContext } from "../../server/webui-context.js";
import type { ServerMessage } from "../../server/core/runtime/protocol.js";
import { UiDialogTable } from "../../server/core/runtime/domains/ui-bridge/dialogs.js";
import { UiOverlayTable } from "../../server/core/runtime/domains/ui-bridge/overlays.js";

const dirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ui-bridge-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tables() {
	return { dialogs: new UiDialogTable({ emit: () => {} }), overlays: new UiOverlayTable() };
}

describe("宿主 UI 桥适配器（core-ui-bridge-adapter）", () => {
	it("dialogs / overlays 直通宿主那份表（内核 handler 与宿主 UI 上下文同一实例）", async () => {
		const webUi = tables();
		const port = createCoreUiBridge({ webUi, agentDir: tempDir() });
		expect(port.dialogs).toBe(webUi.dialogs);
		expect(port.overlays).toBe(webUi.overlays);

		const opened = port.dialogs.open("input", "名字", [""]);
		const [pending] = port.dialogs.pending();
		port.dialogs.resolve(pending.id, "pi");
		await expect(opened).resolves.toBe("pi");
	});

	it("installCli：走宿主注入的进程口，装完把探针缓存清掉（不再返回旧的 false）", async () => {
		const webUi = tables();
		let installed = false;
		let runs = 0;
		let invalidated = 0;
		const port = createCoreUiBridge({
			webUi,
			agentDir: tempDir(),
			isCliInstalled: () => installed,
			runInstall: async () => {
				runs += 1;
				installed = true;
				return { ok: true, code: 0, output: "added 1 package" };
			},
			invalidateProbe: () => {
				invalidated += 1;
			},
		});

		expect(port.probe().piAgentInstalled).toBe(false);
		const result = await port.installCli();
		expect(result).toEqual({ ok: true, code: 0, output: "added 1 package" });
		expect(runs).toBe(1);
		expect(invalidated).toBe(1);
		// 缓存已失效 → 立刻能读到真值
		expect(port.probe().piAgentInstalled).toBe(true);
	});

	it("probe：已配置 = 有可用模型 或 auth.json / models.json 有内容", () => {
		const agentDir = tempDir();
		const webUi = tables();
		const bare = createCoreUiBridge({ webUi, agentDir });
		expect(bare.probe().piConfigured).toBe(false);

		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { key: "k" } }));
		expect(createCoreUiBridge({ webUi, agentDir }).probe().piConfigured).toBe(true);

		const modelsDir = tempDir();
		writeFileSync(join(modelsDir, "models.json"), JSON.stringify({ providers: { local: {} } }));
		expect(createCoreUiBridge({ webUi, agentDir: modelsDir }).probe().piConfigured).toBe(true);

		// 模型运行时手里有可用模型也算已配置（宿主注入的判定优先）
		expect(createCoreUiBridge({ webUi, agentDir, hasAvailableModels: () => true }).probe().piConfigured).toBe(true);
	});

	it("probe：`pi` 在 PATH 上 = 已安装（便携版恒真），每条桥各自 10s 缓存", () => {
		const webUi = tables();
		const binDir = tempDir();
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, process.platform === "win32" ? "pi.cmd" : "pi"), "");

		const previousPath = process.env.PATH;
		const previousPortable = process.env.PI_PORTABLE;
		try {
			process.env.PATH = binDir;
			delete process.env.PI_PORTABLE;
			const port = createCoreUiBridge({ webUi });
			expect(port.probe().piAgentInstalled).toBe(true);

			// 缓存命中：PATH 变了也不会立刻翻（10s TTL 是老口径）
			process.env.PATH = tempDir();
			expect(port.probe().piAgentInstalled).toBe(true);
			// 新实例没有缓存 → 读到新 PATH
			expect(createCoreUiBridge({ webUi }).probe().piAgentInstalled).toBe(false);

			process.env.PI_PORTABLE = "1";
			expect(createCoreUiBridge({ webUi }).probe().piAgentInstalled).toBe(true);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			if (previousPortable === undefined) delete process.env.PI_PORTABLE;
			else process.env.PI_PORTABLE = previousPortable;
		}
	});

	it("CoreUiBridges：一个客户端一份（同一个 clientId 复用，断开后可丢弃）", () => {
		const bridges = new CoreUiBridges({ agentDir: tempDir() });
		const first = bridges.portOf("client-1", tables());
		expect(bridges.portOf("client-1", tables())).toBe(first);
		const second = bridges.portOf("client-2", tables());
		expect(second).not.toBe(first);
		expect(bridges.size()).toBe(2);

		bridges.forget("client-1");
		expect(bridges.size()).toBe(1);
		expect(bridges.portOf("client-1", tables())).not.toBe(first);
	});

	it("issue #1035：WebUIContext 接通 activeConversationId 后，uiContextFor.setStatus/setWidget 正常下发并支持切换刷新、重连同步与销毁清理", () => {
		let active: string | null = "conv-1";
		const frames: ServerMessage[] = [];
		const webUi = new WebUIContext((msg) => frames.push(msg), {
			activeConversationId: () => active,
		});
		const bridges = new CoreUiBridges({ agentDir: tempDir() });
		let disposed = false;
		const port = bridges.portOf("client-1", webUi, () => {
			disposed = true;
		});

		const extUi1 = port.uiContextFor?.("conv-1") as {
			setStatus: (key: string, text: string | undefined) => void;
			setWidget: (key: string, content: string[]) => void;
		};
		extUi1.setStatus("test-ext", "hello");
		extUi1.setWidget("panel", ["line-1"]);

		expect(frames.filter((m) => m.type === "statuses").at(-1)).toEqual({
			type: "statuses",
			statuses: [{ key: "test-ext", text: "hello" }],
		});
		expect(frames.filter((m) => m.type === "widgets").at(-1)).toEqual({
			type: "widgets",
			widgets: [{ key: "panel", lines: ["line-1"] }],
		});

		// 切换到没有 status/widget 的对话：refresh() 推空数组清空前端面板
		active = "conv-2";
		port.refresh?.();
		expect(frames.filter((m) => m.type === "statuses").at(-1)).toEqual({ type: "statuses", statuses: [] });
		expect(frames.filter((m) => m.type === "widgets").at(-1)).toEqual({ type: "widgets", widgets: [] });

		// 切回 conv-1 并模拟重连 syncCurrent()
		active = "conv-1";
		port.refresh?.();
		const countBeforeSync = frames.length;
		port.syncCurrent?.();
		const synced = frames.slice(countBeforeSync);
		expect(synced.find((m) => m.type === "statuses")).toEqual({
			type: "statuses",
			statuses: [{ key: "test-ext", text: "hello" }],
		});
		expect(synced.find((m) => m.type === "widgets")).toEqual({
			type: "widgets",
			widgets: [{ key: "panel", lines: ["line-1"] }],
		});

		// 会话结束（内核 onClosed）→ 宿主沿端口释放，条目到此为止
		port.releaseConversation?.("conv-1");
		expect(frames.filter((m) => m.type === "statuses").at(-1)).toEqual({ type: "statuses", statuses: [] });
		expect(frames.filter((m) => m.type === "widgets").at(-1)).toEqual({ type: "widgets", widgets: [] });
		// 释放后重连同步不会再把它推回来（唯一副本已经收回，而不是“等下次轮询才消失”）
		const beforeResync = frames.length;
		port.syncCurrent?.();
		expect(frames.slice(beforeResync).filter((m) => m.type === "statuses")).toEqual([]);

		// dispose() 清理桥梁缓存并回调宿主清理
		port.dispose?.();
		expect(disposed).toBe(true);
		expect(bridges.size()).toBe(0);
	});
});
