/**
 * bash 执行面的守卫：输出编码 + shell 端口 + Windows bash 候选单源。
 *
 * 为什么必须有：`LocalExecutionBackend` 曾把 stdout/stderr 逐个 chunk `toString("utf8")`，
 * 于是 Windows 上 cmd.exe / 原生工具的 CP936（GBK）报错被强解成 `ϵͳ�Ҳ���ָ����·��` 一类的乱码，
 * 而且块边界还会劈开多字节字符。同一处又硬编码 `win32 → cmd.exe`，绕过宿主已有的
 * 「Git Bash 优先、没有就用 busybox」候选链 —— 模型写的 `2>/dev/null` / `sed` / 管道全部失效。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LocalExecutionBackend, decodeExecOutput, type ShellResolver } from "../../keel-engine/src/index.js";
import { bashCandidates, resolveWindowsBash } from "../../server/windows-bash.js";

const workspace = mkdtempSync(join(tmpdir(), "keel-bash-"));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

/** 用 node 自己当「shell」：测试不依赖本机装了哪个 bash，只验端口接线与解码。 */
function nodeShell(script: string): ShellResolver {
	return () => ({ file: process.execPath, args: ["-e", script] });
}

describe("decodeExecOutput：先 UTF-8 严格解，解不动才按 GBK", () => {
	it("CP936 字节按 GBK 还原成中文（cmd.exe 的 stderr 就是这种）", () => {
		// 「系统找不到指定的路径。」的 CP936 字节
		const gbk = Buffer.from("cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4c2b7beb6a1a3", "hex");
		expect(decodeExecOutput(gbk)).toBe("系统找不到指定的路径。");
	});

	it("UTF-8 原样输出，不被 GBK 抢走", () => {
		expect(decodeExecOutput(Buffer.from("中文测试 script.ts", "utf8"))).toBe("中文测试 script.ts");
	});

	it("被 50KB 截断的尾巴不产生替换符", () => {
		const full = Buffer.from("前缀中文", "utf8");
		expect(decodeExecOutput(full.subarray(0, full.length - 1))).toBe("前缀中");
	});
});

describe("LocalExecutionBackend：shell 端口", () => {
	it("注入的 shell 拿到原始命令行，输出正常回传", async () => {
		const seen: string[] = [];
		const backend = new LocalExecutionBackend(workspace, {
			pathGuard: () => true,
			shell: (command) => {
				seen.push(command);
				return { file: process.execPath, args: ["-e", "process.stdout.write('ok')"] };
			},
		});
		const res = await backend.exec("echo whatever");
		expect(seen).toEqual(["echo whatever"]);
		expect(res.stdout).toBe("ok");
		expect(res.exitCode).toBe(0);
	});

	it("没有可用 shell 时 fail-closed：报错、不执行、不回落 cmd.exe", async () => {
		const marker = join(workspace, "should-not-exist.txt");
		const backend = new LocalExecutionBackend(workspace, {
			pathGuard: () => true,
			shell: () => null,
		});
		const res = await backend.exec(`node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`);
		expect(res.exitCode).toBe(-1);
		expect(res.stderr).toMatch(/No shell available/);
		expect(existsSync(marker)).toBe(false);
	});

	it("stderr 的 GBK 字节经端口解码后不乱码", async () => {
		const backend = new LocalExecutionBackend(workspace, {
			pathGuard: () => true,
			shell: nodeShell("process.stderr.write(Buffer.from('cfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4c2b7beb6a1a3','hex'))"),
		});
		const res = await backend.exec("whatever");
		expect(res.stderr).toBe("系统找不到指定的路径。");
	});
});

describe("Windows bash 候选单源", () => {
	const env = {
		KEEL_SHELL: "C:\\tools\\bash.exe",
		KEEL_BUNDLED_BASH: "C:\\app\\resources\\bash\\bash.exe",
		SHELL: "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
		ProgramFiles: "C:\\Program Files",
		"ProgramFiles(x86)": "C:\\Program Files (x86)",
		LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
	} as NodeJS.ProcessEnv;
	const dataDir = "C:\\Users\\u\\AppData\\Roaming\\keel";

	it("顺序：显式 → 随包 → SHELL → Git 三处 → 数据目录 busybox", () => {
		expect(bashCandidates(env, dataDir)).toEqual([
			"C:\\tools\\bash.exe",
			"C:\\app\\resources\\bash\\bash.exe",
			"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
			join("C:\\Program Files", "Git", "bin", "bash.exe"),
			join("C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
			join("C:\\Users\\u\\AppData\\Local", "Programs", "Git", "bin", "bash.exe"),
			join(dataDir, "bin", "bash.exe"),
		]);
	});

	it("非 bash 的解释器不进候选（KEEL_SHELL 可能是 pwsh）", () => {
		expect(bashCandidates({ KEEL_SHELL: "C:\\pwsh.exe" } as NodeJS.ProcessEnv)).not.toContain("C:\\pwsh.exe");
	});

	it("取第一条存在的；一条都没有返回 null（调用方 fail-closed）", () => {
		const existing = new Set(["C:\\Program Files\\Git\\bin\\bash.exe"]);
		expect(resolveWindowsBash(env, (path) => existing.has(path), dataDir)).toBe(
			"C:\\Program Files\\Git\\bin\\bash.exe",
		);
		expect(resolveWindowsBash({}, () => false, dataDir)).toBeNull();
	});
});
