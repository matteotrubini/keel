import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { blankNonCode } from "../helpers/code-scan.js";
import { KEEL_SRC } from "../helpers/guard-roots.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

/**
 * 子进程只有三个出口（详见 docs/agent-rules.md §四）：
 * - `server/run-process.ts`：**有限命令**（等 close、收输出、超时杀树）；
 * - `server/spawn-child.ts`：**常驻 / 交互式**（raw 流由调用方接，收场走 `stop()`）；
 * - `server/shell-activate.ts`：**系统外壳委派**（把路径交给 explorer/open/xdg-open，火并即忘、
 *   `windowsHide: false` —— 窗口才是产品，见 #960）。
 *
 * 这条守卫盯的是「直接 `spawn(...)` 又把 windowsHide / detached / stdio / 杀树各写一遍」——
 * 那是所有 Windows 特有 bug（弹黑窗、漏杀孙进程、孤儿占端口）的来源。
 */
const SPAWN_APIS = /(?<![\w.$])(spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/g;

/** 允许直接起子进程的文件，理由必须写清楚（这是封闭清单，不接受"新加一个"）。 */
const OUTLETS: Record<string, string> = {
	"server/run-process.ts": "出口一：有限命令",
	"server/spawn-child.ts": "出口二：常驻子进程",
	"server/shell-activate.ts": "出口三：系统外壳委派（火并即忘，windowsHide 必须关）",
	"server/process-utils.ts": "基座：killPidTree / 进程探测（run-process 依赖它，反向依赖成环）",
	"server/terminals.ts": "node-pty：不是 child_process API",
	"server/device-center/desktop-linux.ts":
		"xdotool 输入队列：异步 execFile + 自建回调队列（非阻塞），不属 spawn 三件套重复",
};

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (/\.(ts|mjs|js)$/.test(path) && !path.endsWith(".d.ts")) out.push(relative(root, path).replace(/\\/g, "/"));
	}
	return out;
}

const scanned = [...walk(join(root, "server")), ...walk(KEEL_SRC)].sort();

const hits = scanned.flatMap((file) => {
	const code = blankNonCode(readFileSync(join(root, file), "utf8"));
	return [...code.matchAll(SPAWN_APIS)].map((m) => ({
		file,
		line: code.slice(0, m.index ?? 0).split("\n").length,
		api: m[1]!,
	}));
});

describe("子进程只走三个出口（server/ + server/core/runtime）", () => {
	it("扫描器本身可靠：注释/字符串/模板里的调用不算，真实调用要抓到", () => {
		const sample = [
			'// spawn("x") 注释里不算',
			'const s = "spawn(\\"x\\")";',
			"const t = `spawn(y)`;",
			'const ok = /re/.exec("x");',
			'spawn("real", []);',
			"execFileSync('real', []);",
		].join("\n");
		const code = blankNonCode(sample);
		const found = [...code.matchAll(SPAWN_APIS)].map((m) => m[1]);
		expect(found).toEqual(["spawn", "execFileSync"]);
	});

	it("除三个出口与登记过的基座外，两个源码根都不直接起子进程", () => {
		const offending = hits
			.filter((hit) => !(hit.file in OUTLETS))
			.map((hit) => `${hit.file}:${hit.line} → ${hit.api}(…)`);
		expect(
			offending,
			"要起子进程请走 `runProcess`（有限命令）、`spawnChild`（常驻/交互式）或 `launchShell`（系统外壳委派）；确实不能用时把理由写进本守卫的 OUTLETS 并同步 docs/agent-rules.md §四。",
		).toEqual([]);
	});

	it("出口清单里的文件确实还在用（防止清单腐化成白名单）", () => {
		const stale = Object.keys(OUTLETS).filter((file) => !hits.some((hit) => hit.file === file));
		expect(stale, "这些文件已经不再直接起子进程了，请从 OUTLETS 删掉").toEqual([]);
	});
});

/**
 * 「Windows 上怎么跑一个 .cmd / .bat」只能有一个答案（issue #1115）。
 *
 * 历史：`windowsShell: true` 是这套能力的第二、三份实现（不预先引号化、路径带空格就挂），
 * `windowsVerbatimArguments` 则是一条靠调用方人肉搬运的不变量（同一 bug 修两回）。两样都不再允许出现：
 * 调用方只说 `cmd/args`，出口（`run-process` / `spawn-child`）从 `command-spawn` 拿计划，
 * 计划→spawn 选项的映射只住在 `launchSpawnOptions` 一个函数里。
 */
const WINDOWS_LAUNCH_OWNER = "server/command-spawn.ts";
const LAUNCH_CONSUMERS = new Set(["server/run-process.ts", "server/spawn-child.ts"]);

function scanFor(pattern: RegExp): string[] {
	return scanned
		.map((file) => ({ file, code: blankNonCode(readFileSync(join(root, file), "utf8")) }))
		.filter(({ code }) => pattern.test(code))
		.map(({ file }) => file);
}

describe("Windows 命令翻译只有一份（issue #1115）", () => {
	it("`windowsShell` 选项已删除，不再有第二套 cmd /d /s /c 实现", () => {
		expect(scanFor(/(?<![\w.])windowsShell[?]?:/), "Windows 批处理一律走 command-spawn，别再开 shell 旗").toEqual([]);
	});

	it("`windowsVerbatimArguments` 只在 command-spawn 里出现（计划→spawn 选项的唯一映射点）", () => {
		const owners = scanFor(/windowsVerbatimArguments/);
		expect(owners, "这个旗属于出口，不属于调用方：请用 launchSpawnOptions(plan)").toEqual([WINDOWS_LAUNCH_OWNER]);
	});

	it("`resolveCommandLaunch` 只由两个出口调用（调用方拿不到计划，就丢不了不变量）", () => {
		const callers = scanFor(/resolveCommandLaunch\(/).filter((file) => file !== WINDOWS_LAUNCH_OWNER);
		expect(
			callers.filter((file) => !LAUNCH_CONSUMERS.has(file)),
			"入口只该用 tryResolveCommand 或直接传 cmd/args",
		).toEqual([]);
	});
});
