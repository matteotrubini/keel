import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createGuardedBuiltinTools } from "../../server/core/runtime/adapters/tools/guarded.js";
import { makePatchTool } from "../../server/core/runtime/adapters/tools/patch.js";
import { openTurnSession } from "../../server/core/runtime/adapters/sdk/session-opener.js";
import { resolveWorkspaceSessionDir } from "../../server/core/runtime/remote-workspace.js";
import { createRemoteSdkOperations, setGlobalRemoteSshService } from "../../server/remote-ssh-service.js";
import { createCoreSettingsAdapter } from "../../server/core-settings-adapter.js";
import { ClientStateStore } from "../../server/client-state.js";
import { DEFAULT_CLIENT_SETTINGS } from "../../server/core/runtime/settings-schema.js";

type Executable = ToolDefinition & { execute: (...args: unknown[]) => Promise<unknown> };

const REMOTE_URI = "ssh://alice@example.com:22/srv/app";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-remote-keel-bridge-"));
});

afterEach(() => {
	setGlobalRemoteSshService(null);
	rmSync(root, { recursive: true, force: true });
});

function toolNamed(tools: ToolDefinition[], name: string): Executable {
	const found = tools.find((tool) => tool.name === name);
	if (!found) throw new Error(`Missing tool: ${name}`);
	return found as Executable;
}

describe("remote SSH workspace bridge in keel", () => {
	it("createGuardedBuiltinTools bridges bash/read/write/edit/ls/find/grep/powershell via remoteOpsOf(sessionDir)", async () => {
		const sessionDir = resolveWorkspaceSessionDir(root, REMOTE_URI);
		const execInWorkspace = vi.fn(async (_uri: string, _cmd: string, opts?: { onData?: (buf: Buffer) => void }) => {
			opts?.onData?.(Buffer.from("remote-ok\n"));
			return { stdout: "remote-ok\n", stderr: "", exitCode: 0 };
		});
		const sftpReadFile = vi.fn(async () => ({ data: Buffer.from("hello remote\n", "utf8"), size: 13 }));
		const sftpCreateReadStream = vi.fn(async () => Readable.from([Buffer.from("hello remote\n")]));
		const sftpStat = vi.fn(async (_uri: string, p: string) => ({
			isDirectory: p === "/srv/app",
			isFile: p !== "/srv/app",
			size: 13,
			mtime: 0,
		}));
		const sftpReaddir = vi.fn(async () => [{ name: "index.ts", isDirectory: false, size: 10, mtime: 0 }]);
		const sftpWriteFile = vi.fn(async () => {});
		const sftpMkdirRecursive = vi.fn(async () => {});

		setGlobalRemoteSshService({
			execInWorkspace,
			sftpReadFile,
			sftpCreateReadStream,
			sftpStat,
			sftpReaddir,
			sftpWriteFile,
			sftpMkdirRecursive,
		} as never);

		const tools = createGuardedBuiltinTools({
			cwd: sessionDir,
			remoteOpsOf: (cwd) => createRemoteSdkOperations(cwd) ?? undefined,
			getLang: () => "en",
			askApproval: vi.fn(async () => ({ decision: "approve" as const })),
		});

		expect(tools.map((t) => t.name)).toEqual(["bash", "write", "edit", "read", "ls", "find", "grep", "powershell"]);

		const fakeCtx = {
			cwd: sessionDir,
			sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined },
		} as never;

		const bashRes = (await toolNamed(tools, "bash").execute(
			"c1",
			{ command: "pwd" },
			undefined,
			undefined,
			fakeCtx,
		)) as { content: Array<{ text: string }> };
		expect(bashRes.content[0].text).toContain("remote-ok");
		expect(execInWorkspace).toHaveBeenCalledWith(REMOTE_URI, "pwd", expect.any(Object));

		const readRes = (await toolNamed(tools, "read").execute(
			"c2",
			{ path: "src/index.ts" },
			undefined,
			undefined,
			fakeCtx,
		)) as { content: Array<{ text: string }> };
		expect(readRes.content[0].text).toContain("hello remote");
		expect(sftpCreateReadStream).toHaveBeenCalledWith(REMOTE_URI, "/srv/app/src/index.ts");

		await toolNamed(tools, "write").execute("c3", { path: "out.txt", content: "data" }, undefined, undefined, fakeCtx);
		expect(sftpWriteFile).toHaveBeenCalledWith(REMOTE_URI, "/srv/app/out.txt", "data", { createParents: true });

		await toolNamed(tools, "ls").execute("c4", { path: "." }, undefined, undefined, fakeCtx);
		expect(sftpReaddir).toHaveBeenCalledWith(REMOTE_URI, "/srv/app");

		const grepRes = (await toolNamed(tools, "grep").execute(
			"c5",
			{ pattern: "foo", path: "src" },
			undefined,
			undefined,
			fakeCtx,
		)) as { content: Array<{ text: string }> };
		expect(grepRes.content[0].text).toContain("remote-ok");
	});

	it("background=true / waitMs 在远程工作区明确报错（不静默退化成前台阻塞）", async () => {
		// 生因：registry 只 spawn 本地进程，远程既拿不到远端 pid 也没有远端日志。
		// 以前 `waitMs` 的条件里带 `!remoteOps` —— 远程会**静默**落到前台阻塞执行，模型以为
		// 「等 10 秒就转后台」，实际这次调用会一直等到超时（输出也随超时丢掉）。
		const sessionDir = resolveWorkspaceSessionDir(root, REMOTE_URI);
		const execInWorkspace = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
		setGlobalRemoteSshService({ execInWorkspace } as never);
		const startJob = vi.fn();
		const runJobWithWait = vi.fn();
		const tools = createGuardedBuiltinTools({
			cwd: sessionDir,
			remoteOpsOf: (cwd) => createRemoteSdkOperations(cwd) ?? undefined,
			getLang: () => "en",
			askApproval: vi.fn(async () => ({ decision: "approve" as const })),
			background: () => ({ startJob, runJobWithWait }) as never,
		});
		const bash = toolNamed(tools, "bash");
		const fakeCtx = {
			cwd: sessionDir,
			sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined },
		} as never;

		await expect(
			bash.execute("b1", { command: "npm run dev", background: true }, undefined, undefined, fakeCtx),
		).rejects.toThrow(/remote SSH workspaces[\s\S]*nohup/);
		expect(startJob).not.toHaveBeenCalled();

		await expect(
			bash.execute("b2", { command: "npm run dev", waitMs: 5000 }, undefined, undefined, fakeCtx),
		).rejects.toThrow(/waitMs is not supported on remote SSH workspaces/);
		expect(runJobWithWait).not.toHaveBeenCalled();
		// 两条都不许落到前台执行（否则模型会以为命令已经跑着了）。
		expect(execInWorkspace).not.toHaveBeenCalled();
	});

	it("openTurnSession preserves ssh:// URI without path.resolve() corruption", async () => {
		const opened = await openTurnSession({
			cwd: REMOTE_URI,
			agentDir: join(root, "agent"),
			placement: { kind: "memory" },
		});
		try {
			expect(opened.sessionId).toBeTruthy();
		} finally {
			opened.dispose();
		}
	});

	it("makePatchTool rejects remote SSH workspaces cleanly instead of resolving locally", async () => {
		const patchTool = makePatchTool({ cwd: REMOTE_URI, lang: () => "en" });
		const res = (await (patchTool as unknown as Executable).execute(
			"p1",
			{ patch: "[a.txt]\nPUT <1:\n+hi" },
			undefined,
			undefined,
			{} as never,
		)) as { details?: { ok?: boolean }; content: Array<{ text: string }> };
		expect(res.details?.ok).toBe(false);
		expect(res.content[0].text).toContain("remote SSH");
	});

	it("renderTurnPrompt injects REMOTE SSH persona and formatted cwd even when toolLazyLoading is false", () => {
		const sessionDir = resolveWorkspaceSessionDir(root, REMOTE_URI);
		const store = new ClientStateStore(join(root, "state.json"));
		store.saveSettings("client-1", { ...DEFAULT_CLIENT_SETTINGS, toolLazyLoading: false });
		const fakeSession = {
			getActiveToolNames: () => ["bash", "read", "write", "edit"],
			getAllTools: () => [{ name: "bash" }, { name: "read" }, { name: "write" }, { name: "edit" }],
			getToolDefinition: (name: string) => ({ name, description: name }),
			resourceLoader: {
				getAgentsFiles: () => ({ agentsFiles: [] }),
				getSkills: () => ({ skills: [] }),
			},
			systemPrompt: "BASE_FALLBACK",
		};
		const adapter = createCoreSettingsAdapter({
			clientId: "client-1",
			cwd: sessionDir,
			agentDir: join(root, "agent"),
			stateStore: store,
			lang: { get: () => "en", set: () => {} },
			getSession: () => fakeSession,
			getSessionOf: () => fakeSession,
			emit: () => {},
			isDisposed: () => false,
			isClosed: () => false,
			isStreaming: () => false,
			getApprovalPolicy: () => ({}) as never,
		});

		const prompt = adapter.promptRender?.render({
			cwd: sessionDir,
			clientId: "client-1",
			conversationId: "conv-1",
		});
		expect(prompt).toBeDefined();
		expect(prompt).toContain(`You are operating inside a REMOTE SSH workspace (${REMOTE_URI}).`);
		expect(prompt).toContain(`/srv/app (remote SSH: ${REMOTE_URI})`);
	});
});
