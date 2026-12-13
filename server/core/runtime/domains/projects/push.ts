import { normalizePathKey, RECENT_PROJECTS_MAX } from "../../projects-schema.js";
import type { ProjectSummary, ServerMessage } from "../../protocol.js";
import type { TransportPort } from "../../contracts/ports.js";

export interface ProjectEntry {
	path: string;
	lastUsed: number;
	name?: string;
}

/** 域对项目来源的窄面：只读最近列表与墓碑；扫盘与写回由适配器负责。 */
export interface RecentProjectsSource {
	recent(clientId: string): Promise<ProjectEntry[]>;
	removed(clientId: string): readonly string[];
	nameOf?(path: string): string | undefined;
}

export interface PushProjectsInput {
	transport: TransportPort;
	clientId: string;
	cwd: string;
	source: RecentProjectsSource;
	/**
	 * 帧的时间戳。当前 cwd 的插入项固定写 `lastUsed: 0`（见 `orderProjects`），所以它不参与帧内容，
	 * 收在这里只是让调用方能统一注入时钟。
	 */
	now?: number;
}

export interface OrderProjectsInput {
	cwd: string;
	recent: readonly ProjectEntry[];
	removed: readonly string[];
	cwdName?: string;
}

/**
 * 最近列表 + 当前 cwd → 这一帧的项目列表（老实现 `withCurrentCwd` 的三条规则）：
 *
 * - 当前项目在墓碑里：不补（用户明确移除过，换个项目切回来不该自己长出来）；
 * - 当前项目已在列表里：不刷 `lastUsed`（切过去看看不算真实对话，项目顺序只认真实对话）；
 * - 都不满足：插到最前，`lastUsed` 写 0 —— 它与「还没真实对话过」等价，客户端据此把它排在
 *   真实对话过的项目之后，而位置仍是最上面。
 *
 * 返回新数组与新条目：来源的数组/对象原样留给适配器，帧里改不动它们。
 */
export function orderProjects(input: OrderProjectsInput): ProjectSummary[] {
	const currentKey = normalizePathKey(input.cwd);
	const removedKeys = new Set(input.removed.map(normalizePathKey));
	const copied: ProjectSummary[] = input.recent.map((p) => ({
		path: p.path,
		lastUsed: p.lastUsed,
		...(p.name ? { name: p.name } : {}),
	}));
	const known = copied.some((p) => normalizePathKey(p.path) === currentKey);
	if (removedKeys.has(currentKey) || known) return copied;
	return [{ path: input.cwd, lastUsed: 0, ...(input.cwdName ? { name: input.cwdName } : {}) }, ...copied].slice(
		0,
		RECENT_PROJECTS_MAX,
	);
}

export function buildProjectsFrame(projects: readonly ProjectSummary[]): ServerMessage {
	return { type: "projects", projects: [...projects] };
}

/**
 * 读这一帧的项目列表；**读不出来返回 `undefined`**（= 这次没有答案，不是「一个项目都没有」）。
 *
 * 空数组是**权威答案**：客户端收到就会把已渲染的项目行和那份首屏缓存一起换掉（`projects` reducer 还写
 * `pi-web-recent-projects`）。所以存储读失败（`client-state.json` 拒写 / 读盘异常）不能折成空帧，
 * 否则一次读失败就把用户的项目列表从界面上抹掉，刷新也回不来（与 `sessions` 域 #1132 同一条判据）。
 */
async function readProjects(input: PushProjectsInput): Promise<ProjectSummary[] | undefined> {
	try {
		const recent = await input.source.recent(input.clientId);
		return orderProjects({
			cwd: input.cwd,
			recent,
			removed: input.source.removed(input.clientId),
			cwdName: input.source.nameOf?.(input.cwd),
		});
	} catch {
		return undefined;
	}
}

/**
 * 推一帧 `projects`：最近列表按上面的规则补上当前 cwd，通道已关时不发但仍把列表交回去。
 *
 * 读失败时**不发帧**（未知 ≠ 空）：客户端手上那份列表是它唯一的输入，空帧会把它清掉；
 * 下一次真实触发（切项目 / 新转录落盘 / 重连）会再推一次正确的。
 */
export async function pushProjects(input: PushProjectsInput): Promise<ProjectSummary[]> {
	const projects = await readProjects(input);
	if (!projects) return [];
	if (!input.transport.isClosed()) input.transport.send(buildProjectsFrame(projects));
	return projects;
}
