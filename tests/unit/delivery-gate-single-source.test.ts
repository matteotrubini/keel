import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceOf } from "../helpers/guard-roots.js";

/**
 * 入站投递门的单源守卫（issues/929 → #958 之后的形态）。
 *
 * 判定只有一处：`server/core/runtime/domains/turns/gate.ts` 的 `turnGateOf()`，由 `TurnRunner` 的
 * start / steer / startCustom / deliver 四个入口统一执行（行为用例见 `turn-gate.test.ts`）。
 *
 * 历史的宿主门 `server/conversation-delivery.ts` 已删：它零生产调用者、却仍被文档当 ★ 单源，
 * 于是「守卫全绿、红线已假」。本文件钉住两件事：闸真的在咽喉上；死门不许复活。
 */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const gateSource = readFileSync(sourceOf("domains/turns/gate"), "utf8");
const runnerSource = readFileSync(sourceOf("domains/turns/turn-runner"), "utf8");

describe("入站投递门单源（domains/turns/gate.ts）", () => {
	it("判定、门关错误与文案匹配都只有这一份", () => {
		expect(gateSource).toContain("export function turnGateOf");
		expect(gateSource).toContain("export class TurnGatedError");
		expect(gateSource).toContain("/compaction is in progress/i");
	});

	it("闸接在唯一喂轮出口上，不是摆在旁边的死模块", () => {
		expect(runnerSource).toContain("turnGateOf(");
		expect(runnerSource).toContain("assertGateOpen(");
	});

	it("宿主那套零调用者的第二份判定不许复活", () => {
		expect(existsSync(`${ROOT}server/conversation-delivery.ts`)).toBe(false);
	});
});
