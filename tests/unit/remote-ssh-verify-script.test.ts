/**
 * 远程载体的真机验收**存在性**守卫（`docs/release.md` §远程 SSH 载体验收）。
 *
 * 为什么只守"存在"：真机连不上 CI，跑不了就是跑不了；但"脚本被删了/入口被摘了/文档没写"
 * 是能守住的——那三件事一旦发生，这个能力就等于从验收清单里悄悄消失，而没人会发现。
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("remote ssh verification script", () => {
	it("ships a runnable, env-gated script behind an npm entry", () => {
		expect(existsSync("scripts/verify-remote-ssh.ts")).toBe(true);
		const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
		expect(pkg.scripts["verify:remote-ssh"]).toContain("scripts/verify-remote-ssh.ts");

		const source = readFileSync("scripts/verify-remote-ssh.ts", "utf8");
		// 缺环境变量时必须跳过（退出码 2），不能把"没配置"当成失败。
		expect(source).toContain("KEEL_SSH_URI");
		expect(source).toContain("process.exit(2)");
		// 四个入口都要跑：列目录、读写往返、执行、越界拒绝。
		for (const marker of ["listDir(", "writeFile(", "readFile(", "exec(", "PathOutsideRootsError"]) {
			expect(source).toContain(marker);
		}
	});

	it("is referenced from the release checklist", () => {
		const release = readFileSync("docs/release.md", "utf8");
		expect(release).toContain("verify:remote-ssh");
	});
});
