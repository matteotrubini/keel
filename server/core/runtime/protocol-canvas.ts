/**
 * 画布协议：节点角色/状态、图、边、运行、日志与画布卡片。
 *
 * 事实源仍是 `protocol.ts`（`server/protocol.ts` 与 `web/src/types.ts` 只做 type-only re-export）；
 * 画布这一整块单独成文件，是为了让 `protocol.ts` 停在行数预算内（core-boundaries 守卫）。
 */
import type { CanvasEngineId } from "./protocol.js";
export type CanvasNodeRole =
	| "architect"
	| "coder"
	| "reviewer"
	| "tester"
	| "devops"
	| "custom"
	| "trigger"
	| "planner"
	| "researcher"
	| "writer"
	| "analyst"
	| "condition"
	| "ai_judge"
	| "loop"
	| "human"
	| "knowledge"
	| "tool"
	| "code"
	| "api"
	| "merge"
	| "memory"
	| "evaluator"
	| "end"
	| "subflow"
	| "cron"
	| "webhook"
	| "transform"
	| "speech"
	| "pstack"
	| "skill";
export type CanvasNodeStatus =
	"idle" | "queued" | "running" | "waiting_approval" | "done" | "error" | "paused" | "skipped" | "cancelled";

export interface CanvasMediaRef {
	kind: "audio";
	path: string;
	mime: string;
	bytes: number;
	sha256: string;
	durationMs?: number;
	text?: string;
}

export interface CanvasArtifact {
	runId: string;
	attempt: number;
	summary: string;
	text?: string;
	files?: string[];
	media?: CanvasMediaRef;
	patchPath?: string;
	baseCommit?: string;
	workspace?: {
		repoRoot: string;
		baseCommit: string;
		patchPath: string;
		outputTree: string;
		layers: { id: string; patchPath: string; sha256: string }[];
	};
	cwd?: string;
	createdAt: number;
}

export type CanvasRunSource = "manual" | "schedule" | "webhook" | "watch" | "poll";

export interface CanvasRunInput {
	source: CanvasRunSource;
	triggerId?: string;
	dedupeKey?: string;
	at: number;
	text?: string;
	data?: Record<string, string | number | boolean>;
	files?: Array<{ path: string; bytes?: number; mime?: string }>;
	eventId?: string;
}

export type CanvasTriggerKind = "webhook" | "watch" | "poll";
export type CanvasTriggerProbe = "http-status" | "http-json" | "file-exists" | "file-size-gte";

export interface CanvasTriggerRunRecord {
	at: number;
	ok: boolean;
	runId?: string;
	durationMs: number;
	error?: string;
}

export interface CanvasTriggerRuntime {
	initialized: boolean;
	lastCheckAt?: number;
	lastFireAt?: number;
	lastRunId?: string;
	lastFingerprint?: string;
	lastError?: string;
	nextAttemptAt?: number;
	consecutiveFailures: number;
	fired: number;
	skipped: number;
	seen: Array<{ key: string; at: number; runId?: string }>;
	baseline: string[];
	history: CanvasTriggerRunRecord[];
}

export interface CanvasTriggerSource {
	id: string;
	graphId: string;
	name: string;
	kind: CanvasTriggerKind;
	enabled: boolean;
	cwd: string;
	hook?: {
		method: "POST" | "GET";
		tokenHash: string;
		maxBodyBytes: number;
	};
	watch?: {
		dir: string;
		pattern: string;
		recursive: boolean;
		stableMs: number;
		contentHash: boolean;
	};
	poll?: {
		probe: CanvasTriggerProbe;
		url?: string;
		path?: string;
		expect?: string;
	};
	checkEverySec: number;
	minGapMs: number;
	coalesce: "queue" | "drop" | "latest";
	retry: { attempts: number; backoffSec: number[] };
	createdAt: number;
	updatedAt: number;
	runtime: CanvasTriggerRuntime;
}

export type CanvasTriggerView = Omit<CanvasTriggerSource, "hook" | "runtime"> & {
	hook?: { method: "POST" | "GET"; maxBodyBytes: number; configured: boolean };
	runtime: Omit<CanvasTriggerRuntime, "seen" | "baseline">;
};

export interface CanvasTriggerDraft {
	id?: string;
	graphId: string;
	name: string;
	kind: CanvasTriggerKind;
	enabled: boolean;
	cwd: string;
	hook?: { method: "POST" | "GET"; maxBodyBytes: number; token?: string };
	watch?: CanvasTriggerSource["watch"];
	poll?: CanvasTriggerSource["poll"];
	checkEverySec: number;
	minGapMs: number;
	coalesce: CanvasTriggerSource["coalesce"];
	retry?: CanvasTriggerSource["retry"];
}

export interface CanvasRun {
	id: string;
	graphRev: number;
	startedAt: number;
	finishedAt?: number;
	scope: "all" | "node";
	nodeId?: string;
	input?: CanvasRunInput;
	error?: string;
}
export type CanvasEdgeType =
	"handoff" | "review" | "parallel" | "condition_true" | "condition_false" | "loop_back" | "approve" | "reject";

export type CanvasNodeLogKind =
	"prompt" | "text" | "tool" | "error" | "steer" | "handoff" | "review" | "system" | "done";

/** Localize server-owned Canvas messages at the viewing client; keep text as a legacy fallback. */
export interface CanvasMessage {
	key: string;
	vars?: Record<string, string | number>;
}

export interface CanvasNodeLogEntry {
	id: string;
	ts: number;
	kind: CanvasNodeLogKind;
	text: string;
	message?: CanvasMessage;
	toolName?: string;
}

export interface CanvasNode {
	id: string;
	title: string;
	role: CanvasNodeRole;
	x: number;
	y: number;
	width?: number;
	height?: number;
	engine: CanvasEngineId;
	model: string;
	thinkingLevel?: string;
	cwd: string;
	useWorktree: boolean;
	systemPromptOverride?: string;
	instruction?: string;
	/** 节点材料指针（工作区相对路径）；渲染给执行者的清单由 server/material.ts 单源生成 */
	materials?: string[];
	config?: Record<string, string | number | boolean | undefined>;
	status: CanvasNodeStatus;
	activeConvId?: string;
	currentAction?: string;
	currentActionMessage?: CanvasMessage;
	lastOutputSummary?: string;
	aiVerdict?: boolean;
	error?: string;
	errorMessage?: CanvasMessage;
	runId?: string;
	attempt?: number;
	artifact?: CanvasArtifact;
	actualEngine?: CanvasEngineId;
	actualModel?: string;
}

export type CanvasPortKey = string;

export interface CanvasEdge {
	id: string;
	sourceNodeId: string;
	targetNodeId: string;
	type: CanvasEdgeType;
	sourcePort?: CanvasPortKey;
	targetPort?: CanvasPortKey;
	label?: string;
	maxLoopRetries?: number;
	currentLoopCount?: number;
	lastHandoffSummary?: string;
	runId?: string;
	active?: boolean;
}

export interface CanvasGraph {
	id: string;
	name: string;
	viewport: { x: number; y: number; zoom: number };
	nodes: CanvasNode[];
	edges: CanvasEdge[];
	status: "idle" | "running" | "paused" | "completed" | "error" | "blocked" | "waiting_approval";
	run?: CanvasRun;
	executionMode?: "real" | "simulate";
	createdAt: number;
	updatedAt: number;
	rev?: number;
}

export interface CanvasCustomCard {
	id: string;
	title: string;
	role: CanvasNodeRole;
	instruction?: string;
	systemPrompt?: string;
	model?: string;
	engine?: CanvasEngineId;
	config?: Record<string, string | number | boolean>;
	updatedAt: number;
}

export interface CanvasGraphSummary {
	id: string;
	name: string;
	nodeCount: number;
	edgeCount: number;
	updatedAt: number;
}
