/**
 * 后台任务模块（`server/bg-tasks/`）的接线守卫。
 *
 * 这个模块是从 `pi-background-tasks` 搬进来的壳机件，最容易腐化的不是逻辑而是**接线**：
 * 目录被谁写一遍、宿主单例被建两次、迁移壳悄悄消失、或者有人又把 metadata 手写一遍 JSON。
 * 这里用源码扫描把这些钉住：
 *
 * 1. 任务目录只有一个来源：`bgTasksDir(dataDir)` → `<dataDir>/bg-tasks`，别处不许再拼字符串；
 * 2. `server/index.ts` 必须构造宿主单例并在 shutdown 里 dispose（否则重启对账/收场都没发生）；
 * 3. 迁移壳 `CompatJobRegistry` 必须存在且方法面完整（切换 `bash` 时不用再想一遍形状）；
 * 4. 模块内不许出现「读文件 + JSON.parse + 版本比较 + 写文件」四件事同现（版本判定只许走 versioned-doc）；
 * 5. 模块内不许同步子进程。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { walkTypeScript } from "../helpers/guard-roots.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MODULE_DIR = join(ROOT, "server", "bg-tasks");
const MODULE_FILES = walkTypeScript(MODULE_DIR);

function source(name: string): string {
	return readFileSync(join(MODULE_DIR, name), "utf8");
}

/** 去掉注释只留代码：注释里写「版本不认识」是在解释根因，不算违规。 */
function codeOf(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("后台任务模块接线", () => {
	it("模块文件齐全（types / shell / durable / registry / host / index）", () => {
		const names = MODULE_FILES.map((path) => path.slice(MODULE_DIR.length + 1).replace(/\\/g, "/")).sort();
		expect(names).toEqual([
			"client.ts",
			"durable.ts",
			"host.ts",
			"index.ts",
			"port.ts",
			"registry.ts",
			"shell.ts",
			"tool-face.ts",
			"types.ts",
		]);
	});

	it("任务目录只有一处来源：bgTasksDir(dataDir) 拼 <dataDir>/bg-tasks", () => {
		const host = source("host.ts");
		expect(host).toContain("export function bgTasksDir(");
		expect(host).toMatch(/bgTasksDir\(dataDir: string\): string \{\s*\n\s*return join\(dataDir, "bg-tasks"\);/);
		// 别处再拼一遍 "bg-tasks" 就是第二个事实源（"bg-tasks" 只许出现在 host.ts 与日志前缀里）。
		for (const file of MODULE_FILES) {
			const relativePath = file.slice(MODULE_DIR.length + 1).replace(/\\/g, "/");
			if (relativePath === "host.ts") continue;
			const code = codeOf(readFileSync(file, "utf8"));
			expect(code, `${relativePath} 不该自己拼任务目录`).not.toMatch(/join\([^)]*"bg-tasks"/);
		}
	});

	it("server/index.ts 构造宿主单例，shutdown 里 dispose", () => {
		const index = readFileSync(join(ROOT, "server", "index.ts"), "utf8");
		expect(index).toContain('import { backgroundTaskHost, disposeBackgroundTaskHost } from "./bg-tasks/host.js";');
		expect(index).toMatch(/backgroundTaskHost\(DATA_DIR\)/);
		expect(index).toMatch(/await disposeBackgroundTaskHost\(\)/);
	});

	it("没有「兼容快照」这种东西：视图直接吃注册表快照，旧名字只在 toJobInfo 里翻一次", () => {
		// 曾经的 `JobSnapshotCompat`（state/label/since/logPath）把 failed/killed 压成 exited，
		// 下游只能靠 error 文案反解原因。删掉后守住两条：模块里不再有兼容壳 / 兼容类型；
		// 旧字段名只允许出现在内核边界的 `toJobInfo`（一次翻译）。
		// 断言代码（去注释）里不再有那一层：文件头可以讲「以前那一层」，但不能真把它声明回来。
		const all = ["index.ts", "port.ts", "client.ts", "tool-face.ts", "types.ts"]
			.map((f) => codeOf(source(f)))
			.join("\n");
		expect(all).not.toMatch(/\b(?:JobSnapshotCompat|CompatJobRegistry)\b/);
		const client = codeOf(source("client.ts"));
		expect(client).toContain("export function toJobInfo");
		// `reason` 是事实字段，不许再从 error 文案反解（措辞一改就静默失效）。
		expect(client).not.toMatch(/startsWith\(["']timeout after/);
		// 视图面不再做快照转换：给出去的就是注册表那一份。
		expect(client).not.toContain("toJobSnapshot");
	});

	it("metadata 的版本判定只走 versioned-doc（不在模块里手写一份读写）", () => {
		const durable = codeOf(source("durable.ts"));
		expect(durable).toContain("openVersionedDoc");
		// 出现版本比较 + 自己 JSON.parse 再自己写，就是又抄了一份存储。
		expect(durable).not.toMatch(/\.version\s*[!=]==/);
		expect(durable).not.toMatch(/JSON\.parse\(/);
		expect(durable).not.toMatch(/writeFileSync\(|writeAtomicSync\(|writeJsonAtomicSync\(/);
	});

	it("注册表不自己碰磁盘格式，也不起同步子进程", () => {
		const registry = codeOf(source("registry.ts"));
		expect(registry).not.toMatch(/\b(spawnSync|execSync|execFileSync)\s*\(/);
		expect(registry).not.toMatch(/JSON\.parse\(/);
		// 落盘一律经 durable 层的这两个入口。
		expect(registry).toContain("writeTaskMetadata");
		expect(registry).toContain("listTaskMetadata");
	});

	it("终态投递只留挂点：模块里不许直连会话投递出口", () => {
		for (const file of MODULE_FILES) {
			const code = codeOf(readFileSync(file, "utf8"));
			expect(code, `${file} 不该直连喂轮出口`).not.toMatch(/sendUserMessage|session\.steer\s*\(|session\.prompt\s*\(/);
		}
	});
});

describe("旧 JobRegistry 已退役（统一到 server/bg-tasks/）", () => {
	it("server/job-runner.ts 不存在，且全仓不再有人 import 它", () => {
		expect(existsSync(join(ROOT, "server", "job-runner.ts"))).toBe(false);
		const roots = ["server", "server/core/runtime", "web/src", "tests"].map((dir) => join(ROOT, dir));
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			let entries;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) {
					if (entry.name === "node_modules" || entry.name === "dist") continue;
					walk(path);
					continue;
				}
				if (!/\.(ts|tsx|mjs|js)$/.test(entry.name)) continue;
				const code = codeOf(readFileSync(path, "utf8"));
				if (/["'][^"']*job-runner\.js["']/.test(code)) offenders.push(path.slice(ROOT.length));
			}
		};
		for (const dir of roots) walk(dir);
		expect(offenders, "还有人在 import 已删除的 job-runner").toEqual([]);
	});

	it("bash({background:true}) 与面板都走新注册表（同一份真值）", () => {
		// 活的 bash 是内核的 guarded（旧的 `server/bash-tool.ts` 已删除）：它只认 `BackgroundPort`，
		// 自己不起进程、也不认第二份注册表。
		const guarded = readFileSync(join(ROOT, "server/core/runtime/adapters/tools/guarded.ts"), "utf8");
		expect(guarded).toContain("bg.startJob(");
		expect(guarded).toContain("bgJobRow(");
		const service = readFileSync(join(ROOT, "server", "background-task-service.ts"), "utf8");
		expect(service).toContain("backgroundTaskHost(");
		expect(service).toContain("new ClientJobs(");
		// 一个 dataDir 一份真值：服务里不许再按客户端 new 注册表。
		expect(codeOf(service)).not.toMatch(/new BgTaskRegistry\(/);
		const adapter = readFileSync(join(ROOT, "server", "core-background-adapter.ts"), "utf8");
		// 适配器不许再自建注册表（第二份实例会对同一目录做重启对账，把对方跑着的任务判成 failed）：
		// 任务面一律走宿主服务，面板一律走 `createBackgroundPanel`。
		expect(codeOf(adapter)).not.toMatch(/new (BgTaskRegistry|CompatJobRegistry)\(/);
		expect(adapter).toContain("createBackgroundPanel(");
		// 工具面只有一个实现：适配器与 universal 桥都转交 `tool-face.ts`，谁都不许再手写一份
		// （universal 桥以前是 `Boolean(promise)` 恒报成功 + 面板行冒充任务列表的假实现）。
		expect(adapter).toContain("backgroundToolFace(");
		expect(adapter).not.toContain("incremental === true");
		const universal = readFileSync(join(ROOT, "server", "universal", "universal-session.ts"), "utf8");
		expect(universal).toContain("backgroundToolFace(");
		expect(universal).not.toContain("as unknown as import(");
	});

	it("面板装配只有一处（BackgroundRows 只在 background-panel.ts 里 new）", () => {
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) {
					if (entry.name === "node_modules" || entry.name === "dist") continue;
					walk(path);
					continue;
				}
				if (!entry.name.endsWith(".ts") || entry.name === "background-panel.ts") continue;
				const code = codeOf(readFileSync(path, "utf8"));
				if (/new BackgroundRows\(/.test(code)) offenders.push(path.slice(ROOT.length));
			}
		};
		walk(join(ROOT, "server"));
		expect(offenders, "面板装配应该只在 server/background-panel.ts 里做一次").toEqual([]);
	});

	it("任务目录不再出现 <dataDir>/jobs（旧落点只剩 bg-tasks）", () => {
		const roots = ["server"].map((dir) => join(ROOT, dir));
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) {
					if (entry.name === "node_modules" || entry.name === "dist") continue;
					walk(path);
					continue;
				}
				if (!entry.name.endsWith(".ts")) continue;
				const code = codeOf(readFileSync(path, "utf8"));
				if (/join\([^)]*"jobs"\s*\)/.test(code)) offenders.push(path.slice(ROOT.length));
			}
		};
		for (const dir of roots) walk(dir);
		expect(offenders, "还有人在写旧的 <dataDir>/jobs 落点").toEqual([]);
	});
});
