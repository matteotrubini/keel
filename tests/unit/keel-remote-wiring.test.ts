/**
 * 远程载体的接线守卫：**换载体要真的换掉那一行**，能力位随之变真。
 *
 * 为什么值得守：`remoteSsh` 能力位是"远程工作区可执行"的唯一对外承诺。装配里用 insert 而不是
 * replace，两个载体就会同时在场（读本地、执行远程）；忘了把 `backends` 传进推导，开关会一直关着。
 * 两条都不会报错，只会安静地不工作。
 */
import { describe, expect, it } from "vitest";
import { PluginHost, type ExecutionBackend } from "../../keel-engine/src/index.js";
import { buildKeelPlan } from "../../server/keel-engine/keel-plan.js";
import { startKeelEngine } from "../../server/keel-engine/keel-engine.js";
import { deriveKeelCapabilities } from "../../server/keel-engine/keel-capabilities.js";
import type { RemoteSshTransport } from "../../server/keel-engine/keel-ssh-backend.js";

/** 装配入口要求的运行时参数：这些测试只关心装配结果，所以门禁全关、槽位全空。 */
const quiet = {
	planMode: false,
	delegateMode: false,
	slots: { soul: () => "", planMode: () => "", delegateMode: () => "" },
};

const URI = "ssh://deploy@example.com:22/srv/app";
const transport: RemoteSshTransport = {
	execInWorkspace: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
	sftpReadFile: async () => ({ data: Buffer.from(""), size: 0 }),
	sftpWriteFile: async () => {},
	sftpReaddir: async () => [],
	sftpStat: async () => ({ isDirectory: true, isFile: false, size: 0, mtime: 0 }),
};

function plan(remote?: { uri: string; root: string; transport: RemoteSshTransport }) {
	return buildKeelPlan({
		cwd: remote ? remote.root : process.cwd(),
		hostTools: () => [],
		...(remote ? { remote } : {}),
		approvals: { decide: () => ({ allow: true }), cancelAll: () => {} } as never,
		subagents: { callbacks: () => ({}) } as never,
		leases: { claim: () => null } as never,
		session: () => null,
		host: () => null,
		model: () => null,
		sink: () => null,
	});
}

describe("remote ssh wiring", () => {
	it("keeps the local backend when no remote workspace is configured", async () => {
		const host = await startKeelEngine(plan(), quiet).then((e) => e.host);
		await host.start();
		try {
			const backend = host.get("execBackend") as ExecutionBackend;
			expect(backend.kind).toBe("local");
			expect(host.dump().plugins.filter((row) => row.id === "exec-backend")).toHaveLength(1);
		} finally {
			await host.dispose();
		}
	});

	it("replaces the backend row (not adds one) and flips remoteSsh", async () => {
		const withRemote = plan({ uri: URI, root: "/srv/app", transport });
		const host = await startKeelEngine(withRemote, quiet).then((e) => e.host);
		await host.start();
		try {
			const backend = host.get("execBackend") as ExecutionBackend;
			expect(backend.kind).toBe("ssh");
			expect(backend.cwd).toBe("/srv/app");
			// 整行替换：旧行被标记 replacedBy，服务里只有一个载体。
			// 整行替换后仍然只有一行 `exec-backend`（没有并存两个载体）。
			expect(host.dump().plugins.filter((entry) => entry.id === "exec-backend")).toHaveLength(1);
		} finally {
			await host.dispose();
		}

		// 能力位：远程载体在 ⇒ remoteSsh 真；不在 ⇒ 假（判据在契约包，不在这里重写）。
		const services = ["execBackend", "tools", "transport"];
		expect(deriveKeelCapabilities({ tools: [], services, backends: ["local", "ssh"] }).remoteSsh).toBe(true);
		expect(deriveKeelCapabilities({ tools: [], services, backends: ["local"] }).remoteSsh).toBe(false);
		// 沙盒仍未实现：即使传了 ssh 也不该点亮沙盒能力位。
		expect(deriveKeelCapabilities({ tools: [], services, backends: ["local", "ssh"] }).sandboxes).toBe(false);
	});
});
