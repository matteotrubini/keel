import type { UiMessage, UiState } from "../../web/src/types.js";

/**
 * 黄金快照夹具工厂：产出符合 `server/core/runtime/protocol.ts` 的最小合法 `UiState`，
 * 供浏览器组件测试与无后端沙盒直接消费。
 */
export function makeUiState(overrides: Partial<UiState> = {}): UiState {
	return {
		clientId: "browser-test-client",
		cwd: "/Volumes/P/project/pi-web-ui",
		sessionId: "sess-browser-1",
		conversationId: "conv-browser-1",
		version: 1,
		rev: 1,
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: { id: "mock-model", name: "Mock Model", provider: "mock", vision: false },
		thinkingLevel: "off",
		availableThinkingLevels: ["off", "low", "medium", "high"],
		tools: [],
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: 0, contextWindow: 128_000, percent: 0 },
		},
		queue: { steering: [], followUp: [] },
		...overrides,
	};
}

export function makeUserMessage(id: string, text: string, timestamp = 1_700_000_000_000): UiMessage {
	return {
		id,
		role: "user",
		content: [{ type: "text", text }],
		timestamp,
	};
}

export function makeAssistantMessage(
	id: string,
	content: UiMessage["content"],
	overrides: Partial<UiMessage> = {},
): UiMessage {
	return {
		id,
		role: "assistant",
		content,
		timestamp: 1_700_000_001_000,
		...overrides,
	};
}

export function makeToolResultMessage(id: string, toolCallId: string, toolName: string, text: string): UiMessage {
	return {
		id,
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		timestamp: 1_700_000_002_000,
	};
}
