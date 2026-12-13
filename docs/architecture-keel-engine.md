# 独立引擎 `keel` 架构方案（基于 `@earendil-works/pi-ai`，不动现有 `pi` 引擎）

> **定位**：作为独立新引擎 `id: "keel"`（显示名 `Keel`）并列接入，**当前 `pi` 引擎与 `server/core/runtime/` 保持零改动**。
> **核心理念**：**骨架参考 DSH**（极简微内核 + `provide/inject` + `effect` 自动回收 + 声明式 Profile），**血肉参考 Pi**（树形 `.jsonl` 转录 + 流式事件 + 工具暴露分级），底层仅依赖 `@earendil-works/pi-ai` 解决多厂商 LLM 协议问题。
> **源码落点**：独立包 `keel-engine/`（避开已被现有 `pi` 编排层占用的 `server/core/runtime/`），宿主接入层落在 `server/keel-engine/`（参照 `server/durable/` 模式接入 `server/index.ts` 与 `ENGINE_CATALOG`）。
> **目标形态**：本文件只记**已落地现状**；「最纯净形态」的边界、端口、不变量与迁移路线见 [`architecture-keel-engine-target.md`](architecture-keel-engine-target.md)（设计稿，未落地）。

---

## 一、设计目标与非目标

### 目标

1. **零特权宿主**：CLI、Web Server、桌面端、Bot、子代理全部通过同一套声明式 `Profile` 启动，彻底消灭「CLI 有、SDK 没有」的分裂。
2. **严格契约（Fail-Fast）**：显式请求的缺失工具、缺失依赖服务、非法状态迁移一律立即报错，绝不静默吞掉。
3. **原生多会话 / 多角色**：从第一天起支持并发多对话、独立工作区/远程执行载体、受限角色（Bot/沙盒/子代理）、会话退役防晚到喂轮。
4. **底层可替换**：`@earendil-works/pi-ai` 被隔离在单一协议适配层内，未来可无痛替换为任意 LLM SDK。

### 非目标（避免过度设计）

- 不兼容 `~/.pi/agent/extensions` 旧扩展格式，不做旧 `AgentSession` 逐字段兼容层。
- 不照搬完整 Cordis 框架或复杂客户端打包外壳（微内核保持在 ~250 行以内，只保留最有价值的 3 个原语）。
- 不自己从零重写十几家模型厂商的 HTTP/SSE 协议（全部交给 `pi-ai`）。

---

## 二、总体分层架构

```mermaid
flowchart TD
    subgraph L4["L4 宿主层（平等，均通过 Profile 装配）"]
        CLI["CLI Host"]
        WEB["Web / WS Host"]
        BOT["Bot / Subagent Host"]
    end

    subgraph L3["L3 标准能力插件（可插拔 / 可整行替换）"]
        EXEC["ExecutionBackend (Local / SSH / Sandbox)"]
        TOOLS["工具插件 (fs / shell / mcp / tool_search / codemode)"]
        APPROVAL["Approval Middleware (权限审批)"]
        COMPACT["Compactor (上下文压缩)"]
    end

    subgraph L2["L2 Agent 运行态核心"]
        SESS["SessionManager & Phase StateMachine"]
        LOOP["TurnLoop (流式 / 工具调度 / 队列 / 中断)"]
        STORE["TranscriptStore (树形 JSONL + Lease)"]
        TREG["ToolRegistry & Loadout (Strict Fail-Fast)"]
        PROMPT["PromptComposer (结构化槽位)"]
    end

    subgraph L1["L1 极简微内核 (~250 行)"]
        KERNEL["PluginHost (provide / inject / effect / Profile Patch / dump)"]
    end

    subgraph L0["L0 协议反腐层（唯一依赖外部库）"]
        TRANS["ModelTransport (窄口抽象)"]
        PIAI["@earendil-works/pi-ai"]
    end

    L4 --> L1
    L3 --> L1
    L2 --> L1
    LOOP --> TRANS
    TRANS --> PIAI
    L3 -.提供服务/中间件.-> L2
```

### 依赖规则（硬约束）

- **严格单向**：`L4 → L3 → L2 → L1`，只有 `L0`（`keel-engine/src/transport/pi-ai-transport.ts`）允许 `import "@earendil-works/pi-ai"`。
- **核心不认具体实现**：`L2` 只依赖抽象服务接口（`ModelTransport`、`ExecutionBackend`、`TranscriptStore`、`ToolMiddleware`），不直接 `spawn`、不直接读盘、不硬编码某个工具。

---

## 三、核心模块与契约设计

### 1. L0：协议反腐层（`ModelTransport`）

把 `@earendil-works/pi-ai` 锁在唯一文件 `keel-engine/src/transport/pi-ai-transport.ts`，复用它已有的 `createModels`、流式解析、`validateToolArguments`、`isContextOverflow`、`calculateCost`、`providers/faux`（单测用假模型）。

```ts
export interface ModelRef {
	readonly provider: string;
	readonly id: string;
}

export interface StreamTurnRequest {
	readonly model: ModelRef;
	readonly systemPrompt: string;
	readonly messages: readonly CoreMessage[];
	readonly tools: readonly ToolSchema[];
	readonly thinkingLevel?: ThinkingLevel;
	readonly signal: AbortSignal;
}

export interface ModelTransport {
	listModels(): Promise<readonly ModelInfo[]>;
	getModelInfo(ref: ModelRef): ModelInfo | undefined;
	stream(req: StreamTurnRequest): AsyncIterable<StreamChunk>;
	validateToolArgs(tool: ToolSchema, callId: string, args: Record<string, unknown>): Record<string, unknown>;
	isContextOverflow(message: CoreAssistantMessage, model?: ModelRef): boolean;
}
```

### 2. L1：极简微内核（参考 DSH Cordis，保持极小）

只实现 4 个核心原语，不引入重型框架：

1. **服务容器（`provide` / `inject`）**：插件声明依赖的 service key，拓扑排序启动；缺依赖或存在环依赖时启动即报错（fail-fast）。
2. **Effect 作用域（`ctx.effect(dispose)`）**：任何注册（工具、中间件、事件监听、定时器、子进程句柄）都返回 `dispose`，插件卸载、启动失败回滚或会话关闭时自动逆序清理。
3. **声明式 Profile 与覆盖层**：支持 `insert`、`disable`、`replace`（按插件 `id` 整行替换内置能力，例如用 `ssh-exec` 替换 `exec-backend`）。
4. **自省（`host.dump()`）**：随时输出最终生效的插件树、服务表与来源层，供 UI 展示和 CI 守卫断言。

### 3. L2：Agent 运行态核心

#### 3.1 会话生命周期状态机（原生防并发与退役泄漏）

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running : prompt()
    Running --> WaitingApproval : tool requires approval
    WaitingApproval --> Running : approve / deny
    Running --> Compacting : soft-cap / overflow
    Compacting --> Running : drain queued intents
    Running --> Idle : turn settled / aborted
    Idle --> Retiring : close() / dispose()
    Running --> Retiring : force close()
    Retiring --> Retired : effects disposed
    Retired --> [*]
```

- **唯一喂轮出口**：所有入站消息经过 `AgentSession.submit()`，由当前相位唯一裁定（判据只有一份：`runtime/delivery-gate.ts` 的 `deliveryMode(phase, kind)` → `run / steer / queue / reject`）：
  - `idle` → `run`（立即起轮；此时 `steer` 没有可插的对象，等同于开新一轮）；
  - `running` → `steer`（本轮工具完成后注入）或 `queue`（下轮执行）；
  - `compacting` → `queue`（压缩完成后单一排空点放行；连 `steer` 也排队，因为压缩会整体替换消息集）；
  - `retiring` / `retired` → `reject`（**直接拒绝（`SessionRetiredError`，fail-closed）**，绝不静默丢弃或复活会话）。
- **steer 送达保证**：插话可能比模型的最后一步来得晚，所以 `TurnLoop` 在收尾处也要排空一次并续一步——否则 `submit(…, "steer")` 回执的“已投递”就是永远送不到的消息（守卫：`keel-engine-delivery-gate.test.ts`）。

#### 3.2 自研 `TurnLoop`

一轮（Turn）的纯异步执行流程：

1. 通过 `PromptComposer` 按结构化槽位组装 `systemPrompt`（基础角色 + 扩展槽位 + 活跃工具指引，**绝不解析渲染后的文本**）；
2. 通过 `ToolRegistry.resolveActive(policy)` 产出本轮活跃工具集（支持 `direct` / `deferred` / `codemode` / `hidden` 分级）；
3. 调用 `ModelTransport.stream(...)` 消费 `StreamChunk`，实时发射标准 `TurnEvent`；
4. 若 `stopReason === "tool_use"`：
   - 对每个 `tool_call` 执行参数校验；
   - 按洋葱模型穿过 `ToolMiddleware[]`（权限审批 → 真实 `execute`）；
   - 并行执行只读工具（`readOnly: true`）、串行执行有副作用工具；
   - 排空 `steer` 队列并检查 `AbortSignal`；
   - **本轮结束时再排一次**：有插话就落账并续一步（没工具调用的轮次不会再有工具边界）。
5. 若检测到上下文溢出（`ModelTransport.isContextOverflow`）：显式回报 `overflow: true` 交由会话状态机进入压缩。

#### 3.3 树形转录存储（`TranscriptStore`，P3）

- 保留 Pi 的追加写 `.jsonl` + `id` / `parentId` 树结构 + `leafId` 指针；
- 内置版本头（`schemaVersion`）：遇到不认识的新版本格式 fail-closed 拒写；
- 内置写入租约（`TranscriptLease`）：同一转录文件同一时刻只允许一个活跃写者，支持事务性 `fork(leafId)`。

#### 3.4 工具注册表与严格校验（`ToolRegistry`）

- **严格校验不变量**：若某 Profile/会话显式要求启用工具 `X`，但 `ToolRegistry` 中未注册 `X`，**立即抛出 `MissingToolError`**，彻底杜绝静默丢失。
- **动态热切**：运行中随时可调整 `disabled`、`allow`、`promoted`、`readOnlyOnly`，下一轮立即生效，不需要重建会话。

### 4. L3：执行载体抽象（`ExecutionBackend`）

- `fs` 和 `shell` 工具插件只依赖 `ctx.get("execBackend")`；
- 切远程 `ssh://` 或 Docker 沙盒时，只需在对应会话的 Profile 里 `replace: { "exec-backend": sshBackendPlugin }`，所有工具自动透明切换到远程/沙盒，零重复包装代码。

### 5. L3：宿主工具入口（`ToolSource`，P5）

keel 不跑 MCP，宿主工具（WebUI 内置 / 插件 / 项目 MCP）用**进程内 `ToolSource`** 直接进 `ToolRegistry`：

- **一份清单**：宿主侧 `UniversalSession.buildInternalMcpTools()` 是唯一排表；两条运输方式（进程内下发 / 内部 HTTP MCP）读的都是它。
- **一条判据**：驱动声明 `capabilities.inProcessTools`（与 `mcpTransport: "http"` 互斥）——能进程内收就进程内给，否则才开内部 MCP 端点，不会同轮双投。
- **一道门**：`enabled` 与非法的名单在宿主侧的工具桥选单里判完；引擎侧 policy **只**筛引擎原生工具，否则 `toolBridgeByEngine` 与全局设置一边一分叉就会造出「设置页开着、引擎里关掉」的谎。
- **回收**：`keel-engine/src/plugins/host-tools.ts` 的 `sync(entries)` 幂等替换（空清单 = 全部撤下），原生工具同名优先；回合结束宿主下发 `null`，绝不把上一轮清单留成默认值。

守卫：`tests/unit/keel-engine-host-tools.test.ts`（端到端执行 / 重名 / 撤下 fail-closed / 单门禁）与 `tests/unit/universal-markers-and-mcp.test.ts` 第 6–7 例（两条通道逐项同源、互斥、回合结束撤下）。

---

## 四、目录结构

```text
keel-engine/             # 独立自研引擎核心（零依赖 pi-coding-agent / pi-agent-core）
├── package.json                  # 仅依赖 @earendil-works/pi-ai
└── src/
    ├── kernel/
    │   ├── types.ts              # ServiceMap / PluginDef / ProfilePatch 类型
    │   ├── profile.ts            # Profile 合并（insert / replace / disable）与来源审计
    │   └── host.ts               # 微内核：PluginHost / 拓扑排序 / EffectScope / dump()
    ├── transport/
    │   ├── types.ts              # ModelTransport 窄口定义
    │   └── pi-ai-transport.ts    # 唯一 import @earendil-works/pi-ai 的文件
    ├── runtime/
    │   ├── session.ts            # AgentSession 状态机 + submit 投递门禁 + 退役守卫
    │   ├── context-files.ts      # 提示词上下文/技能：纯类型 + 格式化（发现逻辑在 sources/）
    │   ├── delivery-gate.ts      # [P8] 投递门判据单源（相位 × 类型 → run/steer/queue/reject）
    │   ├── replay.ts             # [P10] 转录投影单源（日志 → 消息，重放等价）
    │   ├── clock.ts              # [P11] 时间 / id 端口（可注入，重放可复现）
    │   ├── turn-loop.ts          # 核心 Agent Loop（流式 / 工具调度 / steer / 中断）
    │   ├── prompt-composer.ts    # 结构化槽位提示词组装
    │   ├── tool-registry.ts      # 工具注册 / 暴露分级 / 严格校验 / 中间件链
    │   ├── transcript.ts         # [P3] 树形 JSONL + fork + 版本校验 + 写入租约
    │   └── compactor.ts          # [P3] 上下文预算与压缩抽象
    ├── sources/
    │   └── context-fs.ts       # [P12] 提示词上下文 / 技能发现的 fs 实现（端口实现，允许 IO）
    ├── backends/
    │   ├── types.ts              # ExecutionBackend 接口
    │   └── local.ts              # 默认本地 FS / 异步 Shell 实现
    ├── plugins/
    │   ├── fs-tools.ts           # read / write / edit / ls
    │   ├── shell-tool.ts         # bash（带硬超时与 AbortSignal 取消）
    │   ├── approval.ts           # 工具审批中间件
    │   ├── host-tools.ts         # [P5] 宿主工具 ToolSource（幂等 sync / 原生优先 / 单一回收点）
    │   ├── plan-mode.ts          # [P9] 计划模式门禁（Middleware，判定由宿主注入）
    │   ├── tool-search.ts        # [P4] deferred 工具按需发现
    │   └── mcp-bridge.ts         # [P4] 独立 MCP 客户端插件（支持 exposure 分级）
    ├── ports.ts                  # [P13] 端口清单单源（八条 + 内部协作服务例外）
    ├── kernel/errors.ts           # [P14] 具名装配错误（MissingServiceError / MissingBackendError）
    └── index.ts                  # 公开导出与 createDefaultKeelPlugins

server/keel-engine/               # [P4] 极薄宿主桥接层（参照 server/durable/ 接入 WebUI）
├── index.ts                      # 实现 EngineService / 注册进 ENGINE_CATALOG（id: "keel"）
├── keel-agent-service.ts         # EngineSeatService 子类：席位 / 工具桥 / 设置快照接线
├── keel-driver.ts                # 驱动：Profile 装配、进程内 ToolSource、审批/问卷/子代理接入
└── keel-capabilities.ts          # [P6] 能力面与推导（结构性事实 + 注册面 → 能力位）

tests/unit/
├── keel-engine-kernel.test.ts       # L1 微内核 + L0 单源依赖边界守卫
├── keel-engine-host-tools.test.ts   # [P5] 宿主工具 ToolSource：执行 / 重名 / 撤下 / 单门禁
├── keel-engine-capabilities.test.ts # [P6] 能力位只由注册推导（覆盖 / 源码扫描 / 负向）
├── keel-engine-path-boundary.test.ts # [P7] 执行载体强制授权根（越界 / 链接 / 产品链路）
├── keel-engine-delivery-gate.test.ts # [P8] 投递门：判据表 + 四种结论的真实会话
├── keel-engine-plan-mode.test.ts    # [P9] 计划模式：门禁 / 提示词槽 / 能力位 / 宿主通道
├── keel-engine-replay.test.ts       # [P10] 重放等价：投影纯函数 + 实时/离线逐字节一致
├── keel-engine-determinism.test.ts  # [P11] 注入 clock/ids 后两次运行逐字节相同
├── keel-engine-ports.test.ts        # [P13] 不变量 2：端口闭合（清单 / ServiceMap / requires / 文档对齐）
├── keel-engine-failure-closure.test.ts # [P14] 不变量 5：缺服务/缺后端抛具名错误（负向用例）
├── keel-engine-tool-capabilities.test.ts # [P15] 能力声明 + 只读判定单源 + plan 模式工具面
├── keel-prompt.test.ts              # [P17] 提示词组装（工具快照 / 模板 / 上下文 / 技能 / 延迟加载目录）
├── keel-approval-bridge.test.ts     # [P18] 审批桥（放行短路 / 挂起回执 / abort / 销毁收尾）
├── keel-engine-subagent-session.test.ts # [P19] 子代理独立转录 / 计量 / 父子边写父日志
├── keel-engine-subagent-delegate.test.ts # [P20] 后台派发立即返回 / 完成通知 / 按 id 取消
├── keel-engine-bridges.test.ts      # [P22] 问卷映射（取消/超时/自定义）与子代理 sink 分发
├── universal-delegate-dispatch.test.ts # [P23] 派活路由（建/复用/计划优先/失败不吞）
├── keel-engine-transcript-port.test.ts  # [P24] 转录端口可替换性（手写 store 跑真实会话）
├── conversation-import-pi.test.ts   # [P29] pi 导入源（分桶扫描 / 无 cwd 跳过 / 消息映射）
├── keel-profile.test.ts             # [P26] 装配契约（七件套 / 行 id 唯一 / transport 禁用 / 门禁排位）
├── approval-rules-capabilities.test.ts # [P27] 能力匹配 / deny 优先 / 规则先判短路审批
├── keel-host.test.ts                # [P28] host 启动顺序（transport 预注入 / 门禁补状态 / 三段槽位）
├── universal-handoff.test.ts        # [P31] 交接简报（目标/下一步/文件/约束/最近几轮 + 渲染口径）
├── keel-contracts.test.ts           # [P33] 契约包纯净度 + 旧路径垫片 + 单源同一函数
├── conversation-import-conformance.test.ts # [P35] 6 个导入源跑同一套形状/容错断言
├── path-boundary-contract.test.ts   # [P36] 契约版路径边界（假 realpath 复现链接穿透 / `..` 顺序）
├── delivery-semantics.test.ts       # [P38] 投递语义跨引擎对齐（词汇 / 保证 / 同构映射）
├── transcript-schema-contract.test.ts # [P39] 转录信封（版本同源 / 头部 fail-closed / 条目判别）
├── conversation-export.test.ts      # [P40] 导出为 Markdown / 中性 JSONL（角色 / 工具 / 空对话）
├── keel-session-policy.test.ts      # [P44] 会话策略（原生工具才可禁 / 策略只带生效键）
├── keel-sink-bridge.test.ts         # [P45] 引擎事件→宿主 sink（映射形状 / 成对解绑）
├── keel-transcript-access.test.ts   # [P46] 转录获取（租约所有权 / 分叉 id 与文件一致）
├── tool-descriptions-source.test.ts # [P47] 工具描述单源（目录/注册面存在 / 插件与驱动零字面量）
├── keel-plan.test.ts                # [P49] 装配计划（门禁按策略出现 / 工具源惰性）
├── keel-turn-content.test.ts        # [P49] 一轮输入拼装（顺序与形状 / 纯图片占位）
├── keel-turn-timing.test.ts         # [P50] 一轮时序（sink 先接后解 / steer 同一拍）
├── engine-conformance.test.ts       # [P51] 跨引擎验收（工具面 / 审批判据）
├── keel-ssh-backend.test.ts         # [P52] 远程载体（四入口过闸 / 越界不发远端）
├── keel-remote-wiring.test.ts       # [P52] 远程接线（整行替换 / remoteSsh 变真）
├── engine-conformance-approval.test.ts # [P53] 审批端到端（deny 真拦 / 只读不问）
├── prompt-ownership.test.ts          # [P54] 提示词归属（引擎无文案 / compose 单点）
├── keel-sandbox-backend.test.ts      # [P55] 沙盒载体（IO 锁副本 / exec 具名拒绝）
├── keel-engine-entry.test.ts         # [P56] 装配唯一入口（startKeelHost 不再被直接调）
├── remote-ssh-verify-script.test.ts  # [P57] 真机验收脚本存在性 + 发布清单引用
├── keel-live-verify-script.test.ts   # [P58] 真模型验收脚本存在性 + 发布清单引用
├── keel-engine-session-routing.test.ts  # [P28] 会话 id 透传（主回合 + 压缩；x-opencode-session 的来源）
└── keel-engine-runtime.test.ts      # 基于 pi-ai fauxProvider 的端到端运行态测试
```

---

## 五、七条核心架构不变量

1. **单源依赖**：全包只有 `transport/pi-ai-transport.ts` 允许导入 `@earendil-works/pi-ai`，禁止导入 `pi-coding-agent` / `pi-agent-core`（守卫：`tests/unit/keel-engine-kernel.test.ts`）。
   **IO 只住在端口实现里**（不变量 1）：`kernel/` 与 `runtime/` 不 import `node:fs` / `node:child_process` / `node:net`（唯一例外是 `runtime/transcript.ts`——keel-native 的 `TranscriptStore` 本身就是端口实现）；项目上下文 / 技能发现搬到 `sources/context-fs.ts`，端口是 `PromptContextSource`（守卫：`keel-engine-kernel.test.ts`）。
2. **注册即 Effect**：所有插件注册的副作用必须挂在 `ctx.effect`，确保会话/插件卸载后零残留定时器与监听。
3. **无特权装配**：CLI 与服务端共用同一 `createDefaultKeelPlugins` + `ProfilePatch`，内置能力全部走标准插件列表。
4. **严格工具可达性**：Profile 声明的工具名必须在 `ToolRegistry` 中可解析，否则抛出 `MissingToolError`。
5. **单一投递门禁**：所有用户输入、定时任务、子代理回传只能走 `AgentSession.submit()`；能不能投、怎么投只由 `deliveryMode(phase, kind)` 裁定（`run / steer / queue / reject`），退役一律拒收；steer 一旦回执就必须在本轮送达（守卫：`keel-engine-delivery-gate.test.ts`）。
6. **单写入租约**：同一转录文件同一时刻至多一个活跃写者，分叉永远先建新文件再移动引用。
7. **宿主工具一份清单、两条通道、一道门**：清单只在 `buildInternalMcpTools()` 生成；驱动按 `inProcessTools` 二选一（进程内 / 内部 MCP，且互斥）；开关只在宿主侧工具桥选单判一次，引擎侧 policy 不碰宿主工具（守卫：`keel-engine-host-tools.test.ts`、`universal-markers-and-mcp.test.ts` #7）。
8. **能力位只由注册推导**：`server/core/runtime/engine-capabilities.ts` 的 `CAPABILITY_RULES` 是穷尽的 `Record<keyof AgentEngineCapabilities, …>`，输入只有「工具 / 服务 / 载体 / 门禁 / 结构性事实」（`server/keel-engine/keel-capabilities.ts`）；适配层不许再写字面 `true/false`。模式类能力位（`planMode` / `delegateMode`）需**工具 + 写门禁**同时成立才为真（守卫：`keel-engine-capabilities.test.ts`）。
9. **模式 = 门禁 + 提示词槽 + 工具**：`planMode` 只在三者齐备时为真——`plugins/plan-mode.ts` 的中间件（判定单源是宿主 `planModeDenial`）、`plan-mode` 提示词槽、`plan_update` 工具；开关由 `driver.setPlanMode` 拨，缺任何一段就不许点亮（守卫：`keel-engine-plan-mode.test.ts`）。

---

## 六、分阶段实施路线

| 阶段                                           |       状态        | 交付物                                                                                                                                                                                                                                         | 验收标准                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| :--------------------------------------------- | :---------------: | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1：微内核 + 协议层**                        |      已完成       | `kernel/` + `transport/pi-ai-transport.ts`                                                                                                                                                                                                     | 插件 `provide/inject/replace/disable` + `effect` 清理 + L0 单源守卫全绿；`pi-ai` `fauxProvider` 流式跑通。                                                                                                                                                                                                                                                                                                                                                                  |
| **P2：最小可跑闭环**                           |      已完成       | `turn-loop` + `session` + `tool-registry` + `local` backend + `fs/shell/approval`                                                                                                                                                              | 多轮工具调用、审批拦截、Profile 替换 `exec-backend`、压缩队列、退役 fail-closed、`MissingToolError` 全绿。                                                                                                                                                                                                                                                                                                                                                                  |
| **P3：持久化与压缩**                           |      已完成       | `transcript.ts` + `compactor.ts`                                                                                                                                                                                                               | `.jsonl` 读写、树分叉、重启恢复、双写租约拦截、上下文溢出自动压缩并排空队列。                                                                                                                                                                                                                                                                                                                                                                                               |
| **P4：高级能力与 WebUI 接入**                  |      已完成       | `mcp-bridge` + `tool-search` + `server/keel-engine/` + `ENGINE_CATALOG.keel`                                                                                                                                                                   | 真实 MCP Server 验证 `direct` / `deferred` 暴露；WebUI 可切换至 `Keel` 引擎对话且 `Pi` 引擎零回归。                                                                                                                                                                                                                                                                                                                                                                         |
| **P5：宿主工具通道**                           |      已完成       | `plugins/host-tools.ts` + `driver-base.setInternalTools` + 驱动侧单门禁                                                                                                                                                                        | 宿主内置工具（`plan_update` / `present_files` / `conversation` …）在 keel 回合里可调用；重名不覆盖原生、撤下后 fail-closed；`disabledAgentTools` 只筛引擎原生工具。                                                                                                                                                                                                                                                                                                         |
| **P6：能力位推导**                             |      已完成       | `engine-capabilities.ts` 判据表 + `server/keel-engine/keel-capabilities.ts`                                                                                                                                                                    | 全仓再无 keel 手写能力表；缺工具/缺门禁时能力位自动塔下去；`planMode`/`delegateMode` 在写门禁中间件落地前保持为假（守卫：`keel-engine-capabilities.test.ts`）。                                                                                                                                                                                                                                                                                                             |
| **P7：路径边界**                               |      已完成       | `PathGuard` 端口 + `LocalExecutionBackend` 四入口强制 + 宿主绑 `isInsideRoots`                                                                                                                                                                 | `../`、绝对路径、工作区内指向区外的链接均被拒且不会生成文件；`exec` 越界 cwd 返回失败命令；引擎内无第二份边界实现（守卫：`keel-engine-path-boundary.test.ts`）。                                                                                                                                                                                                                                                                                                            |
| **P8：单一投递门**                             |      已完成       | `runtime/delivery-gate.ts` + `submit()` 收口 + `TurnLoop` 收尾排空 + 驱动 `steer`                                                                                                                                                              | 15 个格子（5 相位 × 3 类型）有唯一结论；退役三种投递均拒；steer 在本轮被真的回答（不是孤儿消息）；宿主轮中注入 `injected` / 空闲 `idle`（守卫：`keel-engine-delivery-gate.test.ts`）。                                                                                                                                                                                                                                                                                      |
| **P9：计划模式**                               |      已完成       | `plugins/plan-mode.ts` 门禁 + `plan-mode` 提示词槽 + `setPlanMode` 端口 + 宿主 `plan-mode-bridge` 策略                                                                                                                                         | keel 开计划模式后写工具被拒（文件不生成）、`plan_update` 放行、提示词含「只规划不实施」；关闭后完全恢复；宿主每对话一份状态并投影到快照；没给策略则门禁不装、能力位不亮（守卫：`keel-engine-plan-mode.test.ts`）。                                                                                                                                                                                                                                                          |
| **P10：重放等价**                              |      已完成       | `runtime/replay.ts` 投影单源 + `Transcript.getActiveMessages()` 收口                                                                                                                                                                           | 压缩 / 多次压缩 / `custom` 条目 / 实时 vs 离线 / 分叉五种形状的投影一致；实时会话与从盘上重放的 JSON 逐字节相同，计量读数相同（守卫：`keel-engine-replay.test.ts`）。                                                                                                                                                                                                                                                                                                       |
| **P11：clock / id 端口**                       |      已完成       | `runtime/clock.ts` + `Transcript` / `AgentSession` 可选注入                                                                                                                                                                                    | 引擎产出的时间与 id 全部可注入（不传即系统时钟 / 随机 id，默认行为不变）；同脚本 + 同注入两次运行日志逐字节相同（守卫：`keel-engine-determinism.test.ts`）。                                                                                                                                                                                                                                                                                                                |
| **P12：IO 收口**                               |      已完成       | `sources/context-fs.ts` + `PromptContextSource` 端口 + 目录白名单守卫                                                                                                                                                                          | `kernel/` 与 `runtime/` 零 fs / 子进程 / net 依赖（TranscribeStore 端口实现除外）；上下文发现可被宿主换实现（守卫：`keel-engine-kernel.test.ts`）。                                                                                                                                                                                                                                                                                                                         |
| **P13：端口闭合**                              |      已完成       | `keel-engine/src/ports.ts` 清单 + `keel-engine-ports.test.ts`                                                                                                                                                                                  | 对外通道恰好八条，`ServiceMap` 每个键都被端口认领（唯一内部协作服务 `compactor` 写明理由）；插件 `requires` 只能引用已认领键；改名必须两处一起改（守卫会比对设计稿 §四）。                                                                                                                                                                                                                                                                                                  |
| **P14：失败闭合（装配期）**                    |      已完成       | `kernel/errors.ts` + `keel-engine-failure-closure.test.ts`                                                                                                                                                                                     | 缺服务 / 缺执行后端抛具名错误（稳定 `code`），宿主可按 `instanceof` 分流；`execBackend` 的缺失走 `MissingBackendError`（判据来自端口清单，不另写一份）。                                                                                                                                                                                                                                                                                                                    |
| **P15：工具能力声明**                          |      已完成       | `ToolDef.capabilities` + `isReadOnlyTool()` 单源 + `keel-engine-tool-capabilities.test.ts`                                                                                                                                                     | 只读判定只有一个实现（声明了能力就按能力算，外部工具才退回 `readOnly`）；内建工具全部声明能力且与自身 `readOnly` 一致；计划模式的工具面由结构事实推导，不再靠手写布尔。                                                                                                                                                                                                                                                                                                     |
| **P16：只读判定退场**                          |      已完成       | 审批 `shouldGate` / 并行判据都改走 `isReadOnlyTool()`；内建工具删掉 `readOnly` 字段                                                                                                                                                            | `readOnly` 只剩外部工具（MCP / 宿主）用；内建工具的状态由能力声明唯一决定，扔能写盘的工具不再靠改布尔（守卫：`keel-engine-tool-capabilities.test.ts`）。                                                                                                                                                                                                                                                                                                                    |
| **P17：提示词组装出驱动**                      |      已完成       | `server/keel-engine/keel-prompt.ts`（纯函数 `collectPromptToolSnapshot` / `buildKeelPrompt`）+ `keel-prompt.test.ts`                                                                                                                           | 驱动从 1017 → 958 行，提示词组装不再埋在会话里：给快照就能渲染（设置 / 上下文 / 技能 / 工具面口径有 5 条直测），是「宿主适配层收薄」的第一步。                                                                                                                                                                                                                                                                                                                              |
| **P18：审批桥出驱动**                          |      已完成       | `server/keel-engine/keel-approval-bridge.ts`（挂起 / 回执 / 中止 / 销毁四路收尾）+ `keel-approval-bridge.test.ts`                                                                                                                              | 驱动再降到 920 行；审批生命周期可脱离会话直测：参数快照不被后续改写污染、重复回执不二次决议、abort 与销毁都清空待决集合（不会泄漏挂起的 promise）。                                                                                                                                                                                                                                                                                                                         |
| **P19：子代理一等 session（引擎侧）**          |      已完成       | `plugins/subagent.ts` 的 `transcriptFor` / `parentTranscript` + `AgentSession.transcriptStore` + `keel-engine-subagent-session.test.ts`                                                                                                        | 子代理有自己的转录（有 `dataDir` 即落盘，可回读）、自己的计量（`onEnd` 报 steps/usage），`spawn` / `end` 两条边以 `custom` 条目写进父日志且不进消息投影——侧栏卡片与成本结算不再需要引擎特例。                                                                                                                                                                                                                                                                               |
| **P20：委派语义（后台派发 / 取消）**           |      已完成       | `spawn_subagent({background:true})` + `cancel_subagent` + 运行中集合；`keel-engine-subagent-delegate.test.ts`                                                                                                                                  | 「工具返回 ≠ 子会话结束」：后台派发立即返回 id，完成通知走宿主回调与父日志 `subagent.end` 边；取消按 id 生效，重复取消明确报错；宿主销毁时统一 abort 在跑的子会话。                                                                                                                                                                                                                                                                                                         |
| **P21：委派模式门禁（两引擎同一套）**          |      已完成       | `plugins/mode-gate.ts`（通用门禁）+ `plan-mode.ts` / `delegate-mode.ts` 两个策略 + `server/delegate-bridge.ts` + 驱动 `setDelegateMode`                                                                                                        | 计划模式与委派模式共用一份门禁实现（不再各写一遍）；判定与提示词仍在宿主单源；`KEEL_TRAITS.gates` 按策略存在与否点亮 `delegateMode`。顺带修掉一个假开关：`set_delegate_mode` 在通用路径上此前是**死消息**（`cs.setDelegateMode?.()` 不存在），现在每对话落 `delegateMode`、快照可读、恢复时下发驱动。                                                                                                                                                                       |
| **P22：问卷桥 / 子代理 sink 桥出驱动**         |      已完成       | `server/keel-engine/{ask-user-bridge,subagent-sink-bridge}.ts` + `keel-engine-bridges.test.ts`                                                                                                                                                 | 驱动 952 → 886 行；两处「静默出错」的搬运逻辑可直测：问卷的取消/超时/自由文本归一，子代理事件的转发与结束清理。                                                                                                                                                                                                                                                                                                                                                             |
| **P23：派活路由（审查者 → 执行对话）**         |      已完成       | `server/universal/delegate-dispatch.ts` + `UniversalSession.maybeDispatchToDelegate` + `universal-delegate-dispatch.test.ts`                                                                                                                   | 审查者模式真的会把请求转给唯一的常驻执行对话：首次建对话并绑定、后续复用、被删则重开；计划模式优先；派活失败如实报错且不吞掉回合。路由本体 5 条分支直测，会话侧只多一个宿主适配器。                                                                                                                                                                                                                                                                                         |
| **P24：`TranscriptStore` 端口**                |      已完成       | `runtime/transcript.ts` 的 `TranscriptStore`（7 个方法）+ `AgentSession` 只依赖端口 + `keel-engine-transcript-port.test.ts`                                                                                                                    | 换存储不用改运行时：手写实现跑完一轮真实会话（消息经端口落地、`getActiveMessages` 反向驱动下一轮）；落盘 / 租约 / 分叉留在实现里（`release?` 可选）。这是步骤 4「三个存储实现」的前置条件。                                                                                                                                                                                                                                                                                 |
| ~~P25：`pi-jsonl` 只读适配器~~                 | **已被 P30 取代** | 曾做成 `TranscriptStore` 形状（给「keel 就地续写 pi 会话」用）；产品路径改成导入管线后无调用方，连同测试一起删除                                                                                                                               | `TranscriptStore` 端口保留（P24）；解析器搬进 `server/conversation-import/engines/pi.ts`。                                                                                                                                                                                                                                                                                                                                                                                  |
| **P29：pi 接进通用导入管线**                   |      已完成       | `server/conversation-import/engines/pi.ts`（`piImportSource`）+ `IMPORT_ENGINES` 加 `pi` + `conversation-import-pi.test.ts`                                                                                                                    | 复用既有导入入口（claude/codex/agy/opencode/dsh 同一套）：扫 `<agentDir>/sessions` 分桶目录、按 pi schema v3 解析（复用 P25 的 `parsePiSessionJsonl`）、没有 `cwd` 的会话不导入、坏尾行不影响历史。UI 的引擎清单改成读服务端单源（不再各抄一份）。                                                                                                                                                                                                                          |
| **P30：pi 解析器归位、引擎回纯净**             |      已完成       | 删除 `keel-engine/src/transcript/pi-jsonl.ts`；解析器并入 `server/conversation-import/engines/pi.ts`（直接映射成 `UiMessage`）                                                                                                                 | 引擎不再认识 pi 的文件格式（另一引擎的格式属于宿主知识）；删除 4 个无调用方的导出（`piJsonlTranscript` / `openPiJsonlTranscript` / `importTranscriptInto` / `ReadOnlyTranscriptError`）。版本不认识的会话：列表跳过、读取抛 `UnsupportedPiSessionError`（守卫：`conversation-import-pi.test.ts`）。                                                                                                                                                                         |
| **P31：跨引擎交接（服务端）**                  |      已完成       | `server/universal/handoff.ts`（简报纯函数 + 保真度/成本措辞单源）+ `UniversalSession.handoffConversation` + `handoff_conversation` 协议                                                                                                        | 交接**搬状态不搬历史**：目标、下一步、动过的文件、已定约束、最近几轮；`detailed` 复用源引擎自己的压缩（一次真实模型调用），不支持压缩的引擎明确失败。目标对话带 `handoffFrom`、卡片消息与 `pendingContextRebuild`，源对话原样保留（守卫：`universal-handoff.test.ts`）。                                                                                                                                                                                                    |
| **P32：交接的右键菜单与确认**                  |      已完成       | `web/src/features/sidebar/components/HandoffMenu.tsx` + 菜单项 `host:conv-handoff` + `useSessionMenu` 回调                                                                                                                                     | 右键对话 →「交接给」→ 右侧展开：一级「直接交接」/「先生成简报再交接」，二级列目标引擎（当前引擎除外）；选中后弹确认（保真度损失 + 详情模式多一次模型调用），带「不再提示」（`localStorage: pi-web-ui:handoff-skip-confirm`）。文案与后端共用 `handoff.ts` 的同一份常量。                                                                                                                                                                                                    |
| **P33：契约包第一刀**                          |      已完成       | `server/core/runtime-contracts/src/{protocol,engine-capabilities,tool-names}.ts` + 旧路径改成纯垫片 + `keel-contracts.test.ts`                                                                                                                 | 能力位与工具名搬进**引擎无关**的契约包（只允许 `./` 引用）；`server/core/runtime/*` 变 re-export 垫片，两条路径拿到的是同一个函数对象（单源不是复制）。tsconfig 把契约包纳入编译。                                                                                                                                                                                                                                                                                          |
| **P34：交接出处徽标**                          |      已完成       | `ConversationSummary.handoffFrom` 投影 + `handoffBadge()` 行内徽标                                                                                                                                                                             | 交接后的目标对话在左栏显示「接续自 {{engine}}」，悬停给出源对话 id；出处是服务端投影，不靠前端猜。                                                                                                                                                                                                                                                                                                                                                                          |
| **P35：导入的跨源一致性 + 扫描性能**           |      已完成       | `tests/unit/conversation-import-conformance.test.ts`（6 个来源跑同一套断言）；pi 源的列表扫描改为有界读头 + 按文件名排序（不再逐文件 stat）                                                                                                    | 共性靠一套断言守住：`engine` 对齐、`externalId`/`cwd`/`title` 非空、时间戳合理、`sourcePath` 真实存在、单次扫描内不重复、没装该引擎时 `list()` 返回空数组而不是抛异常。pi 扫 200 条从 2.5s+ 降到约 1.2s（不再全量读文件、不再逐文件 stat）。                                                                                                                                                                                                                                |
| **P36：路径边界进契约包（算法 / IO 分离）**    |      已完成       | `server/core/runtime-contracts/src/path-boundary.ts`（注入 `realpath` 的判定算法）+ `server/core/runtime/path-boundary.ts` 变注入包装 + `path-boundary-contract.test.ts`                                                                       | 「链接穿透」与「`..` 顺序」不再只能靠真建 junction 验证：假 resolver 就能复现两类洞（`link → 区外`、`link/../x = 区外父级/x`）。宿主层只剩注入 `process` 与 `realpathSync`，既有 16 条真实 fs 用例全部照旧通过（等价性由它们背书）。契约包允许的唯一 node 依赖是 `node:path`（纯字符串逻辑），守卫已同步。                                                                                                                                                                  |
| **P37：工具目录整表进契约包**                  |      已完成       | `server/core/runtime-contracts/src/tool-catalog.ts`（745 行纯数据 + 纯函数）+ 依赖的 `UiAgentPreset` / `DshPermissionOption` 搬进契约 `protocol.ts`；`server/core/runtime/tool-catalog.ts` 变垫片                                              | 「第二份工具描述表」这条隐患收口：工具门控、设置页、SDK 适配层读的是**同一张表**（守卫断言两条路径拿到同一条数组引用）。`core-boundaries` 的 756 行预算条目随之删除（文件只剩一行转发）。                                                                                                                                                                                                                                                                                   |
| **P38：投递语义契约（同构，不合并）**          |      已完成       | `server/core/runtime-contracts/src/delivery-semantics.ts`（四结论词汇 + 保证 + 宿主门态→引擎相位的唯一映射）+ `delivery-semantics.test.ts`                                                                                                     | 决定**不**把两张门合成一张：keel 的门是 `(相位, 投递类型)`（引擎拥有回合循环才有 steer），宿主门只有门态，合并会丢掉 steer 或给宿主加不存在的相位。契约包改为锁「词汇 + 保证 + 重叠格子的同构映射」，守卫断言 open≈idle→run、compacting→queue、closed≈retired→reject，且引擎门对 5×3 全组合有明确结论。                                                                                                                                                                     |
| **P39：转录 schema 进契约包**                  |      已完成       | `server/core/runtime-contracts/src/transcript-schema.ts`（版本 + 信封形状 + 头部/条目判别）+ `keel-engine/src/runtime/transcript.ts` 改为泛型实例化                                                                                            | 信封（`type/id/parentId/timestamp/schemaVersion`）成为三方公共语言：keel-native 写入、重放投影、导入适配器。消息体用泛型 `TMessage` 承载，keel 实例化为 `CoreMessage`——不把引擎的消息类型塞进契约。版本常量同源、头部判别 fail-closed（守卫：`transcript-schema-contract.test.ts`）。                                                                                                                                                                                       |
| **P40：对话导出（中性格式）**                  |      已完成       | `server/conversation-import/export.ts`（Markdown / 中性 JSONL + 反函数 `parseNeutralJsonl`）+ `GET /api/conversation-export` + 右键「复制为 Markdown」                                                                                         | 导入的反向操作，**不写任何引擎的私有格式**：中性 Markdown 给人看、中性 JSONL 给程序搬。工具调用文本化、thinking 保留为引用块、空内容不产出空段。导出落在 `conversation-import/` 目录里——导入导出是同一件事的两个方向，同一个文件夹、共用 `UniversalSessionStore`。JSONL 可原样读回（往返幂等、坏尾行容忍）。                                                                                                                                                                |
| **P41：导出件回导（JSONL + Markdown）**        |      已完成       | `importNeutralTranscript`（与引擎导入共用 `UniversalSessionStore` 落库路径）+ `parseConversationMarkdown` / `parseExportedTranscript`（自动识别）+ `POST /api/conversation-import/neutral` + 导入弹窗的粘贴区、文件选择、**新增/覆盖分开回执** | 「导出带走 → 另一台机器导入回来」闭环，两种格式都双向；重导覆盖（`behind`）与新增分别报数，用户知道动了什么。不依赖任何引擎私有格式；`pendingContextRebuild` + 无 `driverSessionId`。空文本 / 无可用消息 / 超 4MB 明确报错。                                                                                                                                                                                                                                                |
| **P42：导出下载**                              |      已完成       | `?download=1` → `Content-Disposition`（标题安全化）+ 右键「下载为 Markdown」                                                                                                                                                                   | 复制之外多一条落盘路径；文件名取标题（去路径分隔符/控制字符、空格换下划线、截 60 字），两种格式都支持。                                                                                                                                                                                                                                                                                                                                                                     |
| **P43：live-delivery 纳入保证断言**            |      已完成       | `delivery-semantics.test.ts` 增加一组：三方案穷尽 + 两条顺序不变式                                                                                                                                                                             | 与四结论同层的第二种语义（「怎么进当前轮」）也进了同一份守卫：抢占式注入不得与在飞工具共存、队列非空不得越过；`inject / enqueue-steer / abort-resend` 三条分支都在用（没有死分支）。                                                                                                                                                                                                                                                                                        |
| **P44：会话策略与创建出驱动**                  |      已完成       | `server/keel-engine/keel-session.ts`（`resolveDisabledTools` / `buildToolPolicy` / `createKeelSession`）+ `keel-session-policy.test.ts`                                                                                                        | 「引擎侧只筛原生工具」从注释变成断言：宿主工具三处都被列为禁用也必须放行（否则设置页开着、引擎里关掉）。策略只带生效的键（空对象而非一堆 undefined），未开延迟加载时按需名单不进策略。驱动 879 → 860 行。                                                                                                                                                                                                                                                                   |
| **P45：sink 桥出驱动**                         |      已完成       | `server/keel-engine/keel-sink-bridge.ts`（`bridgeSessionToSink` 返回解绑函数）+ `keel-sink-bridge.test.ts`                                                                                                                                     | `sendPrompt` 里唯一的事件翻译层独立：四类 `TurnEvent` 的映射形状（空文本块丢弃、多块换行、`isError` 走 error 通道）与**成对解绑**（轮收口后旧 sink 收不到死事件）从只能靠端到端间接覆盖变成 4 条直测；未知用量（`contextTokens: null`）不推 0。驱动 860 → 830 行。                                                                                                                                                                                                          |
| **P46：转录获取出驱动 + 修两个潜伏 bug**       |      已完成       | `server/keel-engine/keel-transcript.ts`（`transcriptPathOf` / `createTranscript` / `resumeTranscript` / `forkTranscript` / `pickBranchEntry`）+ `keel-transcript-access.test.ts`                                                               | 四处入口（新建 / 续聊 / 子代理 / 分叉）收成一份，租约所有权写进签名：借来的（`borrowed`）不还、自己开的在 `finally` 还、分叉出的立刻还。顺带修掉两个潜伏 bug：① `Transcript.fork` 自己铸 sessionId 而文件名由调用方的 id 推出 → 分叉后「按 id 续聊」找不到文件（现在 `fork` 接受 `sessionId`，头与文件名一致）；② `resumeSession` 对从未落盘的 id 直接抛 ENOENT（现在缺文件退回内存，与 docstring 一致）。驱动 830 → 821 行。                                               |
| **P47：工具描述单源 + 设计稿对齐**             |      已完成       | `server/core/runtime-contracts/src/tool-descriptions.ts`（`BUILTIN_TOOL_DESCRIPTIONS` / `BUILTIN_TOOL_SUMMARY`）+ 引擎 6 个插件与应用兜底同读 + `tool-descriptions-source.test.ts`                                                             | 设计稿 §六.2 点名的反例已清：driver 的 `DEFAULT_TOOL_DESCRIPTIONS`（11 条）与注册面**已经漂移**（`tool_search` / `spawn_subagent` / `codemode` / `ask_user_question` 兜底文案比真实注册短），现以引擎文案为唯一真相、宿主兜底读同一份。守卫 4 条：名字必在目录或引擎注册面、兜底清单是同一表的投影、6 个插件不再含描述字面量、driver 不再持有第二张表。同时把设计稿的目标文档按现实修订（转录适配器取舍 / Middleware 粒度收窄 / PortsDriver 降级为阶段目标 / 已修项划掉）。 |
| **P48：分叉进端口**                            |      已完成       | `TranscriptStore.fork?`（`sessionId` 只露期望 id）+ `forkTranscript` 收端口类型 + 两处守卫                                                                                                                                                     | 「换存储就悄悄失去分叉」从实现细节变成契约可查：keel-native 提供它（契约层直接分叉，不需要转型），手写只读实现缺席时 `forkTranscript` 返回空而不抛。驱动因此删掉 `activeTranscript` 字段——不再需要另存具体类引用。                                                                                                                                                                                                                                                          |
| **P49：装配计划与输入拼装出驱动**              |      已完成       | `keel-plan.ts`（`buildKeelPlan` + 惰性取数）· `keel-host-tools.ts`（两条工具来路一份映射）· `keel-turn.ts`（`buildUserContent`）· `keel-external-tool.ts`（窄口类型）                                                                          | 装配计划与驱动状态解耦：计划只拿「取数函数」，不拿驱动本身，于是 host 启动与「未启动时的能力面」共用同一份且都能单测（无策略 → 无门禁；工具源惰性，构造时不去问宿主）。多模态拼装独立后 `sendPrompt` / `steer` 共用同一份顺序（正文 → 图片块 → 引用/文件入正文；纯图片轮次给占位文本）。驱动 805 → **661 行**。                                                                                                                                                             |
| **P50：一轮时序出驱动**                        |      已完成       | `keel-turn.ts` 增 `runKeelTurn` / `steerKeelSession`（`keel-sink-bridge` 的接线归它们）+ `keel-turn-timing.test.ts`                                                                                                                            | 两条只写在注释里的时序约束变成断言：① sink **先接、最后解绑**（接在 `submit` 前，因为首轮就可能弹问卷；解绑在 `finishTurn` 之后，否则少算最后一轮用量）；② `steer` 的相位判定与投递在**同一拍**（多一个 `await` 就会「同一段话投两遍」）。异常按原对象交 sink（保留 stack），不拍平成字符串。驱动 661 → **641 行**。                                                                                                                                                        |
| **P51：跨引擎一致性验收（工具面 + 审批判据）** |      已完成       | `tests/unit/engine-conformance.test.ts`：工具清单（名字 / schema / 描述）+ 审批判据（能力推导只读、deny 压过 allow）                                                                                                                           | 第一次用**真实注册面**做跨引擎比对：keel 侧起生产装配计划的 `PluginHost` 读 registry，pi 侧读同一张契约表（pi 的 prompt render 也读它）。三条断言：引擎注册的名字必须可被设置页解释；schema 与描述必须与契约表逐字一致；目录里「内建 + 默认开启」的工具必须真的注册。审批部分把「只读只由能力推导」「deny 永远压过 allow」钉住，并暴露一个已知取舍：`net` 不算破坏性能力。                                                                                                  |
| **P52：远程 SSH 执行载体**                     |      已完成       | `server/keel-engine/keel-ssh-backend.ts`（`ExecutionBackend` 适配宿主 SSH 服务）+ `keel-profile` 整行 replace `exec-backend` + `backends` 进能力位推导 + `remoteFor` 门面                                                                      | 设计稿 §七 步骤 3 的最后一块「补 ssh backend」：**没有第二个 SSH 实现**——sftp/exec 全走 `server/remote-ssh-service.ts`。四个入口（读/写/列/执行 cwd）都过词法边界并 fail-closed（越界一次都不发到远端）；传输层抛错仍返回 `ExecResult` 形状，上层不必区分两条路径。`remoteSsh` 能力位由 `backends` 推导自动变真，`sandboxes` 仍为假（沙盒没有执行载体）。接线用 replace 不用 insert：两个载体同时在场会出现「读本地、执行远程」。                                           |
| **P53：审批端到端验收**                        |      已完成       | `tests/unit/engine-conformance-approval.test.ts`（真实会话跑四条：deny 不弹窗且真没写盘 / allow 不弹窗且真执行 / 无规则要弹窗 / 只读工具永不弹窗）                                                                                             | 判据函数对 ≠ 接线对。这条把「规则命中后是否真跳过弹窗」钉住：deny 规则下工具调用失败且文件**确实不存在**（不是嘴上拒绝）；只读工具（`ls`）在没有任何规则时也不弹窗——判据来自能力而非工具名白名单。                                                                                                                                                                                                                                                                          |
| **P54：提示词归属决策 + 守卫**                 |      已完成       | `docs/architecture-keel-prompt-ownership.md`（现状穿线图 / 三方案代价表 / 结论）+ `tests/unit/prompt-ownership.test.ts`                                                                                                                        | 把「事实上的现状」写成契约：**宿主产文案、引擎只拼接、驱动只取数**。三条断言：引擎不引用宿主文案常量；`compose()` 全仓只有一个调用点（拼两次会让模式段落重复且难以发现）；keel 从 `server/prompt-composer.ts` 单源取文案、驱动不含字面量。同时给出结论：**不设行数上限**（≤150 / ≤300 这类目标正式撤销；要守的是能力走端口、装配单点、文案单源）。                                                                                                                          |
| **P55：沙盒执行载体**                          |      已完成       | `server/keel-engine/keel-sandbox-backend.ts`（IO 走本地实现 + `PathGuard`，`exec` 抛 `SandboxExecRefusedError`）+ `keel-profile` 互斥校验 + `sandboxRootFor` 接线 + `keel-sandbox-backend.test.ts`                                             | 按 `docs/architecture-sandbox.md` 的红线做成**有意的半能力**：文件工具锁在受管副本里（`..`、绝对路径、跨根全部拒绝），**执行一律拒绝**——而且用具名错误（`code: sandbox_exec_refused`）而不是 exitCode≠0，避免模型把「不允许执行」当成「命令跑失败了换个命令再试」。将来有 OS 隔离 runner 时只注入 `exec` 即可，上层不动（能力位只认 `backends` 里有 `sandbox`）。远程与沙盒互斥在装配期报错，不允许静默取一个。                                                             |
| **P56：零特权装配入口**                        |      已完成       | `server/keel-engine/keel-engine.ts`（`startKeelEngine` / `createKeelEngine`）+ `keel-engine-entry.test.ts`                                                                                                                                     | 设计稿 §六.7 缺的那一半：`startKeelHost` 收进入口后面（守卫断言 `server/**` 再无人直接调它）。以前每个调用方自己拼 `{ base, patches, gates, enabled, slots }`，少传一项都不报错——少 `enabled` 就是「模式开着但首轮不拦」，少 `transport` 就是「悄悄换了模型通道」。驱动与四条装配/接线测试现在都走同一条路。                                                                                                                                                                |
| **P57：远程载体真机验收脚本**                  |      已完成       | `scripts/verify-remote-ssh.ts` + `npm run verify:remote-ssh` + `remote-ssh-verify-script.test.ts` + `docs/release.md` §远程 SSH 载体验收                                                                                                       | 补掉「远程载体只验过协议面」这个空洞：真连接跑八个检查（kind/cwd、列目录、写读往返、`exec(pwd)`、`cwd` 越界、`../` 读、绝对路径写、清理），主机指纹走人工确认。缺环境变量退出码 2（跳过不算失败），失败退出码 1。守卫只守「脚本还在 + 入口还在 + 发布清单里还写着」——真机跑不了 CI，但那三件事消失会让人以为这个能力已经验过。                                                                                                                                              |
| **P58：真实模型端到端验收脚本**                |      已完成       | `scripts/verify-keel-live.ts` + `npm run verify:keel-live` + `keel-live-verify-script.test.ts` + `docs/release.md` §真实模型端到端                                                                                                             | 补掉「faux provider 之外没验过」这条空心：真 transport 跑四类检查（模型可列举/可解析、纯文本轮答 `pong` 并上报用量、工具轮真的执行 `echo keel-live-ok`、文件轮 `write`→`read` 往返），每轮 180s 超时兜底、临时工作区、审批自动放行（验的是跑通而不是 UI）。缺环境变量退出码 2，失败 1。守卫只守脚本/入口/发布清单一节。                                                                                                                                                     |
| **P26：装配计划出驱动**                        |      已完成       | `server/keel-engine/keel-profile.ts`（`buildKeelProfile`）+ `keel-profile.test.ts`                                                                                                                                                             | 插件树的形状成为可断言契约：七件套 + 驱动行必定在场、行 id 不重复、宿主自带 transport 时禁掉引擎那份、门禁只在宿主给策略时插入且排位稳定。驱动 886 → 877 行。                                                                                                                                                                                                                                                                                                               |
| **P27：审批按「能力 × 资源」匹配**             |      已完成       | 规则可选 `capabilities` + `approval-rule-scope.ts`（作用域单源）+ 引擎 `predecide` + `server/approval-rule-decider.ts`                                                                                                                         | 规则表终于对 keel 生效：`deny` / `allow` 命中不再弹窗（此前每个非只读调用都要人点），`ask` / 未命中照旧人工审批；deny 优先于 allow 由决策器补一道复核，不靠规则顺序；设置页与 keel 共用同一个 `ApprovalRulesStore` 实例。                                                                                                                                                                                                                                                   |
| **P28：host 启动装配出驱动**                   |      已完成       | `server/keel-engine/keel-host.ts`（`startKeelHost`）+ `keel-host.test.ts`                                                                                                                                                                      | 两条容易写错的顺序变成可直测契约：门禁状态在 host 上线时补齐（晚一步首批调用不被拦）、三段提示词槽挂在 composer 就绪之后。行数几乎不变（877 → 879）——这一步换的是**顺序正确性可验证**，不是行数。                                                                                                                                                                                                                                                                           |
| **P28：会话路由头修复**                        |      已完成       | `StreamTurnRequest.sessionId` → `PiAiTransport` 透传 pi-ai 的 `sessionId`（主回合 + 压缩同值）                                                                                                                                                 | 修一个真实故障：OpenCode 系 provider 要求 `x-opencode-session`，pi-ai 只在拿到 `sessionId` 时才补；keel 以前不传，于是同一模型在 pi 里正常、在 keel 里 400 `MissingSessionID`（守卫：`keel-engine-session-routing.test.ts`）。                                                                                                                                                                                                                                              |

---

## 七、关键假设与代价

1. **关于 `codemode`**：若需要脚本批量调用工具，可作为独立可选插件封装 `@earendil-works/pi-codemode`（或后续自行接入 QuickJS WASM），不进入核心必选依赖。
2. **关于上下文压缩质量**：自研 `compactor` 保持可替换接口，先落保守摘要策略，再结合真实长对话迭代。
3. **生态取舍**：不兼容 `~/.pi/agent/extensions` 旧扩展格式，所有扩展统一走本内核的极简插件协议。
