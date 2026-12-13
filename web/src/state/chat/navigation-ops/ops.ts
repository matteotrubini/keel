/**
 * 导航 op 的运行时（唯一拥有「在飞的操作」）。
 *
 * 四条不变量由结构保证，不靠调用方记得写：
 *
 * 1. **唯一终态**：任何收尾（落地 / 服务端 done·error / notice 失败 / 断连 / 超时 / 被新 op 顶掉）
 *    都只走 `settle()`；它幂等，且清理动作只有一份（dispose op 的子 scope → 定时器、帧监听一起回滚）。
 * 2. **必然终态**：`deadlineMs` 是 scope 里的定时器（effect），到点一定 settle 成 `timeout`。
 *    以前这是「20 秒静默清除」，现在同一个出口，只是 reason 不同——把它变成可重试的可见终态是下一步的事。
 * 3. **只认帧不认状态**：判据全在 `catalog.ts`，输入是服务端帧；不读 React 状态，不受渲染时序影响。
 * 4. **父死子亡**：op 挂在服务的 scope 上；连接断开 / 页面卸载 → 父 scope dispose → 在飞 op 一律 `aborted`。
 *
 * 表现层仍然是老的 `transition_*` action（`ChatState.transition` 继续由 reducer 持有，组件一行不改）；
 * 这一版先收**决策权**，不换表现层——行为与观感逐字一致，可独立回滚。
 */
import type { Dispatch } from "react";
import { Scope, type DisposeReason } from "../../../../../server/core/runtime/scope.js";
import type { ServerMessage } from "../../../types";
import type { Action } from "../types";
import { NAV_CATALOG, terminalPhaseOf, type NavKind, type NavSpec } from "./catalog";

export type NavOutcome = "done" | "failed" | "timeout" | "aborted" | "superseded";

export interface NavOutcomeRecord {
	kind: NavKind;
	outcome: NavOutcome;
	at: number;
}

export interface NavigationOpsDeps {
	dispatch: Dispatch<Action>;
	now?: () => number;
}

/** 服务端的 done 帧留 180ms 给「已完成」可见；与历史实现的收尾节奏一致。 */
const DONE_GRACE_MS = 180;

type Flight = { spec: NavSpec; scope: Scope };

export class NavigationOps {
	/** 服务级 scope：连接生命周期挂在它上面（断连 → 在飞 op 全部 aborted）。 */
	readonly scope: Scope;
	private readonly dispatch: Dispatch<Action>;
	private readonly now: () => number;
	private readonly graceTimers: Scope;
	private op: Flight | null = null;
	/** 每起一个新 op +1：迟到的 180ms 收尾定时器不许清掉新 op 的进度条。 */
	private generation = 0;
	private last: NavOutcomeRecord | null = null;

	constructor(deps: NavigationOpsDeps) {
		this.dispatch = deps.dispatch;
		this.now = deps.now ?? Date.now;
		this.scope = new Scope(undefined, "navigation-ops");
		this.graceTimers = this.scope.derive("grace");
	}

	/** 在飞的那一个 op（诊断 / 测试用）；同时最多一个，与 UI 只显示一条进度条一致。 */
	get active(): NavSpec | null {
		return this.op?.spec ?? null;
	}

	/** 上一次收尾的结论（诊断用；不进协议）。 */
	get lastOutcome(): NavOutcomeRecord | null {
		return this.last;
	}

	start(input: { kind: NavKind; target?: string; baseline: NavSpec["baseline"]; retry?: () => void }): void {
		if (this.scope.disposed) return;
		// 新 op 顶掉旧 op：旧的按 `superseded` 收尾（观感与历史一致：旧进度条当场消失）。
		if (this.op) this.settle(this.op, "superseded");
		const spec: NavSpec = {
			kind: input.kind,
			target: input.target ?? "",
			baseline: { ...input.baseline },
			...(input.retry ? { retry: input.retry } : {}),
		};
		const entry = NAV_CATALOG[spec.kind];
		const scope = this.scope.derive(`op:${spec.kind}`);
		const generation = ++this.generation;
		const flight: Flight = { spec, scope };
		this.op = flight;
		this.dispatch({
			type: "transition_start",
			kind: spec.kind,
			target: spec.target,
			progress: entry.start.progress,
			textKey: entry.start.textKey,
			...(spec.kind === "cwd" && spec.target ? { textVars: { path: spec.target } } : {}),
		});
		// 判据链（顺序 = 优先级，只有这一处）：落地 > 服务端终态 > 失败 notice。
		this.installJudges(scope, spec);
		// 有在飞 op 才跑动画：160ms 一拍，随 op scope 一起清（这段以前在 useChat 的 effect 里）。
		scope.setInterval(() => {
			if (this.generation === generation) this.dispatch({ type: "transition_tick" });
		}, 160);
		// 兜底：定时器是 effect，op 结束时自动清；到点收尾成 timeout（不是静默清除）。
		scope.setTimeout(() => this.settle(flight, "timeout"), entry.deadlineMs);
	}

	/** 每一帧都过一遍（`connection.ts` 的唯一拦截点）。 */
	noteFrame(msg: ServerMessage): void {
		const current = this.op;
		if (!current) return;
		const decided = current.scope.bail<NavOutcome>("frame", msg);
		if (decided) {
			this.settle(current, decided, msg);
			return;
		}
		// 进度帧（fs / transcript / runtime…）：只有属于本 op 的才转给表现层。
		if (msg.type === "transition_progress" && NAV_CATALOG[current.spec.kind].mine(current.spec, msg))
			this.dispatch({ type: "transition_progress", msg });
	}

	/** 连接状态变化：断开即收尾（以前要等 20 秒兜底，或者干脆留着僵尸进度条）。 */
	noteConnection(open: boolean): void {
		if (open) return;
		if (this.op) this.settle(this.op, "aborted");
	}

	/** 页面卸载 / 换引擎：整个服务收掉（幂等）。 */
	dispose(reason: DisposeReason = "unmounted"): void {
		if (this.op) this.settle(this.op, "aborted");
		this.scope.dispose(reason);
	}

	private settle(op: Flight, outcome: NavOutcome, frame?: ServerMessage): void {
		if (this.op !== op) {
			// 已经收过尾 / 被顶掉：幂等（迟到的帧不许动新 op）。
			op.scope.dispose(outcome);
			return;
		}
		this.op = null;
		this.last = { kind: op.spec.kind, outcome, at: this.now() };
		const doneFrame = frame && frame.type === "transition_progress" && terminalPhaseOf(frame) === "done" ? frame : null;
		if (doneFrame) {
			// 服务端的 done 帧先落到表现层（看得到 100%），再按历史节奏延迟消失。
			this.dispatch({ type: "transition_progress", msg: doneFrame });
			const generation = this.generation;
			this.graceTimers.setTimeout(() => {
				if (this.generation === generation) this.dispatch({ type: "transition_clear" });
			}, DONE_GRACE_MS);
		} else {
			this.dispatch({ type: "transition_clear" });
		}
		op.scope.dispose(outcome);
	}

	private installJudges(scope: Scope, spec: NavSpec): void {
		const entry = NAV_CATALOG[spec.kind];
		scope.on("frame", (frame) => {
			const msg = frame as ServerMessage;
			if (entry.landed(spec, msg)) return "done" satisfies NavOutcome;
			const terminal = entry.mine(spec, msg) ? terminalPhaseOf(msg) : null;
			if (terminal === "done") return "done" satisfies NavOutcome;
			if (terminal === "error") return "failed" satisfies NavOutcome;
			// 建会话失败的回执（`ok: false`）是一种终态帧：别等 20 秒。
			if (msg.type === "new_chat_result" && msg.ok === false) return "failed" satisfies NavOutcome;
			// 失败已有 notice 文案时，进度条立刻退场（历史行为）。
			if (msg.type === "notice" && (msg.level === "error" || msg.level === "warning"))
				return "failed" satisfies NavOutcome;
			return null;
		});
	}
}
