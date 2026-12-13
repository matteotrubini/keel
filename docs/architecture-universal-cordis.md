# 外部引擎宿主层瘦身：按契约切分（`UniversalSession` 拆解方案）

> **一句话**：原始诊断成立——外部 Driver 该极薄、宿主层该分工；但落地顺序必须按「质量集中地」排，
> 不能按「横切关注点」铺一层 Cordis。先搬走 ACP 子代理运行态（965 行），再收敛构造期装配（414 行），
> 最后把单轮编排拆成纯函数规划器（512 行）。Cordis 作用域原语**只在子代理域引入一处**，不铺到整个宿主。
>
> 本文替换初版「全面 Cordis 化」提案。被否决的四个做法记录在 [§四](#四被否决的四个做法)，避免重复讨论。
> 关联：[`architecture-keel-engine.md`](architecture-keel-engine.md)（L1 微内核现状） · [`architecture-runtime.md`](architecture-runtime.md)（投递 / 子代理 / 审批运行态） · [`architecture-core.md`](architecture-core.md)（异步归属与持久化） · [`agent-rules.md`](agent-rules.md)（运行态红线）

---

## 一、结论速览

| 初版提案主张                                                           | 复核结论                                             | 依据                                                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 外部 Driver 极薄、宿主统一收口                                         | **成立，且已基本达成**                               | `server/universal/drivers/*` 10 个驱动，无业务回流                                                 |
| `UniversalSession` 职责过载，需要瘦身                                  | **成立**                                             | 5813 行 / 267 个成员（见 §二）                                                                     |
| 拆出 `Meter` / `Persistence` / `PluginBridge` / `ApprovalMcp` 四个插件 | **否决**：四者都已是单源文件，再包一层只是间接层净增 | `turn-cost.ts` · `session-store.ts` · `plugin-run-timing.ts` · `internal-mcp.ts` / `engine-mcp.ts` |
| 三层作用域树 `Seat → Conversation → Turn`                              | **降级**：只在子代理域成立                           | 真资源定时器仅 3 个，各有对称 `clearTimeout`                                                       |
| 把 `keel-engine/src/kernel/` 抽到 `server/core/runtime/`               | **否决**：今天就能直接用，且搬迁会制造三重冲突       | §四.2                                                                                              |
| `bail("turn:before_prompt")` 承载投递门禁                              | **否决**：与 `delivery-gate-single-source` 红线冲突  | §四.3                                                                                              |
| 网关 `plugins` 去重契约测试（原 Phase 4）                              | **移出本文**：前提已修复，与本次重构无关             | `server/index.ts:3569` 已按 `epoch:payload` 摘要去重                                               |

**真正该动的三处**（按收益排序，合计占 1891 行）：

1. **ACP 子代理运行态**（25 个成员 / 965 行）寄居在派发器里，且共享域早已写好对象契约而没有采用 → 静默丢参数（§三.1）。
2. **构造期装配**（`constructor` 543–956，414 行）没有 composition root。
3. **单轮编排**（`prompt()` 1486–1997，512 行）把「决策」和「副作用」写在同一函数里。

---

## 二、基线（可复现）

测量口径：`wc -l` 计行；「成员」= 类体一层缩进、形如 `name(` 的声明（不是物理行数近似值）。

```bash
wc -l server/universal/universal-session.ts        # 5813
grep -n "setTimeout\|setInterval" server/universal/universal-session.ts   # 9 处调用（另 1 行是字段类型声明）
```

| 指标                                          | 数值               | 说明                                                                                                                  |
| --------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `universal-session.ts`                        | 5813               | 单文件                                                                                                                |
| 成员数 / 平均每成员行数                       | 267 / 21           | **宽而浅**：多数是 3–5 行转发，不是深逻辑块                                                                           |
| `DispatchSession` 契约（`engine-service.ts`） | 99 个成员          | 派发器必须满足的协议面，是「宽」的结构性原因                                                                          |
| 子代理相关成员                                | 25 个 / **965 行** | 占全文 16.6%；其中 ACP 机制 601 行（拆分见 §六.1）                                                                    |
| `constructor` 543–956                         | **414**            | 内联组装 34 处 `this.x =`（10 个 `new` + 3 个工厂）+ 依赖图                                                           |
| `prompt()` 1486–1997                          | **512**            | 单轮编排最大单点                                                                                                      |
| `nextSnapshotState()` 1254–1343               | 90                 | 快照投影，已被 `snapshot-channel` 红线圈定，不动                                                                      |
| 真资源定时器                                  | 3                  | `snapshotTimer`(1362) · `checkpointTimer`(2191) · 审批超时(2358)，均有对称 `clearTimeout`；其余 6 处是一次性等待/超时 |

**已存在的单源文件**（说明「横切关注点」并不缺抽象）：

| 关注点          | 单源                                                                                                                                  | 行数            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 成本口径        | `server/universal/turn-cost.ts`                                                                                                       | 52              |
| 增量落盘        | `server/universal/session-store.ts`                                                                                                   | 216             |
| 内部 MCP / 审批 | `server/universal/internal-mcp.ts` · `engine-mcp.ts`                                                                                  | 219 / 159       |
| 投递模式判定    | `server/universal/live-delivery.ts`（`planLiveDelivery` 纯函数）                                                                      | 59              |
| 席位 / 过户     | `server/universal/engine-seat-service.ts` · `seat-takeover.ts`                                                                        | 349 / 205       |
| 插件轮计时      | `server/core/runtime/plugin-run-timing.ts`（全仓 2 处使用，已单源）                                                                   | —               |
| 子代理域        | `server/core/runtime/domains/subagents/{host,registry}.ts` · `app/subagent-runtime.ts` · `subagent-notices.ts` · `subagent-settle.ts` | 221 / 283 / 541 |

---

## 三、三个真问题（按质量排序）

### 3.1 子代理域：965 行寄居 + 位置参数座子静默丢参数

`UniversalSession` 承担了子代理的**全部 ACP 运行态**（派发、转录接入、结算等待、停止、交接），但共享域
`server/core/runtime/domains/subagents/host.ts` 早已经给出对象契约 `SubagentSpawnSpec`，其注释就是在骂这串位置参数：

```ts
/** 老宿主那串位置参数在这里合成一个对象：漏传任何一项（persist / thinking / isolation / extra）都是静默丢行为。 */
export interface SubagentSpawnSpec { … }
```

而派发器原本仍在用位置参数，后果已被逐条验证（**Phase 1a 已修，见 §六.1a**）：

| 现象                                           | 病灶（Phase 1a 前）                                                                                                             | 现状                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `isolation: "worktree"` 对外部引擎**静默丢弃** | 全文仅 1 处 `isolation`，是构造器里的 `_isolation`（未使用）；内层 `spawnSubagent` 第 8 位形参是 `title`，根本没有 isolation 位 | **显式拒绝**（`planSubagentSpawn`，附出路提示）                                                          |
| `thinking` 没有落点                            | 内层第 9 位形参 `_thinking` 未使用                                                                                              | **落到子代理驱动**（显式档位 > 模板 > 跟随父会话，按支持集收窄）                                         |
| `extra`（受限子代理白名单）被静默接受          | 位置参数没有对应语义，宿主也没有工具门                                                                                          | 仍是**接受但不强制**：ACP 子会话的工具在引擎进程里。待定口径见 §八                                       |
| 工作树收尾是空实现                             | `finalizeSubagentWorktree: async (_convId) => {}`                                                                               | 成员**删除**（没有工作树隔离就不会有收尾；空桩会让工具的 `if (host.finalizeSubagentWorktree)` 守卫失效） |

这不是「缺作用域树」，而是**接口形状不对**：共享域向上层要求的是一份具名对象，派发器给的是 12 个位置参数，
少一位、错一位都不会报错。这类缺陷无法靠拆插件治好。

### 3.2 构造期装配没有 composition root

`constructor` 414 行里有 34 处 `this.x =` 赋值（10 个 `new`、3 个工厂、其余为闭包与选项归一），且存在**隐式顺序依赖**（`this.subagentHost` 的闭包必须
在 `this.send` / `this.conversations` 就绪后构造）。新增一个宿主能力，平均要改构造器中段——这才是「新增横切能力
到处插桩」的根因，而不是缺少 `inject`。

### 3.3 `prompt()` 512 行把决策与副作用混写

单轮编排里已有成功范式：投递三选一被抽出为 `planLiveDelivery`（纯函数，59 行），`prompt()` 内的注释写得很清楚
——「怎么投是纯函数的事，这里只做三件副作用」。但其余判定（压缩门、退役会话、只读共享视角、附件组装、模型兼容
回退）仍在函数体里分叉发叉。**继续沿这条已验证的路径走，比引入事件地图便宜得多。**

### 3.4 非问题澄清（不要再当成重构理由）

- **定时器泄漏**：全类只有 3 个真资源定时器，各有对称清理。用三层作用域树回收 3 个定时器，成本与收益倒挂。
- **能力差异分支**：`AgentCapabilities`（`driver-base.ts`）已是表驱动，`planLiveDelivery` 已把分支收成纯函数。
- **驱动重复计时**：不存在。`server/universal/drivers/*` 与 `driver-base.ts` 零计时逻辑；`PluginTurnTimer` 全仓仅 2 处使用。

---

## 四、被否决的四个做法

### 4.1 全面 Cordis 化宿主（四个 `inject` 插件）

`Meter` / `Persistence` / `PluginBridge` / `ApprovalMcp` 的逻辑**都已单源**（§二末表）。把它们再包成插件，结果是：
插件必须回读派发器的 39 个私有字段与 99 个协议成员（子代理、快照、收发、落盘都在那儿）→ 从「一个上帝类」变成「一组互相
引用的上帝插件」，行数不减反增，且 `dispose` 顺序变成新的隐式契约。**何时可重启**：派发器成员降到 ~120 且
状态按域真正分离之后，才谈得上插件化。

### 4.2 把 `keel-engine/src/kernel/` 搬进 `server/core/runtime/kernel/`

三重冲突，且**根本不需要搬**：

1. **今天就能用**：`server/keel-engine/keel-driver.ts:25` 已从 `../../keel-engine/src/index.js` 导入 `PluginHost`，`tsconfig.server.json:18` 也已把 `keel-engine/src` 纳入编译。
2. **命名撞车**：`server/core/runtime/kernel/` 已被「对话内核」占用（`conversation/{conversation,phase,queues,registry}.ts`），语义完全不同。
3. **产物与依赖方向**：`server/core/runtime` 是发布包 `@earendil-works/keel`（`package.json` → `files: ["src"]`），搬进去等于改 npm 产物 API 面，并让 `keel-engine` 反向依赖发布 SDK，破坏 [`architecture-keel-engine.md`](architecture-keel-engine.md) 的 `L4→L3→L2→L1` 单向规则。

### 4.3 用 `bail("turn:before_prompt")` 承载入站投递门禁

与红线 **`delivery-gate-single-source`** 直接冲突：「现在能不能投递」只能由 `server/core/runtime/domains/turns/gate.ts`
的 `turnGateOf()` 判定（守卫 `tests/unit/delivery-gate-single-source.test.ts`）。事件短路会把「唯一判定」
变成「多监听器首答即短路」，正是该红线要防的形态。**能力协商**可以走事件，**许可判定**不能。

### 4.4 用 `emit` / `waterfall` 事件地图替代纯函数规划器

`live-delivery.ts` 已是成功范式：纯函数、零依赖、可直接单测。事件地图需要先起宿主、注册顺序即语义、错误
定位靠调用栈。**结论**：新增编排决策一律写成 `plan*` 纯函数，不新增框架。

---

## 五、目标形状（保守版）

| 层               | 文件                                                                 | 职责                                           | 冻结方式                                        |
| ---------------- | -------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------- |
| 协议适配         | `server/universal/drivers/*.ts`                                      | 只说协议方言，不持业务状态                     | **不变**                                        |
| ACP 子代理运行态 | `server/universal/acp-subagent-runtime.ts`（新，从 965 行搬来 ~600） | 派发 / 转录接入 / 等待 / 停止 / 交接           | 契约 = 共享域 `SubagentSpawnSpec`，位置参数废弃 |
| 装配             | `server/universal/composition.ts`（新）                              | 吃 `UniversalSessionOptions`，吐组装好的服务束 | 构造器只做赋值                                  |
| 单轮规划         | `server/universal/turn-plan.ts`（新，纯函数）                        | `planTurnOpen` / `planIngest`                  | 无 IO、无 `this`、可直接单测                    |
| 派发器           | `server/universal/universal-session.ts`                              | `DispatchSession` 转发 + 状态容器              | 行数棘轮（§七）                                 |

Cordis 原语（`fork` / `dispose`）**只在子代理域引入一处**：每次派发派生一个子作用域，挂 ACP 子进程句柄、
转录订阅、结算 waiter，终止时统一回收。**试点通过再谈推广**（§六.4）。

---

## 六、分阶段路线

### Phase 0：立基线棘轮（先做，1 个测试文件）

- **范围**：`tests/unit/universal-session-budget.test.ts` —— 只加一条**行数棘轮**：`universal-session.ts` 物理行数不超过当前基线（5813）。不复述「禁同步子进程」——那已由 `tests/unit/sync-child-process-guard.test.ts` 覆盖 `server/` 全域（守卫不重复建）。
- **验收**：`npx vitest run tests/unit/universal-session-budget.test.ts` 通过；后续每阶段只准把基线往下调（棘轮），不准上调。
- **回滚**：删文件即可，不触碰运行态。

### Phase 1a：消灭位置参数座子（✅ 已落地）

- **做了什么**：
  - 新增 `server/universal/subagent-spawn-plan.ts`：`planSubagentSpawn`（纯函数判定：`notifyOnDone=manual` / `isolation=worktree` / 并发闸）、`resolveSubagentThinking`（按支持集收窄）、`subagentSpawnSpecOf`（**唯一**解包点，入参类型直接取 `Parameters<SubagentToolHost["spawnSubagent"]>`，契约改一位就类型报错）。
  - `UniversalSession`：`spawnSubagent(...)` 只剩转发；真正实现收成 `spawnHostSubagent(spec: UniversalSubagentSpawnSpec)`；`thinking` 在 `setModel` 之后、`sendPrompt` 之前落到驱动；`signal` 接 `stopSubagent`（只停这一条）。
  - `clampThinkingLevelToSupported` 从派发器搬到 `server/core/runtime/thinking-levels.ts`（与档位词表同处）。
  - 删掉两个空桩成员：`finalizeSubagentWorktree` / `markSubagentsConsumed`（缺席才会走到工具侧诚实的错误上）。
- **口径**：`isolation=worktree` → 显式拒绝；`thinking` → 实现；`extra`（受限白名单）→ 接受但不强制（外部引擎无工具门，见 §八）。
- **验收（已跑）**：`tests/unit/universal-subagent-spawn-contract.test.ts`（9 条）、`universal-subagents`、`universal-subagent-model`、`universal-stream-consistency`、`sandbox-engines` 全绿；`npm run typecheck` 零错误；**行数棘轮仍为 5813**（新增注释已等量抵消，没有借重构放水）。

### Phase 1b：搬出 ACP 子代理运行态（下一步，收益最大）

| 搬运对象                              | 行范围（Phase 1a 前） | 行数 |
| ------------------------------------- | --------------------- | ---- |
| `spawnSubagent` → `spawnHostSubagent` | 5167–5337             | 171  |
| `runSubagent`                         | 5338–5493             | 156  |
| `createAcpSubagentSink`               | 4884–5038             | 155  |
| `ensureAcpSubagentConversation`       | 4822–4883             | 62   |
| `markAcpSubagentDescendantsUnknown`   | 5060–5095             | 36   |
| `removeAcpSubagentConversations`      | 5039–5059             | 21   |

- **切法**：按「引擎自带子代理（只读镜像）」与「宿主派发子代理（自己的驱动 + 自己的回合）」分两个文件，别把两种机制塞进一个 `SubagentRuntime`。
- **不变式**：结算收口仍只走 `server/core/runtime/app/subagent-settlement.ts`；完成通知仍只走 `server/core/runtime/subagent-notices.ts`（守卫 `subagent-notice-single-source.test.ts`）；派发器对外仍实现同名方法（转发）；Phase 1a 的 `subagent-spawn-plan.ts` 是这条边界的唯一入口，搬迁不许再长出第二个 spawn 入口。
- **验收**：`npx vitest run tests/unit/universal-subagents.test.ts tests/unit/universal-agent.test.ts tests/unit/subagent-settlement.test.ts tests/unit/subagent-notices.test.ts tests/unit/subagent-notice-single-source.test.ts tests/unit/universal-subagent-spawn-contract.test.ts` 全绿；棘轮下调至新行数（目标 ≈ 5250）。
- **回滚**：单 commit 逆向即可；无数据格式变更。

### Phase 2：composition root

- **范围**：把构造器里的服务组装搬到 `server/universal/composition.ts`：入参是 `UniversalSessionOptions`，出参是一组显式字段；构造器只做赋值与顺序无关的初始化。
- **不变式**：公开构造签名不变（`new UniversalSession(opts)` 的所有调用点零改动）；`store` / `driver` / `send` 的注入顺序语义不变。
- **验收**：`constructor` ≤ 80 行；`npx vitest run tests/unit/universal-session-list.test.ts tests/unit/universal-concurrent-conversations.test.ts tests/unit/seat-takeover.test.ts tests/unit/takeover-rollback.test.ts` 全绿；`npm run typecheck` 零错误。
- **回滚**：`composition.ts` 与构造器互逆，独立 commit。

### Phase 3：单轮编排纯函数化

- **范围**：新增 `server/universal/turn-plan.ts`：`planTurnOpen`（压缩门 / 退役 / 只读视角 / 模型兼容回退 → 结论）、`planIngest`（附件组装 + 投递模式 → 副作用清单）；`prompt()` 只执行结论。
- **不变式**：**门禁判定仍只由 `turnGateOf()` 出**（本阶段只消费，不产出）；喂轮仍只走 `server/core/runtime/session-turns.ts`；不新增 `isCompacting` 直读。
- **验收**：新增 `tests/unit/turn-plan.test.ts`（纯函数，无 fake timer、无 IO）；`npx vitest run tests/unit/universal-steering.test.ts tests/unit/universal-stream-consistency.test.ts tests/unit/delivery-gate-single-source.test.ts tests/unit/session-turn-single-source.test.ts` 全绿；`prompt()` ≤ 120 行。
- **回滚**：规划器与执行段可分别回退（执行段保持薄壳）。

### Phase 4：Cordis 作用域试点（可选，试点不过就停）

- **范围**：仅在 Phase 1 的新文件里用 `PluginHost.fork()` 管「一次派发的子作用域」——子进程句柄、转录订阅、结算 waiter 挂在同一作用域，终止即 `dispose()`。
- **通过判据**：① 子代理终止路径不再有手写对称清理；② 无新增空闲定时器；③ 现有子代理测试零改动通过。
- **不通过就停**：不推广到 Seat / Conversation，不引入 `inject` 依赖注入层。
- **验收**：`npx vitest run tests/unit/keel-engine-kernel.test.ts tests/unit/universal-subagents.test.ts` 全绿；`host.dump()` 能打印派生作用域。

---

## 七、全局门禁

### 硬指标（每阶段结束都要满足，只许往下走）

| 指标                              | 基线                                                      | 全部完成后                                           |
| --------------------------------- | --------------------------------------------------------- | ---------------------------------------------------- |
| `universal-session.ts` 行数       | 5813                                                      | **≤ 4500**（按文件计，搬到同文件的私有函数不算瘦身） |
| `constructor` 行数                | 414                                                       | ≤ 80                                                 |
| 最大单方法行数                    | 512（`prompt`）                                           | ≤ 120                                                |
| 子代理相关成员                    | 25 / 965 行                                               | 派发器内只剩转发（≤ 8 个成员）                       |
| 空桩成员（`xxx: async () => {}`） | 2（`finalizeSubagentWorktree` / `markSubagentsConsumed`） | **0**（已删：缺席才会走到诚实的错误上）              |
| 位置参数解包点                    | 1 处（`subagentSpawnSpecOf`，已收口）                     | 只允许这 1 处；新增 spawn 入口 = 红线                |
| 新增同步子进程                    | 0                                                         | 0                                                    |

### 红线核对（改完逐条对守卫）

| 红线                        | 守卫                                                                             |
| --------------------------- | -------------------------------------------------------------------------------- |
| 喂轮单源                    | `tests/unit/session-turn-single-source.test.ts`                                  |
| 投递门单源                  | `tests/unit/delivery-gate-single-source.test.ts`                                 |
| 过户事务回滚                | `tests/unit/takeover-rollback.test.ts`                                           |
| 出帧只走 `snapshot-channel` | `tests/unit/snapshot-channel.test.ts` · `snapshot-channel-single-source.test.ts` |
| 服务端禁同步子进程          | `tests/unit/sync-child-process-guard.test.ts`                                    |
| 子代理通知单源              | `tests/unit/subagent-notice-single-source.test.ts`                               |
| 文档索引中文单版本          | `tests/unit/docs-index.test.ts` · `repo-hygiene.test.ts`                         |

### 提交前三连验

1. `npx prettier --write <改动文件>`
2. `npm run typecheck`（全部 tsconfig 零错误）
3. `npx vitest run <相关单测>` + Phase 0 棘轮

---

## 八、风险与处置

| 风险                                                                                     | 处置                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 1 把「静默丢 isolation」改成「显式拒绝」是**可见行为变化**                         | 先加 notice 一版（用户能在对话里看到「该引擎不支持工作树隔离」），下一版转成报错；两版都留测试                                                                                                                                                                                                                                        |
| 行数目标被「搬进同文件私有函数」记账                                                     | 指标按文件行数计，且 Phase 0 棘轮只许下调                                                                                                                                                                                                                                                                                             |
| 现有 `tests/unit/universal-*.test.ts`（24 个文件）缺 ACP 子代理端到端                    | Phase 1 必须补 `mock-driver` 级契约测试，不靠真实 CLI                                                                                                                                                                                                                                                                                 |
| Phase 2/3 动的是热路径，难以全量回归                                                     | 两阶段都只是「搬家 + 纯函数化」，不改判定；每阶段独立 commit，可单独回退                                                                                                                                                                                                                                                              |
| `extra`（受限子代理白名单）在外部引擎**接受但不强制**：explore/review 名义只读、实际可写 | 待定口径。现状：不假装强制（不弹 notice，也不改 prompt）；候选方案：①工具层加 `host.enforcesSecurityMode` 能力位，spawn 结果里明说「本引擎不强制只读」②外部引擎直接拒派受限类型（会让 explore/review 在 Claude/Codex 上不可用，需产品确认）。**动它之前先看 `universal-subagents.test.ts` 第 2/6 条：explore 在外部引擎是明确支持的** |
| 方案长期悬空变成死文档                                                                   | 只有 Phase 1b 是承诺；2/3/4 明确标注可选，不做不算失败                                                                                                                                                                                                                                                                                |

---

## 九、明确不做

- 不把 `PluginHost` 搬进 `server/core/runtime`（§四.2）。
- 不把 `Meter` / `Persistence` / `PluginBridge` / `ApprovalMcp` 包成 `inject` 插件（§四.1）。
- 不用事件短路承载投递门禁 / 许可判定（§四.3）。
- 不为了瘦身去拆 `DispatchSession` 的薄转发（`listFiles` / `scmQuery` / 终端门面）：它们是协议面，不是复杂度。
- 不把网关 `plugins` 去重（原 Phase 4）并进来：前提已在 `server/index.ts:3569` 修复，另立 issue 补端到端契约测试即可。

**落地后同步**：Phase 1 合并时，在 [`AGENTS.md`](../AGENTS.md) §1 补一行「ACP 子代理运行态 → `server/universal/acp-subagent-runtime.ts`★」；
本文件已在 [`README.md`](README.md) 的「参考材料（○）」登记，方案定稿转实施后把权重从 ○ 提到 ★★。
