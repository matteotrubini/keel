/**
 * 默认落点解析：只回答「这台机器上某引擎的数据根在哪」。
 *
 * 文件名与子目录约定属于适配器自己的格式知识——两处都放就会漂移
 * （典型症状：读得出来、写不回去）。
 */
import { homedir } from "node:os";
import type { TranscriptLocator } from "./ports.js";
import type { EngineId } from "./types.js";

/** Claude Code 的 cwd → 项目目录名（非字母数字统一折成 `-`）。 */
export function sanitizeClaudeProjectKey(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export interface DefaultLocatorOptions {
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}

export function createDefaultLocator(options: DefaultLocatorOptions = {}): TranscriptLocator {
	const home = options.homeDir ?? homedir();
	const env = options.env ?? process.env;
	const roots: Record<EngineId, string | null> = {
		claude: `${env.CLAUDE_CONFIG_DIR?.trim() || `${home}/.claude`}/projects`,
		codex: `${env.CODEX_HOME?.trim() || `${home}/.codex`}/sessions`,
		pi: env.PI_CODING_AGENT_SESSION_DIR?.trim() || `${env.PI_CODING_AGENT_DIR?.trim() || `${home}/.pi/agent`}/sessions`,
	};
	return {
		rootFor(engine) {
			return roots[engine] ?? null;
		},
	};
}

/** 固定根：测试与「把转录放到项目内」的宿主用。 */
export function createFixedLocator(map: Record<EngineId, string | null>): TranscriptLocator {
	return {
		rootFor(engine) {
			return map[engine] ?? null;
		},
	};
}
