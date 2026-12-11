/**
 * Antigravity（`agy`）引擎的「目录」单源：`agy models` 的模型族合并 / 思考变体 / 识图标记 / 发现缓存。
 *
 * 为什么单独一层：这些事实原来住在 print 传输（`AgyDriver`）里，ACP 驱动为了拿到它们不得不
 * `new` 一台永远不会跑的传输驱动，于是同一份设置有两份可变状态。传输已经删掉，目录只放
 * 只读事实 + 一份缓存在进程内的发现结果。
 *
 * 边界：唯一的外部动作是 `listModels()` 跑一次 `agy models`（10s 超时）；不持有会话与流式状态。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveEngineCliLaunch, probeEngineCliVersion } from "../../engine-cli.js";
import { THINKING_LEVELS } from "../../../packages/keel/src/thinking-levels.js";
import { CliModelDiscoveryStore, type DiscoveredCliModel } from "../cli-model-discovery.js";
import type { DriverModelInfo } from "../driver-base.js";

const execFileAsync = promisify(execFile);

export interface AgyCatalogOptions {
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

const THINKING_ORDER = THINKING_LEVELS;
const THINKING_SUFFIX_RE = /-(off|minimal|low|medium|high|xhigh|max)$/i;
const THINKING_PAREN_RE = /\s*\((off|minimal|low|medium|high|xhigh|max)\)\s*$/i;
const DISTINCT_MODE_RE = /\b(orchestrator|agent|research|deep|fast)\b/i;
const AGY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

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

export class AgyCatalog {
	private model = "default";
	private thinkingLevel = "medium";
	private cachedModels?: DiscoveredCliModel[];
	private readonly modelsMap = new Map<string, DiscoveredCliModel>();
	private readonly variantToBase = new Map<string, { baseId: string; level: string }>();
	private readonly discoveryStore?: CliModelDiscoveryStore;

	constructor(
		readonly cwd: string,
		private readonly options: AgyCatalogOptions = {},
	) {
		const storeDir = options.dataDir || options.agentDir;
		if (storeDir) this.discoveryStore = new CliModelDiscoveryStore(storeDir);
	}

	get currentModel(): string {
		return this.model;
	}

	get currentThinkingLevel(): string {
		return this.thinkingLevel;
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
				const row = parseAgyModelsLine(rawLine);
				if (row && !rawRows.some((r) => r.id === row.id)) rawRows.push(row);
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
}

/** `agy models` 的一行 → `{id, name}`：行格式只在这里判一次。 */
export function parseAgyModelsLine(line: string): { id: string; name: string } | null {
	const cleaned = line.replace(/^\r?[^\w\s]*\s*/, "").trim();
	const match = cleaned.match(/^([a-z0-9][a-z0-9._-]+)(?:\t|\s{2,})(.+)$/i);
	return match ? { id: match[1]!, name: match[2]!.trim() } : null;
}
