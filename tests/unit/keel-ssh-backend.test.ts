/**
 * 远程 SSH 载体的守卫：**读/写/列/执行四个入口都过闸**，且失败形状与本地载体一致。
 *
 * 为什么值得守：执行载体是唯一能越过工作区边界的通道。远程边界只能做词法判断（远程 `realpath`
 * 代价高），所以这条守卫的重点不是"能不能连上"，而是**每个入口都拒绝越界**——漏一个入口，
 * 模型就能读写根外的路径，而日志里看不出任何异常。
 */
import { describe, expect, it } from "vitest";
import { posix } from "node:path";
import { PathOutsideRootsError } from "../../keel-engine/src/index.js";
import {
	createRemoteSshBackend,
	isInsideRoot,
	type RemoteSshTransport,
} from "../../server/keel-engine/keel-ssh-backend.js";

const URI = "ssh://deploy@example.com:22/srv/app";
const ROOT = "/srv/app";

/** 假宿主的 SSH 服务：内存文件系统 + 记录每次调用（便于断言"确实没发出去"）。 */
function fakeTransport(files: Record<string, string> = {}) {
	const writes: string[] = [];
	const execs: Array<{ command: string; cwd?: string }> = [];
	const transport: RemoteSshTransport = {
		async execInWorkspace(uri, command, opts) {
			expect(uri).toBe(URI);
			execs.push({ command, ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
			return { stdout: `ran:${command}`, stderr: "", exitCode: 0 };
		},
		async sftpReadFile(uri, path) {
			expect(uri).toBe(URI);
			if (!(path in files)) throw new Error(`ENOENT ${path}`);
			return { data: Buffer.from(files[path]!, "utf8"), size: files[path]!.length };
		},
		async sftpWriteFile(_uri, path, content) {
			writes.push(path);
			files[path] = String(content);
		},
		async sftpReaddir(_uri, path) {
			expect(path).toBe(ROOT);
			return [
				{ name: "src", type: "dir" as const, size: 0, mtime: 0 },
				{ name: "README.md", type: "file" as const, size: 12, mtime: 0 },
			];
		},
		async sftpStat() {
			return { isDirectory: true, isFile: false, size: 0, mtime: 0 };
		},
	};
	return { transport, writes, execs, files };
}

describe("remote ssh backend", () => {
	it("reports the ssh kind and the workspace root as cwd", () => {
		const { transport } = fakeTransport();
		const backend = createRemoteSshBackend({ uri: URI, root: ROOT, transport });
		expect(backend.kind).toBe("ssh");
		expect(backend.cwd).toBe(ROOT);
	});

	it("reads and writes inside the root, resolving relative paths against it", async () => {
		const { transport, files, writes } = fakeTransport({ [`${ROOT}/a.txt`]: "hello" });
		const backend = createRemoteSshBackend({ uri: URI, root: ROOT, transport });
		await expect(backend.readFile(`${ROOT}/a.txt`)).resolves.toBe("hello");
		await expect(backend.readFile("a.txt")).resolves.toBe("hello");
		await backend.writeFile("sub/b.txt", "x");
		expect(writes).toEqual([posix.join(ROOT, "sub/b.txt")]);
		expect(files[`${ROOT}/sub/b.txt`]).toBe("x");
	});

	it("lists directories with dir/file kinds", async () => {
		const { transport } = fakeTransport();
		const backend = createRemoteSshBackend({ uri: URI, root: ROOT, transport });
		expect(await backend.listDir()).toEqual([
			{ name: "src", kind: "dir" },
			{ name: "README.md", kind: "file" },
		]);
	});

	it("refuses every escape: read, write, list and exec cwd", async () => {
		const { transport, writes, execs } = fakeTransport();
		const backend = createRemoteSshBackend({ uri: URI, root: ROOT, transport });

		for (const escape of ["../etc/passwd", "/etc/passwd", `${ROOT}/../etc/passwd`, "/srv/app-other/x"]) {
			await expect(backend.readFile(escape)).rejects.toBeInstanceOf(PathOutsideRootsError);
			await expect(backend.writeFile(escape, "x")).rejects.toBeInstanceOf(PathOutsideRootsError);
			await expect(backend.listDir(escape)).rejects.toBeInstanceOf(PathOutsideRootsError);
			await expect(backend.exec("ls", { cwd: escape })).rejects.toBeInstanceOf(PathOutsideRootsError);
		}
		// fail-closed：越界的写和命令一次都不该发到远端。
		expect(writes).toEqual([]);
		expect(execs).toEqual([]);
	});

	it("runs commands in the root by default and maps failures into the ExecResult shape", async () => {
		const { transport, execs } = fakeTransport();
		const backend = createRemoteSshBackend({ uri: URI, root: ROOT, transport });
		const ok = await backend.exec("npm test");
		expect(ok).toMatchObject({ exitCode: 0, stdout: "ran:npm test", timedOut: false, aborted: false });
		expect(execs[0]).toEqual({ command: "npm test", cwd: ROOT });

		// 传输层抛错（连接断）：仍然返回 ExecResult，错误进 stderr——上层不需要区分两套形状。
		const broken = createRemoteSshBackend({
			uri: URI,
			root: ROOT,
			transport: { ...transport, execInWorkspace: async () => Promise.reject(new Error("connection lost")) },
		});
		expect(await broken.exec("ls")).toMatchObject({ exitCode: 1, stderr: "connection lost" });
	});

	it("keeps the lexical boundary honest at the edges", () => {
		expect(isInsideRoot("/srv/app", "/srv/app")).toBe(true);
		expect(isInsideRoot("/srv/app/sub/f.txt", "/srv/app")).toBe(true);
		// 前缀相同但不是子目录：必须拒绝（`/srv/app-other` 不是 `/srv/app` 的子路径）。
		expect(isInsideRoot("/srv/app-other/f.txt", "/srv/app")).toBe(false);
		expect(isInsideRoot("/", "/")).toBe(true);
	});
});
