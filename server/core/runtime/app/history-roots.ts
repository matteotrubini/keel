import { existsSync } from "node:fs";
import { basename, dirname, join, resolve as resolveFsPath } from "node:path";
import { sessionDirOfBase } from "../adapters/sdk/session-persist.js";
import { normalizePathKey } from "../projects-schema.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import { piSessionsRoot } from "../session-search.js";

/** 项目历史目录解析：按项目 cwd 隔离已学到的转录目录，避免跨项目切换时串目录；并追踪已下发给客户端的历史文件。 */
export class HistoryRoots {
	private readonly learnedRoots = new Map<string, string>();
	private readonly sentHistoryByProject = new Map<string, Set<string>>();
	private readonly sentHistoryFiles = new Set<string>();

	constructor(
		private readonly dataDir: () => string | undefined,
		private readonly cwd: () => string,
	) {}

	/**
	 * 记一份「这个项目的转录在哪」。**`cwd` 必须是转录自己归属的项目**（转录头里的 cwd / CLI 进程的 cwd），
	 * 不是「用户当前打开的项目」：历史根是一次写入就永久生效的覆盖值，认错项目就等于把那个项目的历史列表
	 * 永久改成刷别人的目录（`rootFor` 里 learned 优先）。调用点拿不到归属时宁可不记。
	 */
	noteSessionFile(file: string | undefined, cwd = this.cwd()): void {
		if (!file || !cwd) return;
		this.learnedRoots.set(normalizePathKey(cwd), dirname(file));
	}

	noteSentHistoryFiles(
		cwd: string,
		files: readonly string[],
		openFiles: readonly (string | undefined)[] = [],
	): boolean {
		const projKey = normalizePathKey(cwd);
		const prev = this.sentHistoryByProject.get(projKey);
		const next = new Set(files.map((f) => normalizePathKey(f)));
		this.sentHistoryByProject.set(projKey, next);
		if (prev) {
			for (const old of prev) {
				if (!next.has(old)) this.sentHistoryFiles.delete(old);
			}
		}
		const added = new Set<string>();
		for (const file of next) {
			this.sentHistoryFiles.add(file);
			if (!prev || !prev.has(file)) added.add(file);
		}
		return openFiles.some((file) => Boolean(file && added.has(normalizePathKey(file))));
	}

	hasSentHistoryFile(file: string): boolean {
		return this.sentHistoryFiles.has(normalizePathKey(file));
	}

	root(): string | undefined {
		return this.rootFor(this.cwd());
	}

	rootFor(targetCwd: string): string | undefined {
		return this.resolveFor(targetCwd).root;
	}

	/**
	 * 这个项目的历史列表该扫哪里 + 怎么判归属。
	 *
	 * 三种布局（优先级从高到低）：
	 * 1. `learnedRoots`：这个项目真的开过一份转录，它的目录就是答案（单项目，不需要过滤）；
	 * 2. `PI_CODING_AGENT_SESSION_DIR`（扁平根）：**所有项目共用一个目录**。SDK 两种摆放都出现过
	 *    （`session-parser` 同口径）：分项目子目录优先，其次才是目录本体——本体里混着所有项目，
	 *    必须回 `matchCwd` 让调用方按转录头的 cwd 过滤（否则会把别人的历史当成本项目的）；
	 * 3. SDK 的 per-cwd 目录推导。
	 */
	resolveFor(targetCwd: string): { root?: string; matchCwd?: string } {
		if (!targetCwd) return {};
		const learned = this.learnedRoots.get(normalizePathKey(targetCwd));
		if (learned) return { root: learned };
		let derived: string | undefined;
		try {
			const base = resolveWorkspaceSessionDir(this.dataDir(), targetCwd);
			derived = sessionDirOfBase(base) ?? undefined;
		} catch {
			derived = undefined;
		}
		const flat = piSessionsRoot();
		if (flat) {
			const flatDir = resolveFsPath(flat);
			const perProject = derived ? join(flatDir, basename(derived)) : undefined;
			if (perProject && existsSync(perProject)) return { root: perProject };
			return { root: flatDir, matchCwd: targetCwd };
		}
		return { root: derived };
	}
}
