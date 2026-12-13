/**
 * 路径归一键单源守卫（docs/single-source-remediation.md 批次 F）。
 *
 * 「两个路径是不是同一个」的规则（绝对化 / win32 大小写 / 盘符 / 尾斜杠 / `ssh://`）
 * 只许住在 `server/core/runtime/projects-schema.ts` 的 `normalizePathKey`。
 * 曾经 `connection-init`（同名本地函数）、`session-delete`（normalizeForCompare）、
 * `domains/bots/refs`（自制大小写比较）各写一份——SSH 工作区、盘符大小写、尾分隔符
 * 在副本下会算出不同的键，于是会话去重 / Bot 私聊复用 / 草稿共用 / 删转录保护各自漏判。
 */
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { normalizePathKey } from "../../server/core/runtime/projects-schema.js";
import { KEEL_SRC, walkTypeScript } from "../helpers/guard-roots.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SINGLE_SOURCE = "server/core/runtime/projects-schema.ts";

describe("路径归一键：单源", () => {
	it("归一语义（盘符 / 尾斜杠 / ssh）", () => {
		expect(normalizePathKey("ssh://host/work")).toBe("ssh://host/work");
		const a = normalizePathKey("e:/work/p/");
		const b = normalizePathKey("E:\\work\\p\\");
		expect(a).toBe(b);
	});

	it("只有单源定义归一键（别的文件不许再写第二份）", () => {
		const definers = walkTypeScript(KEEL_SRC)
			.map((file) => relative(ROOT, file).split("\\").join("/"))
			.filter((rel) =>
				/function\s+(normalizePathKey|normalizeForCompare)\s*\(/.test(readFileSync(join(ROOT, rel), "utf8")),
			);
		expect(definers).toEqual([SINGLE_SOURCE]);
	});

	it("原来的三个副本改为引单源", () => {
		const consumers = [
			"server/core/runtime/app/connection-init.ts",
			"server/core/runtime/app/session-delete.ts",
			"server/core/runtime/domains/bots/refs.ts",
		];
		const missing = consumers.filter((rel) => !readFileSync(join(ROOT, rel), "utf8").includes("normalizePathKey"));
		expect(missing).toEqual([]);
	});
});
