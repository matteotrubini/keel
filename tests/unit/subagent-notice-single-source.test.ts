/**
 * 子代理完成通知单源守卫：正文渲染、合并 / 限速策略与开关判据只许有 `server/core/runtime/subagent-notices.ts` 一份；
 * 终态收口（注册表 → 账本 → 一 run 一条通知）只许有 `app/subagent-settlement.ts` 一份。
 * 两个引擎（pi 的 `app/subagent-runtime.ts`、通用引擎的 `server/universal/universal-session.ts`）
 * 只提供投递 / 提交 / 幂等读 / 告警四个口——想加第三个引擎就走同一支，别在引擎层再写一份。
 */
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	LEGACY_SUBAGENT_NOTICE_HEADER_EN,
	SUBAGENT_NOTICE_HEADER,
} from "../../server/core/runtime/subagent-notices.js";
import { SCAN_ROOTS, isShim, walkTypeScript } from "../helpers/guard-roots.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SINGLE_SOURCE = "server/core/runtime/subagent-notices.ts";
const SETTLEMENT = "server/core/runtime/app/subagent-settlement.ts";
const ENGINES = ["server/core/runtime/app/subagent-runtime.ts", "server/universal/universal-session.ts"];

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

/** 生产源码（`server/` + `server/core/runtime/`），去掉纯 re-export shim。 */
function implementations(): string[] {
	return SCAN_ROOTS.flatMap((dir) => walkTypeScript(dir))
		.filter((file) => !isShim(readFileSync(file, "utf8")))
		.map((file) => relative(ROOT, file).replaceAll("\\", "/"));
}

describe("子代理完成通知：单源守卫", () => {
	it("活代码里只有单源在渲染通知标题（第二份格式化器就是分叉的开始）", () => {
		const offenders = implementations().filter(
			(rel) => rel !== SINGLE_SOURCE && source(rel).includes(SUBAGENT_NOTICE_HEADER),
		);
		expect(offenders).toEqual([]);
	});

	it("前端只能引标题常量，不许再手写中文/英文辨识串", () => {
		const web = source("web/src/features/messages/message-helpers.tsx");
		expect(web).toContain("SUBAGENT_NOTICE_HEADER");
		expect(web).not.toContain(SUBAGENT_NOTICE_HEADER);
		expect(web).not.toContain(LEGACY_SUBAGENT_NOTICE_HEADER_EN);
	});

	it("两个引擎都走同一支流水线（不许自己拼通知）", () => {
		for (const rel of ENGINES) {
			const text = source(rel);
			expect(text, `${rel} 没有接 subagent-notices`).toContain("subagent-notices.js");
			expect(text, `${rel} 没有用 createSubagentNotices`).toContain("createSubagentNotices(");
		}
		expect(source("server/core/runtime/app/subagent-runtime.ts"), "pi 引擎没有走终态收口单源").toContain(
			"createSubagentSettlement(",
		);
		expect(source("server/universal/universal-session.ts"), "通用引擎没有用 shouldAutoNotify").toContain(
			"shouldAutoNotify(",
		);
	});

	it("开关判据只有一份：引擎层与收口层都不许手写 notifyOnDone 判断", () => {
		const handRolled = [...ENGINES, SETTLEMENT].filter((rel) => source(rel).includes("notifyOnDone !== false"));
		expect(handRolled).toEqual([]);
		expect(source(SETTLEMENT), "终态收口没有用 shouldAutoNotify").toContain("shouldAutoNotify(");
	});
});
