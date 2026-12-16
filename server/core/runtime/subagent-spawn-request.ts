/**
 * Responsibility: 一次 spawn 请求的归一化与准入（单发与 tasks[] 扇出共用同一份）。
 * Invariants: 不启动子代理、不碰 IO；模板可用性由注入的 `isTemplateUsable` 判定；
 *   brief 只服务单次派单，且**必须**点名模板（不许借 type 回落，见 delegation-brief.ts）。
 */
import { pick, type ServerLang } from "./i18n.js";
import { resolveBriefSpawn } from "./delegation-brief.js";
import { THINKING_LEVELS } from "./subagent-templates.js";

/** 运行键长度与形状：模型给的短名，映射到真实运行身份。 */
export const SUBAGENT_KEY_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,39}$/;

/** 一次派发请求（单发与 `tasks[]` 扇出共用同一份归一化结果）。 */
export interface SubagentSpawnRequest {
	key?: string;
	prompt?: string;
	/** 六段派单（`delegation-brief.ts` 单源）：给了它就不再用 prompt。 */
	brief?: unknown;
	type?: string;
	template?: string;
	model?: string;
	thinking?: string;
	isolation?: string;
	/** 单项启动目录（扇出时每项一份）：原样保留(含空白)，归一化/校验在 launch-cwd.ts。 */
	cwd?: string;
	persist?: boolean;
	notifyOnDone?: boolean | "manual";
}

export interface NormalizedSpawnSpec {
	key?: string;
	prompt: string;
	type: string;
	templateName?: string;
	model?: string;
	thinking?: string;
	isolationMode?: "worktree" | "none";
	/** 原样透传的显式 cwd；工具边解析后回写生效路径（见 subagents.ts）。 */
	cwd?: string;
	persist?: boolean;
	notifyOnDone?: boolean | "manual";
}

export interface SpawnRequestDeps {
	isTemplateUsable(name: string): boolean;
	getLang(): ServerLang;
}

export type SpawnRequestVerdict = { spec: NormalizedSpawnSpec } | { error: string };

export function createSpawnRequestNormalizer(
	deps: SpawnRequestDeps,
): (request: SubagentSpawnRequest, ordinal: number) => SpawnRequestVerdict {
	return (request, ordinal) => {
		const lang = deps.getLang();
		const rawKey = typeof request.key === "string" ? request.key.trim() : "";
		const label = rawKey ? `[${rawKey}]` : lang === "zh" ? `[第 ${ordinal} 项]` : `[task ${ordinal}]`;
		const hasBrief = request.brief !== undefined && request.brief !== null;
		let prompt = typeof request.prompt === "string" ? request.prompt : "";
		if (!prompt.trim() && !hasBrief) {
			return {
				error: pick(
					lang,
					`${label} 缺少 prompt。`,
					`${label} is missing a prompt.`,
					"subagents.spawn.task.missing.prompt",
					{ label },
				),
			};
		}
		if (rawKey && !SUBAGENT_KEY_PATTERN.test(rawKey)) {
			return {
				error: pick(
					lang,
					`${label} 的 key 不合法：只用字母/数字/下划线/点/横线，最长 40 字符。`,
					`${label} has an invalid key: use letters/digits/\`_.-\`, max 40 chars.`,
					"subagents.spawn.task.bad.key",
					{ label },
				),
			};
		}
		const rawType = typeof request.type === "string" && request.type.trim() ? request.type.trim() : undefined;
		const type = rawType ?? (hasBrief ? "delegate" : "general");
		const requestedTemplate =
			typeof request.template === "string" && request.template.trim() ? request.template.trim() : undefined;
		let templateName: string | undefined;
		if (requestedTemplate) {
			if (!deps.isTemplateUsable(requestedTemplate)) {
				return {
					error: pick(
						lang,
						`${label} 的子代理模板不可用：${requestedTemplate}（不存在或已停用）。用 conversation(action="templates") 看清单。`,
						`${label} requests an unavailable template: ${requestedTemplate} (missing or disabled). Use conversation(action="templates") to list them.`,
						"subagents.spawn.template.unavailable",
						{ label, "p.template": requestedTemplate },
					),
				};
			}
			templateName = requestedTemplate;
		} else if (!hasBrief && deps.isTemplateUsable(type)) {
			// type 可作模板名简写；brief 不走这条回落（内置模板里就有叫 delegate 的）。
			templateName = type;
		}
		if (hasBrief) {
			const resolved = resolveBriefSpawn({ brief: request.brief, templateName, type: rawType, lang });
			if ("error" in resolved) return { error: resolved.error };
			prompt = resolved.prompt;
		}
		const thinking =
			typeof request.thinking === "string" && request.thinking.trim() ? request.thinking.trim() : undefined;
		if (thinking && !THINKING_LEVELS.includes(thinking as (typeof THINKING_LEVELS)[number])) {
			return {
				error: pick(
					lang,
					`${label} 非法思考强度：${thinking}。可选档位：${THINKING_LEVELS.join(", ")}。`,
					`${label} has an invalid thinking level: ${thinking}. Allowed levels: ${THINKING_LEVELS.join(", ")}.`,
					"subagents.spawn.thinking.invalid",
					{ label, thinking, levels: THINKING_LEVELS.join(", ") },
				),
			};
		}
		const rawIsolation = typeof request.isolation === "string" ? request.isolation.trim().toLowerCase() : "";
		if (rawIsolation && rawIsolation !== "worktree" && rawIsolation !== "none") {
			return {
				error: pick(
					lang,
					`${label} 不支持的隔离模式：${rawIsolation}（可选 worktree / none）。`,
					`${label} uses an unsupported isolation mode: ${rawIsolation} (worktree / none).`,
					"subagents.spawn.isolation.invalid",
					{ label, isolation: rawIsolation },
				),
			};
		}
		const model = typeof request.model === "string" && request.model.trim() ? request.model.trim() : undefined;
		// schema 里不给 notifyOnDone 写 enum（联合类型 + enum 会被 Moonshot 等供应商判成非法 schema，
		// 整轮请求 400），约束落到这里：只有 false / "manual" 有意义，其余按默认（通知）处理。
		const rawNotify: unknown = request.notifyOnDone;
		const notifyOnDone = typeof rawNotify === "boolean" ? rawNotify : rawNotify === "manual" ? "manual" : undefined;
		return {
			spec: {
				key: rawKey || undefined,
				prompt,
				type,
				templateName,
				model,
				thinking,
				isolationMode: rawIsolation === "worktree" || rawIsolation === "none" ? rawIsolation : undefined,
				cwd: typeof request.cwd === "string" ? request.cwd : undefined,
				persist: request.persist,
				notifyOnDone,
			},
		};
	};
}
