import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { runProcess } from "./run-process.js";
import type { EngineStatus } from "./protocol.js";
import { probeClaudeCode } from "./universal/drivers/claude-catalog.js";
import { probeCodex } from "./universal/drivers/codex-catalog.js";
import { probeAgy } from "./universal/drivers/agy-catalog.js";
import { probeOpenCode } from "./universal/drivers/opencode-acp-driver.js";
import { probeDsh } from "./universal/drivers/dsh-acp-driver.js";
import { probePiAcp } from "./universal/drivers/pi-acp-driver.js";
import {
	compareVersions,
	defaultFetcher,
	fetchLatest,
	NPM_DEFAULT_REGISTRY,
	type LocalPackage,
} from "./update-check.js";
import { probeGlobalPackage } from "./global-loader.js";
import { ENGINE_CATALOG, type BuiltinEngineId } from "./engine-catalog.js";
import { probeEngineCliVersion } from "./engine-cli.js";

export interface EnginePackageMeta {
	id: string;
	packageName: string;
	cliPackageName?: string | null;
	acpPackageName?: string | null;
	installCommand: string;
}

export const ENGINE_PACKAGES: Record<string, EnginePackageMeta> = Object.fromEntries(
	Object.values(ENGINE_CATALOG)
		.filter((engine): engine is (typeof ENGINE_CATALOG)[BuiltinEngineId] => engine.packageName !== null)
		.map((engine) => [engine.id, engine]),
);

const CACHE_TTL_MS = 5000;
const REGISTRY_CACHE_TTL_MS = 5 * 60 * 1000;

interface RegistryCacheEntry {
	at: number;
	latest: string | null;
}
const registryCache = new Map<string, RegistryCacheEntry>();

interface EngineEntry {
	status: EngineStatus;
	probedAt: number;
	installedAt?: number;
	updating: boolean;
	uninstalling: boolean;
}

const engineRegistry = new Map<string, EngineEntry>(
	Object.values(ENGINE_PACKAGES).map((engine) => [
		engine.id,
		{
			status: {
				id: engine.id,
				installed: engine.id === "pi",
				packageName: engine.packageName,
				...(engine.id === "pi" ? { version: VERSION } : {}),
			},
			probedAt: 0,
			updating: false,
			uninstalling: false,
		},
	]),
);

function toPublicStatus(entry: EngineEntry): EngineStatus {
	return {
		...entry.status,
		...(entry.updating ? { updating: true } : {}),
		...(entry.uninstalling ? { uninstalling: true } : {}),
	};
}

export async function checkPackageLatest(packageName: string, force = false): Promise<string | null> {
	const now = Date.now();
	const cached = registryCache.get(packageName);
	if (!force && cached && now - cached.at < REGISTRY_CACHE_TTL_MS) {
		return cached.latest;
	}
	try {
		const res = await fetchLatest(defaultFetcher, packageName, NPM_DEFAULT_REGISTRY, null);
		registryCache.set(packageName, { at: now, latest: res.latest });
		return res.latest;
	} catch {
		return cached?.latest ?? null;
	}
}

export async function enrichWithUpdateInfo(status: EngineStatus, force = false): Promise<EngineStatus> {
	if (!status.installed || !status.packageName || !status.version) {
		return status;
	}
	try {
		const latest = await checkPackageLatest(status.packageName, force);
		if (latest) {
			status.latestVersion = latest;
			status.hasUpdate = compareVersions(latest, status.version) > 0;
		}
	} catch {}
	return status;
}

export function probePi(): EngineStatus {
	return {
		id: "pi",
		installed: true,
		packageName: ENGINE_PACKAGES.pi.packageName,
		version: VERSION,
	};
}

export async function probeClaude(force = false): Promise<EngineStatus> {
	const pkgName = ENGINE_PACKAGES.claude.packageName;
	try {
		const res = await probeClaudeCode();
		if (res.installed) {
			return {
				id: "claude",
				installed: true,
				packageName: pkgName,
				version: res.version,
			};
		}
	} catch {}

	try {
		const globalProbe = probeGlobalPackage(pkgName, { refresh: force });
		if (globalProbe.installed) {
			return {
				id: "claude",
				installed: true,
				packageName: pkgName,
				version: globalProbe.version,
			};
		}
	} catch {}

	return { id: "claude", installed: false, packageName: pkgName };
}

export async function probeDurable(force = false): Promise<EngineStatus> {
	const pkgName = ENGINE_PACKAGES.durable.packageName;
	try {
		const probe = probeGlobalPackage(pkgName, { refresh: force });
		if (probe.installed) {
			return {
				id: "durable",
				installed: true,
				packageName: pkgName,
				version: probe.version,
			};
		}
	} catch {}
	return { id: "durable", installed: false, packageName: pkgName };
}

export async function probeEngine(
	id: string,
	force = false,
	options?: { skipUpdateCheck?: boolean },
): Promise<EngineStatus> {
	const entry = engineRegistry.get(id);
	const now = Date.now();
	if (!force && entry) {
		if (options?.skipUpdateCheck) {
			const freshAt = Math.max(entry.probedAt, entry.installedAt ?? 0);
			if (freshAt > 0 && now - freshAt < CACHE_TTL_MS) {
				return toPublicStatus(entry);
			}
		} else if (entry.probedAt > 0 && now - entry.probedAt < CACHE_TTL_MS) {
			return toPublicStatus(entry);
		}
	}
	let result: EngineStatus;
	if (id === "pi") {
		result = probePi();
	} else if (id === "claude") {
		result = await probeClaude(force);
	} else if (id === "codex") {
		const probe = await probeCodex(undefined, force);
		result = {
			id: "codex",
			installed: probe.available,
			version: probe.version,
			packageName: ENGINE_PACKAGES.codex.packageName,
		};
	} else if (id === "agy") {
		const probe = await probeAgy(undefined, force);
		result = {
			id: "agy",
			installed: probe.available,
			version: probe.version,
		};
	} else if (id === "opencode") {
		const probe = await probeOpenCode(undefined, force);
		result = {
			id: "opencode",
			installed: probe.available,
			version: probe.version,
			packageName: ENGINE_PACKAGES.opencode.packageName,
		};
	} else if (id === "pi-acp") {
		// 适配器（pi-acp）+ 它背后的 pi CLI：两个都齐才算可用。
		const probe = await probePiAcp({});
		result = {
			id: "pi-acp",
			installed: probe.available,
			version: probe.version,
			packageName: ENGINE_PACKAGES["pi-acp"].packageName,
		};
	} else if (id === "dsh") {
		const probe = await probeDsh(undefined, force);
		result = {
			id: "dsh",
			installed: probe.available,
			version: probe.version,
			packageName: ENGINE_PACKAGES.dsh.packageName,
		};
	} else if (id === "durable") {
		result = await probeDurable(force);
	} else if (id === "keel") {
		result = { id: "keel", installed: true, version: "0.1.0" };
	} else {
		result = { id: id as any, installed: false };
	}
	if (options?.skipUpdateCheck) {
		if (result.installed && entry?.status.latestVersion && result.version === entry.status.version) {
			result.latestVersion = entry.status.latestVersion;
			result.hasUpdate = entry.status.hasUpdate;
		}
		const updatedEntry: EngineEntry = {
			status: result,
			probedAt: entry?.probedAt ?? 0,
			installedAt: Date.now(),
			updating: entry?.updating ?? false,
			uninstalling: entry?.uninstalling ?? false,
		};
		engineRegistry.set(id, updatedEntry);
		return toPublicStatus(updatedEntry);
	}
	await enrichWithUpdateInfo(result, force);
	const updatedEntry: EngineEntry = {
		status: result,
		probedAt: Date.now(),
		installedAt: Date.now(),
		updating: entry?.updating ?? false,
		uninstalling: entry?.uninstalling ?? false,
	};
	engineRegistry.set(id, updatedEntry);
	return toPublicStatus(updatedEntry);
}

export async function probeAllEngines(force = false): Promise<EngineStatus[]> {
	const now = Date.now();
	const entries = Array.from(engineRegistry.values());
	const allFresh = entries.every((e) => e.probedAt > 0 && now - e.probedAt < CACHE_TTL_MS);
	if (!force && allFresh && entries.length > 0) {
		return entries.map(toPublicStatus);
	}
	await Promise.all([...Object.keys(ENGINE_PACKAGES), "agy", "keel"].map((id) => probeEngine(id, force)));
	return Array.from(engineRegistry.values()).map(toPublicStatus);
}

export function getCachedEngineStatuses(): EngineStatus[] {
	return Array.from(engineRegistry.values()).map(toPublicStatus);
}

export function isEngineUpdating(engineId: string): boolean {
	return engineRegistry.get(engineId)?.updating ?? false;
}

export function isEngineUninstalling(engineId: string): boolean {
	return engineRegistry.get(engineId)?.uninstalling ?? false;
}

/**
 * 跑一次全局 npm 命令（Windows 上的 .cmd 包装器由 runProcess 出口还原成 node 入口）。
 * 原来卸载与更新各写了一遍「spawn + 收输出 + 超时杀树 + close」，两处只差命令与超时文案。
 */
async function runNpmGlobal(
	args: string[],
	timeoutMs: number,
	label: "更新" | "卸载",
): Promise<{ ok: boolean; code: number | null; out: string; error?: string }> {
	const result = await runProcess({ cmd: "npm", args, timeoutMs, maxBytes: 8000 });
	const out = `${result.stdout}${result.stderr}`;
	if (result.timedOut) {
		return { ok: false, code: null, out, error: `${label}超时（超过 ${Math.round(timeoutMs / 1000)} 秒）` };
	}
	if (result.spawnError) return { ok: false, code: null, out, error: result.spawnError };
	if (result.code !== 0) return { ok: false, code: result.code, out, error: `npm 退出码 ${result.code}` };
	return { ok: true, code: 0, out };
}

export async function uninstallEngineBackground(
	engineId: string,
	options?: { timeoutMs?: number },
): Promise<{ ok: boolean; error?: string; output?: string }> {
	if (engineId === "pi") {
		return { ok: false, error: "Pi 为内置核心引擎，不支持卸载" };
	}
	const meta = ENGINE_PACKAGES[engineId];
	if (!meta || !meta.packageName) {
		return { ok: false, error: `不支持或未知的引擎「${engineId}」` };
	}
	const currentEntry = engineRegistry.get(engineId);
	if (currentEntry?.uninstalling) {
		return { ok: false, error: `引擎「${engineId}」正在后台卸载中，请勿重复操作` };
	}
	if (currentEntry?.updating) {
		return { ok: false, error: `引擎「${engineId}」正在后台更新中，请稍候再试` };
	}

	if (currentEntry) currentEntry.uninstalling = true;
	const packages = [meta.packageName, meta.cliPackageName, meta.acpPackageName].filter((p): p is string => Boolean(p));
	const timeoutMs = Math.max(10_000, Number(options?.timeoutMs ?? 180_000));
	try {
		const res = await runNpmGlobal(["uninstall", "-g", ...packages], timeoutMs, "卸载");

		if (res.ok) {
			for (const p of packages) registryCache.delete(p);
			try {
				await probeAllEngines(true);
			} catch {}
		}

		return { ok: res.ok, error: res.error, output: res.out.trim() };
	} catch (err) {
		return {
			ok: false,
			error: (err as Error).message,
		};
	} finally {
		const finalEntry = engineRegistry.get(engineId);
		if (finalEntry) finalEntry.uninstalling = false;
	}
}

export async function updateEngineBackground(
	engineId: string,
	options?: { timeoutMs?: number },
): Promise<{ ok: boolean; error?: string; output?: string }> {
	const meta = ENGINE_PACKAGES[engineId];
	if (!meta || !meta.packageName) {
		return { ok: false, error: `不支持或未知的引擎「${engineId}」` };
	}
	const currentEntry = engineRegistry.get(engineId);
	if (currentEntry?.updating) {
		return { ok: false, error: `引擎「${engineId}」正在后台更新中，请勿重复操作` };
	}

	if (currentEntry) currentEntry.updating = true;
	const packages = [meta.packageName, meta.cliPackageName, meta.acpPackageName].filter((p): p is string => Boolean(p));
	const timeoutMs = Math.max(10_000, Number(options?.timeoutMs ?? 300_000));
	const updatePkgs = packages.map((p) => `${p}@latest`);

	try {
		const res = await runNpmGlobal(["i", "-g", ...updatePkgs], timeoutMs, "更新");

		if (res.ok) {
			for (const p of packages) registryCache.delete(p);
			try {
				await probeAllEngines(true);
			} catch {}
		}

		return { ok: res.ok, error: res.error, output: res.out.trim() };
	} catch (err) {
		return {
			ok: false,
			error: (err as Error).message,
		};
	} finally {
		const finalEntry = engineRegistry.get(engineId);
		if (finalEntry) finalEntry.updating = false;
	}
}

export function collectInstalledEngineTargets(): LocalPackage[] {
	const out: LocalPackage[] = [];
	for (const entry of engineRegistry.values()) {
		const status = entry.status;
		if (status.id !== "pi" && status.installed && status.packageName && status.version) {
			out.push({
				name: status.packageName,
				version: status.version,
				kind: "engine",
			});
		}
	}
	return out;
}

void probeAllEngines(true).catch(() => {});
