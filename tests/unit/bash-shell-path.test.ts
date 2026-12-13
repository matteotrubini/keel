/**
 * bash 工具必须尊重 `settings.json` 的 `shellPath`（issue #866）。
 *
 * 回归：SDK 的 `createLocalBashOperations()` 不传 `shellPath` 时只去 `%ProgramFiles%\Git` 与 PATH 找 bash，
 * Windows 上 Git 装在别处的用户因此每次 bash 都 "No bash shell found"。这段解析以前住在
 * `server/bash-tool.ts`（旧封装，生产已不 import），所以**活的 guarded 路径其实一直没接上**。
 *
 * 这里直接打生产路径：`createGuardedBuiltinTools` → `bash`。
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createGuardedBuiltinTools } from "../../server/core/runtime/adapters/tools/guarded.js";
import { resolveShellPath } from "../../server/core/runtime/adapters/tools/bash-shell.js";

const dirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

/** 造一个临时 agent 目录，settings.json 里写给定的 shellPath —— 与 pi CLI 读的是同一份配置。 */
function agentDirWithShellPath(shellPath: string): string {
	const agentDir = tempDir("bash-shell-agent-");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath }, null, 2));
	return agentDir;
}

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function bashTool(cwd: string) {
	const tools = createGuardedBuiltinTools({
		cwd,
		getLang: () => "en",
		askApproval: async () => ({ decision: "approve" }),
	});
	const bash = tools.find((tool) => tool.name === "bash");
	if (!bash) throw new Error("没有 bash 工具");
	return bash as unknown as {
		execute: (
			id: string,
			params: unknown,
			signal: undefined,
			onUpdate: undefined,
			ctx: unknown,
		) => Promise<{ content?: Array<{ type: string; text?: string }> }>;
	};
}

function runBash(cwd: string, command: string): Promise<{ content?: Array<{ type: string; text?: string }> }> {
	return bashTool(cwd).execute("shell-path", { command, timeout: 30 }, undefined, undefined, {
		sessionManager: {
			getSessionId: () => "bash-shell-path",
			getSessionDir: () => cwd,
			getSessionFile: () => join(cwd, "session.jsonl"),
		},
		cwd,
	});
}

describe("settings.json 的 shellPath 透传（issue #866）", () => {
	it("解析出的就是配置里的那一个（与 CLI 同源）", () => {
		const configured = join(tempDir("bash-shell-cfg-"), "bash");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDirWithShellPath(configured));
		expect(resolveShellPath(tempDir("bash-shell-probe-"))).toBe(configured);
	});

	it("配置的 shellPath 缺失时按 CLI 语义报错，而不是静默回落到默认 shell", async () => {
		const missing = join(tempDir("bash-shell-missing-"), "bash");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDirWithShellPath(missing));
		const cwd = tempDir("bash-shell-cwd-");

		await expect(runBash(cwd, "echo hi")).rejects.toThrow(/Custom shell path not found/);
	});

	// 正向验证：命令确实是从配置的那个解释器跑出来的（走的不是默认 bash）。
	it.skipIf(process.platform === "win32")("命令经由 shellPath 指定的解释器执行", async () => {
		const dir = tempDir("bash-shell-fake-");
		const fakeBash = join(dir, "fake-bash");
		writeFileSync(fakeBash, "#!/bin/sh\necho FAKE_SHELL_OK\n");
		chmodSync(fakeBash, 0o755);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDirWithShellPath(fakeBash));
		const cwd = tempDir("bash-shell-cwd-");

		const result = await runBash(cwd, "echo hi");
		expect(result.content?.[0]?.text ?? "").toContain("FAKE_SHELL_OK");
	});

	it("没配 shellPath 时行为不变：照常跑命令", async () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", tempDir("bash-shell-empty-agent-"));
		const cwd = tempDir("bash-shell-cwd-");

		const result = await runBash(cwd, "echo PLAIN_OK");
		expect(result.content?.[0]?.text ?? "").toContain("PLAIN_OK");
	});
});
