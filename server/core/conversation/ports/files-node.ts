/** 真实文件系统实现：组件里唯一允许 `import node:fs` 的地方。 */
import { createReadStream } from "node:fs";
import { promises as fsp } from "node:fs";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import type { FilePort, FileStat } from "../ports.js";

export function createNodeFiles(): FilePort {
	return {
		async stat(path): Promise<FileStat | null> {
			try {
				const info = await fsp.stat(path);
				if (!info.isFile()) return null;
				return { size: info.size, mtimeMs: info.mtimeMs };
			} catch {
				return null;
			}
		},

		async *readLines(path) {
			let stream: ReturnType<typeof createReadStream> | undefined;
			let reader: ReturnType<typeof createInterface> | undefined;
			try {
				stream = createReadStream(path, { encoding: "utf8" });
				reader = createInterface({ input: stream, crlfDelay: Infinity });
				for await (const line of reader) yield line;
			} catch (error) {
				// 文件不存在 = 没有行；其余错误照抛（静默吞掉会把「读不了」伪装成「空会话」）。
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			} finally {
				reader?.close();
				stream?.destroy();
			}
		},

		async readFile(path) {
			return await fsp.readFile(path, "utf8");
		},

		async writeFile(path, data) {
			await fsp.mkdir(dirname(path), { recursive: true });
			await fsp.writeFile(path, data, "utf8");
		},

		async uniqTmp(path) {
			return `${path}.${randomBytes(6).toString("hex")}.tmp`;
		},

		async rename(from, to) {
			await fsp.mkdir(dirname(to), { recursive: true });
			await fsp.rename(from, to);
		},

		async rm(path) {
			await fsp.rm(path, { force: true });
		},

		async mkdirp(path) {
			await fsp.mkdir(path, { recursive: true });
		},

		async listDir(path) {
			try {
				const entries = await fsp.readdir(path, { withFileTypes: true });
				return entries.map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }));
			} catch {
				return [];
			}
		},
	};
}
