/**
 * 对话管理组件（`@pi-web-ui/conversation`）：零宿主依赖，对外只暴露门面与类型。
 *
 * 用法：
 * ```ts
 * const host = createConversationHost({
 *   ports: { store: createFsStore({ root, files: createNodeFiles() }), files: createNodeFiles() },
 *   engines: [createClaudeAdapter(), createCodexAdapter()],
 * });
 * await host.convert(id, "claude");
 * ```
 */
export { createConversationHost } from "./host.js";
export type { ConversationApi, ConversationEvent, ConversationHost, ConversationHostConfig } from "./host.js";

export { ConversationNotFoundError, convertConversation, defaultVerify, previewConversion } from "./convert.js";
export type { ConvertDeps } from "./convert.js";

export { createDefaultBundleCodec, BUNDLE_FORMAT_VERSION, BundleError, MIN_READER_VERSION } from "./bundle.js";
export { exportConversation, importConversation } from "./archive.js";
export type { ArchiveDeps, ExportOptions, ImportOptions, ImportResult } from "./archive.js";
export { createDefaultDigest, handoffSeedMessage, isHandoffProduct } from "./digest.js";
export { createDefaultLocator, createFixedLocator, sanitizeClaudeProjectKey } from "./locator.js";
export { createEngineCatalog, assertAdapterShape } from "./engines/catalog.js";
export { createClaudeAdapter, CLAUDE_ENGINE } from "./engines/claude.js";
export { createCodexAdapter, CODEX_ENGINE } from "./engines/codex.js";

export { createMemoryFiles } from "./ports/files-memory.js";
export type { MemoryFiles } from "./ports/files-memory.js";
export { createNodeFiles } from "./ports/files-node.js";
export { createMemoryStore } from "./ports/store-memory.js";
export type { MemoryStore } from "./ports/store-memory.js";
export { createFsStore } from "./ports/store-fs.js";

export { withUnitOfWork } from "./unit-of-work.js";
export type { UnitOfWork } from "./unit-of-work.js";

export { asArray, asRecord, asString, jsonLine, parseJsonLine, readJsonLines, toMillis } from "./jsonl.js";
export { MessageCollector, messageText } from "./collect.js";
export {
	argumentsText,
	cleanAssistantText,
	cleanUserText,
	isInjectedText,
	oneLine,
	stripAnsi,
	stripPromptPreamble,
	summarize,
	textFromContent,
} from "./text.js";
export { digestId, stableUuid, targetSessionId } from "./ids.js";
export { capContent, dropUnsupported, ensureMonotonic, prepareForTarget, repairToolPairs } from "./normalize.js";

export type {
	Block,
	ConversionMode,
	ConversionReason,
	ConvertPreview,
	ConvertResult,
	ConversationRecord,
	ConversationSummary,
	DroppedCount,
	EngineCapability,
	EngineId,
	HostDump,
	MessageRecord,
	MigrationReceipt,
	OriginStamp,
	Refusal,
	SinkPlan,
	SinkReceipt,
	SourceSessionMeta,
	VerifyOutcome,
} from "./types.js";
export { emptyDropped, LIMITS, SCHEMA_VERSION } from "./types.js";
export type {
	BundleCodec,
	BundleContents,
	BundleManifest,
	BundledTranscript,
	ConversationHooks,
	ConversationPorts,
	ConversationSink,
	ConversationSource,
	ConversationStore,
	DigestComposer,
	EngineAdapter,
	EngineCatalog,
	FilePort,
	FileStat,
	PlanContext,
	ReadContext,
	SinkContext,
	TranscriptLocator,
	VerifyContext,
} from "./ports.js";
