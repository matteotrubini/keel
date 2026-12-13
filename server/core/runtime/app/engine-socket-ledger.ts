/**
 * 一条连接的**帧出口账**（从 `app/core-engine.ts` 搬出的成簇逻辑）。
 *
 * 门面里原本有两件「只碰连接账」的方法：`bindSender`（记一个活着的出口）与 `detach`
 * （一条 socket 走了，最后一条才收运行时）。它们只认这几个字段与两个收尾动作，搬到这里
 * 让门面回到 `core-boundaries` 的 600 行以内；语义与老实现逐行一致。
 */

import type { FrameSender } from "./core-engine.js";
import type { ClientRuntime } from "./client-runtime.js";
import { handleClientDetach } from "./engine-elsewhere.js";

/** 连接账 = 三个出口表 + 离线计时表 + 断开时要做的两件收尾（都由门面提供）。 */
export interface SocketLedger {
	/** 每个客户端此刻还活着的 socket（老实现 `sinks` 账）：最后一个走了才拆运行时。 */
	sockets: Map<string, Set<FrameSender>>;
	/** 每个客户端的帧出口（进程级广播用）：**只放最新的那一个**，重连就换掉。 */
	senders: Map<string, FrameSender>;
	runtimes: Map<string, ClientRuntime>;
	/** 连接期初始态的重推口（老 `attachSink()` 那一次整包推）。 */
	connectFrames: Map<string, () => void>;
	offlineSince: Map<string, number>;
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>;
	cleanupRuntime(clientId: string, runtime: ClientRuntime): void;
	notifyExternalRunning(clientId?: string): void;
}

/** 记一个活着的帧出口：最新的记进 `senders`（进程级广播用），全部留账（拆连接要看还有没有活 socket）。 */
export function bindSink(ledger: SocketLedger, clientId: string, send: FrameSender): void {
	const sockets = ledger.sockets.get(clientId);
	if (sockets) sockets.add(send);
	else ledger.sockets.set(clientId, new Set([send]));
	ledger.senders.set(clientId, send);
}

/** 一条 socket 走了：还有别的活着就只让出出口；最后一条才做离线/拆除那一套（老 `detachSink()`）。 */
export function detachSink(ledger: SocketLedger, clientId: string, send: FrameSender): void {
	const sockets = ledger.sockets.get(clientId);
	if (sockets?.delete(send) && sockets.size > 0) {
		// 还有别的 socket 活着：只把出口让给剩下的那个，运行时不动（老 `detachSink()` 也只收自己那份 sink）。
		if (ledger.senders.get(clientId) === send) ledger.senders.set(clientId, [...sockets].at(-1)!);
		return;
	}
	ledger.sockets.delete(clientId);
	ledger.senders.delete(clientId);
	const runtime = ledger.runtimes.get(clientId);
	if (!runtime) {
		ledger.connectFrames.delete(clientId);
		return;
	}
	const shouldDispose = handleClientDetach(clientId, runtime, ledger.offlineSince, ledger.offlineTimers, () => {
		ledger.notifyExternalRunning(clientId);
	});
	if (shouldDispose) {
		ledger.cleanupRuntime(clientId, runtime);
	}
	ledger.notifyExternalRunning(clientId);
}
