import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SpawnedChild } from "../../spawn-child.js";
import type {
	AcpCancelMode,
	AcpClientCapabilities,
	AcpClientInfo,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpNotification,
	AcpRequestId,
	AcpServerRequest,
} from "./types.js";

export type {
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpNotification,
	AcpRequestId,
	AcpServerRequest,
} from "./types.js";

const DEFAULT_PROTOCOL_VERSION = 1;

export const DEFAULT_CLIENT_CAPABILITIES: AcpClientCapabilities = {
	elicitation: { form: {} },
	plan: {},
	_meta: { elicitation: { form: {} }, "terminal-auth": true },
};

const DEFAULT_CLIENT_INFO: AcpClientInfo = {
	name: "keel",
	title: "Keel",
	version: "1.0.0",
};

const MAX_LINE_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 8_000;

export class AcpRpcError extends Error {
	constructor(
		message: string,
		readonly code: number,
		readonly data?: unknown,
	) {
		super(message);
		this.name = "AcpRpcError";
	}
}

interface PendingRequest {
	resolve: (value: any) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

export class AcpConnection {
	private readonly pending = new Map<AcpRequestId, PendingRequest>();
	private readonly controllers = new Set<AbortController>();
	private readonly requests = new Set<Promise<unknown>>();
	private nextId = 1;
	private buffer = "";
	/** `buffer` 的字节数（累积器，避免每条 chunk 重算 `Buffer.byteLength`）。 */
	private bufferedBytes = 0;
	/**
	 * 服务端→客户端的回调。连接现在跨回合保活，但「谁在听」每轮都换：
	 * 路由/审批/问卷都绑在该轮的 sink 上，旧一轮收场后不得再收到任何一帧。
	 */
	private onNotificationHandler: (notification: AcpNotification) => void;
	private onRequestHandler: (request: AcpServerRequest) => Promise<unknown>;
	private closed = false;
	private lastError?: Error;
	private stderr = "";
	private initResult?: AcpInitializeResult;
	private readonly decoder = new StringDecoder("utf8");
	readonly closedPromise: Promise<void>;
	private resolveClosed!: () => void;

	constructor(
		readonly child: ChildProcessWithoutNullStreams,
		private readonly spawned: SpawnedChild,
		private readonly label: string,
		onNotification: (notification: AcpNotification) => void,
		onRequest: (request: AcpServerRequest) => Promise<unknown>,
	) {
		this.onNotificationHandler = onNotification;
		this.onRequestHandler = onRequest;
		this.closedPromise = new Promise<void>((resolve) => {
			this.resolveClosed = resolve;
		});
		child.stdin.on("error", (error) => this.close(error));
		child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			if (!this.closed) this.stderr = (this.stderr + chunk.toString()).slice(-MAX_STDERR_CHARS);
		});
		child.on("error", (error) => this.close(error));
		child.on("close", (code) => {
			const detail = this.stderr.trim();
			const message = detail
				? `${this.label} exited before completion (${code}): ${detail}`
				: `${this.label} exited before completion (${code})`;
			this.close(new Error(message));
		});
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get closeError(): Error | undefined {
		return this.lastError;
	}

	get stderrOutput(): string {
		return this.stderr;
	}

	get initializeResult(): AcpInitializeResult | undefined {
		return this.initResult;
	}

	/** 把回调换成本轮的实现（见字段注释）；已关闭的连接直接忽略。 */
	rebind(
		onNotification: (notification: AcpNotification) => void,
		onRequest: (request: AcpServerRequest) => Promise<unknown>,
	): void {
		if (this.closed) return;
		this.onNotificationHandler = onNotification;
		this.onRequestHandler = onRequest;
	}

	async initialize(options: AcpInitializeOptions = {}): Promise<AcpInitializeResult> {
		const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
		const clientCapabilities = options.clientCapabilities ?? DEFAULT_CLIENT_CAPABILITIES;
		const clientInfo = options.clientInfo ?? DEFAULT_CLIENT_INFO;
		const result =
			(await this.request<AcpInitializeResult>(
				"initialize",
				{
					protocolVersion,
					clientCapabilities,
					clientInfo,
				},
				options.timeoutMs ?? 30_000,
			)) ?? {};
		if (typeof result.protocolVersion === "number" && result.protocolVersion !== protocolVersion) {
			throw new Error(`Unsupported ${this.label} protocol version: ${result.protocolVersion}`);
		}
		this.initResult = {
			...result,
			protocolVersion: result.protocolVersion ?? protocolVersion,
		};
		this.send({ method: "initialized" });
		return this.initResult;
	}

	request<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
		if (this.closed) return Promise.reject(this.closeError ?? new Error(`${this.label} is closed`));
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.pending.delete(id);
							reject(new Error(`${this.label} request timed out: ${method}`));
						}, timeoutMs)
					: undefined;
			timer?.unref();
			this.pending.set(id, { resolve, reject, timer });
			if (!this.send({ id, method, params })) {
				this.pending.delete(id);
				if (timer) clearTimeout(timer);
				reject(new Error(`${this.label} stdin is closed`));
			}
		});
	}

	notify(method: string, params?: unknown): boolean {
		return this.send(params === undefined ? { method } : { method, params });
	}

	respond(id: AcpRequestId, result: unknown): boolean {
		return this.send({ id, result });
	}

	respondError(id: AcpRequestId, message: string, code = -32000, data?: unknown): boolean {
		return this.send({
			id,
			error: {
				code,
				message,
				...(data !== undefined ? { data } : {}),
			},
		});
	}

	createQuestionController(): AbortController {
		const controller = new AbortController();
		this.controllers.add(controller);
		controller.signal.addEventListener("abort", () => this.controllers.delete(controller), { once: true });
		return controller;
	}

	finishQuestionController(controller: AbortController): void {
		this.controllers.delete(controller);
	}

	abortQuestions(): void {
		for (const controller of this.controllers) controller.abort();
		this.controllers.clear();
	}

	async settleRequests(): Promise<void> {
		this.abortQuestions();
		await Promise.allSettled(this.requests);
	}

	async cancel(sessionId: string, mode: AcpCancelMode = "notification"): Promise<void> {
		if (!sessionId || this.closed) return;
		if (mode === "notification") {
			this.notify("session/cancel", { sessionId });
			return;
		}
		await this.request("session/cancel", { sessionId }, 2000).catch(() => undefined);
	}

	async stop(): Promise<void> {
		if (!this.closed) {
			try {
				this.child.stdin.end();
			} catch {}
			try {
				await Promise.race([
					this.spawned.stop({ timeoutMs: 3000 }),
					new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 3000);
						timer.unref();
					}),
				]);
			} finally {
				this.close(new Error(`${this.label} stopped`));
			}
		}
		await this.closedPromise;
	}

	close(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.buffer = "";
		this.bufferedBytes = 0;
		try {
			this.decoder.end();
		} catch {}
		this.lastError = error ?? new Error(this.stderr.trim() || `${this.label} closed`);
		this.abortQuestions();
		for (const entry of this.pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(this.lastError);
		}
		this.pending.clear();
		this.resolveClosed();
	}

	private send(message: Record<string, unknown>): boolean {
		if (this.closed || this.child.stdin.destroyed || this.child.stdin.writableEnded) return false;
		try {
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, () => {});
			return true;
		} catch {
			return false;
		}
	}

	private read(chunk: Buffer): void {
		if (this.closed) return;
		try {
			this.buffer += this.decoder.write(chunk);
			// `Buffer.length` 就是字节数；decoder 留住的半个多字节序列在下一块里补齐，总量仍准确。
			this.bufferedBytes += chunk.length;
			let newline: number;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, newline);
				this.buffer = this.buffer.slice(newline + 1);
				const lineBytes = Buffer.byteLength(line, "utf8");
				this.bufferedBytes -= lineBytes + 1;
				// 整行也要判：只在残留行上判的话，同一条超大消息整块到达会被放过、分片到达却杀连接——
				// 上限变成「看 TCP 怎么切」的随机行为。
				if (lineBytes > MAX_LINE_BUFFER_BYTES) throw new Error(`${this.label} message exceeds limit`);
				this.handle(line);
			}
			// 残留（还没收到换行）同样按字节判：上面已经扣掉完整行的字节，这里只剩半行。
			if (this.bufferedBytes > MAX_LINE_BUFFER_BYTES) throw new Error(`${this.label} event exceeds limit`);
		} catch (error) {
			this.close(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private handle(line: string): void {
		if (!line.trim()) return;
		let message: Record<string, any>;
		try {
			message = JSON.parse(line);
		} catch {
			throw new Error(`Invalid ${this.label} JSON-RPC message`);
		}
		if (message.id !== undefined && message.method === undefined) {
			const entry = this.pending.get(message.id);
			if (!entry) return;
			this.pending.delete(message.id);
			if (entry.timer) clearTimeout(entry.timer);
			if (message.error) {
				const errObj = typeof message.error === "object" && message.error !== null ? message.error : {};
				const code = typeof errObj.code === "number" ? errObj.code : -32000;
				const baseMsg =
					typeof errObj.message === "string" && errObj.message ? errObj.message : `${this.label} request failed`;
				const detail =
					typeof errObj.data === "string" && errObj.data.trim()
						? errObj.data.trim()
						: errObj.data && typeof errObj.data === "object" && typeof (errObj.data as any).details === "string"
							? String((errObj.data as any).details).trim()
							: "";
				const errMsg = detail && !baseMsg.includes(detail) ? `${baseMsg}: ${detail}` : baseMsg;
				entry.reject(new AcpRpcError(errMsg, code, errObj.data));
			} else {
				entry.resolve(message.result);
			}
			return;
		}
		if (typeof message.method !== "string") return;
		const params = message.params && typeof message.params === "object" ? message.params : {};
		if (message.id !== undefined) {
			const handling = Promise.resolve()
				.then(() => this.onRequestHandler({ id: message.id, method: message.method, params }))
				.then(
					(result) => {
						this.respond(message.id, result);
					},
					(error) => {
						const code = error instanceof AcpRpcError ? error.code : -32000;
						const msg = error instanceof Error ? error.message : `Unsupported ${this.label} request`;
						const data = error instanceof AcpRpcError ? error.data : undefined;
						this.respondError(message.id, msg, code, data);
					},
				);
			this.requests.add(handling);
			void handling.then(() => this.requests.delete(handling));
		} else {
			this.onNotificationHandler({ method: message.method, params });
		}
	}
}
