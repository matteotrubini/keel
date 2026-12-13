/**
 * 后台任务的**落盘层**：任务目录布局、metadata 原子读写、输出文件的字节窗口读取。
 *
 * 改造自 `pi-background-tasks` v2.6.10（ISC）的 `src/core/task-durable.ts` + `src/core/common.ts`
 * 的日志读取部分，换成 keel 的契约：
 *   · metadata 走 `server/core/runtime/versioned-doc.ts`（认不出就拒写、不写回；不许在这里再抄一份版本判定）；
 *   · 输出文件是**纯文本日志**，读一律按字节窗口，不切坏 UTF-8 序列；
 *   · 一个任务 = `<dir>/<id>.json` + `<dir>/<id>.output`，删任务就是删这两个文件。
 *
 * 目录布局：
 *
 * ```
 * <dataDir>/bg-tasks/
 *   b1a2b3c4.json     ← 元数据（version 1，终态真值）
 *   b1a2b3c4.output   ← 子进程 stdout+stderr 原样追加
 * ```
 */
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { openVersionedDoc } from "../core/runtime/versioned-doc.js";
import { normalizeReason, normalizeStatus, type BgTaskSnapshot } from "./types.js";

/** 读尾部时最多扫这么多字节：再大的日志也只回最后一段，别把上下文淹了。 */
const READ_WINDOW = 256 * 1024;
/** 无主 output 的宽限（见 `sweepOrphanOutputs`）：同目录可能还有另一份注册表正在写。 */
export const ORPHAN_OUTPUT_GRACE_MS = 5_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function taskPaths(dir: string, id: string): { metadataPath: string; outputPath: string } {
	const base = resolve(dir);
	return { metadataPath: join(base, `${id}.json`), outputPath: join(base, `${id}.output`) };
}

export function ensureTaskDir(dir: string): string {
	const base = resolve(dir);
	mkdirSync(base, { recursive: true });
	return base;
}

function str(value: unknown, max = 4096): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * metadata → 快照。**形状不认识就返回 null**（`versioned-doc` 会按 foreign 处理：不覆盖、不写回），
 * 只有「id + status + 命令」齐全才算一条任务记录。
 */
export function parseTaskMetadata(raw: Record<string, unknown>): BgTaskSnapshot | null {
	const id = str(raw.id, 64);
	const status = normalizeStatus(raw.status);
	const command = str(raw.command, 64 * 1024);
	const outputPath = str(raw.outputPath, 4096);
	const metadataPath = str(raw.metadataPath, 4096);
	const startTime = num(raw.startTime);
	if (!id || !ID_RE.test(id) || !status || !command || !outputPath || !metadataPath) return null;
	if (startTime === undefined || startTime < 0) return null;
	const endTime = num(raw.endTime);
	const exitCode = raw.exitCode === null ? null : num(raw.exitCode);
	const signal = raw.signal === null ? null : str(raw.signal, 32);
	const pid = num(raw.pid);
	const origin = str(raw.origin, 128);
	const clientId = str(raw.clientId, 128);
	const error = str(raw.error, 8192);
	const timeoutSec = num(raw.timeoutSec);
	const bytesWritten = num(raw.bytesWritten);
	const notificationTimeoutSec = num(raw.notificationTimeoutSec);
	const reason = normalizeReason(raw.reason);
	return {
		id,
		name: str(raw.name, 512) ?? id,
		command,
		status,
		cwd: str(raw.cwd, 4096) ?? "",
		outputPath,
		metadataPath,
		startTime,
		...(endTime === undefined ? {} : { endTime }),
		...(exitCode === undefined ? {} : { exitCode }),
		...(signal === undefined ? {} : { signal }),
		...(pid === undefined ? {} : { pid }),
		...(origin === undefined ? {} : { origin }),
		...(clientId === undefined ? {} : { clientId }),
		...(error === undefined ? {} : { error }),
		...(raw.foreground === true ? { foreground: true } : {}),
		notified: raw.notified === true,
		bytesWritten: bytesWritten === undefined ? 0 : Math.max(0, Math.floor(bytesWritten)),
		timeoutSec: timeoutSec === undefined ? 0 : Math.max(0, Math.floor(timeoutSec)),
		...(notificationTimeoutSec === undefined
			? {}
			: { notificationTimeoutSec: Math.max(0, Math.floor(notificationTimeoutSec)) }),
		...(reason === undefined ? {} : { reason }),
	};
}

function serializeTaskMetadata(task: BgTaskSnapshot): Record<string, unknown> {
	return {
		version: 1,
		id: task.id,
		name: task.name,
		command: task.command,
		status: task.status,
		cwd: task.cwd,
		outputPath: task.outputPath,
		metadataPath: task.metadataPath,
		startTime: task.startTime,
		...(task.endTime === undefined ? {} : { endTime: task.endTime }),
		...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
		...(task.signal === undefined ? {} : { signal: task.signal }),
		...(task.pid === undefined ? {} : { pid: task.pid }),
		...(task.origin === undefined ? {} : { origin: task.origin }),
		...(task.clientId === undefined ? {} : { clientId: task.clientId }),
		...(task.error === undefined ? {} : { error: task.error }),
		...(task.foreground === true ? { foreground: true } : {}),
		notified: task.notified,
		bytesWritten: task.bytesWritten,
		timeoutSec: task.timeoutSec,
		...(task.notificationTimeoutSec === undefined ? {} : { notificationTimeoutSec: task.notificationTimeoutSec }),
		...(task.reason === undefined ? {} : { reason: task.reason }),
	};
}

/** 写一条 metadata：先判态再写（认不出/损坏一律拒写，不把别人的数据按我们的形状覆盖掉）。 */
export async function writeTaskMetadata(task: BgTaskSnapshot): Promise<void> {
	const doc = openVersionedDoc<BgTaskSnapshot | null>({
		file: task.metadataPath,
		label: "bg-tasks",
		versions: [1],
		parse: parseTaskMetadata,
		serialize: (value) => serializeTaskMetadata(value as BgTaskSnapshot),
		empty: () => null,
	});
	await doc.write(task);
}

/** 读一条 metadata；不存在 / 版本不认识 / 形状不认识都返回 null（不抛错）。 */
export function readTaskMetadata(metadataPath: string): BgTaskSnapshot | null {
	if (!existsSync(metadataPath)) return null;
	const doc = openVersionedDoc<BgTaskSnapshot | null>({
		file: metadataPath,
		label: "bg-tasks",
		versions: [1],
		parse: parseTaskMetadata,
		serialize: (value) => serializeTaskMetadata(value as BgTaskSnapshot),
		empty: () => null,
	});
	return doc.read();
}

/** 列出目录里的全部任务（按开始时间倒序）。坏文件跳过，不让一条烂数据拖垮整张列表。 */
export function listTaskMetadata(dir: string): BgTaskSnapshot[] {
	let names: string[];
	try {
		names = readdirSync(resolve(dir));
	} catch {
		return [];
	}
	const out: BgTaskSnapshot[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const id = name.slice(0, -".json".length);
		if (!ID_RE.test(id)) continue;
		try {
			const task = readTaskMetadata(join(resolve(dir), name));
			if (task) out.push(task);
		} catch {}
	}
	out.sort((a, b) => b.startTime - a.startTime || b.id.localeCompare(a.id));
	return out;
}

/** 删掉一个任务的两个文件（清理超期终态任务用）。 */
export function removeTaskFiles(dir: string, id: string): void {
	if (!ID_RE.test(id)) return;
	const { metadataPath, outputPath } = taskPaths(dir, id);
	for (const path of [metadataPath, outputPath]) {
		try {
			rmSync(path, { force: true });
		} catch {}
	}
}

/** 非破坏性读尾部：只回最后 `lines` 行，最多扫 256KB。 */
export function readTailText(path: string, lines: number): string {
	if (lines <= 0 || !existsSync(path)) return "";
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return "";
	}
	if (size === 0) return "";
	const window = Math.min(size, READ_WINDOW);
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(window);
		readSync(fd, buffer, 0, window, size - window);
		// 从中间开始读可能切在 UTF-8 多字节中间：丢掉首行残片（窗口 == 文件时不会有残片）。
		const text = buffer.toString("utf8");
		const body = size > window ? text.slice(text.indexOf("\n") + 1) : text;
		return body.split(/\r?\n/).slice(-lines).join("\n").trimEnd();
	} finally {
		closeSync(fd);
	}
}

/** 增量读：**从 `offset` 起最多回一窗**（默认 256KB），并报告未读字节数。
 *
 * 为什么不是「回最后一窗」：旧实现把窗口夹到文件尾（`start = max(offset, size - WINDOW)`）且 `next` 直接
 * 设成 `size` —— 中间那段**静默丢失**。实测 300KB 日志从 0 读：只回 262144 字符、`next` 跳到 307225，
 * 开头 45KB 永远读不到且没有任何截断标记（`bg_task(incremental)` 追长日志正好漏掉最早的报错行）。
 *
 * 游标必须**单调、连续**：一窗读完就停在那里（`pending > 0`），下一次接着读。
 * 窗口边界还要对齐 UTF-8 字符起始（多字节字符被切成两半会在两边各出一个替换符）。
 */
export function readFromOffset(
	path: string,
	offset: number,
	maxBytes: number = READ_WINDOW,
): { text: string; next: number; pending: number } {
	if (!existsSync(path)) return { text: "", next: offset, pending: 0 };
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return { text: "", next: offset, pending: 0 };
	}
	// 文件被截短 / 换掉：游标回落到真实末尾，不假装「没有新输出」。
	if (size <= offset) return { text: "", next: size, pending: 0 };
	const start = Math.max(0, Math.floor(offset));
	const window = Math.max(1, Math.min(READ_WINDOW, Math.floor(maxBytes) || READ_WINDOW));
	// 多读 4 字节用来找字符边界（一个 UTF-8 序列最多 4 字节）。
	const hardEnd = Math.min(size, start + window + 4);
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(hardEnd - start);
		readSync(fd, buffer, 0, hardEnd - start, start);
		let cut = Math.min(window, hardEnd - start);
		// 若 cut 落在续字节（10xxxxxx）上就往前退到字符起始：那几个字节留给下一次读。
		if (hardEnd < size) {
			while (cut > 0 && (buffer[cut] & 0xc0) === 0x80) cut--;
		}
		const end = start + cut;
		return { text: buffer.subarray(0, cut).toString("utf8"), next: end, pending: size - end };
	} finally {
		closeSync(fd);
	}
}

/**
 * 删掉**无主输出文件**（`<id>.output` 有、`<id>.json` 没有），返回被删的 id。
 *
 * 什么时候会有：前台等待任务（`runJobWithWait`）从不落 metadata（它不该进面板），一旦调用方被中止 /
 * server 崩在等待窗口里，`<id>.output` 就留在盘上，而 `listTaskMetadata()` 只认 `.json` —— 于是它
 * 永远没人认领（`pruneTerminal` 只清还在内存表里的记录，重启后就管不着了）。
 *
 * 只删 mtime 早于 `staleBefore` 的：同目录可能还有另一份注册表正在写（测试并行 / 异常双实例），
 * 刚创建的文件不碰。调用点是 `BgTaskRegistry.reconcile()`（每个进程启动一次）。
 */
export function sweepOrphanOutputs(dir: string, opts: { staleBefore?: number } = {}): string[] {
	const base = resolve(dir);
	let names: string[];
	try {
		names = readdirSync(base);
	} catch {
		return [];
	}
	const withMetadata = new Set<string>();
	const outputs: string[] = [];
	for (const name of names) {
		if (name.endsWith(".json")) {
			withMetadata.add(name.slice(0, -".json".length));
			continue;
		}
		if (!name.endsWith(".output")) continue;
		const id = name.slice(0, -".output".length);
		if (ID_RE.test(id)) outputs.push(id);
	}
	const staleBefore = opts.staleBefore ?? Date.now();
	const removed: string[] = [];
	for (const id of outputs) {
		if (withMetadata.has(id)) continue;
		const { outputPath } = taskPaths(base, id);
		try {
			if (statSync(outputPath).mtimeMs > staleBefore) continue;
		} catch {
			continue;
		}
		try {
			rmSync(outputPath, { force: true });
			removed.push(id);
		} catch {}
	}
	return removed;
}

/** 输出文件当前字节数（重启对账时用；读不到按 0）。 */
export function outputSize(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}
