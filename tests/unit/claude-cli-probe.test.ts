/**
 * 本机 `claude` CLI 探测：ACP 适配器跑的就是它，所以「装没装」是选引擎 / 热切换的判据。
 *
 * 只需钉住「把共享的版本探测映射成 installed」这一层映射；探测本身在 `engine-cli` 里有守卫。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { probeMock } = vi.hoisted(() => ({ probeMock: vi.fn() }));
vi.mock("../../server/engine-cli.js", () => ({
	resolveEngineCliLaunch: vi.fn(),
	probeEngineCliVersion: probeMock,
}));

import { probeClaudeCode } from "../../server/universal/drivers/claude-catalog.js";

beforeEach(() => probeMock.mockReset());

describe("probeClaudeCode", () => {
	it.each([undefined, "/custom path/claude.cmd"])(
		"maps the shared version probe to installed with explicit path %s",
		async (executablePath) => {
			probeMock.mockResolvedValue({ available: true, version: "2.0.0 (Claude Code)" });
			await expect(probeClaudeCode(executablePath)).resolves.toEqual({
				installed: true,
				version: "2.0.0 (Claude Code)",
			});
			expect(probeMock).toHaveBeenCalledExactlyOnceWith("claude", executablePath);
		},
	);

	it("maps common probe failures without losing their error", async () => {
		probeMock.mockResolvedValue({ available: false, error: "not installed" });
		await expect(probeClaudeCode()).resolves.toEqual({ installed: false, error: "not installed" });
	});
});
