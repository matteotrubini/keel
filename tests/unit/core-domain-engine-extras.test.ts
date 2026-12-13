import { describe, expect, it } from "vitest";
import { ClientRuntime } from "../../server/core/runtime/app/client-runtime.js";
import { createDispatchHandlers } from "../../server/core/runtime/app/dispatch-handlers.js";
import { createEngineExtrasHandlersFor } from "../../server/core/runtime/app/engine-extras-handlers.js";
import { CoreEngineNotReadyError } from "../../server/core/runtime/contracts/core-engine-errors.js";
import type { EnginePermissionModePort } from "../../server/core/runtime/contracts/engine-extras.js";
import type { ClockPort } from "../../server/core/runtime/contracts/ports.js";
import { createEngineExtrasHandlers } from "../../server/core/runtime/domains/engine-extras/index.js";
import {
	createDispatchSurfaceAdapter,
	DISPATCH_OPTIONAL_MEMBERS,
} from "../../server/core/runtime/adapters/wire/index.js";
import { DISPATCH_SURFACE } from "../../server/core/runtime/adapters/wire/dispatch-surface.js";
import type { ServerMessage } from "../../server/protocol.js";

function fakePermission(): EnginePermissionModePort & { modes: string[] } {
	const modes: string[] = [];
	return {
		modes,
		setMode: (mode) => {
			modes.push(mode);
			return Promise.resolve();
		},
	};
}

describe("domains/engine-extras · 引擎专属成员的转发", () => {
	it("setClaudePermissionMode 转到端口 setMode（只带模式名）", async () => {
		const permission = fakePermission();
		await createEngineExtrasHandlers({ permissionMode: () => permission }).setClaudePermissionMode("plan");
		expect(permission.modes).toEqual(["plan"]);
	});

	it("未注入端口：同步抛 CoreEngineNotReadyError（不是 rejected promise）", () => {
		const handlers = createEngineExtrasHandlers({});
		let thrown: unknown;
		try {
			handlers.setClaudePermissionMode("plan");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(CoreEngineNotReadyError);
		expect((thrown as Error).message).toContain("setClaudePermissionMode");
	});

	it("装配后分发表里的 setClaudePermissionMode 不再是兜底", async () => {
		const permission = fakePermission();
		const surface = createDispatchSurfaceAdapter({
			cwd: "/w",
			workspaceRoots: ["/w"],
			...createEngineExtrasHandlersFor({
				options: { enginePermissionMode: () => permission },
			}),
		});
		await surface.setClaudePermissionMode?.("acceptEdits");
		expect(permission.modes).toEqual(["acceptEdits"]);
	});

	it("ClientRuntime 把 thunk 交给 setClaudePermissionMode（连接上就是真转发，不是兜底）", async () => {
		const clock: ClockPort = { now: () => 1, after: () => () => {} };
		const sent: ServerMessage[] = [];
		const permission = fakePermission();
		const runtime = new ClientRuntime({
			clientId: "cl-1",
			cwd: "/w",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: false }),
			clock,
			transport: { send: (msg: ServerMessage) => void sent.push(msg), isClosed: () => false },
			enginePermissionMode: () => permission,
		});
		const cs = runtime.handlers();
		await cs.setClaudePermissionMode?.("plan");
		expect(permission.modes).toEqual(["plan"]);
	});

	it("分发表里没有任何必需成员落到适配器兜底（可选成员可按需省略）", () => {
		const clock: ClockPort = { now: () => 1, after: () => () => {} };
		const runtime = new ClientRuntime({
			clientId: "cl-1",
			cwd: "/w",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: false }),
			clock,
			transport: { send: () => {}, isClosed: () => false },
		});
		const { handlers } = createDispatchHandlers(runtime);
		const optionalSet = new Set<string>(DISPATCH_OPTIONAL_MEMBERS);
		const missingRequired = DISPATCH_SURFACE.filter(
			(member) => !optionalSet.has(member) && handlers[member] === undefined,
		);
		expect(missingRequired).toEqual([]);
		// 成员总数是手数出来的快照：新增/删除 `DispatchSession` 成员就改这里（不是魔法值，是提醒）。
		expect(DISPATCH_SURFACE.length).toBe(186);
	});
});
