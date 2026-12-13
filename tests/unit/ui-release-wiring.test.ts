import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 扩展写的 statuses / widgets 的**寿命只由写者决定**（issue #1130）。
 *
 * 这里守的是「谁在什么时候删」这条链子的两口：
 * 1. 内核只递事件（`SessionRegistry.onClosed` / `onTransferred`）→ 宿主端口；
 * 2. 宿主只在事件里删（`releaseConversation` / `transferConversation`），**不许再按谓词轮询删**。
 *
 * 反例（就是被换掉的那套）：`isConversationAlive` + 在 `refresh()` 里顺手 prune ——
 * 那个谓词会被几十个语义无关的事件采样（列表变化 / 投递一轮 / 过户一侧），采样为假的时刻
 * 并不等于写者死亡，而 SDK 的 `setStatus` / `setWidget` 没有读回也没有失效通知，
 * 删掉就是永久丢失、扩展毫不知情。
 */

const root = join(__dirname, "../..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("widget / status 的回收只发生在「会话绑定结束」这一个事件上", () => {
	it("内核：会话关闭 / 过户把事件递到宿主端口", () => {
		const sessions = read("server/core/runtime/app/engine-sessions.ts");
		expect(sessions).toContain("uiBridge?.releaseConversation?.(conversationId)");
		expect(sessions).toContain("uiBridge?.transferConversation?.(sourceId, targetId)");
	});

	it("内核：过户先搬后放（来源的收口不能早于目标的接手）", () => {
		const registry = read("server/core/runtime/app/session-registry.ts");
		const moved = registry.indexOf("this.options.onTransferred?.(other, sourceId, targetId)");
		const released = registry.indexOf("other.options.onClosed?.(sourceId)");
		expect(moved).toBeGreaterThan(-1);
		expect(released).toBeGreaterThan(moved);
	});

	it("宿主：端口把事件转发到那一份 WebUIContext", () => {
		const adapter = read("server/core-ui-bridge-adapter.ts");
		expect(adapter).toContain(
			"releaseConversation: (conversationId) => sinks.webUi.releaseConversation?.(conversationId)",
		);
		expect(adapter).toContain("transferConversation: (from, to) => sinks.webUi.transferConversation?.(from, to)");
	});

	it("宿主：快照层的投影函数不再自己回收条目", () => {
		const context = read("server/webui-context.ts");
		expect(context).not.toContain("isConversationAlive");
		expect(context).not.toContain("pruneClosedConversations");
		// refresh / syncCurrent 只投影；只有 releaseConversation 与 dispose 删条目
		const refreshBody = context.slice(context.indexOf("refresh(): void {"), context.indexOf("syncCurrent(): void {"));
		expect(refreshBody).not.toContain(".delete(");
		const syncBody = context.slice(context.indexOf("syncCurrent(): void {"), context.indexOf("releaseConversation("));
		expect(syncBody).not.toContain(".delete(");
	});

	it("宿主装配：没人再把「对话是否还在注册表里」塞给快照层", () => {
		for (const file of ["server/index.ts", "server/core/runtime/app/host-faces.ts"]) {
			expect(read(file), file).not.toContain("isConversationAlive:");
		}
	});

	it("通用引擎（claude / codex / …）走同一套：活动对话驱动投影，对话消失才释放", () => {
		const session = read("server/universal/universal-session.ts");
		// 桌面部单列在域文件里（派发器行数棘轮只许降），且不得再就地 new 一份根 context
		expect(session).toContain("createUniversalUiBridge(");
		expect(session).not.toContain("new WebUIContext(");
		const bridge = read("server/universal/session-ui-bridge.ts");
		expect(bridge).toContain("activeConversationId: () =>");
		expect(bridge).toContain("uiContextOf: (conversationId) => (conversationId ? webUi.forConversation");
	});
});
