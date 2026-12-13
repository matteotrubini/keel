import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { openVersionedDoc } from "./core/runtime/versioned-doc.js";
import type { SavedCustomCli } from "./protocol.js";

/**
 * 「我的 CLI」存储：一份版本化单文档 `custom-clis.json`。
 *
 * 为什么单独存在这里而不是塞进 `client-state`：client-state 是按 client / 全局混着存的「最近项目」类
 * 数据，而自定义 CLI 是**一台机器一套启动配置**（executable + args），跟哪个浏览器打开无关；
 * 塞进去会让「换个设备打开就少一半 CLI」。
 *
 * 判据与写盘全交给 `openVersionedDoc`（认不出就拒写，绝不把空库写回去）：这里只负责形状规范化。
 */
export const CUSTOM_CLI_DOC_VERSION = 1;
export const MAX_CUSTOM_CLIS = 50;
const NAME_MAX = 60;
const EXECUTABLE_MAX = 1024;
const ARG_MAX = 512;
const MAX_ARGS = 64;

interface CustomCliDocument {
	clis: SavedCustomCli[];
}

export const customCliDocPath = (dataDir: string): string => join(dataDir, "custom-clis.json");

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 空串 / 非字符串 / 超长一律拒绝：可执行文件与参数会原样进 spawn，形状不能含糊。 */
function cleanText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > max) return null;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
	return trimmed;
}

function cleanArgs(value: unknown): string[] | null {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > MAX_ARGS) return null;
	const out: string[] = [];
	for (const item of value) {
		const arg = cleanText(item, ARG_MAX);
		if (arg === null) return null;
		out.push(arg);
	}
	return out;
}

function normalizeStored(value: unknown): SavedCustomCli | null {
	if (!isRecord(value)) return null;
	const id = typeof value.id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value.id) ? value.id : null;
	const executable = cleanText(value.executable, EXECUTABLE_MAX);
	if (!id || !executable) return null;
	const args = cleanArgs(value.args);
	if (!args) return null;
	const name = cleanText(value.name, NAME_MAX) ?? basename(executable);
	const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : 0;
	const updatedAt =
		typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : createdAt;
	return { id, name, executable, args, createdAt, updatedAt };
}

function normalizeList(value: unknown): SavedCustomCli[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: SavedCustomCli[] = [];
	for (const item of value) {
		const cli = normalizeStored(item);
		if (!cli || seen.has(cli.id)) continue;
		seen.add(cli.id);
		out.push(cli);
		if (out.length >= MAX_CUSTOM_CLIS) break;
	}
	return out;
}

export interface CustomCliStore {
	list(): SavedCustomCli[];
	/** 新建或覆盖（同 id 覆盖，用于改名/改参数）。 */
	save(input: { id?: string; name?: string; executable: string; args?: string[] }): Promise<SavedCustomCli>;
	remove(id: string): Promise<boolean>;
}

function openStore(dataDir: string) {
	return openVersionedDoc<CustomCliDocument>({
		file: customCliDocPath(dataDir),
		label: "custom-clis",
		versions: [CUSTOM_CLI_DOC_VERSION],
		parse: (value) => {
			// 版本对得上但形状不认识 → null（按 foreign 处理，原文件不动）。
			if (!isRecord(value) || !Array.isArray(value.clis)) return null;
			return { clis: normalizeList(value.clis) };
		},
		serialize: (value) => ({ version: CUSTOM_CLI_DOC_VERSION, clis: value.clis }),
		empty: () => ({ clis: [] }),
	});
}

export function customCliStore(dataDir: string): CustomCliStore {
	const doc = openStore(dataDir);
	return {
		list: () => doc.read().clis,
		async save(input) {
			const executable = cleanText(input.executable, EXECUTABLE_MAX);
			if (!executable) throw new Error("executable required");
			const args = cleanArgs(input.args);
			if (!args) throw new Error("args invalid");
			const name = cleanText(input.name, NAME_MAX) ?? basename(executable);
			const current = doc.assertWritable().clis;
			const sameConfig = (item: SavedCustomCli) =>
				item.executable === executable && item.args.join("\u0000") === args.join("\u0000");
			// 同一份配置就是同一条记录（id 与创建时间沿用），否则“存两次”会变出两个一模一样的下拉项。
			const existing =
				(typeof input.id === "string" ? current.find((item) => item.id === input.id) : undefined) ??
				current.find(sameConfig);
			const now = Date.now();
			const saved: SavedCustomCli = {
				id: existing?.id ?? randomUUID(),
				name,
				executable,
				args,
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
			};
			const next = [saved, ...current.filter((item) => item.id !== saved.id && !sameConfig(item))].slice(
				0,
				MAX_CUSTOM_CLIS,
			);
			await doc.write({ clis: next });
			return saved;
		},
		async remove(id) {
			const current = doc.assertWritable().clis;
			const next = current.filter((item) => item.id !== id);
			if (next.length === current.length) return false;
			await doc.write({ clis: next });
			return true;
		},
	};
}
