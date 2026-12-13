/**
 * 时间与 id 端口（可注入）：生产取系统，测试取自增。
 *
 * 为什么值得单列一层：不变量 6（重放等价）要求「同一份日志 + 同一批注入的 clock/id → 同一个投影」。
 * 只要 runtime 里还散着裸 `Date.now()` / `randomUUID()`，基于日志的断言就会随环境抖动，
 * 「恢复 / 分叉 / 压缩可重放」也就没法被证明（守卫：`keel-engine-determinism.test.ts`）。
 *
 * 边界：只接管**引擎自己产生**的时间与 id；模型回包里的时间戳归传输层（L0），原样落盘。
 */
import { randomUUID } from "node:crypto";

export interface Clock {
	now(): number;
}

export interface IdFactory {
	next(): string;
}

export const systemClock: Clock = { now: () => Date.now() };

export const systemIds: IdFactory = { next: () => randomUUID() };

/** 单调步进时钟：重放 / 测试用（可复现，且不会因为同一毫秒塌成一个时间点）。 */
export function tickingClock(start = 1_700_000_000_000, step = 1): Clock {
	let current = start;
	return { now: () => (current += step) - step };
}

/** 顺序 id：`id-1`、`id-2`…（重放 / 测试用）。 */
export function sequentialIds(prefix = "id"): IdFactory {
	let seq = 0;
	return { next: () => `${prefix}-${++seq}` };
}
