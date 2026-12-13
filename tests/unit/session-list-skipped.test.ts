import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { refreshSessions } from "../../server/core/runtime/domains/history/frame.js";
import type { ServerMessage } from "../../server/core/runtime/protocol.js";

/**
 * 历史列表出口的唯一语义：**空帧是权威答案**（客户端收到会整片清掉已渲染的行）。
 * 所以「这次没读到目录」必须与「这个项目真的没有历史」走两条路，不能共用一条出口。
 */
describe("历史列表出口：读不到目录 ≠ 没有历史", () => {
	const transport = () => {
		const sent: ServerMessage[] = [];
		return {
			sent,
			port: {
				send: (msg: ServerMessage) => void sent.push(msg),
				isClosed: () => false,
			},
		};
	};

	it("目录读不出来：不发帧，并把 skipped 交回调用方", async () => {
		const missing = join(mkdtempSync(join(tmpdir(), "pi-history-skip-")), "gone");
		const { sent, port } = transport();
		const result = await refreshSessions({ root: missing, cwd: "/proj", transport: port });
		expect(result.skipped).toBe(true);
		expect(sent).toEqual([]);
	});

	it("目录真的存在但没有转录：照样发权威空帧", async () => {
		const empty = mkdtempSync(join(tmpdir(), "pi-history-empty-"));
		const { sent, port } = transport();
		const result = await refreshSessions({ root: empty, cwd: "/proj", transport: port });
		expect(result.skipped).toBe(false);
		expect(result.sent).toBe(true);
		expect(sent).toEqual([{ type: "sessions", sessions: [], cwd: "/proj" }]);
	});

	it("被更新的扫描顶掉：不发帧，并如实回报 sent=false", async () => {
		const empty = mkdtempSync(join(tmpdir(), "pi-history-stale-"));
		const { sent, port } = transport();
		const result = await refreshSessions({
			root: empty,
			cwd: "/proj",
			transport: port,
			isCurrent: () => false,
		});
		expect(result.skipped).toBe(false);
		expect(result.sent).toBe(false);
		expect(sent).toEqual([]);
	});
});
