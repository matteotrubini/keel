import { describe, expect, it } from "vitest";
import {
	createClaudeAdapter,
	createCodexAdapter,
	createMemoryFiles,
	type ConversationRecord,
} from "../../server/core/conversation/index.js";
import { runAdapterConformance } from "../../server/core/conversation/testing/conformance.js";

function record(): ConversationRecord {
	return {
		schemaVersion: 1,
		id: "conf-1",
		title: "一致性探针",
		scope: "proj-a",
		cwd: "/work/proj-a",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		messages: [],
		provenance: { engine: "pi" },
	};
}

describe("引擎适配器一致性（A0–A6）", () => {
	for (const [name, factory] of [
		["claude", createClaudeAdapter],
		["codex", createCodexAdapter],
	] as const) {
		it(`${name} 适配器全量通过`, async () => {
			const files = createMemoryFiles();
			const report = await runAdapterConformance(factory(), { files, root: `/roots/${name}`, record: record() });
			expect(report.failed, report.failed.map((item) => `${item.check}: ${item.detail}`).join("\n")).toEqual([]);
			expect(report.passed.length).toBeGreaterThanOrEqual(5);
		});
	}

	it("只读适配器（无 sink）被判定为只读，不偷偷写库", async () => {
		const claude = createClaudeAdapter();
		const readOnly = { id: claude.id, source: claude.source };
		const files = createMemoryFiles();
		const report = await runAdapterConformance(readOnly, { files, root: "/roots/readonly", record: record() });
		expect(report.failed).toEqual([]);
		expect(report.passed).toContain("A5 无 sink 适配器声明为只读");
	});
});
