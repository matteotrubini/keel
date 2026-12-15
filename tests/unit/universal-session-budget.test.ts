import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isShim } from "../helpers/guard-roots.js";

/**
 * `UniversalSession` 瘦身的**行数棘轮**（细则见 `docs/architecture-universal-cordis.md` §六 Phase 0）。
 *
 * 为什么要有这个守卫：这类「拆大文件」的重构没有功能判据——测试全绿既可能是拆干净了，也可能是
 * 一行没动。唯一可执行的目标度量是**文件行数**，于是把它钉成单向棘轮：
 *
 * - 只准往下调 `BUDGET`，不准上调；
 * - 记账口径是**物理行数**，所以「搬进同文件的私有函数」不算瘦身（这正是本守卫要堵的假动作）。
 *
 * 搬迁目标（按文档顺序）：ACP 子代理运行态 → `acp-subagent-runtime.ts`、装配 → `composition.ts`、
 * 单轮编排 → `turn-plan.ts`。每完成一步就把 `BUDGET` 改成新的真实行数。
 */

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..", "..");
const SESSION = join(ROOT, "server", "universal", "universal-session.ts");

/**
 * 基线（Phase 0 建棘轮时实测 5813；拆出 turn-plan / acp-subagent-runtime 后实测 5509）。
 * 只能改小；确属必要上调时必须在 PR 里说明理由。
 * 2026-12-09：未决审批投影进 UiState.pendingApprovals（+13），5509 → 5522。
 * 2026-12-09：回合收尾子代理普查在 finalizeTurn 里挂一行（+3），5522 → 5525；
 * 统计本体在 acp-subagent-runtime.ts。
 * 2026-12-09：ACP 压缩生命周期映射到现有横幅/摘要卡（+127），5525 → 5652。
 * 压缩卡与横幅本来就是本会话的回合 UI 投影，和流式消息/工具卡同一层；没有新存储。
 * 2026-12-10：`schedule` 端口多给一个 `engine`（+1），5652 → 5653。
 * 工具桥接建的定时任务必须记住创建它的引擎，否则无头执行会悄悄换成 pi 跑。
 * 2026-12-10：历史行出口与「已发记账」同源（+3），5653 → 5656。
 * 映射与记账本体已拆到 `server/universal/history-rows.ts`（不在本文件里涨行）；
 * 本文件只多一行字段与几行调用点。不修的话，超出当前页的对话在左栏两行都不出。
 * 2026-12-10：面板装配搬到 `server/background-panel.ts`（-6），5656 → 5647。
 * job 行 + 插件行只在一个地方装；本文件只剩「给哪个 sink」。
 * 2026-12-10：审批帧带 `argsEditable`（+2），5639 → 5641。
 * ACP 没有 `updatedInput` 通道，「编辑后执行」只能按原参数跑：帧与快照投影各带一个布尔，
 * 对话框据此收掉编辑器。字段本身属于审批投影，拆到别的域文件得反向往回导出驱动能力，更差。
 *
 * 2026-12-11：计划模式落到通用引擎（+16，5664 → 5680）：每对话一份 planMode 状态、快照投影、
 * 驱动创建时补状态、开关下发；状态与投影无法搬去域文件（快照与驱动都在本类的私有面上）。
 * 2026-12-11：委派（审查者）模式落到通用引擎（+15，5680 → 5695）：与计划模式同形（每对话 delegateMode、
 * 快照投影、驱动创建时补状态、开关下发）。此前 `set_delegate_mode` 在通用路径上是**死消息**——
 * `cs.setDelegateMode?.()` 不存在，开关拨了什么都不发生；状态必须与投影同在私有面上，故不拆。
 *
 * 2026-12-11：派活路由接线（+57，5680 → 5737）：路由本体在 `server/universal/delegate-dispatch.ts`
 * （5 条分支直测）。本文件只多一个 `maybeDispatchToDelegate` 宿主适配器——它要同时够到对话表、
 * 持久化、投递门与快照，全部是本类私有面，搬到域文件得反向导出这四样，更差。
 *
 * 2026-12-10：claude 引擎缺 CLI/适配器的启动提示（+9）与引擎身份改由驱动声明（+5）→ 5664
 * （同一棵树上还并行落了「进程内工具源」的一条分支，+14；两者都属于会话装配，拆出去得反向往回导出驱动能力）。
 * 判据从 `instanceof ClaudeCodeDriver` 改成引擎身份（claude 现在跑 ACP 驱动，那个 instanceof 永不命中，
 * 整条提示是死分支），并补一条「首次发消息会静默 npm i -g 适配器」的说明。提示属于会话装配，
 * 拆出去得把 emitNotice 与 disposed 判据一起搬，收益不抵成本。
 *
 * 2026-12-12：ACP 连接改为跨回合保活（+98），5664 → 5762。
 * 原生子代理可能在父回合结束后继续跑，所以「子会话/审批回调按连接可达、而不是按本轮 current」
 * 与「回合收尾时仍有活子代理则不 settle」必须挂在 sink 装配与 finalizeTurn 这一层：两处都在
 * 本文件的会话装配/回合收尾里，拆到 `acp-subagent-runtime.ts` 得把 sink、pendingApproval 与
 * finalizeTurn 的时序一起反向导出，反而更难维护。子代理状态本体仍在 `acp-subagent-runtime.ts`。
 *
 * 2026-12-12：活性判据收成 `driver.liveSubagentSessionIds()` 一条（-4），5762 → 5758。
 * 原来这里有第二份「谁还在跑」的算法（遍历会话表看 subagentStreaming 拼 `sa-` 卡 id），
 * 与驱动侧的槽判据各算一次；现在同一份列表同时决定「保活哪些行」与「哪些合成卡不算孤儿」。
 *
 * 2026-12-12：「回合结束但子代理还活着」的推迟结算簿记搬到 `acp-subagent-runtime.ts`（-18），
 * 5758 → 5740。它与卡片、子行是同一件事的三段，跟着卡片走才只有一处规则；宿主侧只剩三个调用点。
 *
 * 2026-12-13：`packages/*` 收进 `server/core/*` 的迁移把模式/委托/简报的胶水与 import 改道落到会话
 * 装配这一层（+166），5740 → 5906。判据同 2026-12-10：这些东西要同时够到对话表、投递门与快照，
 * 拆出去只能反向导出，所以按棘轮上调基线、不拆。
 *
 * 2026-12-15：回合错误气泡（+27）+ 同一棵树上并行的「回合事实去重」（+56），5906 → 5989。
 * 气泡的形状与分类投影在 `turn-plan.ts`（`makeTurnErrorMessage`）；本文件只多一个 `attachTurnError`
 * 调用点、`modelRetries` 记账与三处清零——都挂在 sink 装配 / finalizeTurn 的时序上。
 *
 * 2026-12-15：新增的删消息能力（+50）与回滚的编排搬到 `transcript-edits.ts`，四个「改写转录」的
 * 尾巴（删 / 回滚 / 固化 / 分叉）收成一处 `settleTranscript`；能力本身刚好被搬迁抵掉，5989 → 5985。
 * 2026-12-15：#1199 活动面（+3），5985 → 5988。派生与渲染本体在
 * `server/core/runtime/subagent-activity.ts`；本文件只多一条 import 与快照里的一行展开
 * （`conv.updatedAt` 作为下限传入），没有把派生逻辑留在派发器里。
 */
const BUDGET = 5988;

function lines(path: string): number {
	// 与 `wc -l` 同口径（只数换行），文档里的基线数字才对得上。
	const text = readFileSync(path, "utf8");
	const parts = text.split("\n").length;
	return text.endsWith("\n") ? parts - 1 : parts;
}

describe("universal-session 行数棘轮", () => {
	it(`不超过预算 ${BUDGET} 行（拆完请把 BUDGET 一起往下调）`, () => {
		const actual = lines(SESSION);
		expect(
			actual,
			`server/universal/universal-session.ts 已涨到 ${actual} 行（预算 ${BUDGET}）。` +
				`\n新增能力请挂到对应的域文件，不要把派发器当草稿纸；确属必要请同步上调 BUDGET 并在 PR 里说明理由。`,
		).toBeLessThanOrEqual(BUDGET);
	});

	it("仍是真实现，不是搬走之后留下的 shim", () => {
		// 防「把整个类挪走、原地留一行 re-export」把棘轮刷成 1 行：那等于把守卫变成摆设。
		expect(isShim(readFileSync(SESSION, "utf8"))).toBe(false);
	});

	it("棘轮预算是当前真实行数（提示：瘦身完成请立刻下调）", () => {
		const actual = lines(SESSION);
		expect(
			actual,
			`文件已瘦到 ${actual} 行，低于预算 ${BUDGET}。请把本文件的 BUDGET 下调到 ${actual}，` +
				`否则这段行数空间会被下一次改动悄悄用掉（棘轮不收紧就等于没有）。`,
		).toBe(BUDGET);
	});
});
