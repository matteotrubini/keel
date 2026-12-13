# 独立引擎 `keel` 目标形态（纯净设计稿）

> **定位**：**设计稿，尚未落地**。本文件只回答一个问题——如果要把 `keel` 引擎做成「最纯净、最完美」的形态，边界、契约与校验该怎么定。落地代码仍是现状。
> **与既有文档的分工**：[`architecture-keel-engine.md`](architecture-keel-engine.md) 记**已落地**的内核（DSH 式微内核 + Pi 式运行态原语 + P1–P4 阶段表）；[`architecture-keel-engine-meter.md`](architecture-keel-engine-meter.md) 记计量模型。本文件记**目标形态、六条不变量与迁移路线**——实现与本文冲突时，以本文为准去改实现，而不是反过来改本文。
> **关联**：[`single-source-remediation.md`](single-source-remediation.md)（同能力多份实现清单） · [`tool-context-budget.md`](tool-context-budget.md)（上下文预算） · [`root-cause-boundaries.md`](root-cause-boundaries.md)（异步归属） · [`agent-rules.md`](agent-rules.md)（红线细则）

---

## 一、现状：三处结构性偏差

内核方向是对的（微内核 + 端口 + effect 作用域），偏差几乎全部长在内核**外面**：

| 症状                                                                                | 事实源                                                                                                                                                                                          | 根因                                                                 |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 宿主 26 件内置工具在 keel 会话里全缺，且**无声无息**                                | ~~`server/keel-engine/keel-driver.ts` 声明 `mcpTransport: "none"`；`server/universal/universal-session.ts` 因此不组 `buildInternalMcpTools()`~~（**已落地 P5**：`setInternalTools` 进程内通道） | 宿主工具走「MCP 桥」这一条路，没有第二条进程内通道；缺了就只是少能力 |
| 能力位与实际打架（`planMode` / `delegateMode` / `steer` / `softCap` / `lazyTools`） | ~~`server/core/runtime/engine-capabilities.ts` 的 keel 手写能力表~~（**已落地 P6**：`CAPABILITY_RULES` 判据表 + `server/keel-engine/keel-capabilities.ts`，首轮后按注册面自动变真）             | 能力位是「声明」，不是「注册的投影」                                 |
| 产品能力散落成引擎专属代码（计划/委派/审批/子代理/证据外置）                        | `server/core/runtime/app/*`（pi 内核） vs. `server/keel-engine/keel-driver.ts`（keel 适配层，**821 行**，P46 后；已外移 12 个模块）                                                             | 每个引擎各写一遍"模式"，而不是把模式拆成可复用的三个扩展点           |

派生问题（同源）：~~`keel-engine/src/backends/local.ts` 无路径边界~~（**已落地 P7**）；~~`server/engine-probe.ts` 把版本硬编码成 `0.1.0`~~（**已改读 `VERSION`**）；~~`keel-driver.ts` 里另抄了一份工具描述表~~（**已落地 P47**：描述单源 `server/core/contracts/tool-descriptions.ts`，引擎插件与宿主兜底同读）；**仍存在**：`keel-sessions/*.jsonl` 与 pi 转录不互通——改为靠导入管线桥接（见 §六.3 修订）。

---

## 二、三条公理

1. **引擎 = 纯回合状态机 + 效应作用域**。它认识的世界只有八个端口；不认识 fs、网络、Node 全局、`dataDir`、Bot、画布、WebUI。
2. **一切能力从注册推导，不从声明推导**。能力位是 `host.dump()` + 注册面的纯函数投影——「说谎的开关」这一类 bug 应当结构性不存在。
3. **转录 = 不可变事件日志，投影可重放**。恢复 / 分叉 / 编辑 / 压缩都是「重放 + 追加」，不是「改内存再序列化」；换引擎＝换投影，不是换存储格式。

由此推论出一条最省事的规则：**产品功能只能通过三个扩展点进入引擎**——`ToolSource`（工具）、`PromptSlot`（提示词槽）、`Middleware`（洋葱拦截）。`计划模式 = 写门禁 Middleware + 模式 PromptSlot + plan_update 工具`，`审批 = 一个 Middleware`，`证据外置 / obs = post-tool Middleware`，`子代理 = 一个工具`。**不许**再为某个模式在引擎里加分支。

---

## 三、目标架构

```mermaid
flowchart TB
    subgraph L4["宿主层（唯一认识产品的地方）"]
        WEB["Web / WS"]
        CLI["CLI"]
        BOT["Bot / 定时 / 无人值守"]
        WEB --> ADP
        CLI --> ADP
        BOT --> ADP
        ADP["通用 PortsDriver（一份，所有引擎共用）"]
    end

    subgraph L3["产品能力 = 三个扩展点组合（不属于引擎）"]
        T["ToolSource：宿主 26 件 + 插件 + MCP"]
        M["Middleware：审批 / 写门禁 / 证据外置 / 审计 / 上下文打包"]
        P["PromptSlot：计划 / 委派 / 技能 / 上下文文件"]
    end

    subgraph L2["keel-engine（纯运行时）"]
        SM["Session 状态机"]
        LOOP["TurnLoop"]
        REG["ToolRegistry"]
        TR["TranscriptStore"]
        SM --> LOOP
        LOOP --> REG
        TR --> SM
    end

    subgraph L1["微内核"]
        HOST["PluginHost：provide / inject / effect / profile / dump"]
    end

    L0["ModelTransport ← 唯一 import @earendil-works/pi-ai 的地方"]

    ADP --> L2
    L3 --> L2
    L2 --> L1
    LOOP --> L0
```

---

## 四、八个端口

引擎与外界之间的**全部**通道。全部可注入、全部有 fake（测试不碰真 fs / 真网络 / 真时钟）。

| 端口               | 契约要点                                                                                                                                       | 宿主实现                                                                                             | 今天的反例                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `ModelTransport`   | 流式补全、工具参数校验、上下文溢出判定                                                                                                         | 宿主全权（provider / OAuth / payload 覆盖 / 模型管理页同一份）                                       | `keel-engine/src/transport/pi-ai-transport.ts` 平行读 `models.json` |
| `ExecutionBackend` | 读写 + 执行，**强制路径边界**                                                                                                                  | local / ssh / sandbox 同接口                                                                         | 只有 local，且 `resolvePath` 不限边界                               |
| `ToolSource`       | 工具清单（含 exposure / readOnly / 能力声明）                                                                                                  | `server/tool-bridge-host.ts` + 插件 + 项目 MCP                                                       | keel 只拿到插件与 MCP 工具                                          |
| `PromptSlot`       | 结构化槽位，禁解析渲染文本                                                                                                                     | 宿主 prompt-composer（已是单源）                                                                     | ——                                                                  |
| `Middleware`       | 洋葱拦截：审批、写门禁、审计、证据外置、上下文打包                                                                                             | 宿主规则库 + `server/approval-audit.ts`                                                              | 审批写成引擎插件，规则库留在 pi 侧                                  |
| `TranscriptStore`  | append-only、`schemaVersion`、单写租约；**`fork?` 是可选能力**（宿主侧「从这轮分叉」依赖它，缺失即降级返回空，而不是换了存储才发现按钮没反应） | `keel-native`（`runtime/transcript.ts`）/ 内存                                                       | ~~端口缺 `fork`~~（**已落地 P48**）                                 |
| `EventSink`        | 唯一可观测出口（`TurnEvent` 流），快照由纯投影推导                                                                                             | 宿主快照通道                                                                                         | driver 里逐条手调 sink，没有可重放投影                              |
| `Clock` / `Id`     | 时间与 id 注入，保证重放确定性                                                                                                                 | **已落地 P11**：`runtime/clock.ts`（`Clock` / `IdFactory`，`Transcript` 与 `AgentSession` 可选注入） | ~~重放不可复现~~                                                    |

**清单单源**：`keel-engine/src/ports.ts`（`KEEL_PORTS` 八条 + `INTERNAL_SERVICES` 例外，`compactor` 登记为内部协作服务——它的模型调用仍走 `ModelTransport`，不另开通道）。守卫 `tests/unit/keel-engine-ports.test.ts` 会比对本文档的名称：改端口名必须两处一起改。

**容器面**：`ServiceMap`（`transport` / `execBackend` / `tools` / `promptComposer` / `compactor`）里的每个键都必须被某个端口认领或登记为内部协作服务；插件 `requires` 只能引用已认领的键。

---

## 五、六条不变量（每条都要有可执行守卫）

| #   | 不变量                                                                                                                                                                                                                                                                                                                                                                                                 | 守卫（`tests/unit/`）                                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **IO 只能住在端口的实现里**（**已落地 P12**）：`kernel/` 与 `runtime/` 不 import `node:fs` / `node:child_process` / `node:net`（`runtime/transcript.ts` 是 `TranscriptStore` 端口实现，允许 IO）；项目上下文发现已搬出 runtime，端口为 `PromptContextSource`（宿主可换实现）。`transport/pi-ai-transport.ts` 读 `models.json` 属端口实现内部行为（宿主可注入 `models` 覆盖），模型管理单源仍是宿主的事 | `keel-engine-kernel.test.ts`（目录白名单 + 上下文发现位置）                                                                                                                                                                                                           |
| 2   | **端口闭合**（**已落地 P13**）：对外通道恰好八个（清单单源 `keel-engine/src/ports.ts`）；新增第九个通道必须先改清单与这条守卫；容器面 `ServiceMap` 的每个键都被端口认领或显式登记为内部协作服务（`compactor`），插件 `requires` 只引用已认领键                                                                                                                                                         | `keel-engine-ports.test.ts`（清单 8 条 + 文档同名 + ServiceMap 双向覆盖 + requires + 非 service 契约导出 + 实现路径存在）                                                                                                                                             |
| 3   | 权限改 `capability × resource`（**已落地 P15/P16/P27**）；`ExecutionBackend` 强制边界（✅ P7）                                                                                                                                                                                                                                                                                                         | 越界写被拒（✅）；只读判定单源（✅）；审批按 `(capability, resource)` 匹配（✅ 宿主规则库 P27 已迁）；`remoteSsh` 能力位由 backend 推导（✅ **P52 已接真实 SSH 载体**）；`sandboxes` ✅ P55（沙盒载体：文件锁副本内、执行拒绝；与宿主「无 OS 隔离不得执行」同一红线） |
| 4   | **单一投递门**（**已落地 P8**）：`deliveryMode(phase, kind)` → `run / steer / queue / reject` 是唯一判据（沿用宿主门 `domains/turns/gate.ts` 的语义），`steer` 只是其中一格；steer 一旦回执必须在本轮结束前送达（收尾排空 + 续一步）                                                                                                                                                                   | `keel-engine-delivery-gate.test.ts`（5 相位 × 3 类型全组合 + 四种结论的真实会话）                                                                                                                                                                                     |
| 5   | 子代理升格为一等 session（✅ P19）；计划 / 委派模式改写成「中间件 + 槽位 + 工具」组合（✅ P9/P20）                                                                                                                                                                                                                                                                                                     | 两个模式开关对**所有**引擎同时生效（✅）；手写能力表已清（✅ P6）                                                                                                                                                                                                     |
| 6   | **重放等价**（**已落地 P10**）：同一份事件日志 + 同一批注入的 clock/id，`replay(log)` 与实时运行得到逐字节相同的消息投影与计量快照。`Clock` / `IdFactory` 端口已落地 P11（`runtime/clock.ts`），时间戳与 id 都不再取自全局                                                                                                                                                                             | `keel-engine-replay.test.ts`（实时 vs 离线逐字节 + 压缩/分叉形状）+ `keel-engine-determinism.test.ts`（同脚本两次运行日志逐字节相同）                                                                                                                                 |

---

## 六、七条关键设计决策

1. **产品功能降级为三个扩展点的组合**（§二 的推论）。收益：任何引擎只要装配了这三个扩展点，就自动拥有全部产品能力；不再出现"pi 有计划模式、keel 没有"。
2. **工具只有一张表，住在契约包里**。`server/core/runtime/tool-catalog.ts` 自述"属于内核、纯数据"，却埋在 pi 包里，于是 `keel-driver.ts` 又抄了一份描述表。新建 `server/core/runtime-contracts/`（零 IO、零进程、纯数据 + 纯函数）：`tool-names` / `tool-catalog` / `engine-capabilities`（类型 + 推导）/ `path-boundary` / `delivery-mode` / `transcript-schema` / 两引擎共用的 protocol 类型。配置页、工具门控、工具桥、引擎适配器全从它取。
3. **转录用事件日志 + 适配器，而不是自有 jsonl**（**已按现实修订**）。同一份 `TranscriptStore` 契约下有 `memory`（测试）与 `keel-native`（`runtime/transcript.ts`，带租约、`schemaVersion`、`fork`）两个实现；**`pi-jsonl` 适配器已删除（P30）**——直读 pi 私格式会让 keel 永久背负它。老 pi 对话改走**导入管线**（`server/conversation-import/engines/pi.ts`，有界读头 64KB、按文件名排序、版本不认识时跳过或明确报错），转成 keel 会话后可直接续聊。取舍：代价是「首读要转一次」，收益是引擎侧不再认识 pi 格式。`会话搜索 / 导入导出 / 证据回读 / 上下文恢复` 全部只依赖契约。
4. **权限以「能力 × 资源」建模，不以工具名建模**。工具声明 `capabilities: ["fs:read" | "fs:write" | "exec" | "net" | "spawn"]`；`ExecutionBackend` 是唯一执行载体并强制路径边界（`server/core/runtime/path-boundary.ts` 提为契约包单源）；审批规则匹配 `(capability, resource)`。收益：规则库 / 预设 / 审计天然引擎无关；只读自动放行不再靠每个工具手写 `readOnly`；ssh / sandbox 只是换 backend，`remoteSsh` / `sandboxes` 能力位自动为真。
5. **子代理是一等 session**。同内核、独立 `TranscriptStore`（落盘）、独立计量、父子边写在日志里、事件带 `parentSessionId`。于是侧栏卡片 / 模板 / 工作树隔离 / 预算 / `communicate` / 移交 / 完成通知全部复用同一套，不必每引擎一套。
6. **宿主适配层收敛成一份 `PortsDriver`**（**目标未达，已修订为分阶段**）。终局目标仍是「接一个引擎 = 绑八个端口，零业务代码」；现实是「`BaseAgentDriver` 基类 + 每引擎胶水」：`keel-driver.ts` 641 行（起点 1017，已外移 18 个模块）、`acp-driver.ts` 1902、`durable-driver.ts` 652。**不设行数目标**，也不设「驱动消失」的期限：要守的是**能力全走端口 + 装配只有一处 + 不出现第二份文案**（理由见 [`architecture-keel-prompt-ownership.md`](architecture-keel-prompt-ownership.md)；行数从来不是这类适配层的有效指标）——四个引擎的差异主要在**事件形状与命令面**，`acp-driver` 的 1902 行多半是协议翻译而非业务代码，硬并成一个适配器会把差异压进 `if`。
7. **零特权装配**（**已落地 P56**）。CLI / Web / Bot / 测试走同一个入口：`createKeelEngine(ctx, runtime)`（或从已有计划 `startKeelEngine(plan, runtime)`），宿主只能用 `ProfilePatch`（`insert / disable / replace`）覆盖；`startKeelHost` 收进入口之后（守卫：`server/**` 不再直接引用它）；`host.dump()` 是运行时自省的唯一真相，直接喂设置页的「引擎插件树」。

---

## 七、落地步骤与验收

| 步  | 动作                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 验收                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 抽 `server/core/runtime-contracts/`（纯数据 + 推导函数），pi 与 keel 一起改读                                                                                                                                                                                                                                                                                                                                                                                       | 第二份工具描述表消失；`deriveCapabilities` 单测绿；`host.dump()` 与设置页工具清单逐项一致                                                                                             |
| 2   | 定八个端口契约（✅ P13）；`PortsDriver` 降级为阶段目标：**能力全走端口，不设行数目标**                                                                                                                                                                                                                                                                                                                                                                              | 能力全走端口（行数不作验收项）；宿主 26 件内置工具在 keel 可用（✅ P5）；`MissingToolError` 负向用例通过（✅）                                                                        |
| 3   | 权限改 `capability × resource`；`ExecutionBackend` 强制边界（**边界已落地 P7**）；**工具能力声明已落地 P15 + P16**（`ToolDef.capabilities` + `isReadOnlyTool` 单源；内建工具不再写 `readOnly`，计划模式 / 审批门禁 / 并行判据全部由能力推导）；仅有外部工具（MCP / 宿主）保留 `readOnly` 外部声明；宿主审批规则库仍按工具名匹配，待迁移到 `(capability, resource)`；ssh backend ✅ P52 / sandbox backend ✅ P55（IO 受限 + exec 具名拒绝，OS 隔离 runner 留注入点） | 越界写被拒（✅）；只读判定单源（✅ P15）；`remoteSsh` / `sandboxes` 能力位由 backend 推导而非手写（✅ 判据已有，待真实载体）；审批按 `(capability, resource)` 匹配（⏳ 待宿主规则库） |
| 4   | `TranscriptStore` 实现（**已修订**：内存 + keel-native；**`pi-jsonl` 不再直读**，老对话走导入管线）                                                                                                                                                                                                                                                                                                                                                                 | 老 pi 对话经**导入管线**进入 keel 并可续聊（✅ P30/P40）；`unified-sessions-bootstrap` 仍需引擎特例（未动）                                                                           |
| 5   | 子代理升格为一等 session；计划 / 委派模式改写成「中间件 + 槽位 + 工具」组合（**计划模式已落地 P9**：`plugins/plan-mode.ts` + 提示词槽 + `setPlanMode`；委派模式待做）                                                                                                                                                                                                                                                                                               | 两个模式开关对**所有**引擎同时生效；清掉 `DEFAULT_KEEL_CAPABILITIES` 手写表                                                                                                           |

**先写验收装置，再写实现**（**P51 / P53**）：跨引擎一致性只验**对外契约**——工具清单（名字 + schema）、`deliveryMode` 四态、审批决策。引擎内部的计量口径、投影实现、子代理账本各自正确即可，不做等值断言。

| 契约面                           | 状态         | 落点                                                                                                                                                                                 |
| -------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 工具清单（名字 / schema / 描述） | ✅ P51       | `engine-conformance.test.ts`（keel 真实 registry ↔ 契约表）                                                                                                                          |
| 投递四态                         | ✅ P8 + P43  | `delivery-semantics.test.ts`（四结论 + 宿主门态↔引擎相位同构 + live-delivery 三路）                                                                                                  |
| 审批决策                         | ✅ P27 + P53 | `engine-conformance.test.ts`（能力推导只读、deny 压过 allow）+ `engine-conformance-approval.test.ts`（真实会话：deny 不弹窗且真没写盘 / allow 真执行 / 无规则要弹窗 / 只读永不弹窗） |

跑不过就是差距，不再靠人肉盘点。契约层之外（内部计量 / 投影 / 子代理账本）由各引擎自己的守卫覆盖。

---

## 八、明确不做（避免把「纯净」做成过度设计）

- **不自己写 LLM 协议层**：继续锁 `@earendil-works/pi-ai`，全仓只留一个 import 点。
- **不实现完整 Cordis**：现有约 430 行微内核够用，不加反射 DI / AOP / 动态热更。
- **不做插件市场协议**：插件只贡献 `ToolSource` / `Middleware` / `PromptSlot` 三样，pi 扩展格式交给兼容适配器。
- **引擎内不做 UI / 快照 / 帧格式**：快照投影归宿主，并复用既有 `server/snapshot-channel.ts` 单源。
- **Middleware 只做工具级洋葱**（修订）：`ToolMiddleware` 包在**工具调用**周围（审批 / 写门禁 / 审计都在这一层）；「上下文打包 / 证据外置」归宿主（`server/soft-cap.ts` + 提示词槽），**不**在引擎里加轮级/消息级拦截。理由：轮级拦截会把投递与压缩语义拉进引擎，违反 §八 的另一条。
- **不为「模式」在引擎里加代码**：任何新模式先问"能不能拆成工具 + 槽位 + 中间件"。

---

## 九、术语

| 词         | 含义                                                                   |
| ---------- | ---------------------------------------------------------------------- |
| 端口       | 引擎与外界之间唯一允许的通道（见 §四）                                 |
| 扩展点     | 产品功能进入引擎的三个入口：`ToolSource` / `PromptSlot` / `Middleware` |
| 推导能力位 | 由注册面计算出的能力集，替代手写声明（见不变量 3）                     |
| 重放等价   | 同一事件日志重放得到同一投影（见不变量 6）                             |
| 适配器     | 同一契约的实现变体（`TranscriptStore` / `ExecutionBackend` 各有多个）  |
