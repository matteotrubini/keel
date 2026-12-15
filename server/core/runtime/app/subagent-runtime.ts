import { randomUUID } from "node:crypto";
import type { SubagentSnapshot, SubagentSteerReceipt } from "../subagents.js";
import { deriveSubagentActivity } from "../subagent-activity.js";
import type { TurnPromptDisposition } from "../contracts/session.js";
import { isSessionRetiredError } from "../domains/turns/feed.js";
import { SubagentRegistry, type SubagentRecord } from "../domains/subagents/registry.js";
import {
	createSubagentToolHost,
	type SubagentSnapshotSource,
	type SubagentSpawnSpec,
	type SubagentTemplateInfo,
} from "../domains/subagents/host.js";
import { createSubagentTool, type SubagentTool } from "../adapters/tools/subagent.js";
import { modelKeyOf } from "../domains/models/project-memory.js";
import { getSubagentLedger } from "../subagent-ledger.js";
import { collectTranscriptFacts, verifyEvidence } from "../subagent-evidence.js";
import { conversationCommunication } from "../conversation-communication.js";
import { communicateFrom, type CommunicationHostBundle } from "./communication-host.js";
import { createSubagentNotices, type SubagentNoticeItem } from "../subagent-notices.js";
import { createSubagentSettlement } from "./subagent-settlement.js";
import { isRunKind, type Conversation } from "../kernel/conversation/index.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { SessionRegistry } from "./session-registry.js";
import { createSubagentModelChoice } from "./subagent-model-choice.js";

export interface SubagentRuntimeOptions {
	runtime: ClientRuntime;
	sessions: SessionRegistry;
	now: () => number;
	fanoutMax?: number;
	depthMax?: number;
	registry?: SubagentRegistry;
	getRuntimes?: () => Iterable<ClientRuntime>;
	findRuntime?: (clientId: string) => ClientRuntime | undefined;
	/** 跨对话协作（`handoff` 走它的 send 通道）：与 `communicate` 工具同一支宿主。 */
	communication?: CommunicationHostBundle;
}

/** 账本状态与协议状态是两套词表：这里是唯一的翻译点（`canceled` 对应「被停掉」）。 */
function toWireState(state: SubagentRecord["state"] | undefined): SubagentSnapshot["state"] {
	if (state === "failed" || state === "stopped") return "canceled";
	return state ?? "running";
}
export interface SubagentRuntime {
	registry: SubagentRegistry;
	/** 给某个对话造 `subagent` 工具（工具里要带会话身份）。 */
	toolFor(conversationId: string | (() => string | undefined)): SubagentTool;
	/** 回合结算/停止时同步注册表与账本，并在 `done` / `failed` 时发那一条完成通知（实现在 `settlement`）。 */
	settle(conversationId: string, outcome: "done" | "failed" | "stopped", error?: string): void;
	/**
	 * 返工：已收口的 run 重新挂回在跑，否则插话 / 续派之后的下一次真收口会被「首个终态胜出」吃掉。
	 * `resume` = 显式再派活（任何终态都重开）；`continuation` = 中断后自动接上的一段（只重开 `stopped` 的）。
	 */
	reopen(conversationId: string, reason?: "resume" | "continuation"): void;
}

/**
 * 子代理的运行装配：账本（谁在跑）由 `domains/subagents` 给，快照（转录/输出）由会话投影给，
 * 派发/停止/steer 复用本客户端的会话持有与轮次执行——这里只做连线，不做策略。
 */
export function createSubagentRuntime(options: SubagentRuntimeOptions): SubagentRuntime {
	const { runtime, sessions } = options;
	const registry =
		options.registry ??
		new SubagentRegistry({
			now: options.now,
			...(options.fanoutMax === undefined ? {} : { fanoutMax: options.fanoutMax }),
			...(options.depthMax === undefined ? {} : { depthMax: options.depthMax }),
		});

	/**
	 * 运行面的成员判定：**派发出来的**就是运行（`subagent` 一次性运行 / `child` 由对话派生的普通对话）。
	 *
	 * 不看 `ephemeral`：`persist: true` 的派生对话同样是一次派出去的工作，得留在运行树里
	 * （`get_result` / `steer` / `wait_all` / 账本都靠它）；它是不是子代理由 `kind` 说了算。
	 */
	const isRun = (conv: Conversation): boolean => isRunKind(conv.meta.kind);

	/** 对话的持有运行时（过户 / 跨客户端时是别人的）：找不到就退回本客户端。 */
	const ownerOf = (convId: string): ClientRuntime => {
		if (runtime.registry.has(convId)) return runtime;
		for (const other of options.getRuntimes?.() ?? []) {
			if (other.registry.has(convId)) return other;
		}
		return runtime;
	};

	/**
	 * 模板清单的单一来源：设置帧那份投影（`SettingsFramePort.subagentTemplates()`）里只留启用项。
	 * 老实现的 `listTemplates` / `isTemplateUsable` 都在同一份过滤后的表上判（`agent-service.ts:4184`）。
	 */
	const templateRows = (): readonly SubagentTemplateInfo[] =>
		(runtime.options.settingsFrame?.()?.subagentTemplates() ?? [])
			.filter((template) => template.enabled)
			.map((template) => ({
				name: template.name,
				description: template.description,
				...(template.descriptionEn ? { descriptionEn: template.descriptionEn } : {}),
				...(template.model ? { model: template.model } : {}),
				...(template.thinkingLevel ? { thinkingLevel: template.thinkingLevel } : {}),
			}));

	const sendWarning = (text: string, textEn: string): void => {
		// 告警是 best-effort：传输层已经关了 / 不存在 / 发不出去，都不能反过来毒死调用方
		// （错误路径里的二次抛错会变成 unhandled rejection）。
		try {
			if (runtime.options.transport.isClosed()) return;
			runtime.options.transport.send({ type: "notice", level: "warning", text, textEn });
		} catch {
			// best-effort notice: a failed send must never break the caller
		}
	};

	const ledgerFor = (owner: ClientRuntime) => {
		const dataDir = owner.options?.stateStore?.()?.dataDir ?? runtime.options?.stateStore?.()?.dataDir;
		return dataDir ? getSubagentLedger(dataDir) : undefined;
	};

	/**
	 * 返工的唯一实现：注册表回到 running + 账本重开（清掉上一个终态的 `notifiedAt`，让下一段能再通告）。
	 * 两个入口、两种意图：
	 * - `resume`：显式再派活（`steer` 对一个空闲子代理）——**任何终态**都能重开；
	 * - `continuation`：中断后自动接上的一段（用户插话 / 停止后又开跑）——只重开 **被中断（stopped）** 的 run，
	 *   已 `done` 的不动：那是另一种活（或用户与持久子对话自己聊），不该再给父对话发一条完成回执。
	 */
	const reopenRun = (conversationId: string, reason: "resume" | "continuation"): void => {
		const record = registry.get(conversationId);
		if (!record || record.state === "running") return;
		if (reason === "continuation" && record.state !== "stopped") return;
		registry.reopen(conversationId);
		const ledger = ledgerFor(ownerOf(conversationId));
		const existing = ledger?.read(conversationId);
		if (!ledger || !existing) return;
		ledger.upsert(
			{ ...existing, runId: conversationId, state: "running", updatedAt: options.now() },
			{ restart: true },
		);
		ledger.event(conversationId, "steer_restart");
	};

	/** 通知归属：父对话 → 它的 runtime 与已在它名下收口的 run（过户 / 跨客户端时是别人的）。 */
	const noticeOwners = new Map<string, { owner: ClientRuntime; runIds: Set<string> }>();
	const ownerForParent = (parentId: string): ClientRuntime => noticeOwners.get(parentId)?.owner ?? runtime;
	const ownerForRun = (runId: string): ClientRuntime | undefined => {
		for (const entry of noticeOwners.values()) if (entry.runIds.has(runId)) return entry.owner;
		return undefined;
	};

	// 批量投递 / 限速顺延 / 提交点都在 `subagent-notices.ts`（单源），这里只接账本与投递口。
	const notices = createSubagentNotices({
		now: () => options.now(),
		deliver: (parentId, text) => ownerForParent(parentId).noteConversation(parentId, text),
		markNotified: (runId) => ledgerFor(ownerForRun(runId) ?? runtime)?.markNotified(runId),
		markNotifyFailed: (runId, reason) => ledgerFor(ownerForRun(runId) ?? runtime)?.markNotifyFailed(runId, reason),
		// 幂等的持久半边：重启后同一 run 已通知 / 已按终态失败留痕的，不再通告。
		isNoticeSettled: (runId) => {
			const record = ledgerFor(ownerForRun(runId) ?? runtime)?.read(runId);
			return record?.notifiedAt !== undefined || record?.notifyError !== undefined;
		},
		warn: (text, textEn) => {
			// 与 `sendWarning` 同理：这条路径只会在「投递失败」时跑，它自己再抛就是同一次故障的第二次爆炸。
			try {
				if (runtime.options.transport.isClosed()) return;
				runtime.options.transport.send({ type: "notice", level: "warning", text, textEn });
			} catch {
				// best-effort notice: a failed send must never break the caller
			}
		},
	});

	/** 通知归属：父对话 → 它的 runtime 与已在它名下收口的 run（过户 / 跨客户端时是别人的）。 */
	const announceParentNotice = (owner: ClientRuntime, parentId: string, item: SubagentNoticeItem): void => {
		const entry = noticeOwners.get(parentId) ?? { owner, runIds: new Set<string>() };
		entry.owner = owner;
		entry.runIds.add(item.id);
		noticeOwners.set(parentId, entry);
		notices.announce({ parentId, isDisposed: () => owner.isDisposed?.() ?? false, item });
	};

	// 终态收口（注册表 → 账本 → 一条通知）在 `subagent-settlement.ts`（单源），这里只接账本与通知口。
	const settlement = createSubagentSettlement({
		registry,
		ledgerFor: (owner) => ledgerFor(owner),
		announce: announceParentNotice,
		now: () => options.now(),
	});
	// 模型 / 思考强度的选择在 `subagent-model-choice.ts`（#1060 的失败语义也在那边）：这里只递现成的东西进去。
	const { applyModel, applyThinkingLevel } = createSubagentModelChoice({
		runtime,
		sessions,
		templateRows,
		sendWarning,
	});
	const snapshotOf = (conv: Conversation, owner: ClientRuntime = runtime): SubagentSnapshot => {
		const record = registry.get(conv.id);
		const opened = owner.options.sessions?.get(conv.id);
		const modelKey = modelKeyOf(opened?.session.model);
		const model = modelKey ? `${modelKey.provider}/${modelKey.id}` : undefined;
		const thinkingLevel = opened?.session.thinkingLevel;
		const messages = opened?.session.messages ?? [];
		return {
			convId: conv.id,
			type: record?.type ?? "general",
			title: record?.title ?? conv.meta.title,
			prompt: record?.prompt ?? conv.meta.title,
			state: toWireState(record?.state),
			streaming: conv.phase === "running",
			messageCount: messages.length,
			output: opened?.session.getLastAssistantText?.() ?? "",
			parentId: record?.parentId || conv.meta.parentId || undefined,
			// 「已落盘」= 这条对话有转录（`ephemeral` 是存储事实的唯一所有者）。
			// 别再按 `sessionFile` 反推：那是运行观测，会话一开就有值，会把账本与 `dismiss` 守卫一起骗过去。
			persisted: !conv.ephemeral,
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			// No activity floor on the pi path: this registry has no `updatedAt`
			// (only startedAt/settledAt), so the surface derives from message
			// timestamps only — unlike universal, whose `conv.updatedAt` is
			// touched per sink event. Semantics: see `deriveSubagentActivity`.
			...deriveSubagentActivity(messages),
			...(record?.error ? { error: record.error } : {}),
		};
	};

	const snapshots: SubagentSnapshotSource = {
		get: (id) => {
			const conv = runtime.registry.get(id);
			if (conv) return isRun(conv) ? snapshotOf(conv, runtime) : undefined;
			if (options.getRuntimes) {
				for (const other of options.getRuntimes()) {
					if (other === runtime) continue;
					const otherConv = other.registry.get(id);
					if (otherConv && isRun(otherConv)) return snapshotOf(otherConv, other);
				}
			}
			return undefined;
		},
		list: () => {
			const own = runtime.registry
				.list()
				.filter(isRun)
				.map((c) => snapshotOf(c, runtime));
			if (!options.getRuntimes) return own;
			const seen = new Set(own.map((s) => s.convId));
			for (const other of options.getRuntimes()) {
				if (other === runtime) continue;
				for (const child of other.registry.list().filter(isRun)) {
					if (!seen.has(child.id)) {
						seen.add(child.id);
						own.push(snapshotOf(child, other));
					}
				}
			}
			return own;
		},
	};

	const findSubagentTarget = (id: string): { owner: ClientRuntime; conv?: Conversation } => {
		const own = runtime.registry.get(id);
		if (own) return { owner: runtime, conv: own };
		if (options.getRuntimes) {
			for (const other of options.getRuntimes()) {
				const otherConv = other.registry.get(id);
				if (otherConv) return { owner: other, conv: otherConv };
			}
		}
		return { owner: runtime };
	};

	const runSubagentTurn = (
		owner: ClientRuntime,
		childId: string,
		conv: Conversation,
		session: { getLastAssistantText?(): string | undefined },
		prompt: string,
	): void => {
		// 正常收口不走这里：终态只有一个出口（`TurnEvents.onTurnSettled` → `settle`），
		// 所以「喂轮 promise resolve 了」不再被当成「子代理跑完了」——它只说明这次调用返回了
		// （SDK 可能只是把输入排进另一轮，甚至延到下一轮）。这里只兼底「根本没开成一轮」的失败。
		void owner.turns.start(conv, session as never, prompt).catch((error: unknown) => {
			settlement.settle(owner, childId, {
				state: "failed",
				error: error instanceof Error ? error.message : String(error),
				output: session.getLastAssistantText?.() ?? "",
				cwd: conv.meta.cwd,
			});
		});
	};

	const spawnChild = async (spec: SubagentSpawnSpec): Promise<string> => {
		const parentId = spec.parentId ?? runtime.activeConversationId();
		if (!parentId) throw new Error("子代理派发缺少父对话");
		registry.assertCanSpawn(parentId);

		let ownerRuntime = runtime;
		if (options.getRuntimes && !runtime.registry.has(parentId)) {
			for (const other of options.getRuntimes()) {
				if (other.registry.has(parentId)) {
					ownerRuntime = other;
					break;
				}
			}
		}

		const runId = `sa-${randomUUID().slice(0, 8)}`;
		const child = ownerRuntime.openChildConversation({
			id: runId,
			parentId,
			title: spec.prompt.split("\n")[0]?.slice(0, 40) ?? spec.prompt.slice(0, 40),
			cwd: spec.cwd,
			// 派发意图**只在这里**落成对话身份：不传 = 一次性运行（内存、不进历史）。
			...(spec.persist === true ? { persist: true } : {}),
		});
		registry.register({
			id: child.id,
			parentId,
			title: child.meta.title,
			type: spec.type,
			prompt: spec.prompt,
			...(spec.notifyOnDone === undefined ? {} : { notifyOnDone: spec.notifyOnDone }),
		});
		ledgerFor(ownerRuntime)?.upsert(
			{
				runId: child.id,
				parentRunId: parentId,
				cwd: child.meta.cwd,
				type: spec.type,
				title: child.meta.title,
				...(spec.templateName ? { template: spec.templateName } : {}),
				...(spec.model ? { model: spec.model } : {}),
				...(spec.thinking ? { thinking: spec.thinking } : {}),
				prompt: spec.prompt,
				state: "running",
				createdAt: options.now(),
				updatedAt: options.now(),
				bootId: "",
				// 「会不会落盘」只有一个派生源：对话自己的存储事实（不再看调用方传了什么）。
				persisted: !child.ephemeral,
			},
			{ restart: true },
		);
		try {
			const sessionRegistry = ownerRuntime.options.sessions ?? sessions;
			const opened = await sessionRegistry.ensure(child);
			// 子代理会话的模型与档位必须在第一轮之前落到 SDK 会话上：先设模型再设档位，否则跑的是 SDK 默认配置。
			await applyModel(opened.session, ownerRuntime, parentId, spec);
			applyThinkingLevel(opened.session, parentId, spec);
			runSubagentTurn(ownerRuntime, child.id, child, opened.session, spec.prompt);
		} catch (error) {
			// 父对话的这个工具调用会同步抛出：结果已经知道，不再另发一条异步通知。
			settlement.settle(
				ownerRuntime,
				child.id,
				{ state: "failed", error: String(error), cwd: child.meta.cwd },
				{ notify: false },
			);
			throw error;
		}
		return child.id;
	};

	const host = createSubagentToolHost({
		registry,
		snapshots,
		now: options.now,
		spawn: spawnChild,
		stop: async (id) => {
			let owner = runtime;
			if (options.getRuntimes && !runtime.registry.has(id)) {
				for (const other of options.getRuntimes()) {
					if (other.registry.has(id)) {
						owner = other;
						break;
					}
				}
			}
			owner.options.sessions?.close(id);
			settlement.settle(owner, id, { state: "stopped" });
		},
		steer: async (id, message): Promise<SubagentSteerReceipt> => {
			const { owner, conv } = findSubagentTarget(id);
			const opened = owner.options.sessions?.get(id);
			if (!conv || !conv.acceptsTurns || !opened) return { state: "missed" };
			if (typeof owner.turns.deliver === "function") {
				const receipt = await owner.turns.deliver(conv, opened.session, message, {
					// 空闲态再派活 = 返工：开跑前把 run 重新挂回在跑，这一轮的收口才是该发的那条回执。
					onBeforeStart: () => reopenRun(id, "resume"),
					// 子代理正在压缩时同样留队（否则这句 steer 会被 compact() 的 abort 吞掉）。
					park: owner.parkTurn,
				});
				return { state: receipt.state === "started" ? "restarted" : receipt.state };
			}
			if (conv.phase === "idle") {
				reopenRun(id, "resume");
				runSubagentTurn(owner, id, conv, opened.session, message);
				return { state: "restarted" };
			}
			if (conv.phase !== "running") return { state: "missed" };
			let disposition: TurnPromptDisposition | undefined;
			try {
				await owner.turns.steer(conv, opened.session, message, {
					onDisposition: (next) => {
						disposition = next;
					},
				});
			} catch (error) {
				if (isSessionRetiredError(error)) return { state: "missed" };
				throw error;
			}
			return { state: conv.compaction || disposition === "queued" ? "queued" : "delivered" };
		},
		templates: () => [...templateRows()],
		selfId: () => runtime.activeConversationId(),
		/**
		 * 完成登记：证据先与本会话转录对账（`collectTranscriptFacts` + `verifyEvidence`），
		 * 硬矛盾就驳回并让子代理先修正——不接受自述（见 docs/architecture-runtime.md 的证据一节）。
		 */
		complete: async (convId, summary, evidence) => {
			const owner = ownerOf(convId);
			const opened = owner.options.sessions?.get(convId);
			const facts = collectTranscriptFacts(opened?.session.messages ?? []);
			const verdict = evidence ? verifyEvidence(evidence, facts, { now: options.now() }) : undefined;
			if (verdict && verdict.issues.length > 0) {
				return { ok: false, issues: verdict.issues, evidence: verdict };
			}
			const conv = owner.registry.get(convId);
			// 摘要只进 `outputTail` 与通知正文；`prompt` 保持派发时的任务不变（续跑读它）。
			settlement.settle(owner, convId, {
				state: "done",
				output: summary,
				evidence: verdict,
				parentId: conv?.meta.parentId,
				type: conv?.meta.kind,
				title: conv?.meta.title,
				cwd: conv?.meta.cwd,
			});
			return { ok: true, ...(verdict ? { evidence: verdict } : {}) };
		},
		ledger: {
			list: async (opts) =>
				ledgerFor(runtime)
					?.list({ live: false })
					.slice(0, opts?.limit ?? 50) ?? [],
			read: async (runId) => ledgerFor(runtime)?.read(runId),
			events: async (runId, limit) => (await ledgerFor(runtime)?.events(runId, limit ?? 8)) ?? [],
		},
		/**
		 * 请示通道：**复用跨对话协作的 request/reply 通道**（同一支单例：队列、限额、
		 * 请求环检测、升级给用户都在那里），不另造一套 pending 表。
		 */
		consult: {
			consultParent: async (selfId, questions, signal) => {
				const bundle = options.communication;
				if (!bundle) throw new Error("Parent consultation is unavailable: collaboration channel is not wired.");
				const self = runtime.registry.get(selfId);
				const parentId = self?.meta.parentId;
				if (!self || !parentId) throw new Error("Parent consultation requires a parent conversation.");
				return communicateFrom(
					bundle,
					self,
					"request",
					{ to: parentId, message: questions.map((q) => q.question).join("\n"), questions },
					signal,
				);
			},
			answerConsult: (selfId, _runId, requestId, answers, message) => {
				const bundle = options.communication;
				if (!bundle) throw new Error("Answering a consult is unavailable: collaboration channel is not wired.");
				const self = runtime.registry.get(selfId);
				if (!self) throw new Error("Consult target is no longer available.");
				return communicateFrom(bundle, self, "reply", {
					requestId,
					...(answers ? { answers } : {}),
					...(message ? { message } : {}),
				});
			},
			escalateConsult: (selfId, _runId, requestId) => {
				const bundle = options.communication;
				if (!bundle) throw new Error("Escalating a consult is unavailable: collaboration channel is not wired.");
				const self = runtime.registry.get(selfId);
				if (!self) throw new Error("Consult target is no longer available.");
				return communicateFrom(bundle, self, "escalate", { requestId });
			},
			pending: (parentId) => {
				const bundle = options.communication;
				const parent = runtime.registry.get(parentId);
				if (!bundle || !parent) return [];
				return conversationCommunication
					.incomingRequests(bundle.endpointOf(parent))
					.map((r) => ({ runId: r.runId, requestId: r.requestId, questions: r.questions }));
			},
		},
		/**
		 * 续跑：进程内子代理不落盘，所以「续跑」是**带上下文重派**（账本里的 prompt + 本次交代），
		 * 不是假装接上原转录。
		 */
		resume: async (selfId, runId, message) => {
			const ledger = ledgerFor(runtime);
			const rec = ledger?.read(runId);
			if (!rec) return { ok: false, error: "not_found" };
			if (rec.resumedBy) return { ok: false, error: "already_resumed", runId: rec.resumedBy };
			if (registry.get(runId)?.state === "running") return { ok: false, error: "running" };
			if (!runtime.registry.get(selfId)) return { ok: false, error: "parent_missing" };
			const progress = rec.outputTail?.trim();
			const prompt = [rec.prompt, progress ? `[已知进度 / Known progress]\n${progress}` : "", message?.trim()]
				.filter((part) => part && part.trim())
				.join("\n\n");
			if (!prompt) return { ok: false, error: "Nothing to resume: the run has no prompt." };
			const convId = await spawnChild({
				prompt,
				type: rec.type || "general",
				cwd: rec.cwd || runtime.registry.activeConv()?.meta.cwd || "",
				parentId: selfId,
				...(rec.template ? { templateName: rec.template } : {}),
				...(rec.model ? { model: rec.model } : {}),
				...(rec.thinking ? { thinking: rec.thinking } : {}),
			});
			ledger?.markResumed(runId, convId);
			return {
				ok: true,
				runId,
				convId,
				mode: "relaunch",
				previousState: rec.state,
				...(rec.sessionFile ? { sessionFile: rec.sessionFile } : {}),
			};
		},
		/**
		 * 移出一行已结束的子代理：结算账本 → 关会话 → 退役并**从注册表摘掉**（侧栏行随之消失）。
		 * 能不能移（在跑 / 持久化 / 正在看）由工具侧先判，这里只做动作。
		 */
		dismiss: async (convId, opts) => {
			const owner = ownerOf(convId);
			const conv = owner.registry.get(convId);
			const record = registry.get(convId);
			if (!conv && !record) return { ok: false, reason: "not-found" };
			if (record?.state === "running" && !opts?.force) return { ok: false, reason: "running" };
			const finishedAt = options.now();
			ledgerFor(owner)?.upsert({
				runId: convId,
				parentRunId: conv?.meta.parentId ?? record?.parentId ?? "",
				cwd: conv?.meta.cwd ?? "",
				type: conv?.meta.kind ?? "subagent",
				title: conv?.meta.title ?? convId,
				prompt: "",
				state: "dismissed",
				createdAt: finishedAt,
				finishedAt,
				updatedAt: finishedAt,
				bootId: "",
				// 「会不会落盘」只有一个派生源（与 `snapshotOf` 同一口径）。
				persisted: conv ? !conv.ephemeral : false,
				...(conv?.meta.sessionFile ? { sessionFile: conv.meta.sessionFile } : {}),
			});
			owner.options.sessions?.close(convId);
			if (record?.state === "running") registry.settle(convId, { state: "stopped" });
			conv?.retire();
			conv?.finishRetire();
			owner.registry.remove(convId);
			return { ok: true };
		},
		handoff: async (fromRunId, toRunId, payload) => {
			const bundle = options.communication;
			if (!bundle) throw new Error("Handoff is unavailable: collaboration channel is not wired.");
			const from = runtime.registry.get(fromRunId);
			if (!from) throw new Error(`Handoff source ${fromRunId} is no longer available.`);
			await communicateFrom(bundle, from, "send", { to: toRunId, message: payload });
		},
	});

	return {
		registry,
		toolFor: (conversationId) => createSubagentTool(host, conversationId),
		/** 返工：把已收口的 run 重新挂回在跑（唯一实现在 `reopenRun`，调用方只选意图）。 */
		reopen: (conversationId, reason) => reopenRun(conversationId, reason ?? "resume"),
		settle: (conversationId, outcome, error) => {
			if (!registry.get(conversationId)) return;
			const owner = ownerOf(conversationId);
			const conv = owner.registry.get(conversationId);
			const opened = owner.options?.sessions?.get(conversationId);
			// 终态收口（注册表 → 账本 → 一条通知）只在 `subagent-settlement.ts`：这里只递事实。
			settlement.settle(owner, conversationId, {
				state: outcome,
				...(error === undefined ? {} : { error }),
				output: opened?.session.getLastAssistantText?.() ?? "",
				...(conv ? { cwd: conv.meta.cwd } : {}),
			});
		},
	};
}
