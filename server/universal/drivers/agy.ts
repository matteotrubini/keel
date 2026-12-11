import { execFile } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
	BaseAgentDriver,
	type AgentCapabilities,
	type AgentEventSink,
	type AgentTurnUsage,
	type DriverModelInfo,
	type InternalMcpEndpoint,
} from "../driver-base.js";
import { CliModelDiscoveryStore, type DiscoveredCliModel } from "../cli-model-discovery.js";
import type { PromptAttachment } from "../../protocol.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { spawnChildPiped, type SpawnedChild } from "../../spawn-child.js";
import { decodeInlineImage, describeCliAttachment } from "../universal-attachments.js";
import { THINKING_LEVELS } from "../../../packages/keel/src/thinking-levels.js";

const execFileAsync = promisify(execFile);

export interface AgyDriverOptions {
	executablePath?: string;
	agentDir?: string;
	dataDir?: string;
}

/** 探测本机 Antigravity (`agy`) CLI 是否可用及版本号。 */
export async function probeAgy(
	executablePath?: string,
	refresh = false,
): Promise<{ available: boolean; version?: string; error?: string }> {
	const result = await probeEngineCliVersion("agy", executablePath, refresh);
	return result.available && result.version
		? { ...result, version: result.version.replace(/^(?:agy|antigravity)\s+/i, "") }
		: result;
}

interface ActiveRun {
	child: ChildProcessWithoutNullStreams;
	stop: SpawnedChild["stop"];
	done: Promise<void>;
	cancelled: boolean;
	stopped?: Promise<void>;
}

const THINKING_ORDER = THINKING_LEVELS;
const THINKING_SUFFIX_RE = /-(off|minimal|low|medium|high|xhigh|max)$/i;
const THINKING_PAREN_RE = /\s*\((off|minimal|low|medium|high|xhigh|max)\)\s*$/i;
const DISTINCT_MODE_RE = /\b(orchestrator|agent|research|deep|fast)\b/i;
const AGY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export function toAgyMcpSettings(endpoint: InternalMcpEndpoint): Record<string, unknown> {
	return {
		mcpServers: {
			pi_host: {
				url: endpoint.url,
				headers: { Authorization: `Bearer ${endpoint.token}` },
			},
		},
	};
}

function sortThinkingLevels(levels: Iterable<string>): string[] {
	const list = Array.from(new Set(levels));
	return list.sort((a, b) => {
		const ia = THINKING_ORDER.indexOf(a as (typeof THINKING_ORDER)[number]);
		const ib = THINKING_ORDER.indexOf(b as (typeof THINKING_ORDER)[number]);
		if (ia === -1 && ib === -1) return a.localeCompare(b);
		if (ia === -1) return 1;
		if (ib === -1) return -1;
		return ia - ib;
	});
}

function pickDefaultLevel(levels: string[]): string | undefined {
	if (levels.length === 0) return undefined;
	if (levels.includes("medium")) return "medium";
	return levels[Math.floor((levels.length - 1) / 2)];
}

/**
 * 将 `agy models` 输出中同一基础模型按思考强度拆分的变体合并为单个模型条目 + `thinkingVariants` 映射，
 * 同时保留 Orchestrator 等具有实际行为区别的模型/模式，避免仅按名称误合并。
 */
export function groupAgyModels(rawRows: ReadonlyArray<{ id: string; name: string }>): {
	models: DiscoveredCliModel[];
	variantToBase: Map<string, { baseId: string; level: string }>;
} {
	const groups = new Map<string, DiscoveredCliModel>();
	const variantToBase = new Map<string, { baseId: string; level: string }>();
	const orderedIds: string[] = [];

	for (const row of rawRows) {
		const id = row.id.trim();
		const name = row.name.trim() || id;
		if (!id) continue;

		const isDistinctMode = id === "default" || DISTINCT_MODE_RE.test(id) || DISTINCT_MODE_RE.test(name);
		const idMatch = !isDistinctMode ? THINKING_SUFFIX_RE.exec(id) : null;
		const level = idMatch ? idMatch[1].toLowerCase() : null;

		if (level && idMatch) {
			const baseId = id.slice(0, idMatch.index);
			const baseName = name.replace(THINKING_PAREN_RE, "").trim() || baseId;
			let group = groups.get(baseId);
			if (!group) {
				group = {
					id: baseId,
					name: baseName,
					provider: "agy",
					reasoning: true,
					supportedThinkingLevels: [],
					thinkingVariants: {},
					contextWindowSource: "unknown",
					discoverySource: "discovered",
				};
				groups.set(baseId, group);
				orderedIds.push(baseId);
			}
			group.thinkingVariants![level] = id;
			group.supportedThinkingLevels = sortThinkingLevels([...(group.supportedThinkingLevels ?? []), level]);
			group.defaultThinkingLevel = pickDefaultLevel(group.supportedThinkingLevels);
			variantToBase.set(id, { baseId, level });
		} else {
			if (!groups.has(id)) {
				const isThinking = /thinking/i.test(id) || /thinking/i.test(name);
				groups.set(id, {
					id,
					name,
					provider: "agy",
					reasoning: isThinking,
					...(isThinking
						? {
								supportedThinkingLevels: [...AGY_EFFORT_LEVELS],
								defaultThinkingLevel: "medium",
							}
						: {}),
					contextWindowSource: "unknown",
					discoverySource: "discovered",
				});
				orderedIds.push(id);
			}
		}
	}

	return {
		models: orderedIds.map((id) => groups.get(id)!),
		variantToBase,
	};
}

/**
 * agy 的**引擎级**识图能力：agy 在 ACP `initialize` 里声明 `promptCapabilities.image: true`，
 * ACP 传输也会真把图片按原生 image 块发出去；但 `agy models` 的目录只有 id/name。不补标记，
 * 状态帧的 `model.vision` 就是 undefined，前端会把能看图的模型误报成「不支持识图，走视觉桥」（#1114）。
 *
 * 边界：条目**自己**声明过 `vision` 或 `input`（`models.json` override / 未来按模型族细分）就照它，
 * 不强行加 image —— 否则「按模型关掉识图」永远关不掉。所以这里只补「什么都没说」的条目，
 * 且只在返回处补一次，不写进 discovery 缓存（引擎级能力不是「发现到的事实」，缓存要能回退）。
 */
function withAgyVision(models: readonly DiscoveredCliModel[]): DiscoveredCliModel[] {
	return models.map((m) =>
		m.vision === undefined && m.input === undefined ? { ...m, input: ["image"], vision: true } : m,
	);
}

/** Antigravity (`agy`) CLI Universal 驱动，基于 `--output-format stream-json`。 */
export class AgyDriver extends BaseAgentDriver {
	readonly id = "agy";
	readonly name = "Antigravity";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		supportsSubagents: true,
		mcpTransport: "http",
	};
	private sessionId = "";
	private model = "default";
	private thinkingLevel = "medium";
	private active?: ActiveRun;
	private disposed = false;
	private cachedModels?: DiscoveredCliModel[];
	private modelsMap = new Map<string, DiscoveredCliModel>();
	private variantToBase = new Map<string, { baseId: string; level: string }>();
	private discoveryStore?: CliModelDiscoveryStore;
	private systemPromptAppendix = "";
	private internalMcp: InternalMcpEndpoint | null = null;

	constructor(
		cwd: string,
		private readonly options: AgyDriverOptions = {},
	) {
		super(cwd);
		const storeDir = options.dataDir || options.agentDir;
		if (storeDir) this.discoveryStore = new CliModelDiscoveryStore(storeDir);
	}

	async createSession(): Promise<string> {
		this.sessionId = "";
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		this.sessionId = sessionId;
	}

	getActiveSessionId(): string {
		return this.sessionId;
	}

	async setModel(modelId: string): Promise<void> {
		const bare = modelId.replace(/^agy\//, "");
		const variant = this.variantToBase.get(bare);
		if (variant) {
			this.model = variant.baseId;
			this.thinkingLevel = variant.level;
			return;
		}
		this.model = bare;
		const supported = this.getSupportedThinkingLevels(this.model);
		if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
			this.thinkingLevel = this.getDefaultThinkingLevel(this.model);
		}
	}

	setThinkingLevel(level: string): void {
		const supported = this.getSupportedThinkingLevels(this.model);
		if (supported.length === 0) {
			this.thinkingLevel = level;
			return;
		}
		this.thinkingLevel = supported.includes(level) ? level : this.getDefaultThinkingLevel(this.model);
	}

	getDefaultThinkingLevel(modelId?: string): string {
		const bare = (modelId ?? this.model).replace(/^agy\//, "");
		const meta = this.modelsMap.get(bare);
		if (meta?.defaultThinkingLevel) return meta.defaultThinkingLevel;
		const supported = this.getSupportedThinkingLevels(bare);
		if (supported.includes("medium")) return "medium";
		return supported[0] ?? "medium";
	}

	getSupportedThinkingLevels(modelId?: string): string[] {
		const bare = (modelId ?? this.model).replace(/^agy\//, "");
		const resolvedBase = this.variantToBase.get(bare)?.baseId ?? bare;
		const meta = this.modelsMap.get(resolvedBase);
		if (meta?.supportedThinkingLevels && meta.supportedThinkingLevels.length > 0) {
			return [...meta.supportedThinkingLevels];
		}
		return [];
	}

	resolveModelId(modelId?: string, thinkingLevel?: string): string | undefined {
		const bare = (modelId ?? this.model).replace(/^agy\//, "");
		if (!bare || bare === "default") return undefined;
		const variant = this.variantToBase.get(bare);
		const baseId = variant?.baseId ?? bare;
		const level = thinkingLevel ?? variant?.level ?? this.thinkingLevel;
		const meta = this.modelsMap.get(baseId);
		return meta?.thinkingVariants?.[level] ?? bare;
	}

	getDiscoveryState() {
		return this.discoveryStore?.getState("agy");
	}

	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = appendix.trim();
	}

	override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
	}

	private indexModels(models: readonly DiscoveredCliModel[]): void {
		this.modelsMap.clear();
		this.variantToBase.clear();
		for (const m of models) {
			this.modelsMap.set(m.id, m);
			if (m.thinkingVariants) {
				for (const [lvl, variantId] of Object.entries(m.thinkingVariants)) {
					this.variantToBase.set(variantId, { baseId: m.id, level: lvl });
				}
			}
		}
	}

	async listModels(forceRefresh = false): Promise<DriverModelInfo[]> {
		if (!forceRefresh && this.cachedModels) return this.cachedModels;
		const rawRows: Array<{ id: string; name: string }> = [{ id: "default", name: "Antigravity config default" }];
		let probeError: string | undefined;
		try {
			const launch = resolveEngineCliLaunch("agy", { executablePath: this.options.executablePath, cwd: this.cwd });
			const { stdout } = await execFileAsync(launch.file, [...launch.args, "models"], {
				cwd: this.cwd,
				timeout: 10_000,
			});
			for (const rawLine of stdout.split(/\r?\n/)) {
				const line = rawLine.replace(/^\r?[^\w\s]*\s*/, "").trim();
				const match = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t|\s{2,})(.+)$/i);
				if (!match) continue;
				const [, id, name] = match;
				if (!rawRows.some((r) => r.id === id)) rawRows.push({ id, name: name.trim() });
			}
		} catch (err) {
			probeError = err instanceof Error ? err.message : String(err);
		}

		let finalModels: DiscoveredCliModel[];
		if (rawRows.length > 1) {
			const grouped = groupAgyModels(rawRows);
			finalModels = this.discoveryStore
				? this.discoveryStore.recordSuccess("agy", grouped.models).models
				: grouped.models;
		} else if (this.discoveryStore) {
			const state = probeError
				? this.discoveryStore.recordFailure("agy", probeError)
				: this.discoveryStore.getState("agy");
			finalModels =
				state.models.length > 0
					? state.models
					: [
							{
								id: "default",
								name: "Antigravity config default",
								provider: "agy",
								contextWindowSource: "unknown",
								discoverySource: "builtin",
							},
						];
		} else {
			finalModels = [
				{
					id: "default",
					name: "Antigravity config default",
					provider: "agy",
					contextWindowSource: "unknown",
					discoverySource: "builtin",
				},
			];
		}

		// 三条分支（探测 / 缓存 / 内置兜底）汇到这里统一补标记：缓存条目与内置 default 也不例外；
		// 只补没表态的条目（override 显式关掉识图时不许又加回来）。
		finalModels = withAgyVision(finalModels);

		this.indexModels(finalModels);
		this.cachedModels = finalModels;
		return finalModels;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) throw new Error("Antigravity driver disposed");
		if (this.active) throw new Error("Antigravity is already running");
		const cwd = this.cwd;
		let tempDir: string | undefined;
		let input = !this.sessionId && this.systemPromptAppendix ? `${this.systemPromptAppendix}\n\n${prompt}` : prompt;
		let imageCount = 0;
		try {
			for (const att of attachments ?? []) {
				if (att.imageData && !att.fileData && !att.uploadPath) {
					const image = decodeInlineImage(att);
					if (!image) throw new Error("Unsupported Antigravity image format");
					tempDir ??= mkdtempSync(join(tmpdir(), "pi-agy-"));
					const path = join(tempDir, `${imageCount++}.${image.mimeType.split("/")[1]}`);
					writeFileSync(path, Buffer.from(image.data, "base64"), { mode: 0o600 });
					input += `\n[Attached image file: ${path}]`;
					continue;
				}
				const note = describeCliAttachment(att);
				if (note) input += `\n${note}`;
			}
			const launch = resolveEngineCliLaunch("agy", { executablePath: this.options.executablePath, cwd });
			const args = [...launch.args, "--output-format", "stream-json", "--dangerously-skip-permissions"];
			const meta = this.modelsMap.get(this.model);
			const variantModel = meta?.thinkingVariants?.[this.thinkingLevel];
			const resolvedModel = variantModel ?? (this.model !== "default" ? this.model : undefined);
			if (resolvedModel && resolvedModel !== "default") args.push("--model", resolvedModel);
			if (
				!variantModel &&
				this.thinkingLevel &&
				AGY_EFFORT_LEVELS.includes(this.thinkingLevel as (typeof AGY_EFFORT_LEVELS)[number])
			) {
				args.push("--effort", this.thinkingLevel);
			}
			if (this.sessionId) args.push("--resume", this.sessionId);
			if (this.internalMcp) {
				tempDir ??= mkdtempSync(join(tmpdir(), "pi-agy-"));
				const settingsPath = join(tempDir, "settings.json");
				writeFileSync(settingsPath, JSON.stringify(toAgyMcpSettings(this.internalMcp)), { mode: 0o600 });
				args.push("--settings", settingsPath);
			}
			args.push(`--print=${input}`);

			const spawned = spawnChildPiped({
				cmd: launch.file,
				args,
				cwd,
			});
			const child = spawned.child;
			let finish!: () => void;
			const run: ActiveRun = {
				child,
				stop: spawned.stop,
				cancelled: false,
				done: new Promise<void>((resolve) => {
					finish = resolve;
				}),
			};
			this.active = run;
			const decoder = new StringDecoder("utf8");
			let pending = "",
				stderr = "",
				error: Error | undefined,
				completed = false,
				settled = false;
			let usage: AgentTurnUsage | undefined;
			let model: string | undefined;
			const startedTools = new Set<string>();
			const endedTools = new Set<string>();

			const parse = (line: string) => {
				if (!line.trim() || run.cancelled) return;
				let evt: Record<string, any>;
				try {
					evt = JSON.parse(line) as Record<string, any>;
				} catch {
					throw new Error("Invalid Antigravity JSON event");
				}
				if (evt.event === "init") {
					if (typeof evt.conversation_id === "string" && evt.conversation_id) {
						this.sessionId = evt.conversation_id;
						sink.onSessionStarted?.(evt.conversation_id);
					}
					if (typeof evt.init?.model === "string") model = evt.init.model;
					return;
				}
				if (evt.event === "step_update" && evt.step_update && typeof evt.step_update === "object") {
					const su = evt.step_update as Record<string, any>;
					const stepType = su.step_type;
					if (stepType === "agent_response") {
						if (typeof su.thinking_delta === "string" && su.thinking_delta) sink.onThinkingDelta(su.thinking_delta);
						if (typeof su.text_delta === "string" && su.text_delta) sink.onTextDelta(su.text_delta);
					} else if (stepType === "thinking" || stepType === "thought") {
						const delta =
							typeof su.thinking_delta === "string"
								? su.thinking_delta
								: typeof su.text_delta === "string"
									? su.text_delta
									: "";
						if (delta) sink.onThinkingDelta(delta);
					} else if (stepType === "tool") {
						const callId = `${su.conversation_id ?? this.sessionId ?? ""}:${su.step_index ?? "0"}`;
						const info = (su.tool_info ?? {}) as Record<string, any>;
						const toolName = String(su.tool_name || info.name || "tool");
						const params = (info.parameters && typeof info.parameters === "object" ? info.parameters : {}) as Record<
							string,
							unknown
						>;
						if (!startedTools.has(callId)) {
							startedTools.add(callId);
							sink.onToolStart(callId, toolName, params);
						}
						if (su.state === "DONE" && !endedTools.has(callId)) {
							endedTools.add(callId);
							sink.onToolEnd(callId, {
								output: typeof info.output === "string" ? info.output : JSON.stringify(info.output ?? ""),
								...(info.error ? { error: String(info.error?.message ?? info.error) } : {}),
							});
						}
					}
					return;
				}
				if (evt.event === "result" && evt.result && typeof evt.result === "object") {
					const res = evt.result as Record<string, any>;
					if (typeof res.conversation_id === "string" && res.conversation_id) {
						this.sessionId = res.conversation_id;
					}
					if (res.status === "SUCCESS") {
						completed = true;
						const u = res.usage as Record<string, any> | undefined;
						if (u && typeof u === "object") {
							const cached = Number(u.cache_read_tokens ?? 0) || 0;
							const inputTokens = Number(u.input_tokens ?? 0) || 0;
							usage = {
								inputTokens: Math.max(0, inputTokens - cached),
								cacheReadTokens: cached,
								outputTokens: Number(u.output_tokens ?? 0) || 0,
							};
						}
					} else {
						error = new Error(String(res.error || res.message || `Antigravity failed (${res.status ?? "unknown"})`));
					}
				}
			};

			const fail = (err: unknown) => {
				error = err instanceof Error ? err : new Error(String(err));
				void this.stopRun(run);
			};
			child.stdout?.on("data", (chunk: Buffer) => {
				try {
					pending += decoder.write(chunk);
					if (pending.length > 8 * 1024 * 1024) throw new Error("Antigravity output event exceeds limit");
					let newline: number;
					while ((newline = pending.indexOf("\n")) >= 0) {
						const line = pending.slice(0, newline);
						pending = pending.slice(newline + 1);
						parse(line);
					}
				} catch (err) {
					fail(err);
				}
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr = (stderr + chunk.toString()).slice(-8000);
			});
			const settle = (code: number | null) => {
				if (settled) return;
				settled = true;
				try {
					pending += decoder.end();
					if (pending.trim() && !run.cancelled) parse(pending);
					if (this.active === run) this.active = undefined;
					if (run.cancelled) {
						if (error) sink.onError(error);
					} else if (error || code !== 0 || !completed) {
						sink.onError(error ?? new Error(stderr.trim() || `Antigravity exited before completion (${code})`));
					} else {
						sink.onTurnComplete({ ...(usage ? { usage } : {}), ...(model ? { model } : {}) });
					}
				} catch (err) {
					sink.onError(err instanceof Error ? err : String(err));
				} finally {
					if (this.active === run) this.active = undefined;
					finish();
				}
			};
			child.on("error", (err) => {
				error = err;
				settle(null);
			});
			child.on("close", settle);
			child.stdin?.end();
			await run.done;
		} finally {
			if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		}
	}

	private stopRun(run: ActiveRun): Promise<void> {
		if (run.stopped) return run.stopped;
		run.cancelled = true;
		run.stopped = (async () => {
			if (run.child.pid) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						run.stop({ timeoutMs: 3000 }).then(() => undefined),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, 3000);
						}),
					]);
				} finally {
					if (timer) clearTimeout(timer);
				}
			} else run.child.kill();
			await Promise.race([
				run.done,
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 3000);
					timer.unref();
					run.done.then(() => clearTimeout(timer));
				}),
			]);
		})();
		return run.stopped;
	}

	async abort(): Promise<void> {
		if (this.active) await this.stopRun(this.active);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.abort();
	}
}
