/**
 * 转录 schema 契约的守卫：信封形状与版本号只有一个来源。
 *
 * 为什么值得守：这条日志有三方读者（keel-native 写入、重放投影、导入适配器），版本号或字段名分叉
 * 一次，就是"新写的日志自己读不回来"或"导入的历史被判版本不兼容"。这里锁三件事：
 * 1. 版本常量同源（引擎 re-export 的就是契约包那一个值）；
 * 2. 头部判别 fail-closed（版本不认识 / 缺字段一律 false，不做尽力解析）；
 * 3. 条目判别只认 `type` 字段，且三种条目形状互不重叠。
 */
import { describe, expect, it } from "vitest";
import {
	TRANSCRIPT_SCHEMA_VERSION,
	isSupportedTranscriptHeader,
	isTranscriptMessageEntry,
	type TranscriptEntry,
} from "../../server/core/contracts/transcript-schema.js";
import { TRANSCRIPT_SCHEMA_VERSION as ENGINE_VERSION } from "../../keel-engine/src/runtime/transcript.js";

describe("transcript schema contract", () => {
	it("keeps one version constant across contract and engine", () => {
		expect(ENGINE_VERSION).toBe(TRANSCRIPT_SCHEMA_VERSION);
		expect(Number.isInteger(TRANSCRIPT_SCHEMA_VERSION)).toBe(true);
		expect(TRANSCRIPT_SCHEMA_VERSION).toBeGreaterThan(0);
	});

	it("accepts only a matching header (fail-closed on version / shape)", () => {
		const header = { type: "header", schemaVersion: TRANSCRIPT_SCHEMA_VERSION, sessionId: "s1", createdAt: 0 };
		expect(isSupportedTranscriptHeader(header)).toBe(true);
		expect(isSupportedTranscriptHeader({ ...header, schemaVersion: TRANSCRIPT_SCHEMA_VERSION + 1 })).toBe(false);
		expect(isSupportedTranscriptHeader({ ...header, schemaVersion: undefined })).toBe(false);
		expect(isSupportedTranscriptHeader({ ...header, type: "message" })).toBe(false);
		expect(isSupportedTranscriptHeader(null)).toBe(false);
		expect(isSupportedTranscriptHeader("header")).toBe(false);
	});

	it("discriminates entries by `type` only", () => {
		const message: TranscriptEntry<string> = {
			type: "message",
			id: "m1",
			parentId: null,
			message: "hi",
			timestamp: 1,
		};
		const compaction: TranscriptEntry<string> = {
			type: "compaction",
			id: "c1",
			parentId: "m1",
			summary: "did stuff",
			keepFromId: null,
			timestamp: 2,
		};
		const custom: TranscriptEntry<string> = {
			type: "custom",
			id: "x1",
			parentId: "c1",
			customType: "subagent.spawn",
			data: { childSessionId: "sub-1" },
			timestamp: 3,
		};
		expect(isTranscriptMessageEntry(message)).toBe(true);
		expect(isTranscriptMessageEntry(compaction)).toBe(false);
		expect(isTranscriptMessageEntry(custom)).toBe(false);
		// 三种条目的判别字段互不相同（加新条目类型必须同时扩判别，不能只加字段）。
		expect(new Set([message.type, compaction.type, custom.type]).size).toBe(3);
	});
});
