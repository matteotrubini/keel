/**
 * 沙盒载体的守卫：**IO 锁在副本里、执行一律拒绝**，且接线后能力位与服务都换过来。
 *
 * 为什么值得守：沙盒是唯一"看起来像普通工作区但不是"的地方。IO 漏一个入口 → 能读写宿主源码；
 * exec 不拒绝 → 绕过宿主「无 OS 隔离不得执行」的红线（`docs/architecture-sandbox.md`）。
 * 这两件事都不会报错，只会安静地越界。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PluginHost, SandboxExecRefusedError, type ExecutionBackend } from "../../keel-engine/src/index.js";
import { createSandboxBackend } from "../../server/keel-engine/keel-sandbox-backend.js";
import { buildKeelProfile } from "../../server/keel-engine/keel-profile.js";
import { buildKeelPlan } from "../../server/keel-engine/keel-plan.js";
import { startKeelEngine } from "../../server/keel-engine/keel-engine.js";
import { deriveKeelCapabilities } from "../../server/keel-engine/keel-capabilities.js";
import { isInsideRoots } from "../../server/path-boundary.js";

/** 装配入口要求的运行时参数：这些测试只关心装配结果，所以门禁全关、槽位全空。 */
const quiet = {
	planMode: false,
	delegateMode: false,
	slots: { soul: () => "", planMode: () => "", delegateMode: () => "" },
};

let root = "";
let outside = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "keel-sandbox-root-"));
	outside = mkdtempSync(join(tmpdir(), "keel-sandbox-outside-"));
	writeFileSync(join(root, "a.txt"), "inside", "utf8");
	writeFileSync(join(outside, "secret.txt"), "outside", "utf8");
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
});

const backend = () =>
	createSandboxBackend({
		root,
		pathGuard: (target) => isInsideRoots(target, [root]),
	});

function plan(sandboxRoot?: string) {
	return buildKeelPlan({
		cwd: sandboxRoot ?? process.cwd(),
		hostTools: () => [],
		...(sandboxRoot ? { sandboxRoot } : {}),
		approvals: { decide: () => ({ allow: true }), cancelAll: () => {} } as never,
		subagents: { callbacks: () => ({}) } as never,
		leases: { claim: () => null } as never,
		session: () => null,
		host: () => null,
		model: () => null,
		sink: () => null,
	});
}

describe("sandbox backend", () => {
	it("reports the sandbox kind and keeps file tools inside the managed copy", async () => {
		const b = backend();
		expect(b.kind).toBe("sandbox");
		expect(b.cwd).toBe(root);

		await expect(b.readFile(join(root, "a.txt"))).resolves.toBe("inside");
		await b.writeFile(join(root, "b.txt"), "written");
		expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("written");
		expect((await b.listDir(root)).map((e) => e.name).sort()).toEqual(["a.txt", "b.txt"]);

		// 副本外一个字节都碰不到（含 `..` 逃逸与绝对路径）。
		await expect(b.readFile(join(outside, "secret.txt"))).rejects.toThrow();
		await expect(b.readFile(join(root, "..", "x"))).rejects.toThrow();
		await expect(b.writeFile(join(outside, "leak.txt"), "x")).rejects.toThrow();
		await expect(b.listDir(outside)).rejects.toThrow();
	});

	it("refuses to execute anything, with a named error instead of an exit code", async () => {
		const b = backend();
		await expect(b.exec("rm -rf /")).rejects.toBeInstanceOf(SandboxExecRefusedError);
		await expect(b.exec("ls")).rejects.toMatchObject({ code: "sandbox_exec_refused" });
	});

	it("accepts an OS-isolated runner later without touching the upper layers", async () => {
		const calls: string[] = [];
		const withRunner = createSandboxBackend({
			root,
			pathGuard: (target) => isInsideRoots(target, [root]),
			exec: async (command) => {
				calls.push(command);
				return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false, aborted: false };
			},
		});
		expect(await withRunner.exec("npm test")).toMatchObject({ exitCode: 0, stdout: "ok" });
		expect(calls).toEqual(["npm test"]);
	});

	it("replaces the exec-backend row and flips the sandboxes capability", async () => {
		const withSandbox = plan(root);
		const host = await startKeelEngine(withSandbox, quiet).then((e) => e.host);
		await host.start();
		try {
			const active = host.get("execBackend") as ExecutionBackend;
			expect(active.kind).toBe("sandbox");
			expect(host.dump().plugins.filter((row) => row.id === "exec-backend")).toHaveLength(1);
		} finally {
			await host.dispose();
		}

		const services = ["execBackend", "tools", "transport"];
		expect(deriveKeelCapabilities({ tools: [], services, backends: ["local", "sandbox"] }).sandboxes).toBe(true);
		expect(deriveKeelCapabilities({ tools: [], services, backends: ["local"] }).sandboxes).toBe(false);
		// 沙盒不等于远程：`remoteSsh` 不该被顺带点亮。
		expect(deriveKeelCapabilities({ tools: [], services, backends: ["local", "sandbox"] }).remoteSsh).toBe(false);
	});

	it("lets the remote backend win when both are configured, and rejects a double override at profile level", async () => {
		const planWithBoth = buildKeelPlan({
			cwd: root,
			hostTools: () => [],
			sandboxRoot: root,
			remote: {
				uri: "ssh://deploy@example.com/srv/app",
				root: "/srv/app",
				transport: {
					execInWorkspace: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
					sftpReadFile: async () => ({ data: Buffer.from(""), size: 0 }),
					sftpWriteFile: async () => {},
					sftpReaddir: async () => [],
					sftpStat: async () => ({ isDirectory: true, isFile: false, size: 0, mtime: 0 }),
				},
			},
			approvals: { decide: () => ({ allow: true }), cancelAll: () => {} } as never,
			subagents: { callbacks: () => ({}) } as never,
			leases: { claim: () => null } as never,
			session: () => null,
			host: () => null,
			model: () => null,
			sink: () => null,
		});
		// 远程优先（沙盒不参与）：计划层不会把两者都塞进 patch。
		const host = await startKeelEngine(planWithBoth, quiet).then((e) => e.host);
		await host.start();
		try {
			expect((host.get("execBackend") as ExecutionBackend).kind).toBe("ssh");
		} finally {
			await host.dispose();
		}

		// profile 层是最后一道闸：两个载体同时给必须装配期报错（静默取一个会让边界承诺落空）。
		expect(() =>
			buildKeelProfile({
				cwd: root,
				pathGuard: () => true,
				hostTransport: true,
				planGate: null,
				delegateGate: null,
				hostToolSource: { plugin: { id: "host-tools", apply: () => {} } as never, sync: () => {} } as never,
				remoteBackend: { id: "exec-backend", apply: () => {} },
				sandboxBackend: { id: "exec-backend", apply: () => {} },
				hooks: {
					onPromoteTools: () => {},
					subagent: {} as never,
					decideApproval: () => ({ allow: true }),
					askUser: async () => ({}),
				},
			} as never),
		).toThrow(/mutually exclusive/);
	});
});
