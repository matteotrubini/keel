# 独立引擎 `pi-acp`（真 pi CLI，走 ACP）

> **定位**：与内置 `pi` 引擎（宿主内 SDK）**并列**的独立引擎，`id: "pi-acp"`。
> 它跑的是**真的 `pi` 可执行文件**，经第三方适配器 [`pi-acp`](https://www.npmjs.com/package/pi-acp) 桥成 ACP；
> 两套引擎各有自己的服务实例、会话、工具面与运行态，**互不影响**。
> 相关：[`architecture-plugins.md`](architecture-plugins.md#mcp-工具桥servermcp-bridgets)（MCP 工具桥）· [`architecture-runtime.md`](architecture-runtime.md)（运行态与投递）· [`env-vars.md`](env-vars.md)

## 它是什么 / 不是什么

- **是**：引擎切换里的 **Pi ACP**，和内置 **Pi** 并列的一个**界面对话引擎** —— 会话就是聊天界面里的普通对话
  （消息流 / 思考流 / 工具卡 / 审批），和 Claude ACP 完全同一套界面与帧通道（`message_delta` / `snapshot`）。
- **不是**：终端 / 原生 CLI 面板。它**不在**「原生 CLI」预设里（`ENGINE_CATALOG["pi-acp"].cliCommand = null`，
  `server/native-cli-routes.ts` 只列 `cliCommand` 非空的引擎），也不碰终端 PTY。
- 「原生 pi 环境」指的是**配置与环境**同源：同一份 `<agentDir>/auth.json` / `models.json` / `mcp.json`
  （`PI_CODING_AGENT_DIR` 对齐宿主 agentDir），不是「让你在终端里敲 pi」。

## 运行链

```
Web UI ──ws──> UniversalAgentService(engine: "pi-acp")
                     │ driverFactory
                     ▼
                PiAcpDriver  ──stdio ACP JSON-RPC──>  pi-acp (npm, bin: pi-acp)
                                                          │  spawn: pi --mode rpc --no-themes [--session <file>]
                                                          ▼
                                                     真 pi CLI（自己的 auth / models / mcp.json / sessions）
```

- 驱动：`server/universal/drivers/pi-acp-driver.ts`（继承 `AcpAgentDriver`，与 `claude` / `codex` / `opencode` / `dsh` 同一条 ACP 通道）。
- 服务实例与注册：`server/index.ts` 的 `piAcpServiceInstance` / `engineHolders()` / `ensureEngine("pi-acp")`。
- 目录条目：`server/core/runtime/engine-catalog.ts`（`acpPackageName: "pi-acp"`，`cliCommand: null` —— 它不是一个给用户直接开的原生 CLI，`pi` 自己已经在列表里）。

## 一次呈报的收场（别再退回旧形态）

ACP 连接**跨回合保活**（一代 = 一个对话的一份连接，干净收场不关、空闲超时才关），所以「这一代归谁」是这一层唯一的生命周期事实。四条不变量，全部有守卫：

- **收场只在 `finally`**：`finishTurn()` 里 sink 的回调（`onTurnComplete` / `onError`）包在 `try`，`finish()`
  在 `finally`。宿主 `finalizeTurn` 里的落盘 / 快照 / `onRunEvent` 抛错时 `run.done` 仍会 resolve；
  否则 `stopRun` 的 `await run.done` 永远等不到。
- **只有「这一代要走了」才封口**：取消 / 出错收场才 `slot.seal()`，下一轮会在 `closeBarrier()` 上等它关闭；
  干净收场不封（也不关连接），下一句直接复用同一连接（不起进程、不 `initialize`、不重放历史）。封错地方 =
  下一轮永远堵在 `closeBarrier()`。
- **停止在「还没登记 run」的窗口里也生效**：`abortRequested` 在入口清零、在 `closeBarrier` 与
  `resolveLaunchAsync`（首次缺适配器时是 `npm i -g`，最长 180s）之后各查一次，命中就**不起进程**、
  并以一次 `onError` 给调用方一个终态；最后一次检查到 `this.active = run` 之间没有 await，所以不需要再防。
  只等收场回调的调用方（SCM 提交信息推断）否则会等一个永远不来的 `onTurnComplete`。
- **会话恢复一律有降级**：`session/load` 失败（不限于 `-32601`）→ `session/resume` → `session/new`，
  任何一步失败都不让对话永久不可用；`-32601` 是「二进制没有这个方法」的事实，记进 `loadSupported`
  （单向不可回涨），实时回合与历史重放读同一份。`session/load` 超时是
  `SESSION_LOAD_TIMEOUT_MS`（120s）单源，两个入口不许各写一个值。
- **关闭只有 `stop()` 一个出口**：`AcpConnection.close()` 只拒 pending、清缓冲，不发 kill。
  探测/探针类调用（`dsh` 的 `listModels`）用 `close()` 就会每列一次模型漏一个常驻进程。
- **子行跟着一代走**：`onSubagentReset` 只在开代时发（load 重放 / 新会话），回合之间不清——子代理转录
  不再每轮被抹掉，也不再靠每轮重放重建。一代结束（取消 / 空闲 / dispose）时子行的事实才随槽清空。
- **`session/update` 只有一份路由**：实时回合与历史重放都走 `routeSessionUpdate()`，差别只由
  `AcpUpdateRouting` 表达（是否重放、根工具帧建不建卡、开题前文本落哪）。新增帧种类只改一处；
  别在 `replaySession` 里再写一个「够用就好」的 switch——上一版就是这么分叉出「压缩/用量/计划板只有实时有」的。

## 与内置 `pi` 引擎的区别（别再混为一谈）

|          | `pi`（主引擎）                                                                                              | `pi-acp`（本引擎）                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 跑在哪   | 宿主进程内，SDK `createAgentSessionServices`                                                                | 独立子进程：`pi --mode rpc`                                                     |
| 工具面   | 宿主注册的内核工具 + 插件 + MCP 桥工具（含宿主内部 MCP）；`codemode` / `tool_search` 由宿主装配 pi 内置扩展 | pi CLI 自己的工具与扩展（含 pi 的 `mcp` 扩展）；**宿主内部 MCP 不可用**（见下） |
| 会话存储 | keel 转录（`<agentDir>/sessions` 等，按放置单源）                                                           | pi 自己的 session 文件 + `universal-sessions/pi-acp/` 索引                      |
| MCP      | 宿主 MCP 桥（`server/mcp-bridge.ts`）连接                                                                   | **pi 内置 MCP 扩展**读 `mcp.json` 自己连                                        |
| 模型表   | SDK `ModelRuntime`                                                                                          | `pi --list-models`（`<provider>/<model>`）                                      |

## MCP：靠 pi 自己的 `mcp.json`，不走 ACP

`pi-acp` **不实现** ACP 的 `mcpServers`（`initialize` 里 `agentCapabilities.mcpCapabilities.http/sse` 都是 `false`，
参数只存不用）。因此本驱动：

- `capabilities.mcpTransport = "none"` —— 宿主不会给它注入内部 MCP 端口（`universal-session` 只对 `"http"` 注入）；
- `getMcpServers()` 覆写成 `[]` —— 不往 `session/new` 塞一份「看起来生效、其实被丢掉」的服务器列表；
- 启动适配器时设 `PI_CODING_AGENT_DIR = 宿主 agentDir`（`PiAcpDriver.buildEnv()`），保证 pi 读的是**同一份**
  `<agentDir>/mcp.json`、凭据与模型表；项目级 `<cwd>/.pi/mcp.json` 照旧由 pi 自己合并。

结果：界面「设置 → MCP 服务器」里配的服务器，在这个引擎里由 pi 连接、按 pi 的 `exposure`
（默认 `codemode`，需要 pi 的 `codemode` 扩展在场）暴露 —— 这就是「纯 pi 环境」的原样行为。

**已知边界**：宿主内部 MCP（`conversation` / `schedule` / `present_files` / `browser_*` 等）在这个引擎里不可用。
`pi-acp` 不收 `mcpServers`，而把宿主端口写进用户仓库的 `.pi/mcp.json` 会污染工作区（且 token 是每会话一份），
所以这一版**明确不做**：该引擎的能力面就是 pi CLI 自己的能力面。

## 已知噪声：pi 的启动信息块

`pi-acp` 在 `session/new` 后会把一段「启动信息」（pi 版本 / 技能列表 / 扩展）当作 `agent_message_chunk`
发出去，而宿主是「第一条消息时开会话」，所以它会落在**第一轮的 assistant 正文前面**（不是我们的帧，也不是模型输出）。
关掉的办法是 pi 自己的设置：`<agentDir>/settings.json` 里 `"quietStartup": true`（或项目 `.pi/settings.json`）。
驱动不代写用户设置文件，所以默认保留。

## 能力位（由驱动声明，缺省都来自适配器广告）

- `supportsModelSwitch`：`session/set_model`（适配器实现为 `unstable_setSessionModel`）。
- `supportsThinkingLevels`：`session/set_mode`，档位 = pi 的思考档位 `minimal|low|medium|high|xhigh|max`（**没有 `off`**）。
- `supportsTreeFork` / `supportsHistoryEdit`：`false`（`initialize` 只广告 `sessionCapabilities: {list, delete}`）。
- `supportsAskUser` / `nativeAskUser` / `supportsSubagents`：`false`（适配器不实现 `session/request_permission` 与 elicitation，也没有子会话）。
- `steer`：沿用 ACP 基类的唯一判据（`initialize._meta.steering.supported`），适配器没广告就是 `false`。

**模型与档位的落点**：每轮开题前 `configureSession()` 都会重新落一次（复用的连接也跑），所以 `setModel()` / `setThinkingLevel()`
只记意图，真正发 RPC 在下一轮的 `configureSession()` 里（与 `opencode-acp-driver.ts` 同一口径）。

**客户端能力只有一个组装点**：`AcpAgentDriver.getClientCapabilities()` 按 `capabilities` 里的声明组出
`initialize.clientCapabilities`（目前是「声明了 `supportsSubagents` 就声明 `subagents: {}`」）。子类只加自己的
扩展位（claude 的 `session.compaction`）。同一件事别再在 `getInitializeOptions()` 里手写一遍：漏一处不会报错，
适配器只会退回 legacy 形态（子代理没有子会话行、审批/问卷通道缺席），现象与原因隔着一整个子进程。

## 首轮那两个「与回答无关的东西」

`pi-acp` 会把两样不属于回答的东西混进第一轮。两样都在宿主侧收口，别去界面上贴补丁：

- **启动横幅**（`pi vX / ## Context / ## Skills`）：适配器在 `session/new` 之后、`session/prompt` 之前把它当
  `agent_message_chunk` 推过来（那是给 Zed 的欢迎语）。ACP 的 agent 文本只能是本报文引起的**回答**，所以
  `AcpAgentDriver` 在「本 run 还没发过 `session/prompt`」时把这类块交给 `onPreludeText()`（默认丢弃），
  不进 transcript —— 落了就变成「第一条回复前面挂一堆 Context / Skills」。走 `session/load` 的回合没有横幅。
- **会话名**：适配器拿 `session/prompt` 文本的前 80 字符当会话标题（`promptToSessionTitle`），而 turn-prefix
  引擎（适配器没广告 `sessionCapabilities.systemPrompt`，宿主提示词只能拼进第一条用户消息 —— 判据
  `AcpAgentDriver.openGeneration` 的 `viaSessionSystemPrompt`，通用口径见
  [`architecture-runtime.md`](architecture-runtime.md#claude-code--codex-原版接入约定)；能力位
  `PiAcpDriver.capabilities.supportsToolPromptOverride: false`）的用户消息被宿主挂满了
  不是人话的块：开头的 `────────── Inline Markers ──────────` 横幅、`formatPromptWithSkills` 的 `[Skill: x]`
  注入块、末尾的 `[Parallel runs] / [Parallel claims]` 简报 —— 标题于是变成横幅本身。口径统一在
  `server/core/runtime/injected-prompt.ts`★（`cleanTranscriptUserText` / `cleanTranscriptSessionName`）：
  转录投影（`session-list-scan.ts`、`session-parser.ts`）出标题 / 首条消息 / 检索文本前先过它，三种注入形态各有一个
  `strip*`（生成方分别是 `server/marker-service.ts#buildGuidance`、`universal-attachments.ts#formatPromptWithSkills`、
  `claim-files-tool.ts#claimBriefingText`，改文案时识别口径一起动，`tests/unit/injected-prompt.test.ts` 把两边绑在一起）。
  另外只有标点的占位标题不算重命名（`markers/builtins/rename.ts`，挡掉模型回填的 `[[conv:rename:...]]`）。

## 新增/维护这个引擎要碰的注册面

| 位置                                                                              | 作用                                                                                             |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `server/core/runtime/engine-catalog.ts`                                           | 引擎目录（`EngineId` 由它派生，新增条目会让类型层把漏改的地方顶出来）                            |
| `server/index.ts`                                                                 | 服务实例、`engineHolders()`、`ensureEngine()`、`--engine` / `switch_engine` 白名单、`allEngines` |
| `server/engine-probe.ts`                                                          | 安装/版本探测（适配器 + 它背后的 `pi` 两个都齐才算可用）                                         |
| `server/client-state.ts`                                                          | 客户端引擎 / 默认引擎白名单                                                                      |
| `server/unified-sessions-bootstrap.ts`                                            | 统一会话索引纳入 `universal-sessions/pi-acp`                                                     |
| `web/src/components/EnginePicker.tsx` + `web/src/i18n/messages/core/{zh,en}.json` | 引擎选择器与文案（`npm run i18n:sync` 同步 12 个语言包）                                         |

## 守卫

- `tests/unit/pi-acp-driver.test.ts`：形态声明（`mcpTransport: "none"`、无 fork/历史编辑、档位集合）、
  `session/new` 不带 `mcpServers`、`PI_CODING_AGENT_DIR` 透传、模型/档位在下一轮 `configureSession` 落到
  `session/set_model` / `session/set_mode`、开题前的横幅不进 transcript、`pi --list-models` 解析、探测不谎报。
- `tests/unit/acp-layer.test.ts`：除既有协议映射外，收场与降级四条——宿主收场回调抛错仍必须收场且下一轮照常开、
  解析适配器期间点停止（不起进程、不出文本、以 `onError` 收口）、`session/load` 非 `-32601` 回落 `session/new`
  并换到新会话 id、`-32601` 之后后续回合与重放都不再试。
- `tests/unit/injected-prompt.test.ts`：三种注入形态（横幅 / skill 块 / 并行简报）的生成方 ↔ 识别方绑定
  （`MarkerService.buildGuidance` 真的能被剥掉）、注入上下文块不算用户内容、引用一段不被误切、
  导入侧 / 对话包 / 转录侧三条清洗口径不许分叉。
- `tests/unit/session-list-scan.test.ts`：横幅截断出来的会话名要丢掉、首条消息只留人话、增量续扫与整份扫描同口径。
- `tests/unit/engine-cli.test.ts`：从 npm 装的引擎清单（`pi-acp` 在其中）。
- `tests/unit/env-registry.test.ts`：`PI_ACP_PI_COMMAND` 已登记（见 [`env-vars.md`](env-vars.md)）。
- `tests/unit/dsh-acp-probe.test.ts`：`dsh` 的模型探针结束必须关掉子进程输入（`stop()` 是唯一收场出口）。
- `tests/unit/acp-client-capabilities.test.ts`：每个 ACP 驱动的 `capabilities.supportsSubagents` 与
  `initialize.clientCapabilities.subagents` 双向一致；默认 elicitation/plan 能力位不因组装而丢。
