export {
	createDelegateModeGate,
	type DelegateModeGate,
	type DelegateModeGateOptions,
} from "./plugins/delegate-mode.js";
export { createModeGate, type ModeGate, type ModeGateOptions, type ModeGateDenialInput } from "./plugins/mode-gate.js";
export { PluginHost } from "./kernel/host.js";
export { resolveProfile, type ResolvedProfile } from "./kernel/profile.js";
export type {
	BailEventMap,
	CleanupFn,
	CoreEventMap,
	HostDump,
	PluginContext,
	PluginDef,
	ProfilePatch,
	ProfileRowDump,
	ServiceKey,
	ServiceMap,
	WaterfallEventMap,
} from "./kernel/types.js";

export {
	PiAiTransport,
	createDefaultPiAiModels,
	createPiAiTransportPlugin,
	type PiAiTransportOptions,
} from "./transport/pi-ai-transport.js";
export type {
	CoreAssistantMessage,
	CoreContentBlock,
	CoreMessage,
	CoreToolResultMessage,
	CoreUserMessage,
	ModelInfo,
	ModelRef,
	ModelTransport,
	StopReason,
	StreamChunk,
	StreamTurnRequest,
	ThinkingLevel,
	TokenUsage,
	ToolSchema,
} from "./transport/types.js";

export {
	MissingToolError,
	isReadOnlyTool,
	type ToolCapability,
	ToolRegistry,
	createToolRegistryPlugin,
	textResult,
	type ResolvedToolSet,
	type ToolCallContext,
	type ToolDef,
	type ToolExecContext,
	type ToolExposure,
	type ToolMiddleware,
	type ToolPolicy,
	type ToolResult,
} from "./runtime/tool-registry.js";
export {
	PromptComposer,
	createPromptComposerPlugin,
	type PromptComposeInput,
	type PromptSlot,
} from "./runtime/prompt-composer.js";
export {
	formatContextFilesSection,
	formatSkillsSection,
	type ContextFileEntry,
	type DiscoveredPromptContext,
	type PromptContextSource,
	type SkillSummaryEntry,
} from "./runtime/context-files.js";
export { discoverPromptContextFiles, discoverSkillSummaries, fsPromptContextSource } from "./sources/context-fs.js";
export {
	BACKEND_SERVICE_KEYS,
	MissingBackendError,
	MissingServiceError,
	missingServiceError,
	SandboxExecRefusedError,
	type MissingServiceDetail,
} from "./kernel/errors.js";
export {
	KEEL_PORTS,
	INTERNAL_SERVICES,
	claimedServiceKeys,
	type KeelPortId,
	type PortChannel,
	type PortDescriptor,
} from "./ports.js";
export { runTurnLoop, type TurnEvent, type TurnLoopOptions, type TurnLoopResult } from "./runtime/turn-loop.js";
export { SessionMeter, type SessionUsageSnapshot, type TurnUsageSummary } from "./runtime/meter.js";
export { COMPACTION_SUMMARY_PREFIX, projectMessages } from "./runtime/replay.js";
export { systemClock, systemIds, sequentialIds, tickingClock, type Clock, type IdFactory } from "./runtime/clock.js";
export {
	AgentSession,
	SessionRetiredError,
	type SessionContextSettings,
	type SessionOptions,
	type SessionPhase,
	type SubmitMode,
} from "./runtime/session.js";
export {
	DELIVERY_KINDS,
	DELIVERY_PHASES,
	deliveryMode,
	type DeliveryKind,
	type DeliveryVerdict,
} from "./runtime/delivery-gate.js";
export {
	TRANSCRIPT_SCHEMA_VERSION,
	Transcript,
	TranscriptHeldError,
	TranscriptLeaseRegistry,
	UnsupportedTranscriptVersionError,
	type TranscriptCompactionEntry,
	type TranscriptCustomEntry,
	type TranscriptEntry,
	type TranscriptStore,
	type TranscriptHeader,
	type TranscriptLease,
	type TranscriptMessageEntry,
} from "./runtime/transcript.js";
export {
	DefaultCompactor,
	createCompactorPlugin,
	type CompactionInput,
	type CompactionOutput,
	type Compactor,
	type DefaultCompactorOptions,
} from "./runtime/compactor.js";

export {
	LocalExecutionBackend,
	PathOutsideRootsError,
	createLocalBackendPlugin,
	decodeExecOutput,
} from "./backends/local.js";
export type {
	DirEntry,
	ExecOptions,
	ExecResult,
	ExecutionBackend,
	PathGuard,
	ShellResolver,
	ShellSpec,
} from "./backends/types.js";

export { createFsToolsPlugin } from "./plugins/fs-tools.js";
export { createHostToolSource, type HostToolEntry, type HostToolSource } from "./plugins/host-tools.js";
export { createShellToolPlugin } from "./plugins/shell-tool.js";
export {
	createPlanModeGate,
	type PlanModeDenialInput,
	type PlanModeGate,
	type PlanModeGateOptions,
} from "./plugins/plan-mode.js";
export {
	createApprovalPlugin,
	type ApprovalDecision,
	type ApprovalPluginOptions,
	type ApprovalPreDecision,
} from "./plugins/approval.js";
export { createToolSearchPlugin, type ToolSearchPluginOptions } from "./plugins/tool-search.js";
export {
	createAskUserPlugin,
	type AskUserPluginOptions,
	type AskUserQuestionItem,
	type AskUserQuestionOption,
} from "./plugins/ask-user.js";
export {
	createMcpBridgePlugin,
	type McpBridgePluginOptions,
	type McpRemoteTool,
	type McpServerDescriptor,
} from "./plugins/mcp-bridge.js";
export { createCodemodePlugin, type CodemodePluginOptions } from "./plugins/codemode.js";
export {
	createSubagentPlugin,
	type SubagentLifecycleCallbacks,
	type SubagentPluginOptions,
} from "./plugins/subagent.js";

import type { PluginDef } from "./kernel/types.js";
import type { PathGuard, ShellResolver } from "./backends/types.js";
import { createPiAiTransportPlugin, type PiAiTransportOptions } from "./transport/pi-ai-transport.js";
import { createToolRegistryPlugin } from "./runtime/tool-registry.js";
import { createPromptComposerPlugin } from "./runtime/prompt-composer.js";
import { createCompactorPlugin, type DefaultCompactorOptions } from "./runtime/compactor.js";
import { createLocalBackendPlugin } from "./backends/local.js";
import { createFsToolsPlugin } from "./plugins/fs-tools.js";
import { createShellToolPlugin } from "./plugins/shell-tool.js";

export interface DefaultKeelProfileOptions {
	readonly cwd: string;
	/** 路径边界策略（必填）：宿主传 `isInsideRoots` 单源判定；测试 / CLI 传显式策略。 */
	readonly pathGuard: PathGuard;
	/** 整行命令 → 启动目标（宿主注入真 bash；不给则平台默认，Windows 上是 cmd.exe）。 */
	readonly shell?: ShellResolver;
	readonly baseSoul?: string;
	readonly transport?: PiAiTransportOptions;
	readonly compactor?: DefaultCompactorOptions;
}

/**
 * 标准默认 Profile（无特权入口：CLI / Web / 测试均使用同一套声明式插件列表，按需用 patch 替换或禁用）。
 */
export function createDefaultKeelPlugins(options: DefaultKeelProfileOptions): readonly PluginDef[] {
	return [
		createPiAiTransportPlugin(options.transport),
		createToolRegistryPlugin(),
		createPromptComposerPlugin(options.baseSoul),
		createCompactorPlugin(options.compactor),
		createLocalBackendPlugin(options.cwd, {
			pathGuard: options.pathGuard,
			...(options.shell ? { shell: options.shell } : {}),
		}),
		createFsToolsPlugin(),
		createShellToolPlugin(),
	];
}
