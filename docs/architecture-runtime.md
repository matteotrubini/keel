# 运行态：投递、结算与工具桥接

服务端跑起来之后的状态机：压缩期的入站投递、子代理完成证据与派发预算、运行账本与重启续跑、问卷队列，以及引擎检测与原版 CLI 接入；最后一节是工具/审批/后台任务/模式开关这些桥接细节。协议与状态内核见 [`architecture-core.md`](architecture-core.md)。

## 目录

- [压缩期的入站投递：一个门、一个队列、一个排空点（issues/929）](#压缩期的入站投递一个门一个队列一个排空点issues929)
- [定时任务的寻址与唤醒：只认转录，不认“当下哪个对话活着”（#959）](#定时任务的寻址与唤醒只认转录不认当下哪个对话活着959)
- [定时任务的槽位与身份：周期不漂、投递不串台](#定时任务的槽位与身份周期不漂投递不串台)
- [子代理完成证据、结算边沿与派发预算](#子代理完成证据结算边沿与派发预算)
- [运行账本与重启续跑](#运行账本与重启续跑)
- [问卷队列与父代理请示](#问卷队列与父代理请示)
- [引擎与原生 CLI 的共用检测](#引擎与原生-cli-的共用检测)
- [Codex CLI 引擎](#codex-cli-引擎)
- [Claude Code / Codex 原版接入约定](#claude-code--codex-原版接入约定)
- [其他桥接](#其他桥接)
  - [工具结束实时状态（`tool_status`）](#工具结束实时状态toolstatus)
  - [工具挂死看门狗](#工具挂死看门狗)
  - [审批队列与共享展示](#审批队列与共享展示)
  - [审批三档放行与自定义规则库](#审批三档放行与自定义规则库)
  - [待答问卷进快照（重连恢复对话框）](#待答问卷进快照重连恢复对话框)
  - [后台任务列表](#后台任务列表)
    - [job 行只有一种形状（`kind:"job"`）](#job-行只有一种形状kindjob)
  - [后台任务注册表（`server/bg-tasks/`，改造自 pi-background-tasks）](#后台任务注册表serverbg-tasks改造自-pi-background-tasks)
  - [只停止 bash 命令（对话继续）](#只停止-bash-命令对话继续)
  - [edit 的 soft 参数（原 edit_soft 已合并进来）](#edit-的-soft-参数原-editsoft-已合并进来)
  - [read 覆盖：路径是目录时列出目录条目（`server/read-tool.ts`）](#read-覆盖路径是目录时列出目录条目serverread-toolts)
  - [覆盖与第三方扩展同名工具共存（`server/core/runtime/tool-overrides.ts`）](#覆盖与第三方扩展同名工具共存packageskeelsrctool-overridests)
  - [审查者模式：自动委派（`server/core/runtime/delegate-mode.ts`）](#审查者模式自动委派packageskeelsrcdelegate-modets)
  - [计划模式：只规划不实施（`server/core/runtime/plan-mode.ts`）](#计划模式只规划不实施packageskeelsrcplan-modets)
  - [模型操作浏览器页面（`browser_page` 工具）](#模型操作浏览器页面browserpage-工具)
  - [扩展 UI 桥](#扩展-ui-桥)
  - [Durable 引擎的数据来源：只认 AgentEvent，不读 `pi.live` 槽位（`server/durable/durable-event-projector.ts`）](#durable-引擎的数据来源只认-agentevent不读-pilive-槽位serverdurabledurable-event-projectorts)
  - [Correlated host conversation creation](#correlated-host-conversation-creation)

## 宿主 → 模型的三个注入面：人格 / 事实 / 工具

宿主对引擎的意图只有三件事：**这一版是谁**（提示词）、**此刻项目里发生了什么**（事实）、**模型能做什么、怎么调**（工具面）。三者各有唯一落点与唯一不变量，跨越边界时必须是**契约字段**而不是各自的默认值：

| 面     | 单源                                                                                            | 不变量                                                                              | 兑现点                                                                                |
| ------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 人格   | `server/core/runtime/adapters/sdk/prompt-render.ts`                                             | 整份提示词只在「按需加载生效」时替换；目录不随已加载状态变化                        | SDK `before_agent_start`                                                              |
| 事实   | `server/core/runtime/domains/turns/turn-context.ts`（形状与判据在 `contracts/turn-context.ts`） | **持久**（进转录）、**位置唯一**（本轮用户消息之后）、**不重复**（同 key 只说一次） | pi：`sendCustomMessage({display:false},{deliverAs:"nextTurn"})`；ACP 等：拼进用户正文 |
| 工具面 | `shared/tool-surface.ts`（`surface`）+ 各工具定义的 `exposure`                                  | 卡片类工具必须 `model-only`（只能顶层调用）                                         | pi：工具定义 `exposure`；keel：`defaultExposure` + codemode 过滤器                    |

**事实为什么不能是「每次请求临时追加的尾部 system 消息」（#1190）**：Anthropic 通道把 `cache_control` 打在**本请求最后一条消息**上，那条就是最深缓存断点。临时追加的东西在下一请求里位置已经变了，前缀无法复现，于是每轮只剩「系统提示词 + 工具定义」两段命中（0.134 网关实测 `cache_read` 恒为 15999）。更早的 0.133 走 `sendCustomMessage(…, {deliverAs:"nextTurn"})`：旁注**落进转录**，位置固定，前缀天然成立。判据因此不是「文案稳不稳定」，而是「下一请求的整段序列能不能以本请求为整段前缀」。`context` 钩子只允许裁剪 / 改写，**不许加长**（`tests/unit/turn-context.test.ts` 的静态守卫扫生产代码）。

**卡片类工具为什么必须 `model-only`（#1189）**：`present_files` / `ask_user_question` / `agent_bot` 的用户可见效果**只**由顶层 `toolCall.details` 渲染（`web/src/features/messages/blocks/ContentBlock.tsx` 等）。放进 `codemode` 脚本调用会真的执行成功、回执也写「已展示」，而界面上什么都没有。所以「这算不算卡片」必须是可检查的登记（`shared/tool-surface.ts` 的 `TOOL_SURFACES`），两个引擎各自兑现：pi 写 `exposure`、keel 走 `defaultExposure`，并且 keel 的 codemode 插件按同一判据把 `model-only` 排除在脚本可调用集之外。反例是 `plan_update`：它的效果走 `plan_updated` 帧，嵌套调用照样更新界面，所以**不在**表里。前端各组件只认 `web/src/transcript-cards.ts` 导出的常量，禁再写 `name === "present_files"`。守卫：`tests/unit/ui-surface-tools.test.ts`。

## 流式期的轮中注入：一种新的投递形态（#1138）

回合正在跑时再塞一段文字，原先只有三种出路（排插队队列 / 排跟随队列 / 中断重发），现在多了一种：**真投进当前这一轮**。这四种出路的知识收在 `server/universal/live-delivery.ts` 的纯函数 `planLiveDelivery()`——没有 IO、不碰 `Conversation`，加引擎只改输入不改分支（与内核的门同一条思路：判定是纯函数，副作用留给调用方）。

两条不变式优先于一切：

1. **抢占式注入不能与在飞工具共存**。ACP 的 `_session/steering` 接收内容即中止当前生成周期（`AcpAgentDriver.steerPreempts` / `AgentCapabilities.steerPreempts`），工具在飞时注入会让那个调用的结果永远不到——转录里留下一条永远「运行中」的调用。所以 `planLiveDelivery` 在这一格返回 `enqueue-steer`，不是 `inject`。
2. **不越过已在排队的消息**。插队队列或跟随队列非空时一律排队，否则新消息先于先来者被模型看到。

能力位只有**一个**推导：`initialize._meta.steering.supported` 广告为真才算支持，`-32601` 单向降级为不支持且不再翻回。适配器没说支持就当没有——驱动不再声明「这个引擎类可能有」，那会让「静态猜 + 运行期校正」变成两个真相，作用域也对不上（driver 是每对话一份）。本 PR 之前会话层还存了一份 `steeringUnsupported`，已删。

一个回合被注入切成多段后，**孤儿工具调用收口必须从本回合第一段 assistant 消息往后扫**（`ActiveUniversalTurn.stretchStartId`）。只看最后一段会漏掉前面几段里没拿到结果的调用，那正是 #1113 修掉的那种「永远运行中」。同理，注入是异步的（含 30s RPC 超时），回来时这一轮可能已经收口：此时内容必须照常落账（引擎已经收下了），但**不再**开新的流式消息。

## 压缩期的入站投递：一个门、一个队列、一个排空点（issues/929）

往一个对话里塞文字只有四种可能：投进正在跑的一轮、开新一轮、**现在不能投（门关）**、对话没了。压缩是第三种——`session.prompt()` 在压缩期间直接抛错，而 `session.steer()` 只是把消息塞进「只有活轮才会取」的 steering 队列。旧实现让十几个调用点各自判断这件事，于是每多出一种门（压缩、等回话、过户）都会漏掉几处：完成通知 8 秒后放弃并谎报「已通知」，`steer` 塞进一轮永远不会发生的队列（issue #929）。

现在只有两处知道这件事，且各自只有一个出口：

- `server/core/runtime/domains/turns/gate.ts` 是**唯一**的门态判定：`turnGateOf(conv)` 只读两个字段（`acceptsTurns` / `compaction`），给出 `open / compacting / closed`；`TurnGatedError` 是「门关却有人喂轮」的唯一错误；`isCompactionRejection()` 是全仓**唯一**一处按 SDK 文案判定压缩拒收——两份正则的上一版已经分叉过。
- `TurnRunner` 是唯一执行者：`start / steer / startCustom` 在入口统一 `assertGateOpen()`（门关即抛，**绝不触达 SDK**）；`deliver()` 把结论翻成真实回执——门关 → 留队（`queued`）或如实 `missed`，空闲 → **等 SDK 报告受理**才回 `started`（不 await 整轮），运行中 → 先判门再 steer。
- `Conversation.setCompaction` 是门相位的**唯一写者**，且门有两相：`queued`（`compact_context` / `/compact` 请求时置位——此刻 SDK 的 `isCompacting` 还是 false，正是旧实现漏掉的窗口）与 `running`（`compaction_start` 置位，`compaction_end` 含失败/取消清空）。两相都关门，但**只有 `running` 上横幅**（`Conversation.compactionView()`）：`queued` 是「已请求、还没开压」的那一小段，提前亮进度条会从回合尾部一直亮到压缩结束。`queued` 的唯一含义是「有请求排着」，所以 `clearManualCompaction()` 清请求时**连带开门**（`running` 相不碰）——开门不再依赖 SDK 的 `compaction_end` 一定会来。

四条不变量（动这里之前先读）：**门关不碰 SDK**；**门关只有两种结论**（留队，或如实 `missed` 让调用方转无头 / 报错）；**回执只在 SDK 受理后才说 `started`**（受理之后的失败属于这一轮，由 `onTurnSettled` 报——退化成 `missed` 会让上层把同一轮再跑一遍）；**排空点只由门开触发**（`compaction_end`；`/compact` 与手动压缩的失败路径在 `finally` 里清门并排空）。

留队只在一个地方：`PromptParking`（每对话一份，压缩期间停放完整 `TurnInput`；排空时多条合并成一条）。所有入站口都经过同一个 `park` 口：用户提示（`turn-submission.ts`）、系统旁述与定时唤醒（`client-runtime.ts`）、编辑重问（`dispatch-handlers.ts`）、子代理派活（`subagent-runtime.ts`）。**退役不留队**：队列的排空点只有压缩门开，退役对话永远等不到；那里 fail-closed 地回 `missed`，由宿主转成可见错误（`onTurnError` → `notice`）。

前端因此多一条 ack：服务端入队后发 `{ type: "prompt_queued", conversationId, text }`，`web/src/optimistic-queue.ts` 的 `markOptimisticPromptEchoQueued()` 把对应的乐观回显标记为「已入队」。标记过的回显不再按 15 秒 TTL 回收（压缩常超过 15 秒，气泡先消失再冒出来比直接报错更糟），改由 `reconcileOptimisticPromptEchoes()` 在真正的 user 消息落账时按正文对账收掉；只留一个 10 分钟的安全上限，防止服务端丢意图时留下永久幽灵气泡。

守卫：`tests/unit/turn-gate.test.ts`（门态三值、四个入口零 SDK 调用、回执语义、文案单源、SDK 并入别人的轮时相位归还）与 `tests/unit/delivery-gate-single-source.test.ts`（判定只在 `gate.ts`、闸接在 `TurnRunner` 上、死门不许复活）；`tests/unit/optimistic-queue.test.ts` 覆盖「已入队回显不再按 TTL 消失」。宿主那套 `server/conversation-delivery.ts`（`deliveryMode()` / `ConversationDelivery`）已删：它零生产调用者、却仍被文档当 ★ 单源——守卫只断言文件里存在某段字，于是「守卫全绿、红线已假」。

## 插话与追问：一个 TurnInput、一个 SDK 投递口（#1110）

用户一次输入只构造一个 `PreparedUserTurn`。`text` 是含文件引用、视觉桥与文字引用的模型正文，`visibleText` 供标题与 UI，`images` 是当前轮图片块，`attachments` 是无 base64 的内容寻址引用。附件只由 `prepareUserTurn()` 处理一次，idle、steer、followUp 共用同一份内容。

`ClientRuntime.feedTurn()` 只把 `queue` 映射为 `steer` 或 `followUp`，随后统一进入 `TurnRunner.start()` → `feed.ts` → `session-turns.promptSession()`。生产路径调用 SDK `session.prompt(text, { images, streamingBehavior })`，空闲时直接开轮，运行中原子入队。准备期间从 idle 转 streaming 时 SDK 会重新判定，不再需要 `_pendingNextTurnMessages` 旁注。

提交、压缩期停车与撤回后的重建统一落在 `server/core/runtime/app/turn-submission.ts`。`PromptParking` 停放完整 `TurnInput`，多条停车消息排空时正文、图片、图片引用和附件引用按原顺序合并。`ConversationQueues` 是排队结构化事实源，SDK `queue_update` 只有文本，经 `reconcileQueuedEntries()` 保留同文不同图的完整载荷。快照同时给旧字符串字段和 `queue.entries`。删除或撤回按稳定 queue id 定位，先捕获完整本地条目，再 `clearQueue()` 并按原顺序重投幸存项。重投期间暂存 SDK 的中间 `queue_update`，完成后一次对账完整结构化条目。前端直接消费 `entries`，撤回时恢复 `attachmentHash` 并可按 URL 预览。重投由宿主按哈希恢复图片和文件内容，不再从 `<attached-image>` 反推图片。多图与多文件按原数组顺序逐项保存、恢复。

回归：`tests/unit/core-domain-turns-attachments.test.ts`、`tests/unit/core-attachments-adapter.test.ts`、`tests/unit/core-app-client-runtime.test.ts`、`tests/unit/core-kernel-conversation.test.ts`、`tests/unit/queue-utils.test.ts`、`tests/unit/optimistic-queue.test.ts`。

## 定时任务的寻址与唤醒：只认转录，不认「当下哪个对话活着」（#959）

定时任务记录的是「报告该落在哪条对话」，而一条对话能不能执行是两件不同的事：前者是**持久寻址**，后者是**瞬时可达性**。旧实现把它们搅在一个控制流里——找不到活着的对话就改投到「同项目最活跃的那个」，并把新对话写回任务绑定。于是任何一次「暂时不可达」都会变成永久后果：几秒的上下文压缩窗口、会话退役换绑（#958）、服务重启、标签页关掉，以及最容易撞上的——打开对话数超上限时的 LRU 收起（`makeRoomForConversation`）把老对话从内存里收走。周期任务从此汇报到别人的对话；回落也失败时绑定被清空，一次性变成永久无头。

现在分三层，每层只有一个事实源：

**谁能建、谁能看见**：`schedule` 工具的定义归宿主（`server/schedule-agent-tool.ts`），内核只挂载——标准引擎走 `CoreEngineOptions.hostTools`（`HostToolPorts.schedule`，`server/core/runtime/app/host-tool-mounts.ts` 决定挂给哪个对话），非标准引擎（Claude / Codex / DSH / Agy / Durable）走工具桥接 `buildKeelHostTools`。两条路读的是同一个 `SchedulerStore`，所以 `schedule(action="list")` 看到的是同一批任务（面板建的、别的引擎建的都在里面）——「AI 能不能发现现在的定时任务」就取决于这一条。改已有任务走 `schedule(action="update", id, …)`（只改给了的字段，走 `upsert` 的 patch 语义；未知 id 不会顺手新建一个），不用「删掉重建」。只有普通主对话注册：子代理 / Bot 私聊 / 定时任务自己开出来的会话都不是稳定的汇报地址。

**非标准引擎怎么投回自己的对话**（#1112）：桥接的 `schedule` 绑定**创建它的那条对话**（`executionSource` 交 cwd + conversationId），触发时由 `EngineSeatService.wakeConversation` 投进去（回合在跑就排队、空闲就起一轮）。等待语义与 pi 对齐：`noteConversation` **等整轮**（子代理完成通知的簿记要等它真跑完），`wakeConversation` 只等「受理」——回执取 `ClientRuntime.deliverNote()`（`TurnRunner.deliver()` 的 `started`/`delivered`/`queued`/`missed`），**不再**拿「等整轮的 promise 赛 1.5s」当受理判据：那一轮若在 1.5s 内失败（模型 401 / 引擎秒退），旧实现会回「投递失败」，上层据此把同一轮**再跑一遍**。两条入口共用同一份投递规则，别在别处再写第二条。可达性只说真话：**对话开着才算可达**——通用引擎没有按转录重建驱动通道的能力，所以桥接声明 `resumable: false`，创建回执只承诺「开着时投回，关着这次转后台执行」。调度执行器的接线单源在 `server/scheduler-executor.ts`：按 `engineHolders()`（同源清单，不另建引擎表）找到持有者，没人持有才回退 pi 的按转录恢复（见下一节的身份校验）。只有真的不能唤醒的引擎才允许 `delivery: "panel"`，那时工具的 `description` / `promptGuidelines` / 回执必须同步改成「无头执行、报告进面板」，不许在 schema 里承诺做不到的事。守卫：`tests/unit/core-schedule-tool-registration.test.ts`、`tests/unit/tool-bridge-host.test.ts`、`tests/unit/universal-schedule-wake.test.ts`。

**同一支端口也管「呈现类」工具**：`present_files` / `skill` 与 `schedule` 一样是「定义归宿主、内核只挂载」（`HostToolPorts`，实现在组合根 `server/index.ts`，技能目录 = `discoverDiskSkills` 减去该客户端的 `disabledSkills`）。`browser_script` / `browser_design` 的定义留在宿主（`server/browser-{script,design}-tool.ts`，内核不新增 SDK 依赖），经 `HostToolPorts.browserScript/browserDesign` 挂载，与内核的 `browser_page` 共用同一支 `pageCall`（`contracts/page.ts`）——三个工具一起挂。**别在 `engine-sessions.ts` 里只挂一个**：这三个 + `present_files` / `skill` 曾经各自「定义在、开关在、AI 看不见」了一整版，根因是守卫只比对一张手写对照表。现在 `tests/unit/tool-registration.test.ts` 扫**真实挂载点**：默认开启的工具在标准引擎里必须真有挂载点，缺口只能进 `PI_GAPS` / `NOT_MOUNTED` 棘轮表（只许变短，挂上不删就红）。`communicate`（跨对话收发）与 `conversation`（子代理生命周期）是子代理协作的两件套，都已经在标准引擎里挂上：`conversation` 走 `subagents.ts` 的 `toolFor()`，`communicate` 走 `app/communication-host.ts`（地址只认运行时里真有的对话、项目边界按父链根算、投递只走唯一喂轮出口 `runtime.noteConversation`，压缩门关着时回 `queued` 让消息留在收件箱，`escalate` 交给问卷）。

**引擎无关的宿主工具要两边都挂**（标准引擎走 `hostTools` 端口，非标准引擎走工具桥接）：`claim_files`（认领表全局单源 `ClaimStore`，一份表给所有引擎共用，跨引擎互斥才成立）、`canvas`（只读 dataDir + cwd）、`worktree`、`sandbox`、`phone`。接线口径：

- `worktree`：定义归宿主 `server/worktree-tool.ts`；切工作树 = 换工作区，标准引擎经 `runWorkspaceCommand` 走同一条工作区队列（`server/workspace-queue.ts`），universal/DSH 直接调自己的 `setCwd`。
- `sandbox`：定义归宿主，宿主侧只认一个**窄面** `SandboxToolStore`（`list/get/getByCwd/create/persist/promote/diffWithSource`），`SandboxManager` 结构化满足它。标准引擎的 `SandboxPort`（`createCoreSandbox`）与 `sandbox` 工具**共用同一个 `SandboxManager` 实例**（注册表按 dataDir 共享），不会出现两份实例互相覆盖；写回 / 销毁的审批口由内核 `HostToolMountContext.askApproval` 递进来。
- `phone`：内核补了 `DispatchSession.phoneCall`（与 `resolvePhoneCall` 配对）；标准引擎走 UI 桥的挂起表，universal/DSH 各自补 `phoneCall` / `resolvePhoneCall` 与 `pendingPhoneCalls`，帧仍是 `phone_request` / `phone_response`。
- `mcp_manage`：**不能共用一份宿主**——pi 走自己的连接域 `McpProjectRuntimeRegistry` + `mcp.json`，DSH 走自己的 `mcpProjects`；Claude/Codex 的 MCP 由各自 CLI 管理，**不挂**这一件（`buildKeelHostTools` 不传 `mcpManage` 即可，`INTERNAL_MCP_EXCLUDED_TOOLS` 里也留了 `mcp_manage`）。
- 结构化派单：`conversation(action="spawn", brief={task, expected_outcome, required_tools, must_do, must_not_do, context}, template=…)`，六段在 `server/core/runtime/delegation-brief.ts` 校验（短段打回，`brief` 必须点名模板，且与 `tasks[]` 扇出互斥）。
- `conversation`（派单 + 运行管理）：**所有引擎同一个工具**，不再有外部引擎专属的第二个派单出口（旧的 `delegate_task` 已下线）。桥接里经 `buildKeelHostTools({ subagents: this.subagentHost })` 挂 `makeSubagentTool(..., { hostBridge: true })`，`INTERNAL_MCP_EXCLUDED_TOOLS` 里**不**排除它。为什么曾经排除过：外部引擎没有 SDK 的 `conversation`，`/subagent` 又只能落到 `this.currentModel`，于是「agy 会话 → keel 侧模型」两侧都到不了（#1079）——那时只能加一只只给外部引擎用的窄工具。统一的关键是 `hostBridge` 那句说明：外部引擎**自带**子代理，不写明「宿主侧模板 / keel 侧模型」模型就会两边各派一次。子代理仍跑在**同一引擎**上，所以 `model` 设不上时 `spawnSubagent` 必须**如实拒绝**（并把半成品子代理从列表里摘掉），不能像老实现那样 `catch {}` 后悄悄用引擎默认模型——那等于对用户谎报「已派给内网模型」。`/subagent` 同步支持 `--model` / `--template` / `--persist`，命令描述写明「同引擎」。守卫：`tests/unit/subagent-slash.test.ts`、`tests/unit/universal-subagent-model.test.ts`、`tests/unit/tool-bridge-host.test.ts`、`tests/unit/universal-markers-and-mcp.test.ts`、`tests/unit/delegation-brief.test.ts`。
- **桥调工具必须给执行上下文**（#1111）：内部 MCP 桥（`universal-session.ts` 的 `buildInternalMcpTools` / `execTerminalTool`）没有 pi 会话，但工具签名第 5 参是必填的 `ExtensionToolContext`，而 `conversation` 派单直接读 `ctx.cwd`。传 `undefined` 的后果是外部引擎派单必崩 `Cannot read properties of undefined (reading 'cwd')`——这坑从前挂在 `delegate_task` 上，工具统一后原地复现。桥只能给出 cwd，所以统一走 `bridgeToolContext(cwd)`（`server/tool-bridge-host.ts`）；将来要更多字段应改在**构造期**注入（如 `makePresentFilesTool(options.cwd)`），不要往桥里补——桥后面没有活会话。守卫：`tests/unit/tool-bridge-host.test.ts`。
- `memory`：不是引擎差异，属 **Bot 执行面**——`deviceTaskToolFace.tools()` 在有 `memoryRoot` 时交出 `memory`，写入配额挂在 `BotExecutionCapability.memoryQuota`（每回合 ≤2 / 每会话 ≤20）。
- **引擎原生子代理要进左栏，必须先在 ACP `initialize` 里声明 `clientCapabilities.subagents`（对象形式）**：codex-acp / claude-agent-acp 用这个字段决定走「标准子会话协议」还是 legacy 协议——声明了才发 `subagent_update` 公告子会话（`acp-driver.ts` → `ensureAcpSubagentConversation` 建只读子会话行），没声明则 codex 只发 `Start subagent / Complete subagent` 工具卡片，子代理活在引擎进程里，左栏与 `conversation(action="list")` 都看不见（同一条规则覆盖 claude / opencode / dsh / codex 四个 ACP 驱动，新驱动别漏）。守卫：`tests/unit/claude-codex-acp-drivers.test.ts`。
- **原生子代理只能「单独停止」，不能喂提示词**：ACP subagents 规范只允许 `session/cancel`，且仅当该子会话公告了 `capabilities.cancel`（对象；`null`/`{}`/省略都表示不允许）；`session/prompt` / `load` / `resume` / `close` 一律禁止。`session/cancel` 按规范以 **notification** 发送（`AcpAgentDriver.cancelMode` 默认 `notification`：`@agentclientprotocol/sdk` 的 v1 bindings 里它就是 `notificationSpec`，发成 request 只会拿到 `-32601`，等于什么都没发出去）；只有不按规范、只认 request 的手写适配器才覆盖成 `request`。`acp-driver.ts` 把能力记进 `AgentSubagentInfo.capabilities`，`cancelSubagent()` 校验后发 `session/cancel`，并把该子会话挂起的审批以 `cancel` 应答（协议要求）；宿主 `stopSubagent()` 对只读子会话沿 `subagentParentId` 找根对话的驱动，**不本地伪造取消状态**，等引擎回 `idle/cancelled`。父回合已结束（连接已关）时无法取消，属后台子代理范围。线协议 `stop_subagent` + 左栏只读运行中行的停止按钮。守卫：`tests/unit/acp-layer.test.ts`、`tests/unit/universal-agent.test.ts`。
- **ACP 的内联图片有硬上限**：`image` 块就是 base64 直塞 `session/prompt` 的 JSON-RPC 行，再交给适配器递模型 API。`AcpAgentDriver.maxInlineImageBytes`（5MB，取各引擎里最紧的 Claude 单图上限）让超限图片走 `materializeUploads` 落盘、以路径进正文；不设的话 20MB 截图会变成一行几十 MB 的 JSON，加一个注定被 API 拒的请求。
- **切到历史对话时按需重放原生子会话**：原生子会话是 `isEphemeral`（不落盘），重启后只有父会话 `session/load` 重放能重建。**触发点只有一个：`UniversalSession.activateConversation()`**（启动、`switchConversation`、`setCwd` 切项目、`adoptHeldConversation` 接手、删/关掉当前行后回落，全部走它）——别再往各个 `activeConvId = …` 赋值处补钩子，漏一处就是「打开历史对话看不到子代理」。若父转录里有 `convId=acp-sa-…` 的合成卡、且对应子会话不在内存，就开一条**一次性 ACP 连接** `session/load` 重放（`session/resume` 明确不重放），只把子会话流量灌进现有 sink、丢弃根历史，load 返回即关连接。250ms 去重抖动；每个 `(对话, driverSessionId)` 成功后不再尝试（失败可重试，引擎广告不支持 `load` 时驱动记住这一点，不再为每次切换白起进程）；`replaySession()` 是**三态**——`replayed` / `skipped`（活连接或活子行已经是事实源，现有行不能动）/ `failed`（半成品行要清掉），只有 `failed` 才触发删行，别再把「不用重放」和「重放失败」合并成一个布尔；重放收尾走与真回合同一个 `afterRunCleanup()`（codex 的模型改写代理就靠它关回环端口）；有活动回合、子行仍存活、非原生子代理引擎时跳过；重放在飞时 `prompt` 等待它收尾，避免撞上驱动的 "already running"。守卫：`tests/unit/acp-layer.test.ts`、`tests/unit/universal-agent.test.ts`。
- **回合收尾的子代理普查**：`finalizeTurn` 在 `settleSubagents()` **之前**调 `noteAcpSubagentTurnEnd()`（`acp-subagent-runtime.ts`），数「父回合结束时仍 streaming 的原生子行」——深度、已活时长、距最后一次更新的空闲时长、是否可取消，并按会话累计 `turns / turnsWithLive / liveTotal / maxLive`；`KEEL_ACP_SUBAGENT_CENSUS=1` 时每回合打一行 `[acp-subagent] turn-end {…}` JSON。这是 #1149 的观测前置：只记**切断瞬间**还活着的数量，本身不改关闭策略（跨回合保活由下面的 `AcpSessionSlot` 承担）。守卫：`tests/unit/acp-subagent-census.test.ts`。
- **ACP 连接的生命周期收进 `AcpSessionSlot`（driver 私有，`server/universal/acp/acp-session-slot.ts`）**：`state`（`closed → opening → idle → prompting`）、`origin`（`fresh/replayed/reused`）、`connection` / `sessionId`、原生子会话的 `subagentSinks` / `subagentInfo` / `subagentSeenAt` / `subagentCancel` 全归槽；`release(reason)` 是**唯一关闭点**（并发调用共享同一次关闭，槽在 callback 落定后才清空回 `closed`）。
  **连接寿命 = 对话寿命**：回合正常结束**不**关连接，`idle` 就是保活态，下一个回合复用同一个适配器进程（只重跑 `configureSession`，不再 `initialize` / `session/new|load`），原生子代理也能在父回合结束后继续跑。关闭点只有四个 `reason`：`abort`（含被取消的回合）、`dispose`、`connection-lost`（适配器进程自己退出）、`superseded`（换引擎会话 / 开会话阶段就失败）。因此**没有** `draining` 状态；回收有两个来源：对话 dismiss / dispose，以及**空闲到期回收**（`KEEL_ACP_IDLE_REAP_MS`，默认 10 分钟，`0` 关闭）。空闲到期是软判据——到点时再看一眼当下状态，`active` / `starting` / 连接不在 `idle` 就不收，只有「还有活子代理」才续一轮计时（保活优先于回收）；没有活子代理才 `release("idle-reap")`。全局驻留上限仍留作后续。
  **活性只有一个出口**：`liveChildSessions()`（槽）→ `BaseAgentDriver.liveSubagentSessionIds()`（驱动）→ 宿主的 `finalizeTurn`。它同时决定「回合收尾是否保留子行与卡片」与「哪些合成卡不算孤儿」（`closeOrphanToolCalls` 的 `skipToolCallIds`，卡 id 由 `acpSubagentCardId()` 单点生成）。判据里带**陈旧期** `ACP_SUBAGENT_STALE_MS`（15 分钟）：只被公告过、之后再也不更新的幽灵子代理不算活，否则它会永久阻止收尾与未来的回收。别在宿主再遍历会话表算第二份「谁还在跑」。守卫：`tests/unit/acp-session-slot.test.ts`、`tests/unit/acp-layer.test.ts`、`tests/unit/universal-agent.test.ts`、`tests/unit/turn-plan-orphans.test.ts`。
  **`abort()` 的三种窗口**（别合成一个副作用）：有回合在跑 → 取消它并收连接（`session/cancel` 是会话级，该连接上的子会话一起被取消）；回合在起但还没登记 run → 只置停止标记，不碰连接（那条连接正是这一轮要复用的）；什么都没在跑 → 收掉这条保活连接，子行由 `onSubagentClosed(reason)` 标 `unknown` 并带原因（宿主把同一句原因写进子行与合成卡）。
- **工具卡生命周期只有一份（`AcpToolCallRouter`）**：根回合、原生子会话流量、`session/load` 重放喂的是同一种帧型（`tool_call` → 递增的 `tool_call_update` → `completed/failed`），所以起卡、增量参数、流式输出累加（`_meta.terminal_output_delta` 与只带退出码的收尾帧）、只结算一次全在同一处。`trackLifecycle=false` 表示「在重建转录，不是在跟直播」。重放别再写第二份「够用就行」的卡形态——那份已经丢过一次流式输出（`tests/unit/acp-layer.test.ts` 的 `accumulates a replayed child's streamed tool output`）。

`conversation_read` 那个独立工具已删除（与 `conversation` 同名争位且从没挂载过，读转录归 `conversation` 的 `get_result`/`list`）。

**需要会话实况的三件**（`app/session-tool-mounts.ts`）：`communicate`（跨对话收发）、`compact_context`（模型主动压缩）、`plan_update`（结构化计划）。

- `compact_context` 先**登记**再**就地收口**：工具在回合中间不能真压（`session.compact()` 第一件事就是 abort 当前轮），所以只登记请求并关压缩门（`markQueuedCompaction`）；工具结果带 `terminate`（`server/compact-context-tool.ts`），agent 循环在这批工具结果之后立刻结束这一轮 → `onTurnSettled` → `client-assembly` 的 `runManualCompaction()` 调 `session.compact(instructions)`。压缩完成后把一句「继续」喂回同一对话（工具路径 `resume: true`），模型在压缩后的上下文里接着干；压缩期攒下的用户消息优先（排空了就不自动续接），客户端断开 / 对话退役 / 已有一轮在跑也不续接。失败必须把门清掉，否则对话永久卡在压缩态。指令文本归宿主（`buildCompactionInstructions` 的保留规范），排队与执行归内核（`app/manual-compaction.ts`）。
  **不丢**：登记时同一份请求落到 sidecar（`<sessionFile>.pending-compaction.json`，宿主 `server/pending-checkpoint-store.ts`，端口 `PendingCheckpointStorePort`）；进程恰好在「工具返回 → 压缩开始」那几毫秒里被杀时，下次打开会话由 `restoreManualCompaction()` 读回来当 pending（**不关门**：没人说话的对话关门只会把投递全 park 住），下一次收口补做。读回与工具入口共用同一份正文门禁，过期（>24h）或不合格直接丢弃——执行路径仍只有 `runManualCompaction` 一处，sidecar 只表达「还欠一次压缩」这个事实。
  **已知退化**：`terminate` 只在「这批工具结果全都是 terminate」时成立（`agent-loop.js` 的 `shouldTerminateToolBatch`）；模型把 `compact_context` 和别的工具放进同一条 assistant 消息时退化成「等这一轮自然结束再压」。全量转录实测（3194 个会话 / 3 次调用）**0 次**混批，所以不为它打 `finishTurn` 补丁——退化只是变慢，不会更糟。
  **正文单源**：模型写的 `summary` 不交给摘要模型——宿主在会话打开时把 `installCompactionInstructions` 装到会话上（`settingsFrame.installCompactionPatch`），压缩时用内核的 `takePendingCheckpoint` 把正文取走当结果；取走即请求已执行，所以自动阈值压缩（`_runAutoCompaction("threshold")`，排队期间让位）与收口后的手动压缩**永远只压一次**，也不会为同一份正文再发摘要请求。`keepRecentTokens` 由 `applyCompactionBoundary` 落到这一次压缩的会话设置上（`finally` 还原）。压缩完成后发一条 notice（正文来源 / 字数 / tokens 前后）。守卫：`tests/unit/compaction-instructions.test.ts`、`tests/unit/manual-compaction.test.ts`。
- `plan_update` 只写一处：`handlers().updatePlan()`（`plans.json` + `plan_updated` 帧 + 刷快照），工具自己不碰存储，摘要格式单源 `formatPlanSummary()`。**计划必须同时进快照**（`SnapshotConversationView.plan` → `buildSnapshotState` 恒出 `plan: … ?? null`）：客户端收到任何一帧快照都会整体替换 `state`，快照里没有 `plan` 就等于把刚设上的看板抹掉——只靠 `plan_updated` 帧时，模型一调工具看板亮不到一帧就消失（表现为「`plan_update` 调用无效」）。读计划的地方是 `ClientRuntime.conversationView()`，它读的 `plans` 端口由组合根注入 `createPlanStoreFor(stateStore.dataDir)`——**与 `updatePlan` 写的必须是同一实例**，否则两份 `PlanStore` 会互相覆盖同一份 `plans.json`。守卫：`tests/unit/core-app-goal-handlers.test.ts`（写 → 读 → 组帧一条链）与 `tests/plan-mode-test.mjs`（真服务 + 真模型回包后断言快照里还有计划）。

上一轮收尾后，`worktree` / `sandbox` / `mcp_manage` / `phone` / `memory` 都已接线，`NOT_MOUNTED` 棘轮表里不再有这 5 条。守卫：`tests/unit/tool-registration.test.ts`（真实挂载点扫描 + 棘轮只许变短）、`tests/unit/core-schedule-tool-registration.test.ts`（标准引擎的端口挂载面）、`tests/unit/tool-bridge-host.test.ts`（非标准引擎桥接清单与「没传就不装」）、`tests/unit/device-bot-tool-face.test.ts`（Bot 执行面的 `memory`）。

| 层            | 事实源                                                     | 约定的不变量                                                                 |
| ------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 寻址          | `SchedulerTask.sessionFile`（老任务兼容 `conversationId`） | 只认持久身份；运行时 `c<N>` 是每客户端各自的序号，**不参与寻址、不写回绑定** |
| 可达性 + 投递 | `ClientRuntime.deliverNote`（→ `TurnRunner.deliver`）      | 有持有者就投；门关着就是**排队**，不是失败；回执只回答「进去了吗」           |
| 策略          | `server/scheduler-delivery.ts`                             | 投不进就退后台执行 + 如实告知，**绑定一字不改**；改绑是用户命令              |

唤醒顺序（`AgentService.wakeConversation`）：

1. 有转录地址 → `findSessionOwner(转录)` 找这条转录**此刻**的持有者（跟「从历史打开对话」用的是同一个判定），找到就 `deliverNote` 投进去。门关（压缩 / 退役窗口）时这一步返回「已受理 + 排队」，`compaction_end` 自己排空；「这一轮跑成什么样」不回到投递回执里（那是 `onTurnSettled` 的事）。
2. 没有持有者 → 按转录**恢复**一个持有者再投：`scheduler:wake-<taskId>` 这个后台客户端 `switchSession(转录)`。它跟无人值守持有方同族：用户把这条对话当普通对话打开时，`releaseScheduledConversation` 会让它先放手，两个 writer 不会抢同一份转录；任务取消时 `releaseSchedulerClient` 连它一起收。
3. 转录真的没了 → 后台执行（`chatFromScheduler`），绑定保持不变，下次触发仍然先找原对话。回执里带上真原因（`转录无法恢复…` / 宿主错误），不再笼统说「原对话不在」。

「同项目最活跃对话」这条回落已删除（`wakeViewportInCwd` / `findViewportInCwd` / `resolveSchedulerTarget` / `trySteerScheduler` 一并删）：把报告投进用户恰好在聊的另一条对话不是回落，是换了一个实体。老任务（只存了运行时 id、没有转录文件）第一次成功投递后会补录 `sessionFile`，此后也走上面的顺序；若当前进程里存在多个同名 `c<N>` 候选则如实报「无法安全投递」，绝不猜一个。

守卫：`tests/unit/delivery-gate-single-source.test.ts` 禁止在 delivery 模块外把 `gated` 当失败回给调用方、禁止复活那四个「换一个对话」的入口；`tests/unit/scheduler-wake-delivery.test.ts` 钉住策略边界（投回原对话 / 恢复后投回 / 不可达则后台 + 不改绑 / 异常不炸调度循环）；`tests/unit/schedule-agent-tool.test.ts` 钉住「既没有持有者、也恢复不了」时如实失败。

## 定时任务的槽位与身份：周期不漂、投递不串台

**模块边界**（一句话：策略在纯函数里，接线在一个组合根里，引导文件只做 `new`）：

| 关注点                                       | 单源                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| 任务规格 / 槽位 / SQLite 持久化 / 并发与超时 | `server/scheduler-tasks.ts`                                               |
| 投递策略（持久寻址、失败不改绑、回执语义）   | `server/scheduler-delivery.ts`                                            |
| 接线（谁持有这条对话、退到哪、通知怎么写）   | `server/scheduler-executor.ts`                                            |
| 单次执行的收尾（中止 / 超时 / 登记）         | `server/scheduler-run-scope.ts`（Cordis `Scope`：`dispose()` 是唯一出口） |
| 面板编辑 / 运行历史 / 打开对话               | `web/src/components/SchedulerPanel.tsx`                                   |

**周期稳定（槽位推进，不是「跑完 + 间隔」）**：一次触发在 `occurrence.scheduledFor` 里记下**计划槽位**，下一格由 `nextSlotFrom(task, 槽位, now)` 推进——cron 取 `nextCronFire`，interval 取 `nextIntervalSlot`（`槽位 + k × 间隔`，`k` 取到第一个大于 `now` 的格）。旧实现用「跑完时刻 + 间隔」，每跑一次就把周期推后一个执行时长（60 分钟的巡检跑 5 分钟 → 65 分钟一格，一天偏两小时）；现在跑得久只会**跳过错过的槽位**，不会拖慢节奏。排期形状（`kind` / `spec` / `timezone`）在一轮里被改过时，旧槽位不再属于新规则，从「现在」重新起算一个完整周期。并发上限打满时，到期但起不来的任务退避 `CAP_RETRY_MS`（1s）再看，不允许 `setTimeout(0)` 空转；任何一次跑完都会重排定时器，所以空出槽位不会错过。 **相位的写点只有一个**：`setPhase()`（内存投影 + `next_fire` 磁盘镜像）。`list()` / `tick()` / 定时器一律读 `phaseOf()`（内存 → 磁盘 → 按形状推），别处不得直接写 `nextFire`——那样写出来的值没落盘，`list()` 却会把它当真相报给面板。

**不串台（每个引擎自己确认「这条是我的」）**：运行时对话 id 只在单个 runtime 内唯一（`c-1` / `c-2` 每个客户端都从头数），所以它**不能**单独当寻址依据。落地口径：

- 宿主先把投递交给「当前持有这条对话的引擎」（`engineHolders()` 这一份清单），没人持有才回退 pi——只有它能按转录恢复已关闭的对话；
- pi 按转录恢复前先验所有权（`isInsideSessionsDir(agentDir, sessionFile)`，与 `switch_session` 同一判据），不是自己 sessions 根下的转录直接拒绝，不去别人的会话上开一条；
- 通用引擎的持久地址就是 `conv.id`（快照里 `sessionFile === conv.id`），传了 `sessionFile` 就必须与之一致，否则拒绝；
- 只有运行时 id 可认、且多个客户端里都有同名 id 时，**拒绝猜测**（如实失败 → 转后台执行），绝不挑第一条算「大概就是它」；
- 失败转后台**不改任务绑定**（#959 不变式），补录持久地址只来自「真的投回原对话」的回执。
- **cwd 也按持久身份查**（`getConversationInfoBySessionFile`）：运行时 id 只在单个 runtime 内唯一，多客户端同时开着时按 id 查会命中别人的对话——材料就会被复制进别人项目（`.pi-materials/`），而投递落在原对话。持有者判定与 `runCwd` 都先按转录、再按 id 兜底（守卫：`tests/unit/scheduler-executor.test.ts` 的「材料执行目录按转录寻址」）。

**任务有自己的对话（有就用，没有就新建）**：面板建的任务没有「创建它的对话」，第一次运行时在项目里建一条**正常对话**（id `sched-<taskId>`，全局唯一且稳定），报告落在里面，之后每轮都回到同一条；转录被删就按「没有就新建」重建并改绑（`own_conversation` 标记决定「地址没了能不能重建」，用户的对话永远不能）。从对话里建的任务绑的是用户那条对话，投递失败**绝不**改绑（#959）。所谓「无头」只描述一件事：这条对话当前没有页面持有者 —— 执行仍走正常回合（工具 / 审批 / 流式 / 转录），页面关了也照跑（调度器由 server 的 `backgroundExecutors` 托管，与 WS 连接无关）。地址记忆由执行器按结果回写：`ownConversation` 任务记「这次实际跑的那条」，其他任务只接受「成功投回原对话」的回执。

**可选：执行引擎**（`engine`，缺省 `pi`）：无头执行走所选引擎（`server/scheduler-executor.ts` 按 `ensureEngine(engineId)` 取实例，实例必须实现 `chatFromScheduler`）；投递（wake）仍按「谁现在持有这条对话」路由，回退按所选引擎自验。pi 能按转录恢复已关闭的对话；通用引擎只在对话开着时能投，关掉就按「没有就新建」在所选引擎里继续。**通用引擎的无头执行本身就是一条新对话**（它的会话 id 就是持久地址，没有「按转录恢复」这回事），所以 `newConversationPerRun` 在那里等于默认行为，任务自有对话的「有就复用」只发生在 wake 成功时（引擎重启后 `wake` 会按 cwd 载入 store 续上）。这条差异是契约而不是缺陷：守卫 `tests/unit/universal-schedule-wake.test.ts` 的「无头一律新建」与「重启后仍能投回任务自己的对话」。引擎不支持定时任务时如实报错，不暗中改回 pi。

**一次还是周期，缺省由排期形状定**（`server/schedule-agent-tool.ts`）：cron 天然是周期 → 缺省周期；延迟（`in 30m` / `30m`）天然是一次 → 缺省一次性；显式 `recurring` 覆盖两边。旧实现一律 `oneShot = !recurring`，于是 `schedule("0 9 * * *", …)` 建出来的是「跑一次就自删」的任务（模型不传 `recurring` 是最常见的情况）：用户只会看到「每天 9 点的报告只来过一次」。默认规则写在提示词里（schema 只留字段名/类型，守卫 `tool-schema-slim`），创建回执里也明写「单次 / 周期」。守卫：`tests/unit/schedule-tool-recurring.test.ts`。任务总数有上限（`SCHEDULER_MAX_TASKS`，缺省 50，`SchedulerStore` 的 `maxTasks` 可覆盖）：只拦新建，编辑已有任务不受限。

**可选：每次运行新建对话**（`new_conversation_per_run`）：打开后每轮都是新的一条正常对话，地址只由运行历史承载、不写回任务（任务级「查看对话」随之隐藏，逐次运行各有一个）；关闭（默认）就是上一段的「有就复用、没有就新建」。它和 `own_conversation` 是两件事：前者决定**要不要复用**，后者决定**地址没了能不能重建**。

**无头持有者不「续最近一份会话」**（串台根因）：pi 的连接期会续工作区最近那份转录（`openLeadingConversation`），换工作区也会按 `openRecentSessionOnProjectSwitch`（缺省 `true`）恢复项目最近会话——这两条都是**给人的**（重连/切项目别丢历史）。`scheduler:` / `canvas:` / `plugin:` / `device-task-` 这些无头持有者以前被当成普通页面，于是「无头执行」= `attach` + `setCwd(task.cwd)` + `prompt` 会写进**该项目里用户最近那条对话**（还会被 `conv.meta.title = 任务名` 改名）。现在两处都按 `isUnattendedClientId()` 关掉续会话，只保留「首条空白对话」契约（`activeConv()` 永远不为空）；`chatFromScheduler` 另加一道 fail-closed：活动对话的 cwd 与任务 cwd 不一致就拒绝执行。回归：`tests/unit/scheduler-headless-no-crosstalk.test.ts`（三条：连接期 / 切 cwd / 越界闸）。

**一次执行的收尾只有一条路**：`createSchedulerRunScope()` 把中止信号、硬超时定时器、父 scope 登记装进同一个 `Scope`，`fire()` 只写 `run.dispose("settled")`；`SchedulerStore.stop()` 释放根 scope，连带中止所有在飞的执行。新增一种收尾原因（比如用户取消）只需要多一个 reason，不需要再改三处 `try/finally`。

预算到点只**请求**停止：执行器不认 abort（引擎卡在工具调用里）时，调度器不伪造结果、也不释放槽位，而是把运行时长透出成 `runningSince`，`schedulerHealth()` 超过 `SCHEDULER_STUCK_MS` 才报 `stuck`。投递那一侧也不无限等：`wake` 只等「受理」（pi 侧回执直接来自 `deliverNote`，不再靠赛跑猜），`wakeAcceptTimeoutMs`（缺省 120s）或预算的 signal 一到就如实报「结果未知」，**绝不转后台执行**——那一轮可能已经投进去了，再跑一遍就是同一轮跑两次。回归：`tests/unit/scheduler-wake-delivery.test.ts` 的「投递等待有上限」、`tests/unit/scheduler-tasks.test.ts` 的「在飞太久没收尾」。

**运行 scope 与运行位同一步建立**：`running.add()` 与 `createSchedulerRunScope()` 都在第一个 `await` 之前，中间只隔一个落盘 commit。先加运行位、commit 之后才建 scope 的窗口里撞上 `stop()`，这一轮就既占着 running、又没绑到根 scope——收不到中止信号，成为停机后还在跑的僵尸轮次（它的终态写还会排在 `flush()` 之后）。落盘失败时 scope 随之 `dispose("scheduler:persist-failed")`，保持「写失败 = 没开始」；commit 期间已经停机的，就不再开新工作，但仍写一条终态。
**运行位属于「这一代调度器」**：`stop()` 卸掉在飞轮次的 scope 时一并释放运行位；旧轮次晚到的收尾靠 `runId` 自验——`finalizeRun` 不改下一代的排期（一次性任务也不会被它删掉），`recordRun` 不清下一代的 `occurrence`。否则一个不认 abort 的引擎，就能让任务在那次 `stop()` 之后永久停摆（回归：`scheduler-tasks.test.ts` 的「同进程重启」）。

**停机是「已知中止」，不是「结果未知」**：`stop()` 只请求停止，`flush(deadline)` 先等在飞执行把终态记录排进写链（缺省上限 5s；停机时传「强制退出 − 后续收尾余量」的绝对截止时刻，drain 不会把整个停机预算吃光），再反复等到写链引用稳定才返回。少了前半段，停机那一轮的终态写会与 `process.exit` 赌命，下次启动把一次**我们自己中止的**运行报成「结果未知」。只有 drain 预算也用尽（引擎卡在工具里）才留下 `occurrence`，那时「结果未知」才是真话。
**重启对账补的是终态记录，不是只清身份**（#1180）：上一次进程留下 `occurrence` 却没有终态记录 = 这一格的结果未知。对账先往历史里补一条 `ok:false`（`runId` / `scheduledFor` 原样保留）、同一事务清 `occurrence`，再按这条记录推进相位。只清身份的话，这一格看起来「还没跑过」，`catchUp: "once"` 会立刻把它重跑一遍——与提示刚说完的「本次不会自动重投」直接矛盾。补记落盘失败也不重投（内存已消费这一格），下次启动最多再报一次「结果未知」。回归：`tests/unit/scheduler-wake-delivery.test.ts` 的 occurrence 对账两条。

**编辑只改字段，不移动槽位**：面板保存是 patch（`editablePatch`），并且只有排期形状（`kind` / `spec` / `timezone`）真的变了才从「现在」重新起算；改名字 / 换模型 / 换 Bot 都不动相位（否则 24h 任务每被编辑一次就往后滑一格）。停用 → 启用是例外（那是重新开始）。换 Bot 同时清地址并归为「自有对话」——新 Bot 的对话还不存在，不归就会掉进「没地址 + 不是自有对话」的死角：永远无头、永不改绑。
**换目标 = 换地址语义**：对话 → 画布时清空汇报地址并把 `ownConversation` 归零（canvas 任务没有「汇报对话」；留着就是一个用户看不见、切回来却突然生效的旧绑定）；画布 → 对话时地址已空，归为「自有对话」重新开始。改绑只有一个显式入口：面板「绑定到当前对话」（`schedule_rebind`，只认 `sessionFile`）——它是**用户命令**，同时把 `ownConversation` 置 false（用户指定的对话失败时绝不自动改绑）。它也是 `wake` 报「对话 id 在本引擎多个客户端里都存在，请在面板重新绑定」时唯一的出路。
**重启也不移动槽位**：`start()` 的锚点是历史里的**计划槽位**（`lastRun.scheduledFor`）；`updatedAt` 只用于「从未跑过」的任务。旧实现取 `max(槽位, updatedAt)`，而 `rebind`（记地址）/ `setEnabled` / 面板改名都会 bump `updatedAt`——于是每次重启都白拿一个执行时长的相位偏移（守卫：`tests/unit/scheduler-tasks.test.ts` 的「重启不改相位」）。

**被编辑掉的历史里的 `schedule` 调用要取消**（#966）：编辑重问 / 重新生成会截断转录，被丢弃那段分支里若建过定时任务，必须先取消再截断。链路四段：宿主 `SchedulerStore.cancelUnstartedFromCalls`（先落盘、后 `commit()`，落盘失败就不截断）→ `CoreEngineOptions.cancelDiscardedSchedules` → `ClientRuntimeOptions` → `TurnsEditDeps.cancelDiscarded`。四段都是可选字段，**漏一段只会静默失效**（legacy `agent-service` 删除后就漏过一次），守卫 `tests/unit/core-domain-turns-edits.test.ts` 盯住「四段都接着」。按路径比对统一走 `sameSessionFile()`（旧的「非 Windows 就字面比」在后加了一个斜杠/反斜杠时就不取消）。已知缺口：通用引擎的 `editMessage` 直接改内存消息表、消息里没有工具调用身份，这条口径尚未覆盖。

回归：`tests/unit/scheduler-tasks.test.ts`（槽位推进 / 退避 / 编辑不动槽位 / 换 Bot / 停机终态）、`tests/unit/scheduler-executor.test.ts`（路由不变量）、`tests/unit/wake-conversation.test.ts`（id 歧义与转录所有权）、`tests/unit/scheduler-persistence.test.ts`、`tests/unit/scheduler-wake-delivery.test.ts`、`tests/unit/core-domain-turns-edits.test.ts`（截断取消的四段接线）。

## 子代理完成证据、结算边沿与派发预算

### 派发出来的东西只有两态：子代理（一次性运行）或派生对话（#1135）

`conversation(action="spawn")` 的 `persist` **不是一个“要不要写文件”的开关，而是“这条东西是哪一类”**：

| `persist`      | `kind`     | 转录放哪                                                | 左栏行                                           |
| -------------- | ---------- | ------------------------------------------------------- | ------------------------------------------------ |
| 缺省 / `false` | `subagent` | 内存（`SessionManager.inMemory`），一条 `.jsonl` 都不写 | 运行列表里挂在父对话下面，随父结束               |
| `true`         | `child`    | 项目会话目录（就是历史）                                | 有转录后交给历史行（`rowKind: history`），可续聊 |

两条判定各只有一个单源，**都不允许调用点自说一套**：

- **身份** `server/core/runtime/kernel/conversation/kind.ts` 的 `dispatchedConversationOf()` —— `kind` 与 `ephemeral` 一起产出。老 bug 的根因就是它们各说一套：工厂建的是 `subagent`，却因为没传 `ephemeral` 而落了盘，历史列表只认目录里有没有 `.jsonl`，于是转录冒充成用户对话。
- **放置** `server/core/runtime/domains/sessions/placement.ts` 的 `transcriptPlacementOf()` —— 全函数，只读对话自己的事实（`ephemeral` / `kind` / `botId` / `sessionFile`），调用方传什么不参与判定，所以没有“忘传”这一类 bug。它同时吃掉原先分居两处的两个 `if`（Bot 私聊目录在 `SessionRegistry`，临时对话的内存开关在 SDK 适配器），`OpenSessionOptions` 因此只剩一个 `placement` 旋钮。

`persisted` 只有一个派生：`!conv.ephemeral`（`snapshotOf` / 账本 / `dismiss` 的 `includePersisted` 守卫都读它）。**别从 `sessionFile` 有没有值反推** —— 那是运行观测，会话一开就有值，会把账本和守卫一起骗过去（本 issue 的另一半）。账本的 `sessionFile` 也在同一处补写，`get_result` / `resume` / ��跑提示词里“旧记录可在历史里回看”那句话才成立。

`parentId` 是**树边**（缩进 / 家谱 / 连带搬运 / 删父对话前挡住在跑的孩子），不是身份：行归属只对 `kind === "subagent"` 固定出行；派生对话照普通对话的规矩走（`hasHistoryRow` 有就交给历史行）。`isRunKind()`（`subagent | child`）是**派发面**的唯一谓词（快照 / 账本 / `get_result` / `steer` / `wait_all` / 家谱搬运 / 删父遮挡 / 只读记忆），别在调用点另写 `kind === "subagent"` 的组合。守卫：`tests/unit/subagent-persistence-placement.test.ts`、`tests/unit/conversation-rows.test.ts`、`tests/unit/core-app-subagent-runtime.test.ts`。

子代理自述「做完了」不算证据。`conversation(action="complete")` 除 `summary` 外要求同时给 `evidence`：`{files:[], commands:[]}`（改过的文件、跑过的验证命令）、`{none:true}`（只读任务，声明没有文件改动）或 `{blocked:"原因"}`（做不完，如实报）。归一只在 `server/core/runtime/subagent-evidence.ts`：路径按 `/` 归一、命令压空白、去重并限量（50 文件 / 20 命令 / 单条 400 字符），空对象判非法。

对账不接受自述：`collectTranscriptFacts()` 从子代理自己的转录里抽**真改过的文件**（写入类工具调用的 path/file_path/paths/files，名单复用 `subagent-security-gate.ts` 的 `SUBAGENT_WRITE_TOOL_NAMES`）与**真跑过的命令**（bash/powershell 调用的 command、`bashExecution` 的 command+exitCode、`toolResult.isError` 回落标失败）。只有可证伪的冲突才驳回：声称跑过的命令在转录里找不到 / 那条命令在转录里失败 / 声称 `none` 但转录有写入；改过但未声明的文件、声称改过却找不到写入调用的文件只记疑点并降级 `partial`（bash 里 `sed`/`mv` 也会改文件，不能一票否决）。驳回时 `complete` 抛错并把矛盾列给子代理，让它先修正再登记；通过后证据存到 `conv.subagentEvidence`，裁决 `pass / partial / unverified / blocked` 随 `wait_all`、`get_result`、`list` 一并呈现（完成通知只带结果尾部，不带裁决）；同一裁决经 `ConversationSummary.subagentVerdict` 进左栏，`unverified / partial / blocked` 显示证据角标（`pass` 不占位），别让「没验证」看起来像「已验证」。缺证据不阻塞收口，但状态必须显示 `unverified`，父代理据此决定是否复核——宁可显式未验证，不要假成功。

**完成通知在 pi 与通用引擎上是同一份，终态收口也只有一个出口**：`server/core/runtime/app/subagent-settlement.ts` 管「一次跃迁、一份事实」——注册表幂等 → 账本 `finish()`（首个终态胜出，`prompt` 不被摘要覆盖）→ 一笔通知；`conversation complete` 与回合结束走同一个出口，同一个 run 不会发两条。`server/core/runtime/subagent-notices.ts` 管「怎么送出去」：渲染 + 400ms 合并 + 60s/2 批限速顺延 + 提交点在后；开关判据只有 `shouldAutoNotify()`（只有 `notifyOnDone: false` 与 `"manual"` 关掉，未传即开），开关随 run 存注册表，所以 `complete` 也遵守。引擎只提供四个口：投递、提交、幂等读（`isNoticeSettled`）、告警——通知队列**不写生命周期**（完成事实由收口处落账本，`record` 口已删除）。限速状态只随投递成功前进，顺延截止是绝对时间（上次投递 + 窗口），到点无条件投：延迟有界、绝不静默丢（#1120）。投递两边同名同语义（`ClientRuntime.noteConversation` / `UniversalSession.noteConversation`）：父对话在跑一轮就排队等本轮收尾、空闲就开新一轮，**绝不 abort 用户正在看的那一轮**；对话没了 / 只读 / 已释放就抛错，让投递方记「未通知」而不是谎报。事实落点按引擎各自的持久层实现：pi 写运行账本的 `notifiedAt`/`notifyError`，通用引擎写会话上的 `subagentNotifyAt`/`subagentNotifyError`。只在 `done` / `failed` 收口时发：被 stop 的写账本 `canceled`、不发通知；派发即失败由同步报错告知父对话，不补异步通知。`"manual"` 与 `conversation(action="complete")` 仍只有 pi 引擎支持，通用引擎在派发处如实拒绝。守卫：`tests/unit/subagent-notices.test.ts`（正文 / 开关 / 合并 / 限速顺延 / 提交点 / 一 run 一条；假时钟必须与定时器锁步，否则中间重试看到的是未来时间）、`tests/unit/subagent-settlement.test.ts`（一次跃迁、账本首个终态、通知策略、stop / 派发失败）、`tests/unit/universal-subagents.test.ts`（通用引擎的完成、失败、静默、取消四条）、`tests/unit/subagent-notice-single-source.test.ts`（引擎层不得再写第二份渲染 / 手写开关判据）。

**插话（中断接续）不是完成，别再让父对话「以为它结束了」**：一次插话在 pi 上是「先中止当前轮、再在同一会话开新一轮」（`turn-submission.ts` 的 `shouldHybridAbort` / `deliverAs: steer` 都走这条）。中止的那一轮在 SDK 里是**正常 resolve** 的（`prompt()` 不抛），所以中止判定只能取 SDK 的 `agent_settled{aborted}`——`TurnRunner` 把它记进 `abortedRuns`，收口时把 `done` 翻成 `aborted`（`done` 之外的结论照旧：失败仍是失败）。**模型调用失败同样正常 resolve**：失败只落在最后一条 assistant 的 `stopReason === "error"` / 非空 `errorMessage` 上，`TurnRunner` 收口时用 `entries.ts` 的 `lastAssistantError`（与重问同一判据）把 `done` 翻成 `failed` 并把错误原文交给 `onTurnSettled`（中止优先于报错；没有 `messages` 的会话照旧）。下游 `client-assembly` 映射成 `failed` → 注册表 / 账本 `failed` + 带原因的失败通知，不再报「✅ 正常完成」。收到 `aborted` 时 `client-assembly` 收口成 `stopped`（账本 `canceled`、**不发**完成通知），插话带来的新一轮开跑时再由 `SubagentRuntime.reopen(id, "continuation")` 把 run 重新挂回在跑，那一轮真收口才是父对话该看到的那条回执。同一处还收掉了「投递成功 = 这一轮跑完」的错觉：`TurnRunner.deliver()` **不提供**收尾回调（`prompt()` 可能只是把输入排进别人正在跑的一轮，甚至延到下一轮），`runSubagentTurn` 的成功路径也不再自己收口——终态只有一个来源：`TurnEvents.onTurnSettled` → `SubagentRuntime.settle` → `settlement`。「返工重开」只有 `reopenRun()` 一个实现，两种意图：`resume`（显式再派活 / `conversation(action="steer")` 对空闲子代理，任何终态都重开）与 `continuation`（中断后自动接上的一段，**只**重开 `stopped` 的：已 `done` 的 run 不因用户自己再聊一轮就给父对话再发一条）。守卫：`tests/unit/core-domain-turns.test.ts`（aborted 收口 / 标记只跟一轮 / 失败不被冲掉 / 模型报错收口 failed / 中止优先 / 正常 done）、`tests/unit/subagent-settlement.test.ts`（失败终态落账与通知）、`tests/unit/core-app-subagent-runtime.test.ts`（中断只写 canceled 不通知、接上的一段跑完才通知、`continuation` 不重开已完成的 run）。

`wait_all` 不再轮询。`server/core/runtime/subagent-settle.ts` 的 `SubagentSettleRegistry` 只提供**边沿**：运行 id 变化即唤醒订阅者，等待方醒来重算是否真的收口（并重扫新派生的后代与待交付请示）。`agent-service` 在回合结束、停止、移出、问卷队列变化、完成通知投递状态变化处 `notify/notifyAll`，`dispose` 时 `shutdown`。单次等待切片 30s，等待上限仍由看门狗 cap 决定；通用引擎（`universal-session.ts`）用自身的子代理监听实现同一接口，语义一致。判定「已收口」只有一条：拿不到快照（已移出/已结束回收）或显式终态，等待与「还剩谁」共用 `isSettled`，避免出现「全都完成了却报还有人在跑」。

一次调用可以扇出：`spawn` 的 `tasks[]` 一次派多个，先整批校验（prompt、key 形状与唯一性、模板可用、思考档位、隔离模式）再启动，一个不合法就一个都不启动；单批上限 `SUBAGENT_FANOUT_MAX = 16`，启动并发窗口 4（不与并发上限抢名额）。每个 task 可带 `key`（字母数字与 `_.-`，≤40），工具把 `key → 运行身份` 记在**本对话工具实例**的有界表（256 项）里，`wait_all / get_result / steer / stop` 的 `runIds` 接受 key 或真实 id。`steer` 回执区分 `delivered`（送进当前回合）/ `queued`（门关着，已挂起，门一开必定开新一轮）/ `restarted`（本来空闲，同会话开新一轮）/ `missed`（没有可投递通道），父代理不必猜。

`get_result` 的运行分支还带两行活动面（#1199，`server/core/runtime/subagent-activity.ts` 单源，两个引擎的快照生产者共用）：最近活动时间（ISO +「N 秒前」，只报事实、无停滞裁定）与当前未回结果的工具名（元数据-only，工具参数/输出绝不进入派生）。未回调用的匹配不另写一份——直接复用 `dangling-tools.ts` 的 `findDanglingToolCalls` 最后一个元素，因此 `stopReason` 为 `error`/`aborted` 的回合不报当前工具，与转录修复同一语义。两个引擎的下限来源不同、这是刻意的不对称：通用/ACP 路径把 `conv.updatedAt`（每个 sink 事件都触碰）作为活动下限传入，所以空转录也能报最近活动；pi 路径没有下限——它的注册表没有 `updatedAt`（只有 `startedAt`/`settledAt`），只能取转录里最后一条消息的时间戳。后果是 pi 侧在长时间流式输出或长工具调用期间没有新消息产生，这个数字会读起来像空闲，但它只是「最后一条消息的时刻」，不是健康裁定，父代理不得据此判停滞。`currentTool` 在渲染与派生处都压成单行有界长度（ACP 原生子会话的名可能回落到引擎标题文本），越界时间戳（>8.64e15）一律忽略而非抛错。守卫：`tests/unit/subagents.test.ts`（派生/下限/边界/渲染）、`tests/unit/core-app-subagent-runtime.test.ts` 与 `tests/unit/universal-subagents.test.ts`（两个生产者各自把活动面写进快照）。

并发与深度挡不住累计成本，所以加了第三道闸：`server/subagent-budget.ts` 按**运行树根**（沿 parent 走到最顶层会话的稳定执行身份）累计派发次数，默认 64（`KEEL_SUBAGENT_MAX_SPAWNS_PER_RUN`，`0` 关闭）。预留在启动路径同步完成，失败退还，运行树根移出时 `forget`。子代理用量（`getSessionStats().tokens`）进快照的 `usage`，在列表与等待结果里以 `输入↓输出↑` 呈现，配合上下文软上限一起看成本。

## 运行账本与重启续跑

子代理的工作不能因为重启就消失。`server/core/runtime/subagent-ledger.ts` 把每次派发落到 `<dataDir>/subagent-runs/<runId>/`：

```
status.json     机器可读的当前状态（原子替换，最后写者胜）
events.jsonl    追加式生命周期流水（有字节上限，截断后只留一条标记）
```

写入纪律：所有写操作进每个 run 的**串行队列**，调用方一律 fire-and-forget；`status.json` 走 `writeAtomic`，事件用 `appendFile`；任何 IO 失败只记 `lastError()`，绝不让账本问题打断派发或回合结束（`dispose` 时 `flush()`）。有界：run 目录数默认 200（`KEEL_SUBAGENT_LEDGER_MAX_RUNS`，`0` 关闭整本账）、单 run 事件 256KB、`prompt` 8KB、`outputTail` 4KB、证据条目各 5 条。淘汰只挑已结束的 run，且要等该 run 的写队列排空再删目录——否则排队中的 `mkdir` 会把目录又建回来。

重启对账只认 `bootId`：每条记录带本进程随机身份，`recover()` 只把**别的 boot** 留下的 `running` 判成 `interrupted`，本进程的活运行一律不动；重复调用幂等。`ClientSession.create()` 里 fire-and-forget 调用一次，命中时推一条 notice（列出前 5 个标题与 id），告诉用户/模型可以 `get_result` 取已产出的证据或 `resume` 续跑。**主对话的重启恢复与子代理分开**：`streamingSummaries()`（daemon 记录「重启时正在流式」的入口）跳过子代理与持久化子会话，避免把 child 当成普通标签页重新打开、丢掉父子关系。

账本由运行态在各收口点同步：派发登记 `running`；回合结束、完成登记（含证据）、停止、移出、`steer` 重开一轮、工作树收尾分别 `upsert` + `event`（`spawned / turn_end / completion_requested / stopped / dismissed / steer_restart / worktree_finalized`）。读侧：`conversation(action="list")` 在活运行之后追加账本行（跳过已移出与仍在内存里的），`get_result` 在内存查不到时回落到账本，给出状态、证据、错误、工作树、`sessionFile` 与输出尾部。

`conversation(action="resume", runId, message?)` 的语义必须诚实：进程内子代理会话不落盘，**接不上原转录**，所以续跑是「带已知进度重派」（`mode: "relaunch"`）——提示词由 `buildResumePrompt()` 拼：原任务 + 中断前输出尾部 + 账本证据 + 保留的工作树 + 旧转录路径，并要求「别重做已完成的部分、守住已有结论、按证据收口」。工作树仍保留时直接以它为 `cwd` 重派（复用未提交改动，不新建工作树）；`persist=true` 的子代理转录仍在历史里可回看。`resumedBy` 标记新 run，重复续跑直接拒绝；还在进程里跑着的 run 也拒绝（先 `wait_all`/`get_result`）。

验证：`tests/unit/subagent-ledger.test.ts`（写入/重启读回/bootId 对账/事件截断/淘汰/关闭/续跑关系/提示词）、`tests/unit/subagent-ledger-tool.test.ts`（list 追加/get_result 回落/resume 成功与四类失败/无账本引擎降级）。

## 问卷队列与父代理请示

共用 `QuestionDialog` 保留单选选中新选项后立即进入下一题；再次点选已选项则取消并留在当前题，鼠标与数字键一致。末题默认等待提交按钮或 Enter；问卷底部可开启「最后一题点选后自动提交」，偏好保存在当前浏览器，单题问卷同样适用。切换偏好和恢复草稿不触发提交；取消选择后允许只交补充说明，隐藏条件题不提交答案。

标准 pi 引擎通过 `question_queue` 推送**本连接全部项目**的待答队列：本 `ClientSession` 自己的问卷不看 `cwd`（与工具审批同源，审批也遍历 `convs`），其他持有方（其他页面 / 定时任务 / 设备任务）的问卷仍只限同项目（跨页过户要求 `cwd` 相等）。每个请求保持稳定 ID、来源对话、顶层对话、持有方、创建时间、项目目录（`cwd`）及可选截止时间。顶层对话只在同一项目内回溯。顶层入口、来源对话与跨页面回答引用同一请求，回答按当前持有方结算，过户保留请求身份与期限。快照的 `pendingQuestion` 和即时 `question_pending` 保留其他引擎兼容；前端队列入口合并后只展示一个问卷。侧栏问号、问卷通知、跨页面摘要与“等待用户”状态共用服务端有效用户问卷查询，只包含 `audience="user"` 且尚未结算的请求；代理间 `request/consult` 在升级给用户前不得触发这些提示，已回答、取消或超时的请求立即退出。

`questionPresentation` 只决定**本对话画面里出现谁的问卷**：`queue`（默认）只排本对话（含顶层回溯到的子代理请求），别的对话、别的项目、别的页面的请求一律不进本对话的列表与输入框上方（本页其他对话由侧栏「有问卷等答复」横幅提示，跨页请求在来源页/来源对话回答）；`all` 跨项目同样自动弹出（这正是“所有对话”的含义）；`manual` 全部列进队列、点一下才打开。列表成员由 `web/src/pending-queue.ts` 的 `presentablePending()` 单源裁定（问卷与审批共用），模式只在这里生效，别在组件里另写过滤。`all` 下其他项目的问卷带项目名标签，直接作答无需切项目，「跳转」由 `navigate_question` 走本页自有的 `switchConversation`（可跨项目并一并切工作区），只有跨页过户才要求 `cwd` 相等。工具审批独立使用 `toolApprovalPresentation`，同样支持这三种方式与同一成员裁定，默认 `all` 保持所有对话的审批依次自动弹出；该设置只控制提醒，不改变审批开关、规则与批准/拒绝结果。稍后回答保留问卷与草稿，取消为显式操作；来源跳转打开对应对话。

子代理用 `conversation(action="consult")` 请示直接父对话；父对话通过 `answer` 作答或 `escalate` 交给用户。`ask_user_question` 始终等待用户，父代理不得代答。`wait_all` 遇到尚未交付给当前父对话的请示提前返回 `needs_input`，同一请求不反复唤醒。父代理不可处理时升级用户，已有自动唤醒预算继续生效。

`questionTimeoutSeconds` 对新建子代理问卷及请示默认 240 秒，0 为不限时；pi 主对话保持原等待策略，非 pi 引擎的模型问卷使用同一设置。服务端负责期限和取消，超时返回明确结果，不自动采用推荐选项。升级不重置期限，浏览器倒计时不触发取消。问卷结束不等于执行会话结束，也不会提前释放并发名额。

Claude Code、Codex、Agy 与 Durable 共用 Universal 会话里的 `AskUserWaiter`，但问卷生产端按引擎能力分流：Claude 使用原生 `AskUserQuestion` 的 `can_use_tool` 控制通道，Codex 使用 `app-server` 的原生 `request_user_input`，Agy 使用 `acp --stdio` 的表单 `elicitation/create`；三者不再向 internal MCP 重复声明 `ask_user_question`。Durable 把宿主问卷工具注册进自己的 registry。四引擎都投影 `pendingQuestion`、推送 `question_queue`、回答后发 `question_retracted`，停止/关闭/禁用设置会结算对应会话的等待。Universal 的待答状态可在同进程重连恢复，不承诺服务进程重启后恢复。

**刷新/短断线不丢待答交互**：页面刷新会先断开旧 sink 再连新 sink，空档里引擎可能正好弹审批或问卷。最后一个 sink 断开后，会话进入 30s 宽限：审批照常登记、问卷照常入 `AskUserWaiter`，但不立刻拒绝/取消。未决审批同时投影进 `UiState.pendingApprovals`（与问卷的 `pendingQuestion` 同一手法），所以任何全量快照——attach、`new_chat`、`switch_session`、接管——都会自己把对话框恢复出来，不再依赖「重发帧」这条补丁。宽限期满仍无人回来才按 `no attached client` 拒绝审批、取消问卷；无人值守会话（plugin:/scheduler:）本来就有 sink，仍由 `unattendedApprovalTimeoutMs()`（默认 120s）兜底。守卫：`tests/unit/claude-approval-bridge.test.ts`、`tests/unit/universal-questionnaire.test.ts`。

## 引擎与原生 CLI 的共用检测

`server/core/runtime/engine-catalog.ts` 是引擎 ID、包名、安装命令和独立 CLI 能力的单源，供引擎管理、协议类型和 CLI 工作台使用。`server/engine-cli.ts` 统一解析 PATH、常见安装目录和全局包的 `package.json.bin`，并生成不经过 shell 的 `{file, args}`；版本探针、Claude/Codex 驱动与原生 PTY 都使用这份结果，不再各自维护路径查找逻辑。全局包位置继续复用 `global-loader.ts`，只安装库或残缺 bin 不代表存在可启动的 CLI。

引擎的 SDK/运行时可用性与独立 CLI 能力分别判断：Pi/DSH/Durable 可通过 SDK 或运行树工作；Pi Durable 没有独立 CLI；DSH 的 `dsh` 需要 profile，不能假设其包含默认终端界面。CLI 工作台的能力与启动约束见 [终端架构](architecture-terminal.md#原生-cli-工作台)。单项和批量引擎探测使用同一登记表与 TTL 缓存。

## Codex CLI 引擎

`codex` 通过 `CodexAcpDriver`（`codex-acp` 适配器 → 本机 `@openai/codex` CLI）接入通用底座，目录（模型表 / 思考档 / CLI 探测）单源在 `drivers/codex-catalog.ts`；原来的 app-server 传输与它的 525 行测试已删除。安装后先在终端运行 `codex login`；认证与服务商配置沿用 `~/.codex/`（或 `CODEX_HOME`），设置页的 Pi/Claude 服务商密钥不会注入 Codex。模型与推理强度按会话选择，默认模型跟随 CLI 配置。

驱动通过 `codex app-server --stdio` 接入线程、正文、思考、工具和用量事件，并开启 Default 模式的原生 `request_user_input`；线程 ID 随会话持久化以便续接。执行使用工作区写入沙盒，不绕过 Codex 的安全限制。Codex 不提供宿主工具审批、历史编辑或分叉；通用底座按能力声明隐藏这些入口。停止请求先中断对应 turn、结算待答问卷，再终止子进程并完成有界清理。

## Claude Code / Codex 原版接入约定

**事实源**：`server/universal/acp/`（通用 ACP 连接、适配器解析与驱动基类）、`drivers/claude-acp-driver.ts`、`drivers/claude-catalog.ts`（Claude 目录单源：模型表 / 模型 id 解析 / 权限模式 / 思考档 / 技能 / spawn 环境）、`drivers/codex-acp-driver.ts`、`drivers/agy-acp-driver.ts`、`server/universal/host-slash-commands.ts`（宿主自管斜杠命令单源）、`drivers/codex-catalog.ts`、`drivers/agy-catalog.ts`、`server/universal/engine-mcp.ts`、`universal-attachments.ts`（`materializeUploads` / `describeCliAttachment`）。回归：`tests/unit/acp-layer.test.ts`、`claude-codex-acp-drivers.test.ts`、`agy-acp-driver.test.ts`、`claude-cli-probe.test.ts`、`codex-catalog.test.ts`、`agy-catalog.test.ts`、`universal-commands.test.ts`（第 4 组）、`universal-attachments.test.ts`。

- **`claude` 引擎只有一个传输：ACP**：`server/index.ts` 只用 `ClaudeAcpDriver`（`claude-agent-acp` 适配器 → 本机 `claude`）。原来并存的 stream-json 传输（`drivers/claude-code.ts`）已删除——它既无生产调用者，也让同一件事长出两套语义（图片 / MCP / 斜杠命令走 CLI 参数 vs ACP 通道），测试还被绑在那条死路径上。目录事实留在 `claude-catalog.ts`（含 `probeClaudeCode`），CLI 是否可用的探测是选引擎的判据。**ACP 侧图片是 `session/prompt` 的 `image` 块、MCP 是 `session/new` 的 `mcpServers`、斜杠命令是 `available_commands_update`**；给 claude 加能力只改这一条路径。
- **目录只有一个写者**：模型表、`<provider>/<model>` 拆解（`splitClaudeModelId`）、权限模式、思考档、技能扫描、spawn 环境、CLI 探测（`probeClaudeCode`）都在 `claude-catalog.ts`。驱动只是它的消费者：曾经「驱动为了拿目录去 `new` 一台永远不会跑的 CLI 驱动」会造出两份可变状态（驱动里的 model/thinking + 目录副本，靠手写同步）。
- **宿主自管的斜杠命令只有一份名单**：`server/universal/host-slash-commands.ts`。ACP 基类与 Claude CLI 驱动曾经各抄一份，`plan` 只出现在其中一份——适配器一旦广告同名命令，宿主就不再接管，plan 模式退化成一句发给模型的 prompt。守卫：`tests/unit/acp-layer.test.ts`（`SlashDriver` 用例）。
- **一轮的 prompt 内容要等会话来源确定后再构造**：附录（marker 指引）只在引擎会话**没有历史**时才有意义，而 load/resume 都可能失败回落 `session/new`。提前按宿主 `sessionId` 猜的后果是：一次失败的 load 就让宿主提示词**永久**丢掉（id 已被新会话盖掉），而且用户看不出模型丢了前文。判据用 `AcpSessionSlot.origin !== "fresh"`。
- **问卷的「驳回并附言」必须伪装成 accept**（#1178）：ACP elicitation 只有 `accept` 会读 `content`（协议原文："It is only meaningful for `accept`. Receivers ignore it for `decline` and `cancel`."），也没有 `reason` 字段。把带附言的驳回映射成 `cancel`，模型就只看到「问卷被取消」，连用户是拒绝还是放弃都分不清。口径单源在 `protocol-helpers.ts` 的 `acpUserNote()`：带附言 → `accept` + 首个问题的自由文本字段（前缀 `[User dismissed with note] `，与 CLI-stdio 路径 #1143 的 `allow` + `answers` 同一语义）；无附言的取消 / 超时 / abort 仍是 `cancel`。同步路径（`handleAcpElicitationRequest`）与异步跟进 prompt（`formatAcpQuestionAnswersText`）读同一份判定。
- **MCP 服务器要按适配器的运行时广告过滤**：`agentCapabilities.mcpCapabilities` 是唯一事实。广告 `http`/`sse` 双 `false` 的适配器会把整份 `mcpServers` 丢掉（`pi-acp` 就是这样），那就成了「内部工具桥看起来配好了、其实不存在」。`mcpServersForAgent()` 只在这两个都为假时清空；广告缺省不算拒绝（多数适配器今天不报这一项）。
- **引擎身份与模型目录由驱动声明**：宿主不再按字面量 `driver.id === "claude-code"` 猜。驱动声明 `engineId`（`claude-code` → `claude`：那个前缀同时是已落盘的模型 id 命名空间，改不得）、`builtinModels`（预填模型表）、`normalizeModelId`（存量 id 归一化）。新增引擎照这个口子声明，别再往 `universal-session` 里加字符串比较。
- **起进程之前先占住连接**：`AcpAgentDriver.claimGeneration()` 是唯一入口。反过来（先 `spawn` 再 `beginOpen`）会在"等适配器解析/自动安装"的窗口里漏进程：对端拿走槽之后 `beginOpen` 抛错，刚起的子进程 stdin 不关、永不退出。同理，回合在跑时不做引擎侧分叉（`forkSession` 直接返回 `""` 回落上下文重建），否则同一个会话文件上会有两个适配器进程。

- **中断的回合必须补终态 toolCall**（#1113）：`finalizeTurn` 被 stop / 驱动报错 / ACP 超时打断时，已经发出去的 `toolCall` 不会有结果。不补的话孤儿调用落进转录，前端工卡永远停在「运行中」，与左栏「已完成」矛盾。`UniversalSession.closeOrphanToolCalls()` 在搬运完 `pendingToolResults` 后补一条 `isError: true` 的合成结果（`t-<callId>`），主回合与子代理回合都在落盘前调用它；正常收尾是纯 no-op；**只扫本回合**（从本轮 assistant 消息到转录末尾），历史孤儿不重补——把陈年结果补到末尾会破坏「调用后面紧跟结果」的配对语义（重建上下文尤其敏感），那半截交给前端兜底。**判据与文案单源在 `server/core/runtime/dangling-tools.ts`**（pi 侧修转录文件用的是同一套：`findDanglingToolCalls` / `danglingToolResultText("interrupted")`），通用引擎只负责把合成结果当场落进会话，不另写第二份规则。前端再兜一层：`resolveToolStatusState()` 把「无 result、无 status、消息也不再流式、**回合也停了**」判成 `interrupted`（`toolInterrupted`），历史转录里的孤儿也能自愈——判据必须用回合级 streaming（`ToolView.turnStreaming`）：pi 会把中间那条 assistant 消息先落进 messages，多工具回合里用消息级标记会把仍在执行的工具误判成中断。守卫：`tests/unit/universal-interrupted-tools.test.ts`、`tests/unit/tool-status-interrupted.test.ts`。
- **引擎级识图能力要落进模型条目**（#1114）：agy 在 ACP `initialize` 声明 `promptCapabilities.image = true`，发送侧也真按原生 image 块送达，但 `agy models` 的目录只有 id/name。不补 `input: ["image"]` / `vision: true`，状态帧的 `model.vision` 就是 undefined，前端把能看图的模型误报成「不支持识图」，模型下拉也缺视觉图标。补标记在 `AgyDriver.listModels()` 返回处收口（探测 / 缓存 / 内置兜底三条分支都经过）；**条目自己声明过 `vision`/`input` 就照它**（`models.json` override 显式关掉识图时不许被加回来），也不把这条引擎级假设写进 discovery 缓存（缓存只存「发现到的事实」，能力收窄时才退得回来）。守卫：`tests/unit/agy-driver.test.ts`。

- **执行即原版 CLI**：两个引擎都只启动本机 `claude` / `codex`，工具、登录、会话存储、CLAUDE.md/AGENTS.md、CLI 自己的 MCP 与技能全部由 CLI 负责；底座不模拟 CLI 能力。
- **图片**：ACP 侧是 `session/prompt` 的原生 `image` 块（>5MB 或非 png/jpeg/webp/gif 时落盘为文件交给引擎读取，上限单源 `CLAUDE_MAX_INLINE_IMAGE_BYTES`）；Codex 通过 `turn/start` 的 `localImage` 输入传递。
- **上传文件**：浏览器上传的 `fileData` 由底座先存入 `<dataDir>/uploads/<clientId>/`（与 Pi 共用清理策略），再以绝对路径告诉 CLI；禁止只传文件名。
- **MCP**：pi 配置的已启用服务器（`<agentDir>/mcp.json` + `<cwd>/.pi/mcp.json`，项目覆盖全局）**叠加**在 CLI 自身配置之上：Claude 用 0600 临时文件 `--mcp-config`（轮次结束删除，不用 `--strict-mcp-config`），Codex 用 `-c mcp_servers.*`，HTTP 头值经 `env_http_headers` 走环境变量以免出现在命令行；因 Codex 以 `approvalPolicy: "never"` 运行，桥接的服务器一律带 `default_tools_approval_mode="approve"`（否则 Codex 拒绝调用："requires approval, but approval policy is never"），与 Claude 的 `--dangerously-skip-permissions` 同级。pi 侧 OAuth 令牌不随之传递。
- **模型**：Claude 列表为 CLI 别名（`default` 不传 `--model`，跟随 CLI 配置；`opus`/`sonnet`/`haiku`）加 models.json 中兼容的自定义服务商；已下线的 `claude-3-*` 存档自动迁移为 `default`。会话构造时必须把当前模型同步给驱动。
- **斜杠命令**：ACP 侧取 `session/update` 的 `available_commands_update`（`updateNativeSlashCommands`，含 `/compact`、技能），整个 `dataDir` 一份缓存；宿主自管名单走 `host-slash-commands.ts`，不得与适配器广告重叠。通用底座不得伪造压缩（只裁剪界面消息而引擎上下文不变）；不支持原生压缩的引擎只提示。
- **会话 ID**：`createSession()` 不得返回占位 ID；真实 ID 由引擎回传并经 `onSessionStarted` 回写，否则后续 `session/load` / `--resume` 会被引擎拒绝。
- **底栏上下文占用**：占用只认「最近一次 API 调用的 prompt + output」——ACP 取 `usage_update.used`（窗口取同一条的 `size`），原生 `-p` 路径取最后一条 `assistant.message.usage`（窗口取 `result.modelUsage[model].contextWindow`）；不能拿 `session/prompt` 的 `usage.totalTokens` 当占用，那是本回合各轮累加值，会把同一段前缀按工具调用次数重复计入。Anthropic 的 `input_tokens` 不含缓存计数，所以占用是 `input + cache_read + cache_creation + output` 四项之和。引擎报来的窗口经 `UniversalSession.noteRuntimeContextWindow()` 记下，出帧时窗口仍只有 `resolveCurrentModelContextMeta()` 一个来源——不记就会被覆盖成 0，底栏只能显示「用量 / 未知」。回归：`tests/unit/acp-layer.test.ts`、`tests/unit/bottombar-metrics-universal.test.ts`。
- **外部模型（经网关）的用量**：`ANTHROPIC_BASE_URL` 指向第三方时用量照样能拿到——网关把 `usage` 翻译回 Anthropic 格式，CLI 原样带出（实测 `magpie/auto/deepseek-v4.1-flash`：`used:23680`、`input:23678`、`output:2`）。两个坑：① `usage_update.size` 对 CLI 不认识的模型只是适配器的 1M 兜底猜测值，所以 `AcpAgentDriver.contextWindowTrusted` 在 `ClaudeAcpDriver` 里只对内置别名（`CLAUDE_CODE_MODELS`）为真，外接模型的窗口请写在 `models.json` 的 `contextWindow`（那条优先级最高）；② `inputTokens` 是否已含缓存各适配器不同（agy 含，claude / codex-acp 已扣过），由 `acpUsageInputIncludesCache` 声明，claude/codex 声明为 false 以免重复扣。成本按 Anthropic 价目算（`usage_update.cost` 是 CLI 会话**累计**值，对第三方模型也是按 Anthropic 价估的——接受这个估值，不另建价目表）。回归：`tests/unit/claude-codex-acp-drivers.test.ts`、`tests/unit/acp-layer.test.ts`。
- **成本口径（每引擎一个价格函数，一个出口）**：`server/universal/turn-cost.ts` 是单源。`AgentTurnUsage.costUSD` 默认是**本回合**增量；引擎只给会话累计值时就带 `costBasis: "cumulative"`，由 `turnCostOf()` 取差分——读数没变 = 同一回合重复上报不重复计，读数变小 = 引擎计数器被重置（`/clear`、压缩、新会话）则读数本身就是增量，进程重启后首次读数以「已累计成本」为基线（不会把历史重算一遍）。每个引擎可以覆盖 `BaseAgentDriver.computeTurnCost(input)` 定自己的口径（只报 token 的引擎就在那里按自家价目表算，dsh 的 `estimateCost` 是这种形态，但它不走通用底座）；默认实现就是 `turnCostOf`。通用底座只有 `settleTurnCost()` 一个调用点（主回合 + 子代理共用），差分基线按对话存在 `costBaselines`。实测（claude 引擎 + Magpie 网关 + `auto/hy4flash-free`）：两轮 `cost` 从 `0.094512` 到 `0.09966`，第二轮只加了 `0.005148`。回归：`tests/unit/turn-cost.test.ts`、`tests/unit/bottombar-metrics-universal.test.ts`（累计口径四轮：涨/不变/回退）。
- **主对话并发归属**：通用底座的每个普通对话各自持有一个驱动与活动回合（`conversationDrivers` / `activeTurns`）。切换对话或项目只改变当前视图，不中止后台回合；在新对话发送 prompt 会并行启动另一个 CLI。只有同一对话的插队/停止会中止该对话，停止期间禁止该对话重入。`ConversationSummary.isStreaming` 与快照都必须按实际回合归属投影，不能借用 `activeConvId`，否则切走的后台对话会被伪报完成并触发提示音/未读打勾。
- **左栏归属与去重**（所有引擎）：左栏按 `ConversationSummary.sessionFile/sessionId` 与 `SessionSummary.path/sessionId` 认定「打开中的对话」与「历史会话」是同一条；按 `SessionSummary.cwd` 认定所属项目。通用底座的会话 `path` 是对话 ID（无项目 slug），因此对话摘要必须带 `sessionId`、历史行与 `sessions` 消息必须带 `cwd`，否则会重复显示且出现在每个项目下。`isSessionMatchingProject` 必须传会话对象（优先比 `cwd`），按路径判断时先看 `--slug--` 目录再看路径前缀——会话目录通常在家目录下，把 `~` 当项目时前缀规则会吞掉所有项目的会话。回归：`tests/unit/left-panel-engine-sessions.test.ts`、`universal-session-list.test.ts`、`list-sessions-dispatch.test.ts`。

## 其他桥接

### 回合失败落成对话里的错误气泡（外部引擎与 pi 同形）

模型请求最终失败（重试耗尽 / 不可重试）时，`UniversalSession` 的 `onError` 不只是发一条瞬态 notice：先 `flushAssistantStretch`，再往 `conv.messages` 追加一条 assistant 错误气泡（形状与分类在 `turn-plan.ts` 的 `makeTurnErrorMessage`，分类单源 `server/core/runtime/model-error.ts`，前端 `Message.tsx` 按 `errorInfo` 渲染分类 / HTTP 状态 / 摘要 / 原文折叠），并随对话落盘——以前只发 notice，对话停在最后一条 toolResult，刷新后就是「静默停止」。**不往已吐过内容的 `streamingMessage` 上贴 `stopReason: "error"`**：`dangling-tools` 会整条忽略该消息里的 toolCall，它们就变成永远补不上的孤儿。气泡上的「已重试 N 次后失败」来自本回合的 `model_retry` 事件（`turn.modelRetries`，吐过内容或开始跑工具即清零）。回归：`tests/unit/universal-turn-error-bubble.test.ts`。

### 删消息 / 回滚：通用引擎改写本地转录（`transcript-edits.ts`）

通用引擎（claude / codex / agy / opencode / dsh / pi-acp / keel）没有 pi 的条目树，所以「删一条消息」与「回滚到某条之前」只能从**本地转录**重算：清掉 `driverSessionId` 并置 `pendingContextRebuild`，下一轮按剩下的消息重建上下文（与 `editMessage` / `retryLast` 同一条路）。两件事的规则与文案单源在 `server/universal/transcript-edits.ts`（`messageDeletionTargetsIn` 与 pi 的 `messageDeletionTargets` 同语义：删用户消息带上紧邻的附件卡、删助手消息带上它工具调用留下的 `toolResult`；生成中拒绝、找不到拒绝），编排走端口 `TranscriptEditHost`，会话侧只留一个 `settleTranscript`（落盘 → 通知前端 → 刷新历史）。**前端能不能删只看能力位 `messageDelete`**（`web/src/features/messages/use-message-edit.ts`），不再按引擎名放行——以前 `pi | keel` 的白名单把 keel 放进去了，而它跑在通用会话上、根本没有 `deleteMessage`。回归：`tests/unit/universal-history-ops.test.ts`。

### 工具结束实时状态（`tool_status`）

服务端 `onEvent` 监听 `tool_execution_start/end`（AI 调工具路径，注意区别于 `bash_execution_update`——那是 `!cmd`/终端直接执行路径专属）。`tool_execution_end` 触发时立即推 `tool_status`（toolCallId/toolName/isError/exitCode/durationMs），**先于** toolResult 快照落盘——浏览器 tool 卡片随即从「执行中」切到「已结束 · 等模型 · 耗时」，一眼区分「命令还在跑」vs「命令完了在等模型响应」。bash 工具的 details 不带 exitCode（成功时返回 truncation 信息，失败时错误文本含 `Command exited with code N`），服务端从错误文本正则提取；`tool_execution_start` 时刻记在 `conv.toolStartTimes`（按对话隔离）算真实执行耗时。前端 `toolStatuses` Map 在 toolResult 落盘（snapshot prune）后清除，回落到权威的 toolResult 状态。

### 工具挂死看门狗

每个 `tool_execution_start` 都会为 toolCallId arm 一个看门狗 timer（**优先取设置面板「工具」页的 `ClientSettings.toolWatchdogTimeoutMs`**（分钟，0 = 禁用，逐 run 实时读取、无需 reload）；未设时回落环境变量 `KEEL_TOOL_TIMEOUT_MS`（毫秒），再回落默认 20 分钟）——超时仍在跑就 `session.abort()`（杀进程树）+ warning notice，`tool_execution_end` / `removeConversation` / `dispose` 都会清掉对应 timer。**若工具调用自己显式声明了更长的超时**（目前只有 bash 的 `args.timeout`，秒），看门狗自动顺延到 `max(基础值, 工具超时 + 5s)` —— 否则 AI 传 `timeout: 5400`（90 分钟）也会被 20 分钟的看门狗联同整轮对话一起剁掉。恢复重建 + 重绑会话（同一 conv 记录，UI 不掉线）；看门狗超时也走同一 `interruptRun`。**只停止运行，不碰后台服务**——那些由「后台任务」面板单独管理。回归：`tests/unit/tool-watchdog.test.ts`。

**豁免 `ask_user_question`**：问卷阻塞等的是「人类回答」，不是挂死的工具——arm 前按工具名跳过（`tool_execution_start` 里 `event.toolName !== ASK_USER_QUESTION_TOOL_NAME`）。它的收场自有路子：用户回答/取消、会话 dispose（`cancelPendingQuestions`），**不限时**（标准 pi 引擎；DSH 引擎无此看门狗，提问走 `KEEL_DSH_QUESTION_TIMEOUT_MS` 自己的 10 分钟）。同理，问卷挂着也不算「失联」——stall 检查（`startStallTimer`，默认 180s 无 SDK 事件告警）对 `isWaitingOnUser(conv.id)` 的对话跳过。回归：`tests/question-bridge-test.mjs`（`KEEL_TOOL_TIMEOUT_MS=2000` 挂着不答超过阈值仍不终止）。

### 审批队列与共享展示

`UiState.pendingApprovals` 是当前连接持有的全部对话的权威待审批队列（含后台对话），按创建时间排序；完整快照与增量快照均携带，刷新或重连后可恢复。`pendingApproval` 保留单项兼容。即时 `tool_approval_pending` 按 ID 追加或更新，`tool_approval_resolved` 仅移除对应 ID，不能清空其他待办。答复仍通过服务端 `findPendingApproval` 按稳定 ID 定位原对话；允许同类/全部允许仍只作用于该对话。

前端问卷和审批共用 `PendingQueue` 的列表、数量、等待时间、稳定选择、跳转和稍后处理逻辑，分别保留 `QuestionDialog` 与审批编辑面板；列表成员先过 `presentablePending()`（`queue` 模式只留本对话，见上），所以「不弹窗」不等于「变成队列卡片占位」。新请求和快照不能抢占已打开的请求；审批编辑器只随请求 ID 初始化，避免快照覆盖正在编辑的参数。稍后处理只暂缓展示，不产生审批答复；暂缓状态仅在本次页面生命周期保存。

**「编辑后执行」只在真能收回参数时才出现**：帧与快照都带 `argsEditable`，只有 pi 内核（`editedParams` → `tool-guards` / approval 插件）与 Claude Code（`can_use_tool` 的 `updatedInput`）报 `true`；缺省是**不给**。ACP `session/request_permission` 只能回 `optionId`，没有 `updatedInput`——编辑了也是按原参数执行，所以 ACP 驱动的审批必须收掉编辑器：在一个安全界面上给一个「我按你改的跑」的按钮，实际跑原参数，这是最不能容忍的谎。守卫：`tests/unit/approval-args-editable.test.ts`。

### 审批三档放行与自定义规则库

人机协同审批（`tool_approval_pending`）原先只有「批准 / 拒绝 / 修改并放行」三个单次选项，同一类高危操作反复出现时每次都要点。现在的审批系统分为**规则评估引擎**与**放行策略**两个层次：

#### 1. 自定义规则库与匹配引擎（`<dataDir>/approval-rules.json`）

规则由 `server/core/runtime/approval-rules.ts` 的 `ApprovalRulesStore` 持久化，所有客户端全局共享。规则在设置面板「审批规则」页可视化编辑与排序，按列表顺序自顶向下匹配，首个命中生效：

- **适用工具**（tools）：支持单工具（如 `bash`）、多工具组合（如 `["write", "edit", "patch"]`）或通配 `*`；
- **检查字段**（field）：`command`（命令字符串）、`path`（目标文件路径：认 `path` / `file_path` / `file` 三种写法，见 `extractTargetPath()`，扩展实现如 pi-better-edit 的 `edit` 用 `file`）、`params`（完整参数 JSON 字符串）；
- **匹配模式**（match）：
  - `regex`：大小写不敏感正则表达式匹配；
  - `glob`：路径通配符（支持 `*` 单段、`**` 跨目录跨段，统一归一化正反斜杠）；
  - `contains`：包含子串匹配；
  - `prefix`：前缀开头匹配；
  - `outside_workspace`：工作区外写入越界检测（基于当前工作区 cwd 与额外 roots 物理路径判定）；
- **命中动作**（action）：
  - `ask`：触发人机协同审批（弹窗让用户决定，支持就地编辑参数与允许同类）；
  - `deny`：直接拒绝阻断执行并向模型回传错误（不弹窗、不产生待审批 pending）；
  - `allow`：免审直接放行（白名单，跳过后续规则与内置检测，直接执行工具）。
- **内置规则转化**：原硬编码的 10 项内置高危检测（`rm -rf`、Windows `del /s /q`、磁盘格式化、破坏性 Git、危险 `chmod`、系统目录重定向、敏感配置 `.env`/SSH/Shell 以及越界写入）全部转换为默认内置规则（`builtin: true`），用户可自由停用、调整动作或一键恢复默认。

#### 2. 三档放行策略（运行时快速免问）

门禁统一在 `ClientSession.askApproval` 入口（纯函数 `approvalSuppressionReason(policy, enabled, categoryId)`，`server/core/runtime/tool-approval.ts`，单测 `tests/unit/tool-approval.test.ts`）：

1. **全局关**：设置 →「工具」页的「工具执行审批」总开关（`ClientSettings.toolApprovalEnabled`，默认开，纯运行开关不进预设）。关掉后一切审批都不弹——内置高危检测直接放行、插件 pre guard 的 `ask` 也按放行处理（`withToolGuard` 的 `ask` 分支只改 `needApproval`，最终都经 `askApproval` 定夺）；开关被关掉的那一刻，挂着的待审批项由 `autoApprovePendingApprovals` 全部按批准放行（不让人对着弹窗干等）。
2. **本对话全部允许**（弹窗按钮，`tool_approval_response.scope = "all"`）：该对话后续任何高危操作都不再询问。
3. **本对话允许同类**（弹窗按钮，`scope = "category"`，仅在本次命中规则档位时出现）：只放行同一档位。档位 = `UiApprovalCategory{ id, label, labelEn }`，id 稳定不许改名：`bash.rm-rf` / `bash.win-del` / `bash.disk` / `bash.git-destructive` / `bash.chmod` / `bash.system-redirect` / `file.sensitive.env` / `file.sensitive.ssh` / `file.sensitive.shell` / `file.outside-workspace` / `phone.gesture` / `phone.input` / `phone.key` / `phone.launch` / `plugin:<pluginId>`（插件 pre guard 的 `ask` 按插件分档）。无档位的拦截（自定义 reason）只受前两档影响。

**手机操控档（#902）**：`phone` 工具的 `op` 分读屏档（`status`/`dump`/`screenshot`）与操控档（`tap`/`long_press`/`swipe`/`input`/`key`/`launch`，单源 `server/phone-tool.ts` 的 `PHONE_READ_OPS` / `PHONE_CONTROL_OPS`）。**读屏档不建规则**（默认不拦截）；操控档由 `PHONE_APPROVAL_GROUPS` 派生出 4 条内置 `ask` 规则（`builtin.phone.*`，`field: "params"` 匹配 `op`，容空白/大小写），因此每档既能单独停用（等价于「只允许读屏」「launch 才问」这类粒度），也能按档「记住本类」。工具描述与设置文案必须写明「开启即授权整机操控，但每个操控 op 先问」，不要退回到「无逐操作审批」的旧口径。回归：`tests/unit/phone-tool-ops.test.ts`。

**策略挂在哪**：`Conversation.approvalPolicy = { allowAll, categories: Map<id, UiApprovalCategory> }`，**仅内存**（不落 client-state），且挂在对话对象上而不是 ClientSession——手动过户搬的就是对话本体，策略跟着走；重启服务 / 新对话即恢复询问。记住后同对话内**已被新策略覆盖的其它待审批项一并放行**（`approveCoveredPending`），并给一句回执 notice。

**撤销**：设置 →「工具」页列出当前对话已记住的放行（`UiSettingsState.approvalPolicy`，服务端 `approvalPolicyState()` 现取），逐条「撤销」走客户端 `set_approval_policy`（`allowAll` 赋值 + `categories` 作保留名单整体替换；纯内存态，不走 `set_settings`）。弹窗本身在策略生效后就不再出现，所以撤销入口必须留在设置里。

回归：`tests/approval-policy-test.mjs`（协议面：开关持久化 / 策略推回面板 / 垃圾消息 no-op）、`tests/approval-rules-test.mjs`（自定义规则协议面）、`tests/unit/approval-rules.test.ts`（匹配引擎单测）、`tests/unit/tool-approval.test.ts`（档位与三档判定）。

### 待答问卷进快照（重连恢复对话框）

`question_pending` 是即时通道：只推给「提问那一刻在线」的连接，刷新页面 / WS 重连 / 新标签页都收不到那条历史消息，而服务端还在阻塞等人回答——面板会凭空消失（`QuestionDialog` 没有别的入口）。因此待答问卷同时挂在快照上（`UiState.pendingQuestion`，标准引擎按对话过滤：`pendingQuestionForSnapshot()` 只带当前对话的那张，切回原会话会重推快照；DSH 也按当前会话投影，异会话与跨 runtime 排队项由 `question_queue` 承载）。前端 `use-chat.ts` 收到 `snapshot` / `snapshot_delta` 时用纯函数 `web/src/pending-question.ts` 的 `resolvePendingQuestion` 决定面板去留：快照有待答问卷就恢复（已答过的 id 跳过——回答消息与在途快照会交错），但只有「由快照恢复出来的」面板才接受快照收起（避免一张回答之前的旧快照把刚由即时通道弹出的面板闪掉）。单测 `tests/unit/pending-question.test.ts`。

### AI 生成 SCM 提交信息

Git 上下文采集、提示词组装、60 秒超时、结果清洗与错误分类统一在 `server/scm-commitmsg.ts`；引擎只通过 `generateScmCommitMessageWithInference` 注入一次独立文本推断。Core 使用宿主 `ModelRuntime`，Universal/Codex/Agy/Durable 使用独立驱动实例，不借用当前对话会话；自定义 `scmCommitMsgPrompt*` 对两条路径都生效。DSH 尚未接独立推断器，分发层返回明确的当前引擎不支持，不再错误提示“请用 pi 引擎”。

### 后台任务列表

**引擎无关的宿主任务面**：`server/background-task-service.ts` 拿 `bg-tasks` 的进程单例注册表（按客户端只是过滤视图，见下一节），负责解析 `package.json` scripts、启动 `npm run <script>`、日志、停止与重启。`project_scripts` / `start_bg_script` / `restart_bg_job` 以及 `job:` 行停止在 WS 分发层直接交给宿主，不再走各引擎的可选方法；pi / DSH / Claude / Codex / Antigravity / Pi Durable 共用同一任务面，切换引擎不会换掉任务注册表。各引擎的面板只补充自己的插件行，并合并宿主的 job 行（端口行已删除，见下一节）。回归：`tests/unit/background-task-service.test.ts`。

bash 工具执行前后各拍一次监听快照（`snapshotListeningPorts`，Windows netstat / POSIX lsof），diff 出的新增 LISTENING 进程记入 `bgServers`（端口→pid→since→name，name 经 `lookupProcessName` tasklist/ps 尽力获取），启动后 notice 提示「可在顶栏「后台任务」里单独停止或全部关闭」；**列表按客户端持久**（ClientSession 字段，非对话级）——对话结束/切换/断线重连都不消失（attachSink 重推 `bg_servers`），只有任务被停或进程自行退出才移除（30s 定时器 `refreshBgServers` 重新对端口快照，port+pid 都匹配才算还活着，静默剔除死项）。

**自动清理**（面板底部「自动清理」下拉 + 「立即清理」）：阈值档位 `0/15/30/60/120` 分钟（`ClientSettings.bgAutoCleanupMin`，**默认 0 = 关**），同一个 30s 定时器里实时读设置 → `BackgroundRows.cleanup(thresholdMs)`（**自动清理的唯一实现**）：job 行（`bash({background:true})` 的终态记录）走 `pruneFinishedJobs()` → `BgTaskRegistry.pruneTerminalOlderThan()`，结束早于阈值的连 metadata 带输出一起删（进程早没了，不涉及杀；运行中的不动；视图层按 `clientId` 收窄，别人的任务不清），一条 notice 报清删了几条。手动「立即清理」在阈值为关时用 30 分钟兜底，消息可带 `minutes` 覆盖（>0 生效）。插件注册的常驻任务（`registerBackgroundTask`）**不参与**自动清理——它们在宿主进程内，由插件的 `stop` 回调负责。回归：`tests/unit/bg-jobs-auto-clean.test.ts`（终态过期 + 按客户端收窄 + 单入口 notice）。

**端口行已删除（不是停用）**：以前面板还有一类「端口行」——靠 `lsof`/`netstat` diff 猜「本机新监听的口是不是 AI 起的」。删掉的理由是它**回答不了它声称要回答的问题**：① 只能回答「本机多了个监听口」；② 归因靠启发式（父链回溯 + 进程名 + cwd），断链时 `node/python` 无条件收录，用户自己终端/IDE 起的服务、别的 agent 起的服务都会被贴成「AI 启动」；③ 误报的代价是**误杀**——「全部关闭」/自动清理会 `killPidTree` 这些行；④ 它唯一新增的覆盖是「AI 用前台 bash 起了常驻服务」，而提示词正在禁止这种写法，且「自己 `&` 掉的服务」它压根抓不到（父链已断，实测返回空）。现在 AI 起的后台任务只有一个真源：`server/bg-tasks/` 注册表（pid / 日志 / 退出码 / `origin`，可停可看）。远程工作区与外部引擎的常驻命令走 `terminal`（PTY，含 remote keep-alive），不进这个面板。

协议：`bg_servers`（ServerMessage，推送全量列表）/ `kill_background_server`（按端口停单个）/ `kill_background_servers`（全部关闭，`killAllBackgroundServers` 对每个 pid `killPidTree`，Windows `taskkill /F /T`）/ `forget_bg_job`（清掉一条**已结束**的记录，不杀进程）/ `list_bg_servers`（面板打开时请求刷新）；前端 `BgTasksModal`（每行「停止」或终态行的「清除」+ 底部「全部关闭」「刷新」，空列表有占位文案）。

#### job 行只有一种形状（`kind:"job"`）

**为什么统一**（issue 记录：面板有、聊天没；`bg_task` 的卡片不渲染）：同一条事实曾经有三个形状 —— 注册表的兼容快照（`state/label/since/logPath`）、插件的 `details.task`（`name/startTime/outputPath`）、`bash` 后台只有裸 `jobId`；前端再按**工具名**（`bg_run/bg_status/…`）判别，工具改名成 `bg_task` 后卡片就没了。现在：

- **形状单源**：`server/core/runtime/protocol-background.ts` 的 `BgJobStatus` / `JOB_TASK_PREFIX` / `BgServer` / `BgJobRow`（`protocol.ts` 只转出；拆出去是因为它有体积预算）。
- **投影单源**：`server/core/runtime/bg-job-row.ts`★ 的 `bgJobRow()` —— 注册表原生快照与兼容面快照**都**投影成同一种行，`status` 只放那四个词，终态才带 `endedAt/exitCode/error`。`bg_servers` 帧、`bg_task` 回执、`bash({background:true})` 的 `details.job` 全走它。
- **归一一处**：`web/src/bg-task-notification.ts` 的 `bgTaskFromJobRow()`（`BgJobRow` → `BgTaskEntry`，并把 `taskId` 带过来当「能不能停」的判据）+ `web/src/bg-task-registry.ts` 的 `bgTaskEntriesFromToolResult()`（**先读 details 形状，任何工具名都认**；没有 details 才按 `bg_*` / `bg_task` 限门 + 正文正则兜底）。老插件的 `details.task/tasks` 只为回放留着。
- **终态可回看**：面板与 `rows()` 走 `listAll()`（运行中 + 保留的终态，注册表侧 `maxRetained` 兜底），终态行显示状态/退出码、按钮变「清除」（`forget_bg_job` → `ClientJobs.forget()`，只对终态生效）。

### 状态变化必须落进转录（`noteStructured`）

**症状**：任务早停了，面板「本对话的后台任务」还挂着「运行中」，而且那一行没有停止键。

**根因**：面板的对话级列表**只从转录派生**（`collectBgTasks` 扫 `toolResult.details.job` 与 `background-task-notification` custom 消息），可终态只发了一条**notice 帧**（`BackgroundTaskService.notifyExit`）——飘过去就没了。启动时的 running 证据没人覆盖，于是永远停在 running。旧插件的结构化通知（`custom_message` + `details`）在换成进程内注册表时没跟着搬过来，`bg_task kill` 的回执也只有 `{ok:true}`。

**修法（一条出口，所有终态共用）**：

- **载荷单源**：`server/core/runtime/bg-job-notice.ts`★ 的 `jobStartNotice()` / `jobExitNotice()` / `jobProgressNotice()` —— 「给人/模型的正文」+「`details.job`（与工具回执同形）」。completion / failed / killed / timeout / idle / spawn-error 全走终态那一个函数。
- **投递能力**：`DispatchSession.noteStructured?()`（可选成员）→ `ClientRuntime.noteConversation(id, text, structured?)` → `server/core/runtime/app/note-delivery.ts` 的 `deliverStructuredNote()`：`sendCustomMessage({…, display: true, details}, { triggerTurn: false })`。**不改相位、不烧一轮 token**，条目参与模型上下文，下一轮模型照样知道任务已结束。
- **投递点**：`BackgroundTaskService` 的 `startScript` / `restartJob`（启动）、`notifyExit` / `notifyProgress`（终态 / 进度）——这是所有引擎的活路径；`host-faces` 的 `onJobExit` / `onJobNotify` 是 `createCoreBackground` 的独立用法。几处共用上面那份载荷，措辞不会漂。
- **bash 起的任务不重复投**：它们已有工具回执里的 `details.job`（启动那颗），所以 `onJobStart` 只挂在面板/脚本入口，不在注册表层面广播。
- **回执也带真值**：`bg_task kill` 停完后补一次 `getJobStatus`，把停下来的 job 行放进 `details.job`（不能只回 `{ok:true}`，否则同一轮里面板也不收敛）。
- **引擎不支持就降级**：没有 `sendCustomMessage` 的会话如实抛错，调用方回退成原文本旁述（notice + 文本），不假装成功。

**面板上的停止键**：`BgTaskEntry.taskId`（`job:<id>`）在才有停止键 —— 它由 `bgTaskFromJobRow` 从 job 行带出来；老插件条目没有这个 token，宁可不显示也不编一个假按钮。两处停止（服务行与对话任务行）共用 `BgTasksModal` 的同一个 `stopTask()`（发 `kill_background_server` + 三次重刷 + 8s 复位）——`bg_servers` 帧回来之前按钮不会自己复活。

回归：`tests/unit/bg-tasks-unified-host.test.ts`（终态真的落进转录，载荷是 `details.job`）/ `tests/unit/bg-task-notification.test.ts`（终态通知覆盖 running 证据）/ `tests/unit/bg-task-tool.test.ts`（`kill` 回执带终态行）/ `tests/unit/bg-tasks-modal-chat.test.ts`（运行中行有停止键、老条目没有）/ `tests/unit/core-app-client-runtime.test.ts`（`noteConversation` 带 structured 时不触发新一轮）。

回归：`tests/unit/bg-job-row.test.ts`（两种入参投影出同一行）/ `tests/unit/bg-task-notification.test.ts`（形状判别）/ `tests/unit/bg-tasks-unified-host.test.ts`（终态回看 + 清除）/ `tests/unit/core-adapter-background.test.ts`。

### 后台任务注册表（`server/bg-tasks/`，改造自 pi-background-tasks）

**事实源**：`server/bg-tasks/registry.ts`★（`BgTaskRegistry`：起停 / 超时 / 看门狗 / 终态保留 / 重启对账）· `server/bg-tasks/types.ts`★（状态词表与快照）· `server/bg-tasks/durable.ts`（`<dataDir>/bg-tasks` 落盘）· `server/bg-tasks/shell.ts`（启动目标解析）· `server/bg-tasks/host.ts`★（宿主单例 + 目录单源）· `server/bg-tasks/index.ts`（对外入口）· `server/bg-tasks/client.ts`★（按客户端视图 + 内核边界翻译 `toJobInfo`）。

- **来源与边界**：壳机件改造自 `pi-background-tasks` v2.6.10（ISC，© 2026 Ismail）的 `src/core/{registry,common,shell-policy,task-durable}`；只搬 shell 任务那一半，delegate / fusion / attested / 遥测 / EventBus 宿主接口 / TUI dock / `/bg*` 命令一律不带过来。宿主**不加载那个 npm 扩展**，也不依赖它。
- **相对旧 `JobRegistry` 的两处实质变化**：① **终态任务留在列表里**（旧实现在 `finish()` 里直接删记录，所以面板永远只能看到运行中的）；② **元数据落盘**（`<dataDir>/bg-tasks/<id>.json` + `<id>.output`），server 重启后仍能列出上次跑到哪。
- **重启对账**（`registry.reconcile()`）：metadata 说还在跑但进程已不在本进程掌控里 → 一律按 `failed` 收场，**不复活、不接管 pid**（存盘 pid 可能被系统复用，拿它去杀陌生进程比漏报危险得多），错误里同时记明进程还活不活。终态任务重启后原样可读。
- **状态词表单源**：`running | completed | failed | killed`；`done`/`error`/`stopped` 归一（`normalizeStatus`），与 web 侧 `web/src/bg-task-list.ts` 同一套词。口径：用户停止 = `killed`；硬超时 / 空闲看门狗 = `failed`（带 `error` 说明）—— 与插件真值口径一致。
- **终态真值取 `exit`，不信 `close`**（`registry.ts` 的 `exit` 监听 + 收尾看门狗）：`close` 要等「进程退出 **+** 三根 pipe 全关」，而 `cmd &` 这类自我后台化的命令把 stdout 留给了孙进程，这条 pipe 可能永远不关 —— 只认 `close` 就会「pid 早没了、行还转着、终态通知永远不响、保留策略对 running 无效」。现在的口径与前台执行同源（[`architecture-terminal.md`](architecture-terminal.md#原生-bash-生命周期)）：`exit` 当场记下退出码/信号当真值，`close` 只负责等输出落盘，**最多等 1 秒**；超时就在日志里写一行「已停止收集输出」再按真实退出码收场。反过来 `close` 先到也照旧直接收场（`exit` 只是兜底补记录）。
- **输出按字符解码，不按 chunk**：子进程 stdout/stderr 一律 `setEncoding("utf8")`（Node 内部 `StringDecoder`）。管道 chunk 的边界是任意的，逐 chunk `String(chunk)` 会把被切断的多字节序列解成 `U+FFFD` —— 中文日志/中文报错是常态，切坏一次就同时污染日志文件、`tail` 给模型的上下文与终态通知卡片。只有「同一个字符被拆到 stdout / stderr 两根不同的流」拼不回来，那不是这里的口径问题。
- **一个注册表一条 1s ticker**：超时 / 空闲看门狗 / 运行中提醒 / 收尾看门狗共用同一次 tick，有运行中的任务才开、没有就自己停（`unref`）。不给每个任务各挂一条 `setInterval`——那既让「没设超时的任务」完全没人看管，又把定时器数量绑到任务数上。
- **metadata 一个任务一个写者**：`persist()` 按任务串行排队（`record.writeChain`），排队中的写取**执行时**的快照（自动合并中间帧）。`writeJsonAtomic` 是「临时文件 + rename」，同一文件并发写的落地顺序不保证——起步时的 `running` 压到终态后面落盘，重启对账就会把一条已完成的任务读成「上次还在跑」。关服时 `dispose()` 会把这些队列等完再返回。
- **关服收场也写真终态**（`registry.dispose()`）：`dispose()` 先给运行中的任务盖 `killReason = killed`（与 `stop()` 同一句）**再**收进程树，树走干净后对仍在 `running` 的记录跑一次 `finalize()`，并等日志流 flush + 最后一笔 metadata 落盘（`record.finalized` → `writeChain`）。只杀不落盘会在 `<dataDir>/bg-tasks/<id>.json` 留一条 `status:running` + pid 的假记录，下次启动对账只能判成 `failed`（"server restarted before the task finished"），而事实是「随服务一起停掉的」。关服期间的 `onChange` / `onTerminal` 一律不外发（会话/通道正在拆，通知没人接）。
- **目录单源**：`bgTasksDir(dataDir) = <dataDir>/bg-tasks`。`server/job-runner.ts`（旧 `JobRegistry`）**已删除**，`<dataDir>/jobs` 这个落点不再产生：`bash({background:true})`、`bg_task` 工具、`npm run` 脚本、顶栏面板的 job 行全部读同一份真值与同一个目录。守卫：`tests/unit/bg-tasks-wiring.test.ts`（`server/job-runner.ts` 不存在、全仓无人 import 它、`server/` 里不许再拼 `join(..., "jobs")`）。
- **一个 dataDir 一份真值，客户端只是视图**：`backgroundTaskHost(dataDir)` 按目录一份（boot 建、shutdown `dispose()` 一次收全部；同目录重复调用返回同一份，不同目录各一份——`--data-dir` 与测试的临时目录天然是不同任务），`ClientJobs` 按 `clientId` 过滤读/停（写入口自动盖章）。为什么不能像旧实现那样「每客户端一份注册表」——新注册表构造时会对目录做重启对账，两份实例会把对方**正在跑**的任务对成 `failed`，清理时还会删掉别人的文件。视图的 `dispose()` 是空操作：断线不能把别人的任务连根拔掉。
- **身份归一后才比较**（`ClientJobs` 的 `canonicalize`）：孤儿运行时过户换掉 `clientId` 时，任务身上的 `clientId` 还是老 id —— 只做字符串相等就会「过户前起的那批任务在面板上凭空消失、停止也当不存在」，而终态通知却仍能按 `resolveClientId` 找到新会话（一半对一半错最難查）。映射的单源在 `BackgroundTaskService.rebindClient` → `resolveClientId`，视图只问它；隔离口径不变（别人的 id 依然看不见）。
- **面板装配单源**（`server/background-panel.ts`）：job 行（`background-task-service.ts`）+ 插件行在**一处**装好，core 适配器与通用引擎席位只提供 sink（谁的帧出口 / 谁的设置）。以前两条路径各写一遍 `new BgServerTracker({...})`，差别就是行为分叉（一条忘了 `flushSnapshot`、一条没有 30s 刷新定时器）。同一个理由，`core-background-adapter` 不再自建注册表、不再自己实现「起脚本 / 重启 / 停 job 行」：**工具面**（`startJob` / `runJobWithWait` / `getJobStatus` / `sendJobInput` / `killJob` / `listJobs`）走本客户端注册表视图，**人操作**一律转给宿主服务（notice、转录补写、面板刷新都在那边）。守卫：`tests/unit/bg-tasks-wiring.test.ts`（`BackgroundRows` 只许在 `background-panel.ts` 里 new、适配器禁 `new BgTaskRegistry`）。
- **自动清理阈值单源**（`bg-servers.resolveCleanupThresholdMs`）：入参 > 设置项 `bgAutoCleanupMin` > 兜底 30 分钟。两条引擎路径共用它（以前同一个式子抄了两遍，改一处忘一处就是「一个引擎会自动清理、另一个不会」）。
- **增量读游标按消费者分**（`readNew(id, { consumer })`）：`bg_task(action:"status", incremental:true)` 把对话 id 作为消费者传下来，同一份日志被两个对话同时轮询时各读各的；共用一条游标就会互相偷输出（A 读过的，B 再也看不到）。
- **快照只有一个形状**：视图（`ClientJobs`）直接交出注册表的 `BgTaskSnapshot`，没有中间的「兼容快照」。旧名字（`state`/`label`/`since`/`logPath`）只在**内核边界** `toJobInfo()` 里翻一次（外部引擎与 `bg_task` 的 `BackgroundJobInfo` 仍用这套叫法）。为什么删：`state` 二态把 failed/killed 压成 `exited`，下游只能靠 `error.startsWith("timeout after")` 反解终态原因——措辞一改（或本地化）就静默失效。现在终态原因是注册表写下的事实字段 `reason`，投影只走 `bgJobRow`。守卫：`tests/unit/bg-tasks-wiring.test.ts`（模块代码里不再出现 `JobSnapshotCompat` / `CompatJobRegistry`、`client.ts` 不许再反解 error 文案）。
- **远程工作区没有后台任务**：注册表只 spawn 本地进程（远端 pid / 日志 / 存活探测都不在同一套语义里），所以 `background=true` 与 `waitMs` 在远程**明确报错**，不静默退化成前台阻塞（那样模型会以为任务在后台跑，实际这次调用一直等到超时）。报错里给可执行的替代：自己以 detached 方式起（`nohup <cmd> > /tmp/<name>.log 2>&1 &`）再用 `read` 跟日志——它不会出现在后台任务面板、也没有退出通知。
- **终态只报告，不投递**：`onTerminal` 是挂点，真正喂给会话必须走 `server/core/runtime/domains/turns/gate.ts` 的门（`TurnRunner`）+ `server/core/runtime/session-turns.ts` 的唯一出口（禁直连 `sendUserMessage` / `session.steer`）。
- **前台等待不是后台任务**（`ClientJobs.runJobWithWait`，唯一实现）：`bash({waitMs})` 的语义是「先前台跑，跑不完才转后台」。等待窗口内跑完的命令结果随那次工具调用返回 → 记录当场 `forget()`（记录 + 日志一起删、不发终态通知），面板/徽标/`maxRetained` 里都不该有一条「已完成」；只有真超时的才 `promote()` 成正式任务（此刻才进面板、退出才通知）。等待中的记录带 `foreground` 标记：不进 `list()/listAll()`、不发 `onProgress`、**不落 metadata**（重启后无需对账，老版本落下的 `foreground` 残骸由 `reconcile()` 丢弃），只有调用方失联时才由 `pruneTerminal()` 在 5 分钟宽限后兜底删除。等待窗口与中止两条路都钉住了：`waitMs` 在注册表边界夹到 `setTimeout` 上限（2^31-1，超了会被 Node 夹成 1ms，「先前台等一会儿」当场变成「立刻转后台」）；`signal` 进来就已是 `aborted` 时走中止分支，不允许在定时器初始化前读它（曾经的 `Cannot access 'timer' before initialization`）。**调方中止 ≠ 转后台**：中止时等进程收干净就把记录连同日志 `forget()`，回执带 `aborted: true`；只回 `completed: false` 会让工具面把 ESC 说成「已转后台」，转录里于是多出一条永远不会有人通知的 `running` 行。**曾经的坑**：每条 `waitMs` 调用都留下一行终态记录，面板长期攒着上百条用户从没起过的「已完成」——自动清理只在阈值（默认关）后才删，看起来就是「从不清理」。
- **红线遵守**：子进程只走 `server/spawn-child.ts`（异步 spawn + 一个 `stop()` 收整棵树，禁同步子进程）；metadata 只走 `server/core/runtime/versioned-doc.ts`（认不出版本/形状就拒写、不写回，`parseTaskMetadata` 返回 `null` 即 foreign）；定时器一律 1s `setInterval` + `unref`（不用远期 `setTimeout`）。终态保留上限默认 200 条，超出按**结束时间**把最旧的连 metadata 带输出一起删（运行中的永远不动；按开始时间淘汰会把长跑任务刚结束的日志立刻删掉）。时间维度由面板「自动清理」负责：`pruneTerminalOlderThan(thresholdMs)` 按 `endTime`（缺省 `startTime`）批量过期终态记录，只触发一次 `onChange`。

验证：`tests/unit/bg-tasks-registry.test.ts`（终态留存 / 退出码真值 / 输出落盘 / 停止与超时口径 / `onTerminal` 一次 / metadata 版本拒写 / 重启对账 / 兼容壳形状 / **孙进程占住管道时仍按真退出码收场** / **UTF-8 跨 chunk 不被切坏** / **`dispose()` 落 `killed` 真终态** / **已 abort 的 signal 不抛 TDZ** / **`waitMs` 超过 2^31 不失效** / **过户后视图仍看得见老 id 起的任务** / **增量读按消费者分游标** / **首屏输出不含抬头** / **不同 dataDir 各一份注册表**）、`tests/unit/bg-tasks-foreground-wait.test.ts`（窗口内跑完不留记录与文件 / 等待中不进面板 / 超时 promote 后才可见可通知 / **中止回 `aborted` 且记录与日志都不留** / 重启对账丢前台残骸）。

### 只停止 bash 命令（对话继续）

bash 工具卡片运行中显示「停止」→ 发 `{ type: "abort_bash" }` → `ClientSession.abortBash()`。服务端用内核的 bash 工具（`server/core/runtime/adapters/tools/guarded.ts`，经 `customTools` 按 name 覆盖 SDK 内置 bash；中止句柄由同文件的 `withBashAbortHandle` 登记）：执行时把自己的 AbortController 注册进客户端级 `bashKills` 集合，abort 只杀这些 controller → bash 子进程进程树被杀（工具抛 "Command aborted"，被 agent-loop 捕获成工具错误结果）→ **agent run 与对话继续**；与 SDK `session.abortBash()`（只对扩展 `executeBash` 路径有效，agent 工具路径无效）不同，这里对对话中的 bash 工具调用真实生效。

命令被中止时 SDK 会把**终止前已输出的内容拼接进工具错误结果**（AI 能看到输出 + "Command aborted"）；随后 `abortBash()` 再 `sendUserMessage` 注入「用户手动停止」提示，让 AI 明确知道是用户手动而非失败。

### edit 的 soft 参数（原 edit_soft 已合并进来）

内置 `edit` 要求 oldText 与文件恰好匹配（含缩进/空白）。对缩进非语法意义的语言（如 JS/JSON），模型给出的 oldText 常与文件差几个空格/制表符而导致编辑失败。pi-web-ui 经 `customTools` **覆盖**内置 `edit`（`server/edit-tool.ts` 的 `makeEditToolDefinition`，包装点仍是 `toolOverrideSpecs` 的 `composeEdit`），在 `path` / `edits` 之外只加一个参数 `soft`：

- 不给 `soft`：原样转发 SDK 实现（含它自带的尾空白/全角字符宽松匹配），本宿主不重复实现精确匹配，两边不会漂移；提示词 guideline 明写「找不到文本就把同一处编辑换成 soft=true 重试」，模型一次自愈。
- `soft: true`：先试精确子串，失败后按「逐行核心（trim）序列一致」做宽松匹配（忽略行首/行尾空白差异），命中后**整行原样写入 newText**（缩进即最终缩进）。仅唯一匹配才写，重叠 edit 报错，并参与同一个 per-file 变异队列（`withFileMutationQueue`）。

`edit` 属核心内置工具（`CORE_TOOL_CATALOG`），不是 `AGENT_TOOL_CATALOG` 里的可开关项，因此没有「宽松编辑」开关：`soft` 由模型按需传。DSH 引擎不下发该参数。

**多 edit 必须按位置排序再逆序应用**（`applySoftEdits`）：所有 edit 都相对同一份原内容定位，得到各自的 `start/end` 后要**先按位置升序排**、再逆序套用，左侧偏移才稳定。早期实现漏了排序，直接按 edits 的传入顺序逆序应用 —— 模型若把靠后的 edit 写在前面，后面的替换先改变长度，前面的偏移随即串位，写出错乱内容（历史 bug：`protocol.ts` / `use-chat.ts` / `ChatInput.tsx` 被写坏）。内置 `edit` 同样是先按 `matchIndex` 排序（`edit-diff.js`），此处对齐。回归测试覆盖全部 6 种排列。

**非法片段防御**：宽松匹配要求 oldText 每行都是完整行。（a）精确命中若跨多行却首/尾未落在行边界（如 `a);\nfoo(`），直接子串替换会吃掉行首/行尾残留写出粘连内容（`foo(z();b);`）→ 拒绝并提示按整行给；（b）宽松阶段整块对不上、且首/尾行只是某行的一部分时，报「片段」错而非笼统的「找不到」；（c）单行片段（如 `b();`）不改行结构，照旧支持。

`soft` 只在宽松分支生效（`applySoftEdits`）：SDK 的宽松匹配管不到**行首**缩进，这里正好补上；非 soft 调用零额外开销，也不改写 SDK 会精确命中的区域。

### read 覆盖：路径是目录时列出目录条目（`server/read-tool.ts`）

SDK 内置 `read` 只处理文件（`read("server")` 直接 `EISDIR: illegal operation on a directory`），SDK 自带的 `ls` 又不在默认活跃集（`["read","bash","edit","write"]`）里，模型要看一眼目录只能改用 bash。pi-web-ui 因此经 `customTools` **按名覆盖**内置 `read`（bash 覆盖是先例）：用 `createReadToolDefinition(cwd)` 拿原实现当基底，`execute` 里先判路径是不是目录 —— 是目录就分流到 SDK 的 `createLsToolDefinition(cwd)`（一行一项、目录带 `/` 后缀、排序与条目/字节截断口径与 SDK `ls` 完全一致），正文前置一行 `[Directory: <path>]`；其余情况（文件、图片、路径不存在、读取报错）原样转发基底，行为与内置一致。目录分支里 `limit` 是条目上限、`offset` 忽略。

开关 `readDirEnabled`（设置 → 工具页首行，默认开）：这是**行为开关**（read 本体的开/关在设置页「核心工具」区，走 ActiveSet；这里管的是覆盖层列举目录的行为，与 read 工具本体是否启用无关），不是 ActiveSet 开关 —— 因此不进 `tool-manager.ts` 的 `AGENT_TOOL_CATALOG`，覆盖定义每次调用实时读设置（改动即时生效、无需 reload），也不进设置预设。DSH 引擎无 customTool 注册面（工具来自 shipped preset），不支持该覆盖，快照里恒为 true。

参数上额外接受 `file_path` 作为 `path` 的别名（部分客户端/模型习惯发 `file_path`）：schema 里 `path` 仍必填，靠 `prepareArguments` 在校验前把只有 `file_path` 的调用归一成 `path`（两者都给时 `path` 为准），转发内置实现时也带上归一后的 `path`。前端工具卡头的路径提示（`web/src/tool-args.ts`）本来就同时认这两个名（SDK 自带 renderers 亦然）。

**基底也可能是第三方扩展注册的 `read` 或 `bash`**：SDK 的合并链是 `[...扩展注册的工具, ...customTools]` 逐个后写赢，所以覆盖层若直接进创建时的 `customTools` 就会**静默顶掉**扩展的同名工具 —— 而官方 `docs/extensions.md` §Overriding Built-in Tools 明写扩展可以覆盖 `read`/`bash`/`edit`/`write` 等。因此 `bash` / `read` / `write` / `edit` 四处覆盖**不在创建时注册**，改由 `server/core/runtime/tool-overrides.ts` 在会话建好后注入，基底优先取扩展实现 —— 详见下一节「覆盖与第三方扩展同名工具共存」。

### 覆盖与第三方扩展同名工具共存（`server/core/runtime/tool-overrides.ts`）

pi-web-ui 覆盖了 SDK 内置 `bash` / `read` / `write` / `edit`。SDK 的注册表合并链是 `allCustomTools = [...扩展注册的工具, ...customTools]` 再逐个 `definitionRegistry.set(name, …)` —— **后写赢**：创建时把覆盖塞进 `customTools`，等于让 `docs/extensions.md`「扩展可覆盖内置工具」那句承诺失效（第三方扩展的同名工具永远轮不到，且审查/沙盒类扩展被彻底架空，例如 `@buyong/pi-codex-auto-review` 的 bash 审查完全不触发，命令直接裸奔，issue #750）。

现在的做法：这四处核心覆盖在**会话建好后**由 `installToolOverrides(session, specs)` 注入 —— 逐个按名字从 `session.extensionRunner.getAllRegisteredTools()` 取扩展实现当基底（取不到才用 pi-web-ui 自己的完整实现），交给 `composeWith` 装饰后**前置**写回 `session._customTools` 并 `_refreshToolRegistry()`（与插件工具同步 `syncPluginToolsIntoSession` 同一手法）：

- `bash`：有扩展 bash → 保留扩展自身的一切定义与独有参数（如审查参数 `sandbox_permissions`），外层包裹宿主硬安全闸门（目标审查回合只读 / 审查者模式拦截 / 计划模式硬闸门 / 沙箱越界硬围栏 / 会话只读权限 / 审批规则引擎 / 插件守卫），并桥接 `bashKills`（使 UI 中断按钮可中断扩展内部命令）与 `applyHeadTail`；没有 → 原生可中断 bash 与 PTY 终端 bash 自适应分流（`makeAdaptiveBashTool`）。检测到扩展接管时通过 notice 告知用户终端接管已让位。
- `read`：有扩展 read → `withReadDirSupport(扩展定义)` —— 基底的 name/label/描述/参数 schema/`prepareArguments`/render 槽位全部原样保留，只补一句目录说明、一条目录指引与目录分支（目录分支仍复用 SDK `ls` 的排序/`/` 后缀/截断口径）；没有 → `makeReadDirTool()`（内置基底 + 英文描述 + `file_path` 别名）。转发基底时**不改写扩展的参数**（`file_path` 归一只属于内置那份，扩展自带 `prepareArguments`）。
- `write` / `edit`：有扩展同名工具 → 把它的定义当权限沙箱包装的**基底**（执行时先过只读 / 工作区外拦截与审批，再委托扩展实现）；没有 → 包装 SDK 内置实现。

四条不变量：① 扩展那份实现的 schema / 描述 / prompt 指引 / 渲染不被替换（扩展独有参数如 better-edit 的 `windows` 照旧可用）；② 覆盖项前置 ⇒ pi-web-ui **插件**注册的同名工具（也是 customTools、比覆盖层后写）仍是最后赢家，与改动前的相对顺序一致；③ 重复注入幂等（同名先剔除再前置）；④ 会话对象形状不符（SDK 改私有字段名）返回 `null`，按「覆盖没装上」降级（等价改动前行为，不会更差）；`extensionRunner` 缺失时同样退回内置基底。

`extractTargetPath()`（`server/core/runtime/approval-rules.ts`）：权限沙箱与审批规则要按「目标文件」判定，必须认三种写法 —— SDK 内置用 `path`、`read` 有 `file_path` 别名、部分扩展（`pi-better-edit` 的 `edit`）用 `file`；只认 `path` 会在叠上扩展实现后取到空串、被判成工作区内而**静默放行**。规则引擎的 `path` 字段走同一个函数。

开关仍是行为开关（`readDirEnabled`），不进 `tool-manager.ts` 的 `AGENT_TOOL_CATALOG`；DSH 引擎无 customTool 注册面，不接。工具定义提示词遵循纯英文约定（`tests/unit/tool-prompt-hygiene.test.ts`）。回归：`tests/unit/tool-overrides.test.ts`（基底解析 / 前置顺序 / 幂等 / 降级）、`tests/unit/read-dir.test.ts`（`withReadDirSupport` 的 schema、描述、转发与目录分支）、`tests/unit/approval-rules.test.ts`（`extractTargetPath` 与规则字段）。

### 审查者模式：自动委派（`server/core/runtime/delegate-mode.ts`）

「强制 AI 开持久子代理」的服务端实现，形态是**会话级开关 + 全自动路由 + 纯委派闸门**（默认关）：

1. **自动路由**（`ClientSession.dispatchToDelegate`）：`prompt()` 一进来就问它要不要接管 —— 开着就把这条文本转给**一个常驻落盘执行对话**（每会话一个，跨轮复用；与目标模式 2.0 的执行对话同一通道：`spawnSubagentConversation(..., persist=true)`，落盘、进历史、可续聊）。首轮的 prompt 直接交给 spawn 起步，**之后**每轮才 `sendUserMessage` 追加（首轮再发一次会被 SDK 拒：`Agent is already processing a prompt`）。主对话这一轮**不跑模型**，只发一条 notice。执行对话跑完 → 主对话一条 notice（带最后一条回复摘要 + 左栏可打开），**不做自动验收**（v1 口径：验收由人/主对话下一轮做）。
2. **纯委派闸门**（`withDelegationGate`，挂在与计划模式同构的三处：customTools 整列 / `write`·`edit` 覆盖 / 常驻终端 `checkSafety`）：写类工具、非常规 bash（复用 `bashCommandIsReadOnly`）、**派发类工具**（`spawn`/`schedule`/`communicate`/`set_goal`/…）一律拒。派发类也拒的理由与计划模式不同：那边是「别绕开只读约束」，这边是「派活是服务端的活，别自己再开一份上下文」。
3. **软约束**（`DELEGATION_SYSTEM_PROMPT`）：提示模型它是审查者、该干什么（定验收标准 → 看 diff/测试 → 接受或提下一轮要求）。

**与计划模式的优先级**：计划模式开着时**不自动派活**（计划模式已把 spawn/旁路工具全拒，再自动派活就是死锁），提示词段也只注入一条 —— 计划模式那一轮自己在主对话里出计划。DSH 引擎没有 customTools 注册面（闸门无处可挂）→ `setDelegateMode` 明确回 notice 拒绝，不静默失败。

状态：布尔随会话转录落盘（customType `delegate/mode`，回放见 `readDelegateModeFromSession`）；**执行对话 id 不落盘** —— 它是本进程内的活对象，重启后首条请求重建（宁可多一个执行对话，也别指向一个不存在的 id）。判定纯函数（单测 `tests/unit/delegate-mode.test.ts`），端到端回归 `tests/delegate-mode-test.mjs`（零 token，已在 smoke ALL 列表）。

落盘执行对话持有普通对话 runtime，与目标模式的执行对话共用项目计数（默认上限 `12`，`KEEL_MAX_OPEN_CONVERSATIONS` 可调），超限按 LRU 收起空闲对话，仍满员时抛错并提示关掉模式或先释放名额。

### 计划模式：只规划不实施（`server/core/runtime/plan-mode.ts`）

目标条**展开行**里有个 **计划** 按钮（`host:goal-plan` 槽位，DSH 引擎不渲染 —— 它没有 customTools 注册面，闸门无处可挂）。它经历了两次调整：① 从输入框工具条的开关（`host:composer-plan`）搬进目标条 —— 语义是「拿你在这个框里写的输入去做规划」，与目标同属一条线，所以只挂编辑行、**不进折叠药丸**；② 现行为**「下一次设目标时顺带开计划模式」的一次性修饰**：按钮的按下态可见（`aria-pressed` → `.goalbar-btn.action[aria-pressed="true"]`，见 `styles.css`），`set_goal` / `start_goal_wizard` 发出后立刻 `setGoalPlan(false)` 消费掉，避免出现「按钮亮着但闸门没开」的第二个真相源（历史上曾短暂改成「点一下直接发」的一次性动作，但目标撰写态里的草稿是**目标文本**、走 `set_goal`，没有独立的 `prompt` 出口，直接发会把目标当成普通消息，故未采用）。目标模式被关掉（`goalModeEnabled=false`，整条目标区不渲染）时它也跟着一起隐藏。闸门本身仍是会话级、热生效：开启后**本对话只调研 + 出实施计划，不做任何改动**，产物是 `plan_update` 步骤看板（PlanBoard）+ 计划正文。**关闸门的唯一出口是计划看板里的「开始实施」**（PlanBoard.tsx：`set_plan_mode{false}` + 发一条实施请求）—— 删掉开关语义后必须补这个出口，否则进得去出不来。**与目标模式正交**：目标模式是「让执行者把目标做完」，计划模式是「先别动，把方案给我」。

两层防护，缺一不可：

1. **硬闸门（`withPlanModeGate`，唯一的强制点）**：装饰在工具定义外层、`execute` 之前判定一次，比权限沙箱与插件守卫更靠外。命中即返回 `isError` 的工具结果（`details.planModeDenied`），把「写进计划、等确认」的替代路径回给模型。挂载点三处：① 整列 `customTools`（含 bash 覆盖、`patch`、`eval`、子代理派发与排程工具）；② `installToolOverrides` 注入的 `write` / `edit`（`toolOverrideSpecs` 的 `composeWrite`/`composeEdit`，`edit` 自身带 `soft` 参数）；③ 常驻终端工具的 `checkSafety`。关闭时只多一层布尔判断。
2. **软约束（`PLAN_MODE_SYSTEM_PROMPT`）**：`appendSystemPromptOverride` 按当前会话状态追加一段纯英文硬规则，切换开关时 `session.reload()` 重建，下一轮即生效。这段提示词真正的载荷是两条：
   - **禁代码倾倒**（`## Output shape` 段）：`NEVER write the implementation` —— 不贴整文件、不贴完整函数、不给「成品版代码」，只描述改哪些文件、结构、关键决策、风险、验证方式与第一步；代码只允许「棘手处的短片段（~20 行、至多两处）」。**这条是硬闸门的补丁**：闸门让模型写不出文件，模型就会把整份实现当正文吐出来（烧 token 又没落地，实报过一次「让它写单页贪吃蛇，上来就贴几百行源码」）。注意回归：提示词段内禁中文（`tests/unit/plan-mode.test.ts` 有 CJK 断言，写「开始实施」这类 UI 字样要改写英文）。
   - **小需求走短计划**（`## Plan board` 段）：只有「3+ 步或有真未知」才先 `plan_update` 列 pending 步骤；「写个单页贪吃蛇」这类小而明确的需求**跳过看板**，直接给短计划（要动哪些文件 / 结构 / 验收 / 第一步），省一轮工具往返。

   提示词正文可在**设置面板 → 提示词 → 计划模式提示词**改：`planModePromptMode`（append/replace）+ `planModePrompt`（自定义正文），语义同视觉桥 / AI 提交信息（空自定义 = 内置默认，replace 下输入框预填内置默认供直接改），`buildPlanModePrompt` 纯函数拼装（单测覆盖三种组合）。**只改提示词，硬闸门不受影响** —— 服务端只读约束永远生效。该项不进设置预设（同 scmCommitMsgPrompt）。

判定纯函数（单测 `tests/unit/plan-mode.test.ts`）：`planModeDenial(toolName, params)` 分三类 —— **写类工具**（`write`/`edit`/`patch`/`rm`/`git` 等名单）直拒；**bash 只读白名单**（`splitShellSegments` 按 `;`/`&&`/`||`/`|` 切段，每段都要过：禁重定向 / 命令替换 / 后台 / heredoc，命令在白名单内，`git` 只放 `status|diff|log|show|blame|…` 等只读子命令，解释器只放行 `--version`/`--help`）—— 刻意保守，宁可拒一次让模型换命令；**旁路工具**（`spawn` / `communicate` / `set_goal` / 排程等）也拒：闸门是**会话级**的，子代理对话的 `planMode` 是 false，放行等于留后门。

状态随会话转录落盘（`plan/mode` 自定义条目，回放见 `readPlanModeFromSession`，与 `permission/preset` 同口径），切会话/重载恢复；快照字段 `UiState.planMode` 恒给布尔（用 `undefined` 会在 `snapshot_delta` 里丢键，前端 spread 合并会残留上一对话的 `true`）。已知边界：插件 / MCP 自带工具不经这三处挂载点，只受软约束约束。回归：`tests/plan-mode-test.mjs`（零 token：开关快照 / 写类被拒 / bash 读写分流 / 关闭后恢复 / 转录落盘）。

### 模型操作浏览器页面（`browser_page` 工具）

让模型直接读/操作你在浏览器里打开的页面（详见 `plugins/page-picker/README.md` 的「AI 操作页面」）。
**四段链路**，缺一段都不通：

```
模型 ── browser_page 工具（server/agent-service.ts makeBrowserPageTool）
  │   参数：op（pages/read/click/type/scroll/goto/wait/eval）+ target/origin + 各动作参数
  ▼
ClientSession.pageCall()  ── 发 page_request（带 id + timeoutMs，默认 30s/上限 120s，**有空闲超时**）
  │   没有「人类在等」，所以不进看门狗豁免；前端不在线时直接给可执行的错（“打开 pi-web-ui 页面”）
  ▼
浏览器里的 pi-web-ui 页面 ── use-chat.ts 收到 page_request → 宿主桥 `window.__piWebUiHost.pageCall()`
  │   （web/src/plugin-host.ts 的 `pageCall()`，宿主 API 自 v3 引入、当前 v11；桥不在就给一句“装/启用 page-picker 并刷新本页”）
  ▼
page-picker 扩展 ── content script → service worker → chrome.scripting.executeScript(world:MAIN)
  │   准入：sender.tab.url 必须是「已绑服务地址的 pi-web-ui 页面」+ 目标在扩展的授权列表里 + op 过白名单
  ▼
目标页面 ── 内置动作（read/click/type/...）在页面主世界里执行，结果原路回到模型（page_response）
```

**为什么另一端固定是 pi-web-ui 页面**：扩展只能被浏览器里的东西调（模型在服务端进程里），而
`window.__piWebUiHost` 是现成的、已认证的页面内桥（插件系统用了同一套）。代价：那个标签页得开着；
好处：服务端零新增监听、天然复用登录态，而且**人类看得见模型在动哪个浏览器**。

**协议**：`page_request`（server→client，`op` 由扩展解释、服务端只透传）/ `page_response`（client→server）。
不进快照（没有要人回答的东西；刷新即这次调用失败）—— 与 `question_pending` 的区别就在这。

**引用到对话（人在环中的入口）**：`web/src/components/BrowserControl.tsx` 把已授权页面做成
「网页引用」附件（`mode:"page"`，`path` = 页面 origin、`name` = 标题）；**只授权一个页面时顶栏按钮直接
变成该页面标题**（点主体=引用、右侧 ▾ =打开面板），多个页面时面板里每项都有「引用到对话」。
服务端 `attachments.ts` 对 `mode:"page"` **不 stat / 不读文件**，只给模型一句 `<browser-page url title>`：
「这个页面已授权，用 `browser_page`、`target=<origin>`」—— 用户不必在话里手打网址。
**截图**（`op:"shot"`）不走页面执行：`captureVisibleTab` 只能截活动标签页，且只认 `<all_urls>`
或 activeTab（普通 host 授权不够）—— 所以扩展先切页、截、裁（`planCrop`）、**切回**，并且
需要用户在扩展里额外授一次「所有网站」权限。图片回给模型有两条路：主模型能识图就在**工具结果里**
直接带 image block（当轮可见）；纯文本模型走 `ClientSession.transcribeToolImage()` → 视觉桥转写成
文字证据（与用户附件同一套选择逻辑与提示词）。

**闸门全在扩展侧**（授权表 + 白名单 + 总开关 + eval 开关）：服务端不做动作白名单，否则
「扩展能做什么」就散落在两处了。

**入口在网页侧**（顶栏「浏览器」按钮 + `web/src/browser-control.ts` + `BrowserControl.tsx`）：
能力在扩展里，网页只能做三件事 —— 报状态（扩展动作 `status`）、把人送到扩展设置页
（动作 `openOptions`，因为网页不能自己导航到 `chrome-extension://`）、给可照抄的例子。
状态是**按需查询**（不进快照流）：挂载后查一次 + 打开面板时刷新 + 45s 轮询。
模型在目标页面上动手时，页面右下角会闪一条「AI 正在操作本页」的提示（挂 shadow DOM、
pointer-events:none、2.2s 淡出），避免用户以为页面自己在动。回归：`tests/unit/browser-page-tool.test.ts`、
`tests/unit/page-picker-ai-ops.test.ts`、`tests/page-picker-bridge-test.mjs`、`tests/page-picker-edge-ext-test.mjs`。

### 扩展 UI 桥

扩展的 `setWidget/setStatus/notify/select/confirm/input` → `widgets/statuses/notice/dialog` 消息；对话框经 `dialog_response` 回传，Esc 视为取消。`Dialog.tsx`（扩展对话框）与 `QuestionDialog.tsx`（共用模型问卷）的正文/选项/详情/预览都走 `Markdown(rawHtml)` 富渲染（markdown + 原始 HTML 混排，模型自选、信任模型；默认 `rawHtml=false` 的聊天正文渲染不受影响），可选项 `preview` 展示「选项预览」框。

**widget / status 按会话归属 + 寿命归写者（issue #952 / #1130）**：整个进程只有一个 `WebUIContext`，所有会话的扩展都往它上面 `setWidget`。两件事必须分开，混在一起就是两个 bug：

- **投给哪一屏**（`convId`）：早先只按 key 存 → 同名 key last-writer-wins，切会话时 `refresh()` 又是「内容没变就不发」，于是右侧面板一直挂着上一个会话的清单（#952 的「Todo list 不同步」）。现在每个会话的扩展经 `webUi.forConversation(conv.id)` 拿到打了归属的门面（必须是 own 属性覆盖：SDK 拿到 uiContext 会 `{...ui}` 复制一遍，`wrapUIPromptContext` 之后 Proxy 的拦截就没了）；`snapshot()/refresh()` 只渲染「当前会话 + 全局」条目，**切换会话时强制重推一次 widgets + statuses**（切到没有条目的会话也要把面板清空）。根 context 上的 `setWidget` / `setStatus` 是**全局**条目（TUI 语义：状态栏是进程级的）——串台的成因是「扩展拿到根 context」，那条路已在 `uiContextFor(convId)` 收口。
- **活多久**（写者）：SDK 的 `setStatus` / `setWidget` 没有读回、也没有失效通知，宿主这张表就是**唯一副本**，删掉就是永久丢失且扩展毫不知情。所以回收只认一个事件：**会话的扩展绑定结束**（内核 `SessionRegistry.onClosed` → `UiBridgePort.releaseConversation`；过户先 `onTransferred` → `transferConversation` 搬然后来源 `onClosed` 释放）。`refresh()` / `syncCurrent()` 是**纯投影，不删任何条目**。客户端运行时销毁时连整份上下文一起收口（`ClientRuntime.dispose()` → `UiBridgePort.dispose()` → `WebUIContext.dispose()` + 宿主缓存摘除）—— 不收的话，同一个 clientId 再连上来会复用**指向已死运行时**的旧上下文（它的 `activeConversationId` 永远是空，按会话归属的条目全都不可见）。

被换掉的那套（#952 引入、#1130 报的根因）：条目上挂 `isConversationAlive`，在 `refresh()` 里按「会话还在不在注册表里」顺手 prune。两个错：那是个**谓词**而不是事件（列表变化 / 投递一轮 / 过户 / 重连都会采样它，采样为假的时刻不等于写者死亡）；`convId` 一个字段既当可见性又当寿命。代价与契约：面板是**绑定期物化**的 —— 切走再回来靠扩展重放 `session_start` 恢复；不重放（只写变更）的进程级写入者必须走全局语义，否则丢了是写者的错。回归：`tests/unit/webui-context.test.ts`、`tests/unit/ui-release-wiring.test.ts`、`tests/unit/core-app-session-registry.test.ts`（过户先搬后放）。通用引擎（claude / codex / …）走同一套契约的另一份装配：`server/universal/session-ui-bridge.ts`（活动对话驱动投影、对话消失才 `release`，插件命令拿到的是**跑它那条对话**的门面），回归 `tests/unit/universal-ui-scope.test.ts`。已知缺口：**跨客户端的过户**只搬会话与转录所有权，目标那份 `WebUIContext` 拿不到源侧条目（两侧引擎都一样，源侧则按“离开即释放”收掉）。更深一层：过户后会话的 `uiContext` 仍然指着**源客户端**那一份（`bindExtensions` 时定），所以后续写入也不会落到目标页。真正的修法是过户时重绑 UI 上下文 —— SDK 那边 `bindExtensions` 可以再调（`agent-session.js:2795-2819` 只换 `_extensionUIContext` 并重发 `session_start` + 重跑 resources 发现），但那意味着**轮中重发 `session_start`**，副作用要单独回归，故本轮不动。

`snapshot` 里 `streamingMessage` 是进行中的消息（60ms 粒度流式），`messages` 是已落盘的。

### Durable 引擎的数据来源：只认 AgentEvent，不读 `pi.live` 槽位（`server/durable/durable-event-projector.ts`）

Pi Durable（`@earendil-works/pi-durable`）把同一件事分成两份投影，**职责不能混**：

- `pi.live`（`conv.watch()`）是**廉价可剪的运行期进度投影**：工具槽位只有 `running` 期间带 `output`，结算即被剪掉；
  槽位**从不携带 `input`**（模型发起调用的入参在工具任务的 `state.checkpoint` 里）。因此抓槽位拿不到入参、也拿不到回执。
- `watchEvents(harness, conversationId, ctx)` 才是权威事件流：`tool_execution_start.args`（引擎已从 checkpoint 解析好，
  嵌套调用直接给槽位的 `arguments`）、`tool_execution_end.entry`（模型调用，`model[0]` 是 ToolResultMessage）或
  `.result`（嵌套调用）、`message_start/message_update/message_end`（正文与思考）、`tool_execution_update`（进度输出）。

历史坑（#774）：驱动曾对 `pi.live` 做差分，读 `slot.input`（永不存在）与结算后的 `slot.output`（已剪），
导致工具卡命令空、结果空，并同链路污染落盘会话（`argumentsText: "{}"`）。现在全部改由 `DurableEventProjector`
投影事件流：按 `contentIndex` 记账已下发的正文/思考长度（流式增量与最终整段落盘不重复不丢字），
工具回执「成功只带 `output`、失败只带 `error`」向下游对齐；嵌套调用（`parentToolCallId`）不单独出卡片，
保住「一个父调用一张卡」的展示口径。回归：`tests/unit/durable-event-projector.test.ts`（含驱动不得再读 `slot.input/slot.output` 的守卫）。

### Correlated host conversation creation

Host startChat/openSession sends new_chat with an optional requestId and waits for new_chat_result carrying the same requestId and the exact conversationId captured by the engine on creation/reuse. Rejection, missing ACK or timeout cancels prompt delivery; observing an unrelated conversation switch is never sufficient. Older clients may omit requestId. Prompts may include targetConversationId (the UI conversationId, not the SDK sessionId); dispatch rejects a mismatch against activeConversationId before synchronously entering prompt. Engines capture the conversation before awaits and reject stale targets before entering streaming state.

Device center setup keeps remote read-only guidance available when local pairing APIs are forbidden. Setup metadata restores installed URLs; unsuccessful status queries do not imply absence. Installed but unhealthy or unowned centers show CLI diagnostics rather than reinstalling. Installation continues on the server when the page is left; reopening and reloading metadata restores progress and pairing actions.
