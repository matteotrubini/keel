/**
 * 真实模型端到端验收**存在性**守卫（`docs/release.md` §真实模型端到端）。
 *
 * 为什么只守存在：这条验收需要凭据与真模型，CI 里跑不了（也不该跑）。但"脚本被删了 /
 * 入口摘了 / 发布清单里不写了"是能守的——那三件事一旦发生，「faux provider 之外没验过」
 * 这条空心就会永久隐形。
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("live model verification script", () => {
	it("ships a runnable, env-gated script behind an npm entry", () => {
		expect(existsSync("scripts/verify-keel-live.ts")).toBe(true);
		const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
		expect(pkg.scripts["verify:keel-live"]).toContain("scripts/verify-keel-live.ts");

		const source = readFileSync("scripts/verify-keel-live.ts", "utf8");
		// 缺环境变量跳过（退出码 2），不能把"没配置"当失败。
		expect(source).toContain("KEEL_MODEL");
		expect(source).toContain("process.exit(2)");
		// 三轮最小任务必须在：纯文本、工具执行、文件往返；且要有超时兜底。
		for (const marker of ["pong", "echo keel-live-ok", "verify.txt", "TURN_TIMEOUT_MS"]) {
			expect(source).toContain(marker);
		}
	});

	it("is referenced from the release checklist", () => {
		expect(readFileSync("docs/release.md", "utf8")).toContain("verify:keel-live");
	});
});
