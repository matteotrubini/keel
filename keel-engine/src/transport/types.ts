export interface ModelRef {
	readonly provider: string;
	readonly id: string;
}

export interface ModelInfo {
	readonly provider: string;
	readonly id: string;
	readonly name: string;
	readonly contextWindow: number;
	readonly maxTokens: number;
	readonly reasoning: boolean;
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type CoreContentBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "thinking"; readonly thinking: string }
	| {
			readonly type: "tool_call";
			readonly callId: string;
			readonly name: string;
			readonly args: Record<string, unknown>;
	  }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface CoreUserMessage {
	readonly role: "user";
	readonly content: string | readonly CoreContentBlock[];
	readonly timestamp: number;
}

export interface CoreAssistantMessage {
	readonly role: "assistant";
	readonly content: readonly CoreContentBlock[];
	readonly stopReason: StopReason;
	readonly errorMessage?: string;
	readonly usage?: TokenUsage;
	readonly timestamp: number;
}

export interface CoreToolResultMessage {
	readonly role: "tool_result";
	readonly callId: string;
	readonly toolName: string;
	readonly content: readonly CoreContentBlock[];
	readonly isError: boolean;
	readonly timestamp: number;
}

export type CoreMessage = CoreUserMessage | CoreAssistantMessage | CoreToolResultMessage;

export type StopReason = "stop" | "tool_use" | "length" | "aborted" | "error";

export interface TokenUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
	readonly costTotal?: number;
}

export interface ToolSchema {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
}

export interface StreamTurnRequest {
	readonly model: ModelRef;
	readonly systemPrompt: string;
	readonly messages: readonly CoreMessage[];
	readonly tools: readonly ToolSchema[];
	readonly thinkingLevel?: ThinkingLevel;
	readonly signal: AbortSignal;
	/**
	 * 会话 id：只有路由类 provider 用它（OpenCode 要求 `x-opencode-session`，缺了直接 400）。
	 * 引擎把会话 id 透传到这里，适配器不能自己编一个——同一对话必须稳定同一值。
	 */
	readonly sessionId?: string;
}

export type StreamChunk =
	| { readonly type: "text_delta"; readonly delta: string }
	| { readonly type: "thinking_delta"; readonly delta: string }
	| { readonly type: "tool_call_delta"; readonly callId: string; readonly name: string; readonly delta: string }
	| {
			readonly type: "tool_call_done";
			readonly callId: string;
			readonly name: string;
			readonly args: Record<string, unknown>;
	  }
	| {
			readonly type: "done";
			readonly message: CoreAssistantMessage;
	  };

/**
 * L0 协议窄口：上层引擎只依赖这一个接口，不直接接触 @earendil-works/pi-ai。
 * 未来替换为任意其他 LLM SDK 只需实现此接口。
 */
export interface ModelTransport {
	listModels(): Promise<readonly ModelInfo[]>;
	getModelInfo(ref: ModelRef): ModelInfo | undefined;
	stream(req: StreamTurnRequest): AsyncIterable<StreamChunk>;
	validateToolArgs(tool: ToolSchema, callId: string, args: Record<string, unknown>): Record<string, unknown>;
	isContextOverflow(message: CoreAssistantMessage, model?: ModelRef): boolean;
}
