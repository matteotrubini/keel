/**
 * 出帧内容键单源守卫（docs/single-source-remediation.md §五 第 1 项，批次 J）。
 *
 * 「这一帧与本 sink 上一帧是不是同一份内容」原来有两套独立实现：
 * - `server/snapshot-channel.ts` 的 `snapshotContentKey`（通用引擎 + 扇出叶子用）；
 * - `server/core/runtime/domains/snapshots/content-key.ts` 的 `buildKey`（pi 引擎发布器用），
 *   注释里只能写「与 server/snapshot-channel.ts 逐字对齐」——那就是分叉的开始。
 *
 * 现在口径本体只有一份（内核树），闸只**用**它。函数引用相等是最强的证据：
 * `server` 侧导出的就是 keel 那个函数本体，不可能再各写一份。
 *
 * 注意：**闸本身**仍是两处（`AGENTS.md` 的红线：出帧只走 `snapshot-channel`；
 * `server/core/runtime/domains/snapshots/*` 是内核树里的同形闸，由 `snapshot-channel-single-source`
 * 守卫登记为「只许变短」的清单）。本守卫只管**内容键与身份序列判定**这一颗叶子。
 */
import { describe, expect, it } from "vitest";
import {
	snapshotContentKey as keelContentKey,
	sameIdSequence,
} from "../../server/core/runtime/domains/snapshots/content-key.js";
import { snapshotContentKey as gateContentKey } from "../../server/snapshot-channel.js";

describe("出帧内容键：单源", () => {
	it("闸导出的就是内核树里那个函数（同一个引用，不是同名两份）", () => {
		expect(gateContentKey).toBe(keelContentKey);
	});

	it("口径：剔 rev / version，也不含 messages", () => {
		const a = keelContentKey({ rev: 1, version: 2, sessionId: "s", isStreaming: false, messages: [{ id: "m1" }] });
		const b = keelContentKey({ rev: 99, version: 100, sessionId: "s", isStreaming: false, messages: [{ id: "m2" }] });
		expect(a).toBe(b);
		expect(a).not.toContain("m1");
		expect(keelContentKey({ rev: 1, sessionId: "s", isStreaming: true })).not.toBe(a);
	});

	it("身份序列判定只认全等（顺序敏感）", () => {
		expect(sameIdSequence(["a", "b"], ["a", "b"])).toBe(true);
		expect(sameIdSequence(["a", "b"], ["b", "a"])).toBe(false);
		expect(sameIdSequence(["a"], ["a", "b"])).toBe(false);
		expect(sameIdSequence([], [])).toBe(true);
	});
});
