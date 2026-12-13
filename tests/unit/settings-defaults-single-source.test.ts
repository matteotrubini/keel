/**
 * 设置项缺省值单源守卫：`DEFAULT_CLIENT_SETTINGS` 与归一化路径必须给出**同一个**缺省值。
 *
 * 背景：`settings-schema.ts` 的默认对象曾自己写一份字面量（`retryMaxAttempts: 3`），
 * 而 `settings-normalize.ts` 的 `DEFAULT_RETRY_MAX_ATTEMPTS` 是 6——同一个「没存过这个字段」
 * 的新客户端，走两条读路径得到两个重试次数；`subagentAutoWakeMaxTurns: 5` 更严重：
 * 它绕过了 `defaultSubagentAutoWakeMaxTurns()`，于是 `KEEL_SUBAGENT_AUTO_WAKE_MAX_TURNS`
 * 对所有新建客户端失效。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_CLIENT_SETTINGS } from "../../server/core/runtime/settings-schema.js";
import {
	DEFAULT_CODEMODE_INLINE_BUDGET,
	DEFAULT_KEEP_RECENT_MESSAGES,
	DEFAULT_RETRY_MAX_ATTEMPTS,
	DEFAULT_SKILLS_CATALOG_BUDGET,
	DEFAULT_SKILLS_CATALOG_MAX_DESC,
	DEFAULT_SKILLS_FULL_TEXT_MAX_BYTES,
	DEFAULT_SKILLS_MAX_FILE_BYTES,
	defaultSubagentAutoWakeMaxTurns,
	normalizeRetryMaxAttempts,
} from "../../server/core/runtime/settings-normalize.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const schemaSource = readFileSync(join(ROOT, "server/core/runtime/settings-schema.ts"), "utf8");

/** 默认对象本体（`Object.freeze({...})` 到行首 `})`）。 */
function defaultsBlock(): string {
	const start = schemaSource.indexOf("export const DEFAULT_DARK_MINIMAL_SETTINGS");
	const end = schemaSource.indexOf("\n});", start);
	expect(start).toBeGreaterThanOrEqual(0);
	expect(end).toBeGreaterThan(start);
	return schemaSource.slice(start, end);
}

describe("设置缺省值：单源", () => {
	it("默认对象里不再给 DEFAULT_* 覆盖的字段写字面量", () => {
		const block = defaultsBlock();
		const handWritten =
			/(retryMaxAttempts|keepRecentMessages|codemodeInlineBudget|subagentAutoWakeMaxTurns|skillsCatalogMaxDesc|skillsCatalogBudget|skillsMaxFileBytes|skillsFullTextMaxBytes)\s*:\s*\d/;
		expect(handWritten.test(block), "默认对象里出现裸数字：改引 settings-normalize 的 DEFAULT_* / 默认函数").toBe(
			false,
		);
	});

	it("两条读路径给出同一个缺省值（这就是当初分叉的那一处）", () => {
		expect(normalizeRetryMaxAttempts(undefined)).toBe(DEFAULT_CLIENT_SETTINGS.retryMaxAttempts);
		expect(DEFAULT_CLIENT_SETTINGS.retryMaxAttempts).toBe(DEFAULT_RETRY_MAX_ATTEMPTS);
		expect(normalizeRetryMaxAttempts(undefined)).toBe(DEFAULT_RETRY_MAX_ATTEMPTS);
	});

	it("数值型缺省值与 DEFAULT_* 常量逐个相等", () => {
		expect(DEFAULT_CLIENT_SETTINGS.keepRecentMessages).toBe(DEFAULT_KEEP_RECENT_MESSAGES);
		expect(DEFAULT_CLIENT_SETTINGS.codemodeInlineBudget).toBe(DEFAULT_CODEMODE_INLINE_BUDGET);
		expect(DEFAULT_CLIENT_SETTINGS.skillsCatalogMaxDesc).toBe(DEFAULT_SKILLS_CATALOG_MAX_DESC);
		expect(DEFAULT_CLIENT_SETTINGS.skillsCatalogBudget).toBe(DEFAULT_SKILLS_CATALOG_BUDGET);
		expect(DEFAULT_CLIENT_SETTINGS.skillsMaxFileBytes).toBe(DEFAULT_SKILLS_MAX_FILE_BYTES);
		expect(DEFAULT_CLIENT_SETTINGS.skillsFullTextMaxBytes).toBe(DEFAULT_SKILLS_FULL_TEXT_MAX_BYTES);
	});

	it("子代理自动唤醒上限走默认函数（否则环境变量对新建客户端不生效）", () => {
		expect(DEFAULT_CLIENT_SETTINGS.subagentAutoWakeMaxTurns).toBe(defaultSubagentAutoWakeMaxTurns());
	});
});
