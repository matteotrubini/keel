/**
 * 内存文件系统：把组件跑在无盘环境（单测 / 移动端本地预演）。
 *
 * 目录是**推导**出来的（任何路径的父级都算目录），所以不需要真的维护树；
 * 这样 `mkdirp` 是空操作、`listDir` 也能给出正确结果，行为与真实 fs 一致。
 */
import type { FilePort, FileStat } from "../ports.js";

interface Entry {
	content: string;
	mtimeMs: number;
}

export interface MemoryFiles extends FilePort {
	/** 测试用：直接读一份内容（不存在返回 undefined）。 */
	text(path: string): string | undefined;
	/** 测试用：当前存在的所有文件路径。 */
	paths(): string[];
}

export function createMemoryFiles(): MemoryFiles {
	const rows = new Map<string, Entry>();
	let clock = 1;

	return {
		async stat(path): Promise<FileStat | null> {
			const entry = rows.get(path);
			return entry ? { size: Buffer.byteLength(entry.content), mtimeMs: entry.mtimeMs } : null;
		},

		async *readLines(path) {
			const entry = rows.get(path);
			if (!entry) return;
			for (const line of entry.content.split("\n")) yield line;
		},

		async readFile(path) {
			const entry = rows.get(path);
			if (!entry) throw new Error(`ENOENT: ${path}`);
			return entry.content;
		},

		async writeFile(path, data) {
			rows.set(path, { content: data, mtimeMs: (clock += 1) });
		},

		async uniqTmp(path) {
			return `${path}.${(clock += 1).toString(16)}.tmp`;
		},

		async rename(from, to) {
			const entry = rows.get(from);
			if (!entry) throw new Error(`ENOENT: ${from}`);
			rows.delete(from);
			rows.set(to, { ...entry, mtimeMs: (clock += 1) });
		},

		async rm(path) {
			rows.delete(path);
		},

		async mkdirp() {
			// 目录由路径推导，不需要物化。
		},

		async listDir(path) {
			const prefix = `${path.replace(/\/+$/, "")}/`;
			const names = new Map<string, boolean>();
			for (const key of rows.keys()) {
				if (!key.startsWith(prefix)) continue;
				const rest = key.slice(prefix.length);
				const slash = rest.indexOf("/");
				if (slash === -1) names.set(rest, false);
				else names.set(rest.slice(0, slash), true);
			}
			return [...names].map(([name, dir]) => ({ name, isDir: dir }));
		},

		text(path) {
			return rows.get(path)?.content;
		},

		paths() {
			return [...rows.keys()];
		},
	};
}
