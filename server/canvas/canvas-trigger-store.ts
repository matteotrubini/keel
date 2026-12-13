import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { openVersionedDoc } from "../core/runtime/versioned-doc.js";
import type {
	CanvasTriggerDraft,
	CanvasTriggerRunRecord,
	CanvasTriggerRuntime,
	CanvasTriggerSource,
	CanvasTriggerView,
} from "../protocol.js";
import { isSafeGraphId } from "./canvas-store.js";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

interface TriggerDocument {
	triggers: CanvasTriggerSource[];
}

function emptyRuntime(): CanvasTriggerRuntime {
	return { initialized: false, consecutiveFailures: 0, fired: 0, skipped: 0, seen: [], baseline: [], history: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isTriggerSource(value: unknown): value is CanvasTriggerSource {
	if (!isRecord(value)) return false;
	if (
		typeof value.id !== "string" ||
		!ID_RE.test(value.id) ||
		typeof value.graphId !== "string" ||
		!isSafeGraphId(value.graphId) ||
		typeof value.name !== "string" ||
		!value.name.trim() ||
		value.name.length > 120 ||
		!["webhook", "watch", "poll"].includes(String(value.kind)) ||
		typeof value.enabled !== "boolean" ||
		typeof value.cwd !== "string" ||
		!isAbsolute(value.cwd) ||
		value.cwd.length > 4096 ||
		!Number.isFinite(value.createdAt) ||
		!Number.isFinite(value.updatedAt) ||
		!Number.isInteger(value.checkEverySec) ||
		Number(value.checkEverySec) < 60 ||
		Number(value.checkEverySec) > 86400 ||
		!Number.isFinite(value.minGapMs) ||
		Number(value.minGapMs) < 0 ||
		Number(value.minGapMs) > 3600000 ||
		!["queue", "drop", "latest"].includes(String(value.coalesce)) ||
		!isRecord(value.retry) ||
		!Array.isArray(value.retry.backoffSec) ||
		!isRecord(value.runtime)
	)
		return false;
	if (value.kind === "webhook") {
		if (
			!isRecord(value.hook) ||
			!["POST", "GET"].includes(String(value.hook.method)) ||
			typeof value.hook.tokenHash !== "string" ||
			!/^[a-f0-9]{64}$/.test(value.hook.tokenHash) ||
			!Number.isInteger(value.hook.maxBodyBytes) ||
			Number(value.hook.maxBodyBytes) < 1024 ||
			Number(value.hook.maxBodyBytes) > 65536
		)
			return false;
	}
	if (value.kind === "watch") {
		if (
			!isRecord(value.watch) ||
			typeof value.watch.dir !== "string" ||
			!isAbsolute(value.watch.dir) ||
			value.watch.dir.length > 4096 ||
			typeof value.watch.pattern !== "string" ||
			!value.watch.pattern ||
			value.watch.pattern.length > 128 ||
			typeof value.watch.recursive !== "boolean" ||
			!Number.isFinite(value.watch.stableMs) ||
			Number(value.watch.stableMs) < 0 ||
			Number(value.watch.stableMs) > 60000 ||
			typeof value.watch.contentHash !== "boolean"
		)
			return false;
	}
	if (value.kind === "poll") {
		if (
			!isRecord(value.poll) ||
			!["http-status", "http-json", "file-exists", "file-size-gte"].includes(String(value.poll.probe)) ||
			(value.poll.url !== undefined && (typeof value.poll.url !== "string" || value.poll.url.length > 4096)) ||
			(value.poll.path !== undefined && (typeof value.poll.path !== "string" || value.poll.path.length > 4096)) ||
			(value.poll.expect !== undefined && (typeof value.poll.expect !== "string" || value.poll.expect.length > 1000))
		)
			return false;
	}
	const retry = value.retry;
	const backoffSec = retry.backoffSec;
	if (!Array.isArray(backoffSec)) return false;
	if (
		!Number.isInteger(retry.attempts) ||
		Number(retry.attempts) < 0 ||
		Number(retry.attempts) > 5 ||
		backoffSec.length > 6 ||
		backoffSec.some((item) => !Number.isFinite(item) || Number(item) < 1 || Number(item) > 3600)
	)
		return false;
	const runtime = value.runtime;
	if (!Array.isArray(runtime.seen) || !Array.isArray(runtime.baseline) || !Array.isArray(runtime.history)) return false;
	if (
		runtime.seen.length > 200 ||
		runtime.baseline.length > 5000 ||
		runtime.history.length > 20 ||
		(runtime.lastError !== undefined && (typeof runtime.lastError !== "string" || runtime.lastError.length > 500)) ||
		(runtime.lastFingerprint !== undefined &&
			(typeof runtime.lastFingerprint !== "string" || runtime.lastFingerprint.length > 128)) ||
		["lastCheckAt", "lastFireAt", "nextAttemptAt"].some(
			(key) => runtime[key] !== undefined && !Number.isFinite(runtime[key]),
		)
	)
		return false;
	return (
		typeof runtime.initialized === "boolean" &&
		Number.isInteger(runtime.consecutiveFailures) &&
		Number(runtime.consecutiveFailures) >= 0 &&
		Number.isInteger(runtime.fired) &&
		Number(runtime.fired) >= 0 &&
		Number.isInteger(runtime.skipped) &&
		Number(runtime.skipped) >= 0 &&
		(runtime.lastRunId === undefined || typeof runtime.lastRunId === "string") &&
		Array.isArray(runtime.seen) &&
		runtime.seen.every(
			(item) =>
				isRecord(item) &&
				typeof item.key === "string" &&
				item.key.length <= 300 &&
				Number.isFinite(item.at) &&
				(item.runId === undefined || typeof item.runId === "string"),
		) &&
		Array.isArray(runtime.baseline) &&
		runtime.baseline.every((item) => typeof item === "string" && item.length <= 200) &&
		Array.isArray(runtime.history) &&
		runtime.history.every(
			(item) =>
				isRecord(item) &&
				Number.isFinite(item.at) &&
				typeof item.ok === "boolean" &&
				Number.isFinite(item.durationMs) &&
				(item.runId === undefined || typeof item.runId === "string") &&
				(item.error === undefined || (typeof item.error === "string" && item.error.length <= 500)),
		)
	);
}

function parseDocument(value: Record<string, unknown>): TriggerDocument | null {
	if (!Array.isArray(value.triggers) || !value.triggers.every(isTriggerSource)) return null;
	return { triggers: value.triggers };
}

export function canvasTriggerTokenHash(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export function newCanvasTriggerToken(): string {
	return randomBytes(24).toString("base64url");
}

export function toCanvasTriggerView(source: CanvasTriggerSource): CanvasTriggerView {
	const { hook, ...rest } = source;
	return {
		...rest,
		runtime: {
			initialized: source.runtime.initialized,
			lastCheckAt: source.runtime.lastCheckAt,
			lastFireAt: source.runtime.lastFireAt,
			lastRunId: source.runtime.lastRunId,
			lastFingerprint: source.runtime.lastFingerprint,
			lastError: source.runtime.lastError,
			nextAttemptAt: source.runtime.nextAttemptAt,
			consecutiveFailures: source.runtime.consecutiveFailures,
			fired: source.runtime.fired,
			skipped: source.runtime.skipped,
			history: source.runtime.history,
		},
		...(hook ? { hook: { method: hook.method, maxBodyBytes: hook.maxBodyBytes, configured: true } } : {}),
	};
}

export function dueCanvasTriggerSources(sources: CanvasTriggerSource[], now: number): CanvasTriggerSource[] {
	return sources.filter(
		(source) =>
			source.enabled &&
			now >= (source.runtime.nextAttemptAt ?? source.runtime.lastCheckAt ?? 0) + source.checkEverySec * 1000,
	);
}

export class CanvasTriggerStore {
	private readonly doc;
	private tail: Promise<unknown> = Promise.resolve();

	constructor(readonly dataDir: string) {
		const dir = join(dataDir, "canvas");
		mkdirSync(dir, { recursive: true });
		this.doc = openVersionedDoc<TriggerDocument>({
			file: join(dir, "triggers.json"),
			label: "canvas-triggers",
			versions: [1],
			parse: parseDocument,
			serialize: (value) => ({ triggers: value.triggers }),
			empty: () => ({ triggers: [] }),
		});
	}

	list(): CanvasTriggerSource[] {
		return this.doc.read().triggers;
	}

	listViews(graphId?: string): CanvasTriggerView[] {
		return this.list()
			.filter((source) => !graphId || source.graphId === graphId)
			.map(toCanvasTriggerView);
	}

	get(id: string): CanvasTriggerSource | undefined {
		return this.list().find((source) => source.id === id);
	}

	async flush(): Promise<void> {
		await this.tail;
	}

	private mutate<T>(
		run: (triggers: CanvasTriggerSource[]) => T,
		shouldWrite: (result: T) => boolean = () => true,
	): Promise<T> {
		const operation = this.tail.then(async () => {
			const document = this.doc.assertWritable();
			const result = run(document.triggers);
			if (shouldWrite(result)) await this.doc.write(document);
			return result;
		});
		this.tail = operation.catch(() => {});
		return operation;
	}

	async save(draft: CanvasTriggerDraft): Promise<{ source: CanvasTriggerSource; token?: string }> {
		const normalized = normalizeDraft(this.dataDir, draft);
		return this.mutate((triggers) => {
			const index = triggers.findIndex((source) => source.id === normalized.source.id);
			const prior = index >= 0 ? triggers[index] : undefined;
			if (prior && prior.graphId !== normalized.source.graphId)
				throw new Error("Canvas trigger graph cannot be changed");
			const now = Date.now();
			let token = normalized.token;
			let tokenHash = prior?.hook?.tokenHash;
			if (normalized.source.kind === "webhook") {
				if (token) tokenHash = canvasTriggerTokenHash(token);
				if (!tokenHash) {
					token = newCanvasTriggerToken();
					tokenHash = canvasTriggerTokenHash(token);
				}
			}
			const source: CanvasTriggerSource = {
				...normalized.source,
				id: normalized.source.id,
				createdAt: prior?.createdAt ?? now,
				updatedAt: now,
				runtime: prior?.runtime ?? emptyRuntime(),
				...(normalized.source.kind === "webhook"
					? { hook: { ...normalized.source.hook!, tokenHash: tokenHash! } }
					: {}),
			};
			if (index >= 0) triggers[index] = source;
			else triggers.push(source);
			return { source, ...(token ? { token } : {}) };
		});
	}

	async toggle(id: string, enabled: boolean): Promise<CanvasTriggerSource> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source) throw new Error("Canvas trigger not found");
			source.enabled = enabled;
			source.updatedAt = Date.now();
			return source;
		});
	}

	async remove(id: string): Promise<void> {
		return this.mutate((triggers) => {
			const index = triggers.findIndex((source) => source.id === id);
			if (index >= 0) triggers.splice(index, 1);
		});
	}

	async regenerateToken(id: string): Promise<{ source: CanvasTriggerSource; token: string }> {
		const token = newCanvasTriggerToken();
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source || source.kind !== "webhook" || !source.hook) throw new Error("Canvas webhook trigger not found");
			source.hook.tokenHash = canvasTriggerTokenHash(token);
			source.updatedAt = Date.now();
			return { source, token };
		});
	}

	async claim(id: string, key: string, at: number): Promise<{ duplicate: boolean; runId?: string }> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source) throw new Error("Canvas trigger not found");
			pruneSeen(source.runtime, at);
			const prior = source.runtime.seen.find((item) => item.key === key);
			if (prior) {
				source.runtime.skipped++;
				return { duplicate: true, ...(prior.runId ? { runId: prior.runId } : {}) };
			}
			source.runtime.seen.push({ key, at });
			return { duplicate: false };
		});
	}

	async noteSkipped(id: string): Promise<void> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (source) source.runtime.skipped++;
		});
	}

	async release(id: string, key: string): Promise<void> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source) return;
			source.runtime.seen = source.runtime.seen.filter((item) => item.key !== key);
		});
	}

	async attachRun(id: string, key: string, runId: string): Promise<void> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			const seen = source?.runtime.seen.find((item) => item.key === key);
			if (seen) seen.runId = runId;
		});
	}

	async baselineWatch(id: string, keys: string[], at: number): Promise<void> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source) return;
			source.runtime.initialized = true;
			pruneSeen(source.runtime, at);
			for (const key of keys)
				if (!source.runtime.seen.some((item) => item.key === key)) source.runtime.seen.push({ key, at });
			source.runtime.seen = source.runtime.seen.slice(-200);
			source.runtime.baseline = [...new Set([...source.runtime.baseline, ...keys])].slice(-5000);
		});
	}

	async noteFingerprint(id: string, fingerprint: string): Promise<void> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source) return;
			source.runtime.initialized = true;
			source.runtime.lastFingerprint = fingerprint;
		});
	}

	async noteCheck(id: string, input: { at: number; error?: string; retryAt?: number }): Promise<void> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source) return;
			source.runtime.lastCheckAt = input.at;
			if (input.error) {
				source.runtime.lastError = input.error.slice(0, 500);
				source.runtime.consecutiveFailures++;
				const delays = source.retry.backoffSec;
				const delay = delays[Math.min(source.runtime.consecutiveFailures - 1, Math.max(0, delays.length - 1))] ?? 30;
				source.runtime.nextAttemptAt = input.at + delay * 1000;
				if (source.runtime.consecutiveFailures > source.retry.attempts) {
					source.enabled = false;
					source.runtime.lastError = `Canvas trigger disabled after retry limit: ${source.runtime.lastError}`.slice(
						0,
						500,
					);
					source.runtime.nextAttemptAt = undefined;
				}
			} else {
				source.runtime.lastError = undefined;
				source.runtime.nextAttemptAt = undefined;
				source.runtime.consecutiveFailures = 0;
			}
			if (input.retryAt !== undefined) source.runtime.nextAttemptAt = input.retryAt;
		});
	}

	async noteRun(id: string, record: CanvasTriggerRunRecord): Promise<void> {
		return this.mutate((triggers) => {
			const source = triggers.find((item) => item.id === id);
			if (!source) return;
			source.runtime.lastRunId = record.runId ?? source.runtime.lastRunId;
			source.runtime.fired++;
			if (record.error) source.runtime.lastError = record.error.slice(0, 500);
			else source.runtime.lastError = undefined;
			if (record.ok) source.runtime.lastFireAt = record.at;
			source.runtime.history.unshift({ ...record, ...(record.error ? { error: record.error.slice(0, 500) } : {}) });
			source.runtime.history = source.runtime.history.slice(0, 20);
			pruneSeen(source.runtime, record.at);
		});
	}

	async disableMissingGraphs(): Promise<number> {
		return this.mutate(
			(triggers) => {
				let disabled = 0;
				for (const source of triggers) {
					if (!source.enabled || existsSync(join(this.dataDir, "canvas", `${source.graphId}.json`))) continue;
					source.enabled = false;
					source.runtime.lastError = "Canvas graph not found";
					source.updatedAt = Date.now();
					disabled++;
				}
				return disabled;
			},
			(disabled) => disabled > 0,
		);
	}
}

function normalizeDraft(
	dataDir: string,
	draft: CanvasTriggerDraft,
): { source: Omit<CanvasTriggerSource, "createdAt" | "updatedAt" | "runtime">; token?: string } {
	if (!draft || typeof draft !== "object") throw new Error("Invalid canvas trigger");
	const id = draft.id || `trigger_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
	if (!ID_RE.test(id)) throw new Error("Invalid canvas trigger id");
	if (!isSafeGraphId(draft.graphId) || !existsSync(join(dataDir, "canvas", `${draft.graphId}.json`)))
		throw new Error("Canvas graph not found");
	if (typeof draft.name !== "string" || !draft.name.trim() || draft.name.trim().length > 120)
		throw new Error("Canvas trigger name is required");
	if (!["webhook", "watch", "poll"].includes(draft.kind)) throw new Error("Invalid canvas trigger kind");
	if (
		typeof draft.cwd !== "string" ||
		!isAbsolute(draft.cwd) ||
		!existsSync(draft.cwd) ||
		!statSync(draft.cwd).isDirectory()
	)
		throw new Error("Canvas trigger cwd must be an existing absolute directory");
	if (!Number.isInteger(draft.checkEverySec) || draft.checkEverySec < 60 || draft.checkEverySec > 86400)
		throw new Error("Canvas trigger interval must be between 60 and 86400 seconds");
	if (!Number.isFinite(draft.minGapMs) || draft.minGapMs < 0 || draft.minGapMs > 3600000)
		throw new Error("Invalid canvas trigger minimum gap");
	if (!["queue", "drop", "latest"].includes(draft.coalesce)) throw new Error("Invalid canvas trigger coalesce policy");
	const retry = draft.retry ?? { attempts: 2, backoffSec: [30, 120] };
	if (
		!retry ||
		!Number.isInteger(retry.attempts) ||
		retry.attempts < 0 ||
		retry.attempts > 5 ||
		!Array.isArray(retry.backoffSec) ||
		retry.backoffSec.length > 6 ||
		retry.backoffSec.some((item) => !Number.isFinite(item) || item < 1 || item > 3600)
	)
		throw new Error("Invalid canvas trigger retry policy");
	const source: Omit<CanvasTriggerSource, "createdAt" | "updatedAt" | "runtime"> = {
		id,
		graphId: draft.graphId,
		name: draft.name.trim(),
		kind: draft.kind,
		enabled: draft.enabled === true,
		cwd: draft.cwd,
		checkEverySec: draft.checkEverySec,
		minGapMs: draft.minGapMs,
		coalesce: draft.coalesce,
		retry: { attempts: retry.attempts, backoffSec: [...retry.backoffSec] },
	};
	if (draft.kind === "webhook") {
		const method = draft.hook?.method ?? "POST";
		const maxBodyBytes = draft.hook?.maxBodyBytes ?? 65536;
		if (!["POST", "GET"].includes(method)) throw new Error("Invalid canvas webhook method");
		if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 65536)
			throw new Error("Canvas webhook body limit must be between 1 KiB and 64 KiB");
		if (
			draft.hook?.token !== undefined &&
			(typeof draft.hook.token !== "string" || draft.hook.token.length < 16 || draft.hook.token.length > 256)
		)
			throw new Error("Canvas webhook token must contain 16–256 characters");
		source.hook = { method, tokenHash: "", maxBodyBytes };
		return { source, ...(draft.hook?.token ? { token: draft.hook.token } : {}) };
	}
	if (draft.kind === "watch") {
		const watch = draft.watch;
		if (
			!watch ||
			typeof watch.dir !== "string" ||
			!isAbsolute(watch.dir) ||
			watch.dir.length > 4096 ||
			!existsSync(watch.dir) ||
			!statSync(watch.dir).isDirectory() ||
			typeof watch.pattern !== "string" ||
			!watch.pattern.trim() ||
			watch.pattern.length > 128 ||
			watch.pattern.includes("/") ||
			watch.pattern.includes("\\") ||
			typeof watch.recursive !== "boolean" ||
			!Number.isFinite(watch.stableMs) ||
			watch.stableMs < 0 ||
			watch.stableMs > 60000 ||
			typeof watch.contentHash !== "boolean"
		)
			throw new Error("Invalid canvas watch source");
		source.watch = { ...watch, pattern: watch.pattern.trim() };
		return { source };
	}
	const poll = draft.poll;
	if (
		!poll ||
		!["http-status", "http-json", "file-exists", "file-size-gte"].includes(poll.probe) ||
		(poll.url !== undefined && (typeof poll.url !== "string" || poll.url.length > 4096)) ||
		(poll.path !== undefined && (typeof poll.path !== "string" || poll.path.length > 4096)) ||
		(poll.expect !== undefined && (typeof poll.expect !== "string" || poll.expect.length > 1000))
	)
		throw new Error("Invalid canvas poll source");
	if (poll.probe.startsWith("http-")) {
		let url: URL;
		try {
			url = new URL(poll.url || "");
		} catch {
			throw new Error("Canvas poll URL is invalid");
		}
		if (!["http:", "https:"].includes(url.protocol)) throw new Error("Canvas poll URL must use HTTP or HTTPS");
		if (url.username || url.password) throw new Error("Canvas poll URL must not embed credentials");
	}
	if (poll.probe.startsWith("file-") && (!poll.path || !isAbsolute(poll.path)))
		throw new Error("Canvas poll file path must be absolute");
	if (["http-json", "file-size-gte"].includes(poll.probe) && !poll.expect?.trim())
		throw new Error("Canvas poll condition is required");
	if (poll.probe === "http-status") {
		const status = Number(poll.expect || 200);
		if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error("Invalid HTTP status condition");
	}
	if (poll.probe === "file-size-gte") {
		const size = Number(poll.expect);
		if (!Number.isFinite(size) || size < 0) throw new Error("Canvas file-size condition must be a non-negative number");
	}
	source.poll = { ...poll };
	return { source };
}

function pruneSeen(runtime: CanvasTriggerRuntime, now: number): void {
	runtime.seen = runtime.seen.filter((item) => now - item.at <= SEVEN_DAYS).slice(-200);
}
