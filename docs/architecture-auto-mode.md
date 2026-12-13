# 全自动模式（Auto Mode）设计 v2.5：磁盘事实源 + 三层推进 + 冻结验收（keel 引擎落地）

> **定位**：**设计稿 v2，尚未实现**。回答一件事——给一句话目标，怎么让它自己跑完：把目标写成**可验收的文档**，按文档**逐项推进**，每项由**独立验证者**核对，不一致就带证据打回；长跑不丢信息，靠的是**真相在磁盘、上下文只是投影**，而不是「让模型写一段尽量不漏的摘要」。
> **与既有文档的分工**：[`architecture-keel-engine.md`](architecture-keel-engine.md) 记已落地的引擎内核；[`architecture-keel-engine-target.md`](architecture-keel-engine-target.md) 是引擎的**公理与不变量**（本文每条设计都服从它，尤其「不为模式在引擎里加代码」）；[`goal-conversation-design.md`](goal-conversation-design.md) 是**目标模式 2.0**（单会话 + 审查者），本文是它的**文档驱动版**，共用判定口径、不共用状态机；[`unattended-operation.md`](unattended-operation.md) 定无人值守语义；[`tool-context-budget.md`](tool-context-budget.md) 定上下文预算的既有手段。
> **v2 相对 v0 原稿的改动**（原稿的骨架保留，三处被推翻）：
>
> 1. **上下文从「事实源」降级为「投影」**：删掉「模型写压缩摘要 + 五条护栏」整套机制，换成磁盘四件套 + 确定性 digest（§四、§六）。
> 2. **spec 不再一次冻结**：新增 `spec_gap → amend` 合法修订通道，否则「文档不完备」全部退化成 `blocked` 堆积（§五.3、§七.2）。
> 3. **补终局三道门**：单元级全绿 ≠ 目标达成（§七.3）。另把 `sameError/stagnant` 从主判据降为二级信号（§七.4）。
>
> **v2.1 相对 v2 的改动**（对齐「这套东西能不能被作弊 / 能不能跑完」）：
>
> 1. **冻结验收**：check-first 提交顺序 + `checkFiles` 哈希入 plan + 负向用例配额 + 起草后的对抗性复核——堵住「执行者写一条怎么都能过的测试」这个命门（§五.4、§五.5）。
> 2. **验收命令本身就是代码执行**：worktree 内、硬超时、输出截断、网络默认关、危险命令 deny 表、确认即授权（§五.6）。
> 3. **回滚粒度下沉到单元**：每单元一个 commit（run 自有分支内），runner 内硬互斥写者令牌（§四、§七.5）。
> 4. **并发与终局冗余**：`U_{n+1}` 执行可 ∥ `U_n` 验证；终局 G2 双签（§七.5、§七.3）。
> 5. **失败也要能拿得走**：报告 schema + 无人应答时默认值只选「可回退」那一支（§七.6、§七.2）。
>
> **v2.2 相对 v2.1 的改动**（架构复核：收敛层次边界 + 补三个机械判据的漏洞）：
>
> 1. **压缩应用点对齐引擎的真实相位**：`applyCompaction` 的判据从「相位 == `idle`」改为「无 in-flight 模型步」，并把引擎里**已有三处**重复的应用逻辑（`compactNow` / soft-cap 预压 / 溢出重试）收敛成一份私有实现——只收敛两处会留下最脏的两处（§六.5）。
> 2. **判据从「退出码」升级为「结构化结果 + 至少跑过 1 个用例」**，并新增 `advance` 前的**机械反证**（变异一次实现，check 必须变红）：check-first 只覆盖「实现从无到有」那一刻，覆盖不到 rework 之后把实现改坏而 check 仍绿（§五.2、§五.4）。
> 3. **分层方向定死**：`server/core/runtime/domains/auto/` 只放纯判定；`checks`（子进程）/ `ledger`（文件 IO）下沉到 `server/auto-mode/`；判定口径的纯函数**先上抽**到 `server/core/runtime/domains/goals/round-metrics.ts`，再由 `server/goal-run-rounds.ts` re-export（§三、§七、§十）。
> 4. **单写者与并行二选一**：保留 I2「同一时刻只有一个写会话」，删掉「写写并行」，`files` 降级为语义冲突预警；终局 G2 双签降级为 advisory，`done` 只由机械门 G1+G3 定义（§七.3、§七.5、§十三）。
> 5. **spec 结构化**：改 `spec.json`（仓库无 YAML/front-matter 依赖），`assert` 改结构化字段，spec 固定住 run 目录；「想 diff 入库」改为交付时由人决定（§四、§五.1、§五.2）。
>
> **v2.3 相对 v2.2 的改动**（把 v2.2 留下的两个口子封上）：
>
> 1. **反证判据定死为三态「绿→红→绿」**，算子 / 选点 / 兵头 / 预算写全，且标明它**不引入语言相关语法检查**（§五.4.1）。还原失败 → `park(mutation_dirty)`，不在脏工作区上继续跑。
> 2. **`minTests: 0` 封口**：必附 `successMarker`、`cmd` 里的脚本路径自动进 `frozenFiles`、且不得与 `negative: true` 叠用（§五.2）。
>
> **v2.4 相对 v2.3 的改动**（把「状态真值与投影」定式，并切掉两处胖模块）：
>
> 1. **`ledger` 是唯一事件源，其余全是 `fold(ledger)` 的派生视图**（`plan.json` / `decisions.md` / `spec.md` / `digest` / `AutoRunStatus` / `AutoReport`）；恢复 = `fold`，**「与 ledger 交叉校验」这句含糊条款被删掉**；`decisions.md` 与 ledger 不再并列两份日志（§四.1）。
> 2. **`spec.ts` 去 IO**：它只产出「哪些文件要冻结」的清单与校验规则，**算哈希与比对归宿主**（`guard.ts` / `stores.ts`）——原来把读文件塞进了声明「零 IO」的目录（§七、§十）。
> 3. **拆胖模块**：`runner` → `runner`(相位推进) / `sessions`(会话生命周期 + 模型路由) / `writer-token`(I2)；`dispatcher` → `dispatcher-unit` / `dispatcher-final` / `breaker`（§十）。
> 4. **问题卡只走一条协议通路**：`AutoRunStatus.parkCards` 与 `AutoReport.parks` **共用同一类型**，前端不另建读取路径（§七.6、§十）。
>
> **v2.5 相对 v2.4 的改动**（目录形状：从「两棵树」收成一个垂直切片）：
>
> 1. **一个能力 = 一个文件夹**：纯判定不再住 `server/core/runtime/domains/auto/`，与宿主层一起住在 `server/auto-mode/{pure,io}/`（§十.1）。该纯层只被 auto 自己消费，所以越界边从 6 条降到 5 条、目录树从 2 棵降到 1 棵。
> 2. **唯一必须外置的类型是协议**：`ParkCard` / `AutoRunStatus` 住 `server/core/runtime/protocol.ts`（`web` 只能经 protocol 读），其余类型全在切片内（§七.6）。
> 3. **装配用 `Scope`**（`server/core/runtime/scope.ts`）：一次 run = 一个 scope，「取消 / 超时 / 会话丢失 / 预算耗尽」只是不同 reason，`dispose()` 只有一个实现（§九.1）。
> 4. **工具三处联动的真实路径写正**：`AGENT_TOOL_CATALOG` 定义在 `server/core/contracts/tool-catalog.ts:25`（`server/tool-manager.ts` 只是 `export *`）。
>
> 红线（动手前必读）：[`agent-rules.md`](agent-rules.md) §二（工具提示词三处分离、新增工具三处联动）、§四（目标模式运行铁律、路径边界、原子写、版本化文档）。

## 目录

- [一、结论与整体形状](#一结论与整体形状)
- [二、需求拆解与五条不变量](#二需求拆解与五条不变量)
- [三、底座事实：现成几成，缺哪一样](#三底座事实现成几成缺哪一样)
- [四、四份事实源：真相在磁盘](#四四份事实源真相在磁盘)
- [五、spec 契约（GoalSpec）](#五spec-契约goalspec)
- [六、上下文治理：上下文是投影](#六上下文治理上下文是投影)
- [七、调度层：一台状态机 + 三张表](#七调度层一台状态机--三张表)
- [八、执行层与验证层契约](#八执行层与验证层契约)
- [九、keel 侧装配：三个扩展点](#九keel-侧装配三个扩展点)
- [十、改动清单（文件级）](#十改动清单文件级)
- [十一、失效矩阵与无人值守语义](#十一失效矩阵与无人值守语义)
- [十二、里程碑与验收](#十二里程碑与验收)
- [十三、明确不做](#十三明确不做)

## 一、结论与整体形状

全自动模式不是「更聪明的 agent」，而是**把目标变成一份可验收的磁盘状态，再由一台无模型的状态机把状态推进到「验收全过」**。三句话：

1. **真相在磁盘**：`spec`（判据）/ `plan`（推进状态）/ `decisions`（决策与否决理由）/ `ledger`（事件与证据）。上下文只是这四份文件的**投影**——所以「压缩」是重渲染，不是有损摘要（§四、§六）。
2. **推进权归无人格的状态机**：执行、验证、推进是三个互不可自证的角色；模型不得自己开下一个单元、不得自己判通过（§七、§八）。
3. **一次只推进一个可验收单元，终局还要过三道全局门**；失败也要产出报告，而不是留一堆 `blocked`（§七.3）。

```mermaid
flowchart TB
    U["用户：一句话目标"] --> D0["起草（只读会话）"]
    D0 --> SPEC["spec.json<br/>目标/非目标/单元/验收 check"]
    SPEC --> CF{"人确认"}
    CF -->|ok| DISP
    CF -->|改| D0
    subgraph RUN["run（隔离 worktree）"]
        DISP{"dispatcher<br/>无模型状态机"}
        DISP -->|"派一个单元"| EX["执行会话（可写）"]
        EX -->|"轮末落盘：decisions + 自述"| DISK
        DISP -->|"跑 acceptance.check（确定性）"| CHK["check 输出 → evidence/"]
        CHK --> DISP
        DISP -->|"当前单元 + check 输出 + 自述摘录"| VF["验证会话（只读，能力面可枚举）"]
        VF -->|"pass / fail / spec_gap"| DISP
        EX -.->|"每轮 system prompt 来自 digest"| DG["digest 渲染（纯函数）"]
        VF -.-> DG
        DG -.-> DISK
        DISK["spec.json + spec.md(渲染) · plan.json<br/>decisions.md · ledger.jsonl · evidence/"] -.-> DG
    end
    DISP -->|"三道终局门全过"| DEL["交付：分支 + diff + 报告"]
    DISP -->|"失败/超预算"| REP["失败报告（含待你确认的问题卡）"]
```

状态机（`AutoPhase`）：

```
drafting → awaiting_confirm → dispatching → executing → checking → verifying
                                   ↑            │            │          │
                                   └─ advance ──┴── rework ──┴─ amend ──┘（specRev+1）
                                                        │
                                                     park（旁路，不阻塞其它单元）
integrate（三道终局门）→ deliver → done
终态：blocked | exhausted | cancelled | failed(+报告)
```

## 二、需求拆解与五条不变量

用户诉求拆五条，每条对应一条**不可让步**的不变量。功能可以后加，不变量必须一开始就对——**改造不变量等于重写**。

| 需求                                   | 约束推论                                         | 不变量（守卫形式）                                                                                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 先生成目标文档，阐明最终要什么         | 判据必须先于动手、唯一，且**动手之后不可被放宽** | **I1 判据单源且冻结**：`check` 只在 `spec.json` 定义；执行者不可写；`frozenFiles`（`checkFiles` + 配置类载体）哈希入 `plan.json`，改动即 `park(check_tampered)`；判据不是退出码而是结构化结果（§五.2）；唯一修改通道是 `amend`（§五.3、§五.4） |
| 按文档逐步下达任务                     | 派单权与预算不能交给被派的人                     | **I2 一个写者**：runner 内**硬互斥写者令牌**（同一 worktree 同一时刻只有一个活跃写会话）；`claim_files` 只是 advisory、不能当锁；**写写永不并行**，允许的重叠只有「执行 ∥ 验证」与「只读调研」（§七.5）                                        |
| 实现后必须审核，不一致就打回           | 判定不可自证                                     | **I3 判定不可自证**：执行/验证/推进三份会话，推进只由 dispatcher（无模型）做；验证者能力面可枚举；**模型不持有终局否决权**（`done` 只由机械门定义，§七.3、§八）                                                                                |
| 上下文自动压缩，但由模型自己决定留什么 | 有损摘要无法机械证明「没丢东西」                 | **I4 真相在磁盘**：重要知识必须落盘才有资格进上下文（无盘外记忆）→ 压缩=重渲染，天然无损（§六）                                                                                                                                                |
| （隐含）一个任务跑到底，可中断可回看   | 全自动最大的风险是弄脏工作区 + 无法回退          | **I5 可撤销**：run 在独立 worktree 的**自有分支**内跑，**每单元一个 commit**（回滚粒度=一个单元）；禁 push、禁合主分支                                                                                                                         |

守卫落点：I1 → `spec-write-guard` 中间件 + `frozenFiles` 哈希守卫（`auto-check-freeze.test.ts`）+ 结构化判据守卫（`auto-check-runner.test.ts`）+ `advance` 前机械反证（`auto-check-mutation.test.ts`）+ amend 通道单测；I2 → 写者令牌（`auto-writer-token.test.ts`），`claim_files` 仅作跨 run 提示；I3 → 角色会话的 `ToolPolicy` + dispatcher 纯函数（零模型调用）；I4 → `digest` 纯函数且逐字节可复现；I5 → `server/worktree-service.ts` + 每单元 commit 单测。

## 三、底座事实：现成几成，缺哪一样

只列本文真正依赖的（逐条核实）：

| 本文需要                      | 现成原语                                                                                                                     | 结论                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 角色间上下文/权限隔离         | `AgentSession`（`keel-engine/src/runtime/session.ts`）+ `ToolPolicy.readOnlyOnly` / `disabled`（`runtime/tool-registry.ts`） | ✅ 一个角色 = 一个会话                                                                                                                                                                                                                                                                                                                      |
| 角色会话是一等会话（可回读）  | `plugins/subagent.ts` 的 `transcriptFor` + `Transcript.create()`（`runtime/transcript.ts`，`schemaVersion` + 写租约）        | ✅ 与「子代理升格为一等 session」同一条路                                                                                                                                                                                                                                                                                                   |
| 阻塞式等一轮跑完              | `submit()` 返回 `Promise<TurnLoopResult>`，`.finally` 先把相位置回 `idle` 再 resolve                                         | ✅ 用 `await`，**不要**轮询                                                                                                                                                                                                                                                                                                                 |
| 轮末钩子（派单/投影解耦）     | `subscribe(TurnEvent)`，`turn_end` 带 `finalMessage/steps/aborted/overflow/maxStepsReached`                                  | ✅ 不新增事件                                                                                                                                                                                                                                                                                                                               |
| 用户中途插话 / 压缩期排队     | `deliveryMode(phase, kind)`（`server/core/contracts/delivery-semantics.ts`）唯一判据 + `submit(text, "steer")`               | ✅ 复用同一扇门                                                                                                                                                                                                                                                                                                                             |
| 验证者只读                    | `isReadOnlyTool()` 按 `ToolDef.capabilities` 推导                                                                            | ✅ 工具面直接裁掉写/执行                                                                                                                                                                                                                                                                                                                    |
| 工具级拦截                    | `ToolRegistry.use()` 洋葱链 + `tool:before_exec` bail（`kernel/types.ts`）                                                   | ✅ 中间件即可                                                                                                                                                                                                                                                                                                                               |
| 提示词按角色拼装              | `PromptComposer` + `PromptSlot{priority}`（`runtime/prompt-composer.ts`）                                                    | ✅ 三组槽位                                                                                                                                                                                                                                                                                                                                 |
| 落盘状态的可信读写            | `server/core/runtime/atomic-file.ts`（原子写）、`versioned-doc.ts`（absent/ready/foreign/damaged 四态）、`path-boundary.ts`    | ✅ 直接用，别自造存储                                                                                                                                                                                                                                                                                                                       |
| 隔离工作区                    | `server/worktree-service.ts`（`assertRegisteredWorktree`）+ `server/core/runtime/domains/worktree/`                            | ✅ 现成                                                                                                                                                                                                                                                                                                                                     |
| 机械压缩（兜底）              | `DefaultCompactor`（`keepRecent=4`、`softCapRatio=0.8`、尾部不拆 `tool_call/tool_result`）+ `compactNow()`                   | ✅ 保留为最后一道                                                                                                                                                                                                                                                                                                                           |
| **压缩/投影的应用入口**       | `compact(fn)` 只在 `idle` 可调；且 `compact(fn)` **不写转录、不重置计量**，只有内部 `recordCompaction()` 做                  | ❌ **唯一缺口**：`applyCompaction(plan)`（§六.5）。注意两处现成反例：soft-cap 预压（`session.ts` `startTurn` 内）与溢出重试**本来就在 `running` 相位内就地置 `compacting` 后压缩**——所以「压缩必须 `idle`」只是外部调用者的约定，不是引擎不变式；`applyCompaction` 的判据要按「无 in-flight 模型步」写，而不是复用 `compact()` 的 `idle` 门 |
| 判定口径（韧性/预算/verdict） | `server/goal-run-rounds.ts` 的纯函数（verdict 解析、停滞/同错计数、轮次预算）                                                | ⚠️ **先上抽再复用**：它 import `./protocol.js` / `./git-run.js`，`server/core/*` 反向 import `server/*` 是禁止的 → 纯函数抽到 `server/core/runtime/domains/goals/round-metrics.ts`，`server/goal-run-rounds.ts` 改为 re-export（照 `server/snapshot-channel.ts` 形态）。抽完才能被 auto 与 goal 双侧同调                                         |
| **check 结果的机械判据**      | `bash-timeout.ts`（硬超时）+ `bash-output.ts`（截断）                                                                        | ❌ 缺「跑过几个用例 / 断言数」的结构化解析 → `checks-report.ts` 新建（§五.2）                                                                                                                                                                                                                                                               |
| 目标文档 / 计划图 / 状态机    | 引擎不认识（也不该认识）产品语义（目标形态 §八「不为模式加代码」）                                                           | ⚠️ 宿主侧新建：**一个垂直切片**（`pure/` 零 IO + `io/` 碰 fs/git/spawn，§七 分层表）                                                                                                                                                                                                                                                        |

装配面只有一个入口：`server/keel-engine/keel-profile.ts` 的 `buildKeelProfile()`（基础七件套 + 一行 `insert`，禁第二套装配）；会话构造走 `server/keel-engine/keel-session.ts` 的 `createKeelSession()`（策略一次落齐）。

**别搞混三个名字**（本文多处引用，接反一次就会把依赖方向写错）：

| 名字                                                           | 是什么                                                                                                                                                                                                                 | 本文怎么用                                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `keel-engine/`                                                 | **新的 keel 引擎**：独立微内核（`id: "keel"`），骨架参考 DSH（极简 `provide/inject` + `effect` 自动回收 + 声明式 Profile），血肉参考 Pi（树形 JSONL 转录、流式事件、工具暴露分级），底层只依赖 `@earendil-works/pi-ai` | 只改一处：`runtime/session.ts` 的 `applyCompaction`                                              |
| `server/core/runtime/`（`@earendil-works/keel`，发布 `src`）         | **产品运行时包**（既有 pi 编排层的新树）：`contracts ← kernel ← domains ← adapters/app` 五层单向，`tests/unit/core-boundaries.test.ts` 守分层与 600 行；**不是引擎**                                                   | 只拿它的零依赖原语：`atomic-file` / `versioned-doc` / `path-boundary` / `protocol` / **`scope`** |
| `@earendil-works/pi-ai`（引擎侧）/ `pi-coding-agent`（SDK 侧） | 外部依赖；`keel-engine` 把它隔离在单一协议适配层内                                                                                                                                                                     | 本文不直接依赖                                                                                   |

选 `server/core/runtime/scope.ts` 作 run 生命周期的理由不是「它在 keel 里」，而是：

1. 它已是仓库**唯一的轻量 cordis 语义实现**（derive / effect / on / bail / timeout / provide-inject，零依赖、前后端同一份）；
2. 已有 **4 处 server + 1 处 web** 在干同一件事：`server/scheduler-run-scope.ts` / `scheduler-tasks.ts` / `terminals.ts` / `headless-browser.ts` / `web/src/state/chat/navigation-ops/ops.ts`——auto run 与 scheduler run 是同一类长跑资源，自己再写一套 dispose 就是第二个实现；
3. **上下同构**：`keel-engine` 的骨架本身就是 DSH 的 `effect` 自动回收，宿主侧 run 用同一套语义，才不会出现「引擎内靠 effect 回收、引擎外靠 try/finally 记得写」。

## 四、四份事实源：真相在磁盘

位置：`<dataDir>/auto-runs/<runId>/`（运行数据归数据目录，符合 [`agent-rules.md`](agent-rules.md) §八）。**`specPath` 固定住 run 目录，不做「指进工作区」**：判据入仓库就会与「工作区干净 + 每单元 commit + 冻结哈希」三件事纠缠（每次 amend 都会把工作区弄脏）；要 diff 入库就由交付时人决定（§十三）。

| 文件                  | 形状                                                                                        | 唯一写者                    | 关键规则                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `spec.json`           | 结构化判据：`goal/nonGoals/budget/done/e2e/units/frozenFiles/specRev`（`notes` 放人读说明） | 起草者 / `amend` 通道       | `versioned-doc` 四态：`foreign`/`damaged` → 冻结不重写 → `blocked(spec_invalid)`；**JSON 而非 front-matter**（仓库无 YAML 依赖，§五.1）。它是「判据」，与 ledger（过程）不重叠 |
| `ledger.jsonl`        | append-only 事件流（**唯一事件源**）                                                        | dispatcher                  | **先落账再执行**；`attempt` **只在 `unit.dispatch` 递增一处**（其它路径只读，否则 `unitId+attempt` 幂等键会撞）；进程内排他追加，append 即真相（§四.1）                        |
| `plan.json`           | `fold(ledger)` 的物化视图：单元图 + 状态 + attempt + 预算 + 冻结哈希 + 单元 commit 基线 sha | dispatcher                  | **可重建，不是真值**；原子写只为减少重启重算；磁盘上那份坏掉就覆盖（不信它、也不向它合流）（§四.1）                                                                            |
| `decisions.md`        | `fold(ledger)` 里 `decision` 事件的渲染                                                     | 无人（渲染覆盖）            | 角色经 `record_decision` 投递 → dispatcher 落 `decision` 事件 → 渲染；**同一类事实只存一份**，不再与 ledger 并列（§六.3）                                                      |
| `spec.md`（派生只读） | 由 `spec.json` 渲染的人读视图                                                               | 无人（每次渲染覆盖）        | 只给人看与 diff，**永不回读**：它是投影，不是事实源——单向投影才能拒杀「两份真相」                                                                                              |
| `evidence/<id>.txt`   | check 的原始输出 / diff 指纹 / 反证记录                                                     | dispatcher（跑 check 的人） | 大块内容外置（**按内容哈希寻址，不按名字信任**）；ledger 只存锚点，进上下文的只有摘录                                                                                          |

### 4.1 状态真值与投影：一个事件源，其余全是 fold

上表的关键不是「有几份文件」，而是**它们不是同一种东西**。写成一句可执行规则：

> **`ledger.jsonl` 是唯一事件源**（append-only、进程内排他追加）；**其余全是 `fold(events, spec)` 的派生视图**：`plan.json`、`decisions.md`、`spec.md`、`digest`、`AutoRunStatus`、`AutoReport`。任何时候都能由「ledger + spec + 工作区实际状态」重建它们，**不存在「把内存进度存回去」这条路径**。

四条推论（硬约束，不是风格）：

1. **恢复 = `fold(ledger)`**，不是「重放 + 读 plan + 交叉校验」——两份东西对不上时没有仲裁者，所以根本不应读两份。
2. **`plan.json` 可以随时删掉且不被信任**：磁盘那份坏掉或落后 → 直接用 fold 结果覆盖。它只是「重启少算一次」的缓存，`planRev` 只是 fold 的副产物，不是独立真值。
3. **`decisions.md` 并入投影链**：`record_decision` → `decision` 事件 → 渲染。同一类事实（发生了什么）只存一份；两份 append-only 日志最终必然长成「哪个才算数」的争论。
4. **`fold` 必须是纯函数、可单测**（`ledger.ts` 的 `fold(events, spec) → plan`）：同一事件序列逐字节得到同一 `plan`，且 `AutoRunStatus` / `AutoReport` / `digest` 从**同一个** plan 推导。这是「重放等价」在本文的落点。

边界：**ledger 不存大块内容**（`evidence/` 按内容哈希寻址，ledger 只存锚点），也**不存可以重算的当前值**（那是 fold 的活）。真值始终是 **spec + 工作区实际状态 + 事件序列**三者，`ledger` 是其中有顺序的那份。

**分支与提交**（I5 的落地）：run 在 worktree 的自有分支（`auto/<runId>`）里跑，**每个单元收尾自动 commit 一次**（提交信息含 unit id 与已过 check 列表）。于是 rework 的回滚粒度是一个单元，而不是整个 run；交付天然是一串可审的 commit。**禁 push、禁合入主分支**——合入是人的决定（§十三）。

## 五、spec 契约（GoalSpec）

### 5.1 形状：`spec.json`（结构化），`spec.md` 只是渲染出来的视图

> **为何不是 front-matter**：仓库没有任何 YAML/front-matter 依赖（已核实 `package.json`），自写一个 YAML 解析器意味着 spec 的校验结果依赖一个无守卫的手写解析器；而结构化字段本来就是机器判据，没有理由先序列化成文本再解回来。人读部分放 `notes`，需要时渲染成 `spec.md`。

```json
{
	"autoSpec": 2,
	"goal": "为插件市场加离线安装包能力",
	"notes": "验收说明（给人看的部分，不进模型上下文）",
	"nonGoals": ["不做增量升级", "不做在线签名"],
	"budget": { "maxRounds": 40, "maxWallClockMin": 240, "maxTokens": 3000000 },
	"done": [
		{
			"id": "D1",
			"kind": "cmd",
			"desc": "全量类型检查与单测通过",
			"check": { "cmd": "npm run typecheck && npx vitest run", "minTests": 1 }
		}
	],
	"e2e": [
		{
			"id": "E1",
			"kind": "cmd",
			"desc": "打包→安装→回滚三步跑通",
			"check": { "cmd": "node scripts/offline-install-smoke.mjs", "minTests": 1 }
		}
	],
	"units": [
		{
			"id": "U1",
			"title": "离线包格式与校验",
			"why": "没有格式就没有安装与回滚",
			"files": ["server/plugin-paths.ts"],
			"acceptance": [
				{
					"id": "A1",
					"kind": "cmd",
					"desc": "打包产出 .kpx 与 sha256",
					"check": { "cmd": "node bin/keel.mjs plugin pack --dry-run", "minTests": 0 }
				},
				{
					"id": "A2",
					"kind": "assert",
					"desc": "清单含 sha256 与时间戳",
					"expect": { "file": "artifacts/pkg/manifest.json", "jsonPath": ["sha256", "builtAt"] }
				},
				{
					"id": "A3",
					"kind": "cmd",
					"negative": true,
					"desc": "缺 sha256 的包必须被拒",
					"check": {
						"cmd": "npx vitest run tests/unit/plugin-offline-pack.test.ts -t rejects",
						"minTests": 1,
						"reporter": "json"
					}
				}
			],
			"checkFiles": ["tests/unit/plugin-offline-pack.test.ts"],
			"frozenFiles": ["tests/unit/plugin-offline-pack.test.ts", "vitest.config.ts"],
			"maxAttempts": 3
		},
		{
			"id": "U2",
			"title": "安装入口",
			"dependsOn": ["U1"],
			"acceptance": [
				{
					"id": "A1",
					"kind": "cmd",
					"desc": "篡改包被拒",
					"check": {
						"cmd": "npx vitest run tests/unit/plugin-offline-install.test.ts",
						"minTests": 1,
						"reporter": "json"
					}
				}
			],
			"checkFiles": ["tests/unit/plugin-offline-install.test.ts"],
			"frozenFiles": ["tests/unit/plugin-offline-install.test.ts", "vitest.config.ts"]
		}
	]
}
```

两条形状约束：`expect` 是**结构化字段**（`file` + `jsonPath` 数组），不是 `"manifest.sha256, manifest.builtAt"` 这种自由字符串——否则必得自创一个 DSL 解析器（红线：只走结构化槽位）；`check` 是对象而不是裸字符串，因为判据除了命令还有 `minTests`（§五.2）。

### 5.2 check 三型（否则「全自动」只等于「全自动写代码」）

| kind     | 判据                                                                                                                       | 谁执行                        | 说明                                                                            |
| -------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------- |
| `cmd`    | **结构化结果**：`exit 0` **且** 实际跑过的用例数 ≥ `minTests`（默认 1）；`minTests === 0` 时必须附 `successMarker`（见下） | dispatcher（子进程，带超时）  | 主路径；输出进 `evidence/`；`minTests ≥ 1` 时必须声明 `reporter: "json"` 并解析 |
| `assert` | 声明结构存在：`expect.file` + `expect.jsonPath[]`（文件/字段/导出符号）                                                    | dispatcher                    | 比 `cmd` 便宜，适合「有这个东西」；**不是自由字符串 DSL**（§五.1）              |
| `rubric` | 评分维度 + 阈值（例：可读性 ≥4/5，附证据）                                                                                 | 验证者打分，dispatcher 判阈值 | **只在目标本身非机械可判时用**；必产出给人核对的清单；**起草期配额 ≤20%**       |

规则：**没有 `check`/`expect`/`rubric` 的验收项在起草阶段就被拒**（让起草者重写）。若 spec 含 `rubric` 项，终局必须附「给人核对的清单」——**诚实降级好过假装全自动**。

**判据不是退出码**（v2.2）：`exit 0` 可被三种廉价方式伪造——`-t` 过滤不到任何用例、`--passWithNoTests`、把测试文件写成空壳。所以 `cmd` 的判据是「结构化结果」：解析 `reporter: json` 的 `numPassedTests/numTotalTests`，**跑过 0 个用例 = 失败**，并把计数写进 `evidence/` 供人与验证者复核。

**`minTests: 0` 是一个必须封口的弱口**（v2.3）：冒烟脚本（`node scripts/x.mjs`）不是测试框架，拿不到用例数。封法而不是禁法：

- `minTests === 0` 时 **`successMarker: string` 必填**，runner 断言 stdout **包含**该精确子串（大小写敏感、不许可正则）——否则起草期直接拒。「`exit 0` 但什么都没说」不是验收；
- **check 引用的脚本路径自动进 `frozenFiles`**：从 `cmd` 里机械抽出 `node <path>` / `scripts/**` 形态的路径（解析不出来则要求起草者显式声明 `checkFiles`），否则执行者可以改脚本而不改测试就「通过」；
- `minTests: 0` 的项**不得同时是 `negative: true`**：拒绝类断言没有用例计数就只能靠退出码，两者叠在一起等于同时松开两个门。

起草期硬约束（四条，缺一条起草不合格）：

- **每单元至少一条 `negative: true`**（实现偷懒时必须红）；
- **每个单元必须声明 `checkFiles`**（验收载体）与 `frozenFiles`（`checkFiles` ∪ 测试配置类如 `vitest.config.ts` / setup 文件 ∪ `cmd` 抽出的脚本路径）；`frozenFiles` 是哈希冻结的对象（§五.4）；
- **`rubric` 占比 ≤ 20%**：允许大半单元靠打分决定，等于把「全自动」降成「自评自动」（§七.3 G4）；
- **`cmd` 必带可机械判定的结果**：要么 `minTests ≥ 1` + `reporter: json`，要么 `minTests: 0` + `successMarker`。

### 5.3 `specRev` 与 amend（v2 新增，堵住「spec 不完备 → 全线 blocked」）

验证者可返回第三结论 `spec_gap`（附证据：哪条验收项不可判定 / 少了一条必要条件）。dispatcher 进入 `amend`：

- **只允许新增或拆细验收项**；删除或放宽必须人确认（判据被放宽 = 换了个目标）；
- **`spec_gap` 必须附可执行补充条款**（新验收项的具体文本 + check，或一条新非目标），否则按 `invalid` 处理——防「抱怨式 spec_gap」无限拖延；
- **re-scope 通道**：用户中途改主意（新 `goal`）→ `specRev` 大版本，保留已完成单元与 `decisions`，只重算未完成项；已过单元与新 goal 冲突的标 `stale` 等人确认，不静默作废；
- 每次 amend 递增 `specRev`，并给每个单元记 `specRev` 指纹：**只有指纹变的单元作废重算**，其它已完成单元不重跑；
- amend 计入预算（默认 ≤3 次/run），超限 → `park(awaiting_human)`。

### 5.4 冻结验收：check 不许自己给自己发奖（v2.1，v2.2 补上反证）

问题：`check` 是起草者从你一句话里生成的，而执行者往往就是**写那条测试的人**。最省力的「通过」方式是写一条怎么都能过的测试（`check: "true"`、断言自己刚写的实现、删掉失败用例）——机械门形同虚设，整套设计退化成「模型自己说做完了」。

| 机制             | 规则                                                                                                                                                                                                                                        | 守卫                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 判据不是退出码   | `cmd` 的判据 = `exit 0` **且**跑过的用例数 ≥ `minTests`；0 用例 = 失败（堵 `-t` 过滤空 / `--passWithNoTests` / 空壳测试）                                                                                                                   | `auto-check-runner.test.ts`                |
| check-first      | 单元的第一个 commit **只允许加 check**（此时 check 必须红），第二个 commit 起才允许写实现                                                                                                                                                   | runner 比对 commit 文件集 + 下文「红证明」 |
| 红证明时序       | 它不是 commit 后推断的：dispatcher 在观察到 implement commit **之前**就自己跑一次 check 并落 `evidence/<unit>-expect-red.txt`（**必红**，否则 `park(check_not_red)`）；红的原因（import 失败/语法错）作为证据交给验证者判「红得有没有意义」 | `auto-check-mutation.test.ts`              |
| check-frozen     | `frozenFiles` 内容哈希入 `plan.json`；任一哈希变化 → `park(check_tampered)` 转 `amend`，执行者无权放宽自己的验收                                                                                                                            | `auto-check-freeze.test.ts`                |
| 机械反证（v2.2） | `advance` 前做**三态验证**：绿 → 变异 → 红 → restore → 绿；变异不红则 `park(check_too_weak)`。算子、选点与兵头见下（§五.4.1）                                                                                                               | `auto-check-mutation.test.ts`              |
| 负向配额         | 每单元 ≥1 条 `negative: true`；起草后由独立 pass 专门找「这条 check 能被什么廉价方式骗过」                                                                                                                                                  | 起草期校验 + §五.5                         |
| 证据不来自执行侧 | gate 由 dispatcher 跑；`evidence/` 只由 dispatcher 写，执行会话没有写权限                                                                                                                                                                   | 代码结构（两个进程内角色）                 |

为何需要「机械反证」（v2.2）：check-first 只证明「实现不存在时 check 红」，它盖不到「rework 之后实现被改坏、而 check 仍然绿」——而那恰好是长跑里最常见的假绿。判据必须是一个**不依赖模型判断**的断言：把实现弄坏一点，测试必须叫。成本是 1~2 次命令，收益是把「该测试到底测到了什么」从「模型自我审核」变成可执行事实。

#### 5.4.1 反证的算子与兵头（v2.3，定死才可单测）

**判据是「绿→红→绿」三态，而不是「红」本身**。只看红会被两个无辜因素骗过：check 本来就不稳（flaky）、restore 自己就坏了。三态同时证三件事：变异前能过、变异后不能过、恢复后又能过。

- **变异点来源**：只取本单元 `files` 中**已有实现**的行（**永不碰 `frozenFiles` / `checkFiles`**）；选点前先用 `git diff --name-only <unit-baseline>` 确认它在本次尝试里真被改过，否则跳过（「改历史无关文件」不是反证）。
- **两个机械算子**（无语言语义、只靠文本匹配）：
  - `M1 删行`：取一个非空、非注释、非纯括号/闭包符的行，整行删掉；先取被改行升序的第 1 个，再取倒数第 1 个；
  - `M2 反转`：`===`→`!==`、`&&`→`||`、`if (X)`→`if (!X)`、布尔字面量取反，只改第一个命中；这些模式只适用于 JS/TS 形态的文件，其它后缀命中不到就跳过（**不猜语义，也不做 AST 解析**），只走 M1 与兵头。
- **兵头（fallback）**：两次变异都因语法/编译错误而红（即「红得没有意义」）→ 降级为**撤销本单元实现**（`git checkout <unit-baseline> -- <files>`）再跑 check，必须红。这条必然可判且与语言无关；报告中标 `mutationFallback: true`。
- **确定性**：同一份工作区两次跑反证，选点与结果必须相同（单测断言）——否则它自己就是个抖动源。
- **工作区安全（必须写进实现）**：变异期间 runner 必须持有写者令牌（I2），并用 `try/finally` + `git checkout -- <files>` 双重兵头还原；还原失败或工作区不干净 → `park(mutation_dirty)`，**绝不在脏工作区上继续跑**（后续的证据全部不可信）。
- **预算**：每单元最多 2 次变异 + 1 次兵头，超时同 §五.6；反证不进模型、不计轮次，但记 `cost.byUnit`。

不引入「语言相关的语法检查」（例如先跑 `tsc` 再变异）：那会把反证的可用性绑在项目类型上，且多一轮全量编译。三态 + 兵头已经能把「语法错冒充有效红」排干净。

### 5.5 起草后的对抗性复核（v2.1 新增）

确认前跑一次**只读的击穿 pass**（独立会话，输入只有 spec 全文，不给用户原话）：对每条 check 回答「不写代码能不能过？删掉某个文件能不能过？只加注释能不能过？」，找到就打回起草并要求补负向用例。成本 = 一次只读调用，收益 = 把 P0 级作弊拦在开跑之前。

产物：`adversarialReview` 结果（每条 check 的击穿尝试与结论）哈希入 plan；后续 amend 只重跑新增项。

### 5.6 验收命令本身就是代码执行（v2.1 新增）

dispatcher 跑的是**模型写的命令**，全自动 = 无人看着执行。规则：

- 只在 worktree 内执行；每次都带硬超时（口径同 `server/core/runtime/adapters/tools/bash-timeout.ts` 的 `withDefaultBashTimeout`）；stdout/stderr 各截断 64KB（同 `bash-output.ts` 的 `applyHeadTail`），大块落 `evidence/`；
- **env 白名单，不继承宿主 `process.env`**：只传 `PATH` / `CI=1` / 与工具链必要的几个键。check 是模型写的命令，而 worktree 里跑会继承 keel 自己的凭据——**「禁网 + worktree」只在 env 干净时才有意义**；
- **网络默认关**；关不掉则记 `networkUsed: true` 进 ledger 供人复核；
- **危险命令 deny 表**（`rm -rf /`、`git push`、`curl | sh`、`chmod 777`、写 home 路径…）→ 命中即 `park(check_denied)`：不静默执行，也不静默跳过。但必须写清：**deny 表是提示，不是安全边界**（真正的层是 env 白名单 + 禁网 + worktree + 无凭证），与 §九 `spec-write-guard` 对 `exec` 的粗门同一个态度；
- spec 确认卡片上必须显式写「以下命令会被自动执行」，**确认即授权**；`rubric` 项不进子进程。

## 六、上下文治理：上下文是投影

### 6.1 原则

> 一条知识如果重要，就必须先落盘，才有资格进上下文。

于是「该保留什么」不是压缩时的猜测，而是**每轮重渲染**的结果：上下文 = `digest(state)` + 最近 N 条消息。消息历史可以在任何一轮被**整段丢弃**而不损失任何判定需要的信息——因为需要的信息从来不在消息里，在磁盘上。

### 6.2 digest 是纯函数（确定性、可复现、可单测）

`server/auto-mode/pure/digest.ts`：`renderDigest(state, budgetTokens) → string`。输入只有 `spec + plan + decisions + ledger 摘录`，排序固定，同一 state 必须逐字节相同（单测断言；这也是「重放等价」在本文的落点）。实际产物大概长这样：

```
## 目标
为插件市场加"离线安装包"能力（非目标：不做增量升级、不做在线签名）

## 当前单元 U2 安装入口（第 2/3 次尝试）
A1 [cmd] 篡改包被拒 — npx vitest run tests/unit/plugin-offline-install.test.ts
A2 [assert] 安装记录含 sha256 与时间戳

## 计划
U1 ✓（A1,A2 ok） · U2 ▶ 当前 · U3 待办（依赖 U2） · U5 卡住（等确认：是否允许改 plugin-facade 安装签名）

## 生效决策（run 级 + 与 U2 或其 files 相关）
- D12 用 zip 不用 tar：Windows 自带解压；否决 tar.gz（证据 evidence/U1-A2.txt）
- D13 安装记录写 plugin-data/<id>/install.json：状态只住 plugin-data（红线）

## 最近证据
- U1 A2 ✓ tests/unit/plugin-offline-pack.test.ts:42
- U2 A1 ✗ exit 1（tests/unit/plugin-offline-install.test.ts:88：回滚记录缺失）
```

### 6.3 「模型自己决定保留什么」的正确形状：写事实源，而不是删摘要

- 新增工具 `record_decision`（`capabilities: []`，**无 IO**）→ 把意图**投递**给 dispatcher；dispatcher 落一条 `decision` 事件（ledger），`decisions.md` 是这些事件的**渲染视图**（§四.1）。返回值 `{ queued: true, id? }`（不承诺已落盘）。参数：`{ title, choice, reason, alternatives?, scope: { run?: true; units?: string[]; paths?: string[] } }`。
- 模型真正的自主权在这里：**它决定什么够重要、值得记下来**，而记录是单调、可审计、可 diff、可撤销（删一条）的。比「在摘要里偷偷省掉一句话」强一个数量级。
- 投影规则（确定性，不用「最近 N 条」这种会跑题的选法）：`run` 级全取；其余取 `units` 命中当前单元或其依赖、或 `paths` 与当前单元 `files` 相交的；同分按决策 id 升序。`units` 指定的决策在该单元完成后折叠成一行（标题 + 结论）。

### 6.4 丢弃策略与引擎兜底

- 触发：`contextTokens >= 0.6 × contextWindow` → 在**无 in-flight 模型步**的窗口（`turn_end` 之后、下一轮 `submit` 之前，见 §六.5 的入口判据）把历史替换为 `[digest] + 最近 N(=4) 条`；同一单元内最多一次（cooldown）。
- 应用前必须校验 `estimate(after) < estimate(before) × 0.9`，不满足则**放弃本次投影**并记 ledger（`compaction{skipped:"no_gain"}`）——否则会「压完更大 → 下一轮再压」地抖动。
- 兜底不变：`DefaultCompactor` 在 `0.8 × window` 或溢出后由引擎自己压。两者不重叠判定：前者是「投影重渲染」，后者是「引擎必须自己动手」。中间 20% 是缓冲带。
- 这也顺带解决一个老问题：跨模型切换不再需要「谁记得多」的假设——状态在磁盘上。

### 6.5 引擎唯一新增：`applyCompaction(plan)`

先摆清两个事实（v2.2 纠正）：

1. `compact(fn)` 的 `idle` 门是**外部调用者**的约定，不是引擎不变式——引擎自己就在 `running` 相位里压缩两次（`startTurn` 的 soft-cap 预压、溢出后的有界重试），都是就地 `phase = "compacting"` → 压 → 置回 `running`。
2. 「`submit()` resolve 后一定是 `idle`」**不成立**：`finally` 里置回 `idle` 之后立刻 `drainFollowUp()`，若本轮有排队入站意图，回来时相位已经是 `running`。所以在 `await submit()` 之后调 `applyCompaction` 会变成竞态；在 `turn_end` 观察者里调更是必然 `running`。

结论：合法入口的判据是**「无 in-flight 模型步」**（`activeAbort === null && activeRun === null`），而不是 `phase === "idle"`。

```ts
// keel-engine/src/runtime/session.ts
export interface CompactionPlan {
	readonly summary: string; // 本项目里就是 digest 全文
	readonly keptMessages: readonly CoreMessage[];
	readonly source: "projection" | "model" | "compactor"; // 只进事件与 ledger，不改变应用路径
}

/**
 * 应用一份外部压缩计划：与引擎自身的压缩走同一条私有实现。
 * 入口约束：无 in-flight 模型步（不是 phase === "idle"）。
 * 不变量：keptMessages 保序、首条固定为 `[Conversation Summary]` 形状；summary 即 digest，不再让模型写摘要。
 */
async applyCompaction(plan: CompactionPlan): Promise<void>;
```

实现约束（写进方法头注释）：

- 抽一个**私有** `applyCompactionPlan(plan)` = `messages.length=0 → push([Conversation Summary], ...keptMessages) → recordCompaction() → meter.recordCompaction() → emit("session:compacted", {sessionId, keptCount})`，然后让 `compactNow()`、soft-cap 预压、溢出重试**三处都调它**。只收敛 `compactNow()`（v2.1 的写法）会留下最脏的那两处重复。
- `recordCompaction()` 与 `meter.recordCompaction()` 必须走它；`compact(fn)` 自己不做（保持现状）——否则「压了但计量没重置」的坑会从一条路径传染到四条。
- **压缩后必须变小才应用**：`estimate(after) < estimate(before) × 0.9` 不满足则放弃本次投影（§六.4）；digest 是 `spec + plan + decisions + 证据摘录`，全量渲染完全可能比被替换的历史更大。
- 同一单元内最多一次投影（cooldown），防每轮触发。

> 注意：这个方法的 `summary` 装的是 digest，而不是「模型写的摘要」。我们**不**再让模型为压缩额外写一遍摘要——那既多一次模型调用，又是有损的。

## 七、调度层：一台状态机 + 三张表

分层定死（v2.2；v2.1 把子进程与文件 IO 放进了「零 IO 纯函数」目录，且让 `server/core/*` 反向 import `server/*` 取判定口径，两处都违反方向）：

| 层               | 落点（均在 `server/auto-mode/` 内）                                                         | 内容                                                                    | 约束                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 纯判定 `pure/`   | `spec` / `plan`（types + events + fold）/ `digest` / `dispatch` / `prompts`                 | 解析校验、事件类型、`fold`、确定性投影、两张判定表 + 熔断、提示词字符串 | **零 IO、零子进程**，只 import 同层 + `server/core/runtime/protocol.ts`                               |
| 口径单源         | `server/core/runtime/domains/goals/round-metrics.ts`（`server/goal-run-rounds.ts` re-export） | verdict 解析 / 停滞同错计数 / 轮次预算                                  | 抽完才算「禁另写一套不等式」；否则 auto 要么重复实现，要么反向依赖宿主                              |
| IO 宿主 `io/`    | `stores` / `ledger` / `guard` / `checks` / `mutation` / `sessions` / `run`                  | fs / git / spawn / 会话生命周期 / 写者令牌 / commit                     | 可以碰 fs/git/spawn；**服务端禁同步子进程**（红线，「硬超时 + 后台托管」口径同 `server/bg-tasks/`） |
| 边界类型（外置） | `server/core/runtime/protocol.ts`                                                             | `AutoRunStatus` / `ParkCard`（`web` 只能经 protocol 读）                | 纯类型，零实现                                                                                      |

调度层本身只有两个纯函数：

```ts
export function decideUnit(state: AutoState, gate: GateResult, verdict: Verdict): UnitAction;
export function decideFinal(state: AutoState, gates: FinalGates): FinalAction;
```

### 7.1 单元判定表（表驱动，禁 if 森林；守卫按笛卡尔积断言每格有结论）

| 机械门（`cmd`/`assert`）                       | 验证者结论                                                 | 动作                                                                     |
| ---------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| `frozenFiles` 哈希不符                         | **不问**                                                   | `park(check_tampered)` → `amend`（§五.4）                                |
| 反证未红（变异后 check 仍绿）                  | **不问**                                                   | `park(check_too_weak)` → `amend`（只修 check，不修代码，§五.4）          |
| 任一失败（**含「`exit 0` 但跑过 0 个用例」**） | **不问**（省一次模型调用）                                 | `rework`，feedback = 失败 check 的原样输出（含 evidence 锚点与用例计数） |
| 全过                                           | `invalid`（无 JSON / 无 evidence / `spec_gap` 无补充条款） | 重试一次 → 仍 invalid → `park(verdict_unavailable)`，**绝不默认通过**    |
| 全过                                           | `fail`                                                     | `rework`，feedback = 未满足项 + 它的 evidence                            |
| 全过                                           | `check_too_weak`（击穿成功）                               | `amend`（修 check，**不**修代码）+ 该单元重跑（§八）                     |
| 全过                                           | `pass` 但 acceptance map 有 `missing` 或 `rubric` 分不足   | `rework`（出口自相矛盾 → 以机械证据为准）                                |
| 全过                                           | `pass` 且全 ok                                             | `advance`（`unit_done`，派下一个可派单元）                               |
| 全过                                           | `spec_gap` + 可执行补充条款                                | `amend`（§五.3）                                                         |
| —                                              | —                                                          | `attempt >= maxAttempts` → `park(attempt_exhausted)`，继续跑无依赖单元   |

### 7.2 旁路：`awaiting_human` 不阻塞

卡住的单元被摘下（`park`），**其它可派单元继续跑**；同时产出一张**问题卡**（问题 + 选项 + 默认值 + 为什么需要你 + 影响哪些单元）。人回来答一次即可 `resume`（只影响相关单元）。默认 24h 无人应答则按默认值继续并记一条 `decision`（可撤销）——**不干等、也不假装没人问过**。

`park` 的原因是**可枚举的**（不新增相位，只是旁路原因）：`check_tampered` / `check_denied` / `check_too_weak` / `check_not_red` / `mutation_dirty` / `verdict_unavailable` / `attempt_exhausted` / `awaiting_approval` / `awaiting_human` / `executor_lost`。

默认值必须只选**可回退**的那一支：不改公开接口、不删测试、不动依赖、不越 `nonGoals`；所有默认汇总成「待你复核的 N 条」，一次 review 而不是逐条撤销。

### 7.3 终局门（v2 新增；G2 在 v2.2 降级为 advisory）——单元级全绿 ≠ 目标达成

| 门  | 判据                                                                     | 谁执行                                             | 不过怎么办                                                                    |
| --- | ------------------------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| G1  | `spec.done[].check` 全过（全局验收，含用例数判据）                       | dispatcher（确定性）                               | 生成一条**收口单元**回图，而不是宣布完成                                      |
| G2  | 组成性审查（**advisory**）：只给「目标 + 非目标 + 全量 diff + 证据指纹」 | 两个独立 reviewer 会话各给结论（不给执行过程叙述） | **一致性不影响 `done`**：一致不过 → 收口单元；不一致 → 进报告「待你复核」清单 |
| G3  | `spec.e2e[].check`（端到端冒烟）                                         | dispatcher                                         | 同 G1                                                                         |
| G4  | 若有 `rubric` 项：产出「给人核对的清单」                                 | dispatcher 渲染                                    | 随交付报告给出（不阻塞，但必须显式）                                          |

**`done` 只由 G1 + G3（机械门）定义**。理由不是不信任审查，而是两条结构性的：

1. 双签不一致没有「可回退的默认值」—— `park(awaiting_human)` 意味着 run 永不 `done`，直接违背 §七.2「不干等」的承诺；而两个模型投的也不是机械判据，把它写进 `done` 等于在最后一米推翻全设计的论调。
2. 真的分歧天然就是「需要人看一眼」，那就让它是人可见的清单（同 rubric / 同 §七.6 `parks[].question`），而不是一个假装的无人值守开关。

所以终局只有两种结局：**机械门全过 → `done` + advisory 清单**；任一机械门不过 → 收口单元，或 `failed` + `nextSteps`。没有「模型说不行所以不算完」这条路径。

### 7.4 预算与熔断：主判据用**单调可测信号**（v2 修正）

| 信号                                     | 级别 | 用途                                                                                       |
| ---------------------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| 单元内失败 check 数是否下降              | 主   | 连续两次不降且错误换新 → 正常；不降且同类 → `park`                                         |
| 是否出现新文件/新测试；diff 面积是否收敛 | 主   | 停滞判据（比「模型没改」可靠）                                                             |
| 错误**类别**熵（同错复现 vs 一路换新错） | 主   | 同类错反复 → 换策略提示；换新错 → 视为推进                                                 |
| 预算消耗速率 vs 剩余单元                 | 主   | 提前判 `exhausted` 并出报告，而不是烧完为止                                                |
| `sameErrorRounds` / `stagnantRounds`     | 二   | 复用 `server/core/runtime/domains/goals/round-metrics.ts` 的纯函数，**只触发 park/escalate** |
| `rounds` / 墙钟 / token                  | 预算 | 超限 → `exhausted`（保留 spec 与 ledger，可增量预算续跑）                                  |

熔断之外还有一条**模型路由**：起草与终局审查用强模型，返工执行用当前/便宜模型，机械检查不进模型；每个单元的 token 成本记入 ledger，据此给后续单元分配预算（已 2 次失败的单元降投入或 `park`，不再无上限烧钱）。

### 7.5 流水线化与并行（v2.1 新增）

串行最稳，但把「等执行」和「等验证」串起来会让墙钟翻倍。允许的重叠只有两条，且都由 dispatcher 判定：

| 重叠                        | 条件                                         | 理由                                |
| --------------------------- | -------------------------------------------- | ----------------------------------- |
| `U_{n+1}` 执行 ∥ `U_n` 验证 | `dependsOn` 不含 `U_n`（且不同属未判定单元） | 验证只读，不产生写冲突（I2 仍成立） |
| 只读调研单元并行            | `files` 全空 + `readOnlyOnly`                | 不写就没有写者冲突（I2 仍成立）     |

**写写永不并行**（v2.2）：v2.1 曾把「`files` 不相交」列为并行写条件，但那与 I2「同一时刻只有一个写会话」互斥——单写者下写写冲突不存在，求交是多余的仪式；真允许多写者又破了 I2。所以：`files` / `claim_files` **只用于语义冲突预警与 digest 相关性**（「这两单元在动同一块地方，提请人注意」），不作为并发许可。不满足条件的重叠一律退回串行。

**交接点**：验证结论落 ledger 后 dispatcher 才推进 `plan`；执行侧永远看不到「未判定的上一单元」（否则它可能去修一个即将被推翻的东西）。

### 7.6 失败与交付报告（schema，v2.1 新增）

`deliver` 与 `failed` 共用一份报告（差别只在 `outcome`）：

```ts
interface AutoReport {
	outcome: "done" | "failed";
	goal: string;
	specRev: number;
	units: { id: string; state: string; attempts: number; checks: string[]; evidence: string[] }[];
	parks: ParkCard[]; // 与 `AutoRunStatus.parkCards` **同一个类型**（§七.6）
	specGaps: { unitId: string; evidence: string[]; proposedClause?: string }[];
	/** G2 双 reviewer 的第二意见：只给人看，不参与 `done` 判定（§七.3）。 */
	advisories: { gate: string; reviewer: string; verdict: string; evidence: string[] }[];
	compactions: { at: string; tokensBefore: number; tokensAfter: number; fallback: boolean }[];
	cost: { usd: number; wallClockMs: number; byUnit: Record<string, number> };
	branch: string;
	nextSteps: { action: string; estimatedCostUsd: number }[];
}
```

这是用户唯一拿得走的东西——没有它，「失败」等于把一堆状态留给人自己拼。

**问题卡只有一条数据通路**：`ParkCard` 类型定义在 `server/core/runtime/protocol.ts`，`AutoReport.parks` 与 `AutoRunStatus.parkCards` 都是它的别名（由 `fold(plan)` 同时推导）。前端 `AutoBar` 只读快照里的 `parkCards`，**不另建 HTTP 路由、不另建第二条读取路径**——否则就长出了「两份问题卡」，而它们分手后永远对不上。

## 八、执行层与验证层契约

两段契约都用服务端 `pick` 单源，key 全局唯一。

**执行轮（dispatcher → Executor）**

```
【单元 U2/共 5 · 第 2 次尝试】
目标：<spec.goal>
本单元：U2 安装入口（依赖 U1 已完成）
验收标准（必须自己先跑一遍）：
  A1 [cmd] 篡改包被拒 — npx vitest run tests/unit/plugin-offline-install.test.ts
  A2 [assert] 安装记录含 sha256 与时间戳
上一轮未通过项：A1 —— 回滚记录缺失（tests/unit/plugin-offline-install.test.ts:88）

要求：直接改工作区并跑 check；结束时用一段话说明改了什么、跑了哪条 check、结果如何。
第一个 commit 只允许加 check（此时它必须是红的，dispatcher 会自己验一次「红」），实现放在后续 commit——否则会被 `check_not_red` / check-first 校验拦下；`frozenFiles` 里的测试与测试配置不可改（`check_tampered`）。
重要决定请调 record_decision 落盘（晚一轮就会被投影裁掉，别只写在回复里）。
禁止：修改目标文档（会被拒）；修改 `frozenFiles` 里的测试与测试配置（会被冻结检测拦下）；开始其它单元；向用户提问（无人值守）；派生/等待子代理。
```

**验证轮（dispatcher → Verifier）**

```
你是独立验收者。只看目标与工作区的实际状态，不看执行者说了什么。

【目标】<spec.goal>　【非目标】<spec.nonGoals>
【本单元】U2 安装入口 · 验收标准 A1、A2（原文见下）
【机械门结果】A1 exit 0 · 用例 3/3（evidence/U2-A1.txt:12）· A2 命中（manifest.sha256, manifest.builtAt）· 反证：变异 `files` 中的 sha256 校验后 A1 变红（evidence/U2-mutation.txt）
【执行者自述】默认不给。仅当某条 check 无法机械验证、需要它交代前提时才附一段（标注：待证陈述，不是证据）

可用手段只有：run_check(id) 重跑 spec 里的 check、read/grep 看代码与证据、rubric 打分。
只输出一个 JSON：
{"unit":"U2","verdict":"pass","acceptance":{"A1":"ok","A2":"ok"},"evidence":["server/plugin-paths.ts:118"],"feedback":"一句话"}
{"unit":"U2","verdict":"fail","acceptance":{"A1":"missing"},"evidence":["…"],"feedback":"可直接执行的待改项"}
{"unit":"U2","verdict":"check_too_weak","checkId":"A1","evidence":["…"],"feedback":"这条 check 能被 X 廉价骗过","proposedClause":"补一条负向用例：…"}
{"unit":"U2","verdict":"spec_gap","evidence":["…"],"feedback":"缺了什么","proposedClause":"新增验收项：…（check: …）"}
```

三条结构性护栏：

- **验证者没有自由 `bash`**（v2 修正）：只给 `run_check(id)`（命令来自 spec，由 dispatcher 执行并回传输出）+ 读文件 + rubric。上一版「只读 bash 尽力而为」的补丁因此消失：它的能力面是可枚举的，验证过程可审计。
- **`evidence` 必须非空且可定位**（文件路径 / 输出锚点）。空 evidence 的 `pass` = `invalid`，防止「无凭据放行」。
- **破坏性检验是必填项**（v2.1）：除 pass/fail 外，每次都要回答「这条 check 能被什么廉价方式骗过」（不写代码能不能过？删文件能不能过？）。找得到就返 `check_too_weak` + 可执行补丁，dispatcher 走 `amend` 修 check 而不是修代码——这是对抗 §五.4 作弊的第二道防线。
- **`proposedClause` 必须有回路**（v2.2）：`check_too_weak` / `spec_gap` 带的补丁不能「提完就 park」。dispatcher 收到后先**自己执行新 check**（同 §五.6 的 runner），把红/绿与用例数回给同一验证者做一次确认（单次往返，不循环），确认后才落 `specRev+1`。没有这一步，「提议」与「推进」之间就断了一截。

## 九、keel 侧装配：三个扩展点

不给引擎加分支的前提下，Profile 里就一行 `insert`（形状照 `buildKeelProfile()`）：

```ts
{
  source: "auto-mode",
  insert: [
    createAutoPromptSlots({ role: "executor" }), // PromptSlot：角色契约 + digest 占位（host 闭包读 state）
    createAutoPromptSlots({ role: "verifier" }),
    createSpecWriteGuard({ specPath }),          // Middleware：执行层写 spec 一律拒
    createAutoTools({ runner }),                 // ToolSource：run_check / record_decision
  ],
}
```

- **digest 走槽位渲染**，不做「渲染后文本再解析」（[`agent-rules.md`](agent-rules.md) §二 的禁令）；槽位 `render()` 是生产者，直接读 `fold(plan)`。
- **`spec-write-guard`**：`tools.use()` 洋葱链，对 `capabilities` 含 `fs:write` 的调用检查参数路径，命中 `specPath` 拒绝（路径判定走 `path-boundary.ts` 的 `isInsideRoots`，禁 `startsWith("..")` 形态的第二份）。`exec` 类工具无法拆解命令意图 → 只做「工作目录不在 spec 目录」的粗门 + 审计，并**如实说明这是尽力而为，不是安全边界**。
- **工具文案**（`run_check` / `record_decision`）：描述单源进 `server/core/contracts/tool-descriptions.ts`；`description` 只写做什么与边界（≤600 字符、纯英文）、`promptSnippet` 只写何时触发（≤80）、`promptGuidelines` 只写调用顺序与禁令。若这两个工具要进设置开关，再补 `server/core/contracts/tool-catalog.ts:25` 的 `AGENT_TOOL_CATALOG`（`server/tool-manager.ts` 只是 `export *`）+ 真实挂载点 + `tests/unit/tool-registration.test.ts` 对照表（三处联动，缺一处就是死工具）。
- **`run_check` 与 dispatcher 的 gate 走同一个 check runner**（同一份超时 / 截断 / env 白名单 / 网络关 / deny 表 / 用例数判据，§五.6），runner 本体在 `server/auto-mode/checks.ts`（它要 spawn 子进程，不能住在 `server/core/*/domains`）。两条路径各写一套 = 验证者看到的输出与判定依据不一样。
- **策略**：executor = `disabled: ["spawn_subagent","cancel_subagent","ask_user_question"]`；verifier = 其上 + `readOnlyOnly: true`。三个会话 `cwd` 必须相同（同一 worktree），模型可分别配置（验证者用便宜模型）。
- **提示词槽顺序**：`auto.soul`(10) → `auto.role.<role>`(20) → `auto.digest`(30) → 工具 guidelines（引擎追加）。

### 9.1 生命周期：一次 run = 一个 `Scope`（cordis 语义，不引生态）

装配不只是“插四条插件”，还有“谁来收尾”。全自动模式的生命周期风险全部集中在这一点：四个角色会话、监听、check 子进程超时、worktree 监视、预算计时器——分散写在 runner 里就必然漏一处（漏一个定时器 = 一个僵尸 run）。

用仓库已有的 `server/core/runtime/scope.ts`（零依赖、前后端同一份）：

```ts
const runScope = new Scope(parentScope, `auto:${runId}`);
runScope.effect(() => () => sessions.disposeAll());          // 四个会话
runScope.effect(() => () => checks.killAll());                // 子进程
runScope.on("turn_end", onTurnEnd);                          // 随 scope 解绑
runScope.setTimeout(...);                                    // 定时器也是 effect
runScope.dispose("cancelled" | "exhausted" | "executor_lost"); // 同一个 teardown，只是 reason 不同
```

三条纪律（分别对应一份已有文档的教训）：

1. **`inject` 只用在 `ports.ts` 一局**（`checks` / `git` / `sessions` / `clock` / `dataDir`），不铺到 `pure/` 内部模块——[`universal-cordis.md` §4.1](architecture-universal-cordis.md) 已否决「把已单源的逻辑再包一层插件」，那是间接层净增 + `dispose` 顺序变成隐式契约。
2. **`bail` 不用于许可判定**（同文 §4.3）：判定仍是 `pure/dispatch.ts` 的纯函数，「现在能不能推进」不交给“多监听器首答即短路”。
3. **`bail` 只做副作用钩子**（例如压缩前后通知、写入 ledger 后的视图重建），且钩子不得反向修改判定结果。

好处很具体：`cancelled` / `exhausted` / `executor_lost` / `mutation_dirty` 四个终态共享一份清理路径；取消时“关会话 → 停子进程 → 撤监听 → 留 worktree 供人看”的顺序也就成了一处可读的代码，而不是四处 `try/finally` 的巧合。

## 十、改动清单（文件级）

| 文件                                                     | 改动                                                                                                                                                                                                       |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keel-engine/src/runtime/session.ts`                     | 新增 `applyCompaction(plan)`（入口判据 = 无 in-flight 模型步）；抽私有 `applyCompactionPlan(plan)`，`compactNow()` + soft-cap 预压 + 溢出重试**三处改调它**（**唯一引擎改动**，无新相位、无新事件）        |
| `keel-engine/src/index.ts`                               | 导出 `CompactionPlan`                                                                                                                                                                                      |
| `server/auto-mode/`（新，一个垂直切片）                  | 12 个实现文件，`pure/`（零 IO 判定）+ `io/`（fs/git/spawn）两格；目录树与行数预算见 §十.1                                                                                                                  |
| `server/keel-engine/keel-profile.ts`                     | 只加一行 `insert`（`auto-mode`），禁另起装配                                                                                                                                                               |
| `server/core/contracts/tool-descriptions.ts`             | 两个新工具的描述单源                                                                                                                                                                                       |
| `server/core/runtime/protocol.ts`                          | `AutoRunStatus`（phase / 当前单元 / attempt / 最近 verdict / 压缩次数 / **`parkCards: ParkCard[]`**，与 `AutoReport.parks` 同类型），全字段可选；守卫 `scripts/check-protocol-sync.mjs`                    |
| `web/src/components/AutoBar.tsx`（新）                   | 入口 + 相位 + 单元图 + 「打开执行/验证会话」+ 问题卡 + 压缩计数                                                                                                                                            |
| `server/core/runtime/domains/goals/round-metrics.ts`（新） | 从 `server/goal-run-rounds.ts` 抽出**不依赖宿主**的纯函数（verdict 解析 / 停滞同错 / 轮次预算）；`server/goal-run-rounds.ts` 改为 re-export（照 `server/snapshot-channel.ts` 形态），auto 与 goal 双侧同调 |
| 判定口径                                                 | 消费 `server/core/runtime/domains/goals/round-metrics.ts`，不新增第二份不等式；**禁 `server/core/*` 反向 import `server/*`**                                                                                    |

### 10.1 一个新目录：`server/auto-mode/`（垂直切片）

纯判定与 IO **同住一棵树、只分两格**：一个能力 = 一个文件夹；`pure/` 的「零 IO」靠目录约定 + 单测守，不靠跨树。唯一必须外置的是协议类型（`web` 只能经 `server/core/runtime/protocol.ts` 读）。

```
server/auto-mode/
├── index.ts            出口：registerAutoModeRoutes + createAutoPluginSource        ≤ 80
├── ports.ts            AutoPorts（checks/git/sessions/clock/dataDir）——唯一注入面   ≤ 60
├── pure/               零 IO、零 spawn、可单测
│   ├── spec.ts         解析 + 校验 + 清单生成（含 negative/rubric 配额）             ≤ 500
│   ├── plan.ts         plan-types + ledger-events + fold(events, spec)              ≤ 450
│   ├── digest.ts       确定性投影 + 不增长断言                                       ≤ 250
│   ├── dispatch.ts     两张判定表 + breaker（纯函数，禁 if 森林）                     ≤ 400
│   └── prompts.ts      三组 PromptSlot 文本                                           ≤ 100
├── io/
│   ├── stores.ts       run 目录 / 原子写 / 排他 append / evidence 内容哈希寻址        ≤ 350
│   ├── ledger.ts       append → fold → 渲染 plan.json / decisions.md / spec.md       ≤ 250
│   ├── guard.ts        spec 写保护中间件 + frozenFiles 哈希计算与比对                 ≤ 200
│   ├── checks.ts       runner + reporter 解析 + successMarker（env 白名单/deny/截断）  ≤ 450
│   ├── mutation.ts     三态反证 + 兵头 + restore                                     ≤ 250
│   ├── sessions.ts     四会话生命周期 + 模型路由 + ToolPolicy                        ≤ 300
│   └── run.ts          runner（相位推进）+ writer-token + per-unit commit            ≤ 550
└── routes.ts           start / status / answer / cancel                               ≤ 200
```

合计 ≈3300 行。600 行红线理论最少 6 个文件，按职责取 12 个；不按「横切关注点」铺一层——**低耦合的度量是越界边数，不是目录数**。离开这个切片的路，只有 5 条，每条 1~3 行：

1. `keel-engine/src/runtime/session.ts` + `index.ts` —— `applyCompaction`
2. `server/core/runtime/protocol.ts` —— `AutoRunStatus` / `ParkCard`（**唯一必须外置的类型**）
3. `server/core/contracts/{tool-names,tool-descriptions,tool-catalog}.ts` —— 工具三处联动
4. `server/keel-engine/keel-profile.ts` —— 一行 `insert`
5. `server/index.ts` —— 一行 `registerAutoModeRoutes(app, dataDir)`

## 十一、失效矩阵与无人值守语义

| 场景                            | 检测点                                            | 处理                                                                                                                           |
| ------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 执行会话被关 / 进程重启         | 每步前 `hasSession`；**`fold(ledger)` 重建 plan** | `transcriptFor` 重开同一转录续跑；读不回 → `blocked(executor_lost)`；`plan.json` 与 fold 不一致 → 以 fold 为准覆盖             |
| 验证者输出非 JSON / 无 evidence | 解析失败                                          | 重试一次 → 仍失败 `park(verdict_unavailable)`（绝不默认 pass）                                                                 |
| 单元反复不过                    | `attempt >= maxAttempts`                          | `park` 并继续无依赖单元；全部跑完仍有 park → 出报告（含问题卡）                                                                |
| 角色轮超时                      | `unitDeadlineMs` / `verifyDeadlineMs`             | `abort()` → 计入同错计数；验证超时按 fail +「审查超时」                                                                        |
| spec 不完备被发现               | 验证者 `spec_gap`                                 | `amend`（只能加/拆）→ `specRev+1` → 只重算指纹变的单元；>3 次则 park                                                           |
| digest 渲染异常 / 预算不足      | 纯函数断言 + 长度检查                             | 裁剪顺序固定（先裁最近决策 → 再裁证据摘录），**永不裁当前单元验收与未解决错误**；仍超则回退机械压缩                            |
| 压缩后仍超上限                  | `shouldCompact` 为真                              | 引擎机械压缩兜底，ledger 记 `compaction{fallback:true}`                                                                        |
| 审批规则未命中且需人工          | `predecide` 返回 null                             | 无人值守：该单元 `park(awaiting_approval)`，**不挂起**（对标 [`unattended-operation.md`](unattended-operation.md) §4.1）       |
| 用户 Stop / 取消 run            | 代次（generation）自增                            | abort 当前角色 → `cancelled` → 关全部会话 → 保留 worktree 供人工查看                                                           |
| 用户中途 steer 到执行层         | `submit(text, "steer")`                           | 允许（人机协作），但**不改变**轮次与预算                                                                                       |
| 两个并行单元撞同一文件          | 派单前按 `files` 求交 + `claim_files`             | **只预警、不并行**：写写永不并行（I2），提醒人这两单元在动同一块地方                                                           |
| 预算耗尽                        | `rounds/墙钟/token`                               | `exhausted` + 报告；保留 spec/ledger，可增量预算续跑                                                                           |
| `exit 0` 但没跑过用例           | `checks-report` 的用例计数（`reporter: json`）    | 判失败（不是通过）→ `rework`；三种伪造（`-t` 空筛 / `--passWithNoTests` / 空壳测试）都归这一行                                 |
| 变异反证未红                    | `mutation.ts` 的 advance 前三态反证               | `park(check_too_weak)` → `amend`（只修 check）+ 该单元重跑；变异点、三态结果与算子名进 evidence                                |
| 反证后还原失败 / 工作区脏       | `try/finally` restore + `git status` 干净检查     | `park(mutation_dirty)`，**停止推进**（脏工作区上产生的一切证据不可信），保留现场供人查                                         |
| check 目标文件 / 测试配置被改   | `frozenFiles` 哈希比对                            | `park(check_tampered)` → `amend`；执行者的改动留在尝试分支供分析                                                               |
| 验收命令命中 deny 表            | check runner 的 deny 表                           | `park(check_denied)` + 问题卡（给命令全文，等人放行或重写 spec）                                                               |
| 崩溃在「落账后、执行前」        | ledger 有 `unit.dispatch` 无终态事件              | 重放时按 `aborted` 收尾并 `attempt+1`（**推进就写在这里**）——at-least-once + 幂等键 = `unitId+attempt`；其它路径只读 `attempt` |
| 终局 G2 审查与机械门不一致      | G2 advisory 结果 vs G1/G3                         | **不影响 `done`**：写进报告「待你复核」清单（同 rubric），不 park、不阻塞交付                                                  |
| 用户中途改目标                  | 新 `goal` 输入                                    | `re-scope`：`specRev` 大版本，保留已完成单元与 decisions；冲突单元标 `stale` 等人确认                                          |
| 并行重叠判定误判                | 派单前 `files` 求交 + `dependsOn`                 | 撞车即退回串行（宁可慢，不可丢改动）                                                                                           |

## 十二、里程碑与验收

| 阶段 | 内容                                                                                                                            | 验收                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1   | `applyCompaction(plan)` + 私有 `applyCompactionPlan()` 三处收敛                                                                 | `tests/unit/keel-engine-compaction-plan.test.ts`：**有 in-flight 步时拒 / 结束后（即使相位已因 `drainFollowUp` 变 `running`）可调**、`keptMessages` 顺序、三处路径产出同形、`no_gain` 不应用、重放等价                                                                                                                                                                                                  |
| M2   | `pure/spec.ts` + `pure/digest.ts` + `io/checks.ts`                                                                              | `tests/unit/auto-spec.test.ts`（versioned-doc 四态、缺 check 必拒、`negative` 与 `rubric` 配额、**`frozenFiles` 清单生成且无 IO**、amend 只许加）、`auto-digest.test.ts`（逐字节确定性 + 相关性选决策 + 不增长断言）、`auto-check-runner.test.ts`（超时 / 截断 / env 白名单 / deny 表 / **0 用例判失败**）、`auto-check-mutation.test.ts`（三态必红必绿 + 确定性 + 兵头 + 还原失败 → `mutation_dirty`） |
| M3   | `pure/dispatch.ts` 两张判定表                                                                                                   | `tests/unit/auto-dispatcher.test.ts`：按判定表笛卡尔积断言每格有结论（含 `check_tampered` / `check_too_weak`）；单调信号用例                                                                                                                                                                                                                                                                            |
| M4   | `io/run.ts`（runner + writer-token）+ `io/sessions.ts` + `io/ledger.ts`（假会话脚本化）                                         | `tests/unit/auto-runner.test.ts`：advance / rework / spec_gap→amend / attempt 用尽→park 续跑 / 预算耗尽 / 取消代次；`auto-ledger-fold.test.ts`：**fold 确定性 + 重启仅凭 ledger 重建 plan + 磁盘 plan 损坏被覆盖**；`auto-report.test.ts`：`parks` 与 `parkCards` 同类型同源                                                                                                                            |
| M5   | keel 真实装配（`index.ts` + `ports.ts` + 一行 `insert`）+ worktree 隔离 + `io/guard.ts` + 每单元 commit + 写者令牌 + 对抗性复核 | `tests/unit/auto-spec-write-guard.test.ts`（spec 写保护 + **`frozenFiles` 哈希在 `guard.ts` 算与比**）、`auto-check-freeze.test.ts`、`auto-writer-token.test.ts`、`auto-scope-dispose.test.ts`（scope 收尾：取消/超时/会话丢失后无残留 effect）；真模型冒烟：小目标端到端（U1 过、U2 返工一次通过、一次 `check_too_weak` → amend）                                                                      |
| M6   | 终局 G1/G3（机械门）+ G2 advisory + 报告 + 问题卡                                                                               | `tests/unit/auto-final-gates.test.ts`：G1/G3 全过 → `done`（即使 G2 不一致也不阻塞交付）；G1 不过 → 收口单元；`auto-report.test.ts` 报告 schema                                                                                                                                                                                                                                                         |
| M7   | 协议 + AutoBar + i18n；实现后补 `AGENTS.md` §1 一行（`全自动模式 → server/auto-mode/`）                                         | 协议守卫 + `tests/unit/locales.test.ts`                                                                                                                                                                                                                                                                                                                                                                 |

提交前三连验：`npx prettier --write` → `npm run typecheck` → `npx vitest run <相关单测>`。

## 十三、明确不做

- **不在引擎里加 `autoMode` 分支 / 新相位 / 新事件**：唯一引擎改动是 §六.5 那个方法，且它是既有逻辑的显式化。
- **不做「模型写摘要来做压缩」**作为主路径：无法机械证明没丢东西；上下文靠投影。
- **不做「模型自循环编排」**（spawn → wait → 再 spawn）：轮次与停滞口径会同时失真。
- **不做「验证者自由 bash」**，也不做「审查者兼执行者」的省 token 方案。
- **不做无 check 的验收项**、不做「验证者判不了就默认通过」、不做「spec 被悄悄放宽」。
- **不 push、不自动合入主分支**：允许自动 commit 到 run 自有分支（per-unit commit 是 I5 的实现手段）；合入由人决定。
- **不把 ledger 当数据库**：append-only 事件流，真值始终是「spec + 工作区实际状态」。
- **不做多 agent 议会投票**（G2 双 reviewer 只是**给人看的第二意见**，不是判定门，§七.3）、**不做跨 run 的知识图谱**、**不自研沙箱**（worktree + 现成 `ExecutionBackend` 边界够用）。
- **不做写写并行**（I2 硬单写者）：`files` 只作语义冲突预警，不作为并发许可。
- **不让 spec 入仓库**（固定住 run 目录）：入仓就与「工作区干净 + 每单元 commit + 哈希校验」三件事互斥；要 diff 入库就交付时人决定。
- **不让模型写终局否决**：`done` 只由 G1+G3 机械门定义，否则「机械判据」在最后一米失效。
