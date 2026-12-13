/** 稳定标识：同输入同输出，测试与幂等判断都靠它，不靠随机数。 */
import { createHash } from "node:crypto";

/** 16 进制摘要（长度可控，给文件名用）。 */
export function digestId(...parts: readonly string[]): string {
	return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

/**
 * 目标会话 id：有历史回执就复用，否则**由会话 id 与目标引擎确定性推导**。
 *
 * 必须是纯函数——`plan()` 要能重复调用给出同一个落点，否则「预览」和「执行」
 * 指向两个不同的文件（一致性测试 A6 就是抓这个）。确定性带来的副作用正是我们要的：
 * 同一份会话搬去同一个引擎永远只有一个目标会话，不产生第二份文件。
 */
export function targetSessionId(existing: string | undefined, seed: string): string {
	if (existing && existing.trim()) return existing;
	return stableUuid(`${seed}:target`);
}

/** uuid 形状的稳定 id：某些引擎的转录要求 uuid 格式，伪随机但不随进程变。 */
export function stableUuid(seed: string): string {
	const hex = digestId(seed).slice(0, 32);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
