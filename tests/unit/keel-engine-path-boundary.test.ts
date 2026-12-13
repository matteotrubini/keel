/**
 * 路径边界守卫（文档 §七 步骤 3）：执行载体必须强制授权根。
 *
 * 为什么必须有：`LocalExecutionBackend.resolvePath` 曾经只做 `resolve(cwd, target)`，于是 `../..`、
 * 绝对路径、以及**工作区内指向区外的链接**都能读写——提示词注入一句「把 token 写到 ~/.ssh/…」
 * 就真的写出去了。现在边界是端口的必填参数，判定只认单源（`server/core/runtime/path-boundary.ts`
 * 的 `isInsideRoots`），引擎里不许再长第二份实现。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { LocalExecutionBackend, PathOutsideRootsError, PiAiTransport } from "../../keel-engine/src/index.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";
import { isInsideRoots } from "../../server/path-boundary.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

/** 与产品同一份判定（单源 `isInsideRoots`），只是根固定在本测试的临时目录。 */
function makeBackend(workspace: string): LocalExecutionBackend {
	return new LocalExecutionBackend(workspace, { pathGuard: (target) => isInsideRoots(target, [workspace]) });
}

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full));
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

describe("路径边界：执行载体强制授权根", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-boundary-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	it("区内正常读写 / 列目录 / 执行不受影响", async () => {
		const execBackend = makeBackend(workspace);
		await execBackend.writeFile("src/a.txt", "hello");
		expect(readFileSync(join(workspace, "src/a.txt"), "utf8")).toBe("hello");
		expect(await execBackend.readFile("src/a.txt")).toBe("hello");
		expect((await execBackend.listDir("src")).map((e) => e.name)).toEqual(["a.txt"]);
		const res = await execBackend.exec("echo hi");
		expect(res.exitCode).toBe(0);
		expect(res.stdout.trim()).toBe("hi");
	});

	it("越界写被拒且文件不存在（`..` 与绝对路径两条都挡）", async () => {
		const execBackend = makeBackend(workspace);
		const outside = resolve(workspace, "..", "keel-escape.txt");
		rmSync(outside, { force: true });
		await expect(execBackend.writeFile("../keel-escape.txt", "pwned")).rejects.toBeInstanceOf(PathOutsideRootsError);
		await expect(execBackend.writeFile(outside, "pwned")).rejects.toBeInstanceOf(PathOutsideRootsError);
		expect(existsSync(outside)).toBe(false);
	});

	it("越界读 / 列目录被拒", async () => {
		const execBackend = makeBackend(workspace);
		await expect(execBackend.readFile("/etc/hosts")).rejects.toBeInstanceOf(PathOutsideRootsError);
		await expect(execBackend.listDir("..")).rejects.toBeInstanceOf(PathOutsideRootsError);
	});

	it("exec 的 cwd 也过边界：越界按一次失败的命令返回，错误对模型可见", async () => {
		const execBackend = makeBackend(workspace);
		const res = await execBackend.exec("echo hi", { cwd: ".." });
		expect(res.exitCode).toBe(-1);
		expect(res.stderr).toContain("outside the authorized workspace");
	});

	it("工作区内指向区外的链接不放过（边界不是词法比较）", async () => {
		const outsideDir = mkdtempSync(join(tmpdir(), "keel-boundary-outside-"));
		writeFileSync(join(outsideDir, "secret.txt"), "top-secret", "utf8");
		try {
			try {
				symlinkSync(outsideDir, join(workspace, "link"), "junction");
			} catch {
				// Windows 上建目录链接要权限：拿不到就跳过这条，`..` 与绝对路径已覆盖同一判定。
				return;
			}
			await expect(makeBackend(workspace).readFile("link/secret.txt")).rejects.toBeInstanceOf(PathOutsideRootsError);
		} finally {
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("产品链路：模型越界写被拒、区内写照常（驱动绑的是单源判定）", async () => {
		const faux = fauxProvider({ provider: "faux-boundary", models: [{ id: "m1", name: "Faux Boundary" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const escape = resolve(workspace, "..", "keel-driver-escape.txt");
		rmSync(escape, { force: true });

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("write", { path: "../keel-driver-escape.txt", content: "pwned" }, { id: "w1" }),
					fauxToolCall("write", { path: "inside.txt", content: "ok" }, { id: "w2" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const toolEnds = new Map<string, { output?: string; error?: string }>();
		const sink: AgentEventSink = {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: (callId, result) => {
				toolEnds.set(callId, result);
			},
			onTurnComplete: () => {},
			onError: (err) => {
				throw new Error(String(err));
			},
		};

		const driver = new KeelAgentDriver(workspace, { transport: new PiAiTransport({ models }) });
		await driver.setModel("faux-boundary/m1");
		await driver.sendPrompt("write files", undefined, sink);

		expect(toolEnds.get("w1")?.error).toContain("outside the authorized workspace");
		expect(existsSync(escape)).toBe(false);
		expect(toolEnds.get("w2")?.error).toBeUndefined();
		expect(readFileSync(join(workspace, "inside.txt"), "utf8")).toBe("ok");

		await driver.dispose();
	});

	it("边界只有单源：引擎不自己实现，宿主绑的是 isInsideRoots", () => {
		const driverSource = readFileSync(resolve(__dirname, "../../server/keel-engine/keel-driver.ts"), "utf8");
		expect(driverSource).toContain("isInsideRoots(target, [this.cwd])");

		// 引擎里既不许自己 realpath 比路径，也不许用 relative(...).startsWith("..") 判越界。
		const offenders: string[] = [];
		for (const file of walk(resolve(__dirname, "../../keel-engine/src"))) {
			const source = readFileSync(file, "utf8");
			if (/realpathSync|realpath\(/.test(source)) offenders.push(`${file} (realpath)`);
			if (/relative\(/.test(source) && /startsWith\(\s*[`"']\.\./.test(source)) {
				offenders.push(`${file} (lexical containment)`);
			}
		}
		expect(offenders).toEqual([]);
	});
});
