# 界面状态与样式

前端的可见契约：本轮计时、完成通知（网页 / 手机 / 桌面定位）、侧栏历史会话加载、项目排序、工作树入口、消息操作、随手问小窗，以及主题、CSS 分层与中央列几何。跨端协议与状态内核见 [`architecture-core.md`](architecture-core.md)，运行态见 [`architecture-runtime.md`](architecture-runtime.md)。

## 目录

- [本轮对话计时](#本轮对话计时)
- [协作完成通知](#协作完成通知)
- [手机系统通知与多设备](#手机系统通知与多设备)
- [桌面通知定位对话](#桌面通知定位对话)
- [侧栏历史会话加载](#侧栏历史会话加载)
- [导航 op 的生命周期（进度条与兜底）](#导航-op-的生命周期进度条与兜底)
- [帧路由（`frames/*`，一个派发点）](#帧路由frames一个派发点)
- [导入其他引擎对话（#1053）](#导入其他引擎对话1053)
- [项目（工作区）排序](#项目工作区排序)
- [工作树入口](#工作树入口)
- [对话协作工具兼容](#对话协作工具兼容)
- [消息操作](#消息操作)
- [插槽条目右键隐藏（`web/src/ui-entry-menu.tsx`）](#插槽条目右键隐藏websrcui-entry-menutsx)
- [底栏用量与上下文曲线](#底栏用量与上下文曲线)
- [安静模式（issue #956）](#安静模式issue-956)
- [后台任务（`pi-background-tasks` 通知与底栏管理）](#后台任务pi-background-tasks-通知与底栏管理issue-1061)
- [HTTP 请求（`web/src/api-client.ts` 单源）](#http-请求websrcapi-clientts-单源)
- [随手问独立小窗](#随手问独立小窗)
- [会话 recap（issue #1066）](#会话-recapissue-1066)
- [全局字号缩放（issue #1100）](#全局字号缩放issue-1100)
- [主题切换](#主题切换)
- [CSS 分层（`@layer guard, base, theme, drawer;`）](#css-分层layer-guard-base-theme-drawer)
- [中央列几何（消息列与输入框永远等宽对齐）](#中央列几何消息列与输入框永远等宽对齐)
- [前端架构分层与功能边界](#前端架构分层与功能边界)

## 本轮对话计时

底部 `host:working` 使用 `UiState.turnTiming` 的服务端时间戳：消息开始投递时启动，工具调用、插队和自动重试沿用同一时钟；本轮结束或停止时记录 `finishedAt`，保留最终用时，下一轮重新开始。快照显式下发 `null` 清空无计时的会话，避免切换对话残留。前端每秒刷新显示，完成后停止定时器；计时文本独立于可隐藏的状态标签，以兼容窄屏布局。

## 协作完成通知

pi 引擎的 `steeringMode` 与 `followUpMode` 默认均为 `all`：在各自交付点将当前队列按入队顺序一次全部送达。设置页分别提供开关，关闭对应项后使用 `one-at-a-time`，适合逐轮处理独立任务。偏好由 Web UI 配置持久化，修改立即更新全部存活 pi 会话；新建、恢复及 SDK reload 后通过统一会话覆盖入口重放，不写入用户的 pi CLI 设置。其他引擎保持各自队列语义。

Claude 引擎（ACP v1）另有真正的轮中注入：`claude-agent-acp` 通过 `initialize._meta.steering.supported` 广告 `_session/steering` 扩展，keel 在 `engineCapabilities.steer` 为真时把流式输入的「插队」直接投进当前回合（`AcpAgentDriver.steer`），不再先 abort。注入成功后把当前 assistant 消息在注入点收口、插入用户消息、再开一条新的流式消息，保证转录顺序；引擎返回 `promptRequired`（回合已结束）或传输失败时按「没有注入通道」的既有判定回落。能力位**只有一个推导**：适配器广告为真才为真（`-32601` 单向降级，不再翻回），驱动不再声明「可能有」——否则「静态猜一次 + 运行期再校正」就是两个真相。**这是投递语义，主线在 [`architecture-runtime.md`](architecture-runtime.md#流式期的轮中注入一种新的投递形态1138)。**

每个运行对话以 Conversation 对象绑定唯一 `exec-UUID` 身份，通信地址复用该身份；父子关系在派发时一次绑定父对象，`cN` 仅作持有方局部显示编号。过户保留对象与身份，只改变持有方及显示编号，禁止维护全局 `cN → cN` 别名。完成通知队列、父子请示、项目祖先解析、任务依赖和等待展开均使用稳定身份；父对话关闭后身份失效，即使编号被复用也不重绑。旧编号只允许本地或全局唯一解析，歧义时返回不可用。完成通知只投递原父对话，关闭后降级为系统 Notice。身份只在进程内运行生命周期有效，不持久恢复旧对象或过期地址。

完成提示音、桌面通知和结束播报使用独立的工作状态边沿：`isStreaming || completionPending`。`completionPending` 在活动快照和运行会话摘要中发布，包含排队 steering/follow-up、提示投递窗口，以及子代理通知的聚合等待和异步投递；不会改变 `isStreaming` 的输出语义。子代理通知在异步结算工作树和投递期间持续占用待办计数，投递完成或失败后通过父对话当前持有方刷新状态。连续续跑直到队列排空才触发一次完成通知，前台、后台均适用。

边沿判定的唯一实现是 `web/src/streaming-cues.ts` 的 `diffStreamingCues`：只有「这一拍真实看到运行态翻转」才出 cue。切回历史对话那一拍 `chat.state` 可能是 `switch_cached_state` 从缓存恢复的旧快照（`ChatState.stateFromCache`），它的 `isStreaming`/`completionPending` 可能还停在离开时的 `true`；因此这一拍活动对话的运行态按 `null`（未知）交给会话摘要代言，等服务端快照/增量到位（`stateFromCache` 清零）后才恢复快照优先。否则「离开时还在跑、回来时早已结束」的对话会在切回时把完成音再放一次、并误打未读。

## 手机系统通知与多设备

React + Capacitor 手机客户端、Hub 账号隔离推送与设备切换见 [`mobile.md`](mobile.md)。手机通知由服务端 `onNotificationEvent` 权威事件触发，不依赖 WebSocket sinks；重试、压缩、人工等待与子任务依赖未收口时不得提前报告完成。

通知点击携带实例、设备、session 与 owner / conversation 标识。**只读共享视图（`open_shared_conversation` + `sharedConversation.readOnly`）目前没有任何引擎实现**（随老 `agent-service` 下线后未再落地）：跨客户端的入口一律走 `take_over_conversation`（接手打开，本页成为该对话的发送方），子代理行发父对话（随父一起搬），定时任务行走 `open_scheduled_conversation`；服务端对残余的 `open_shared_conversation` 同样降级为接手打开，`readOnly` 请求先回一条如实提示。详见 [`architecture-core.md`](architecture-core.md) 的「只读共享视图没有实现」一条。

共享视图不抢左栏行操作：`dismiss / rename / pin / persist_conversation` 指向的不是当前共享会话时不算共享操作——本端会话交回本端分发，跨端 elsewhere 行由 `daemon.dismissConversation` 路由（`server/index.ts` 门面必须接线，否则 ✕ 静默无效）；只读共享仍只放行 viewer 自己持有的会话。行角标的分叉身份同理要跨重启：`forkFrom` 只在内存，客户端判角标必须同时看 `forked`（引擎从会话文件头 `parentSession` 推出）与历史行的 `parentSessionPath`，否则重开/别处运行的分叉会话会掉成普通行。

## 桌面通知定位对话

`web/src/notify.ts` 在创建通知时固化目标会话的 `#s=<sessionId>` 深链；后台完成和后台问卷显式传入各自的稳定 `sessionId`，避免用户切换对话或等待 Service Worker 注册期间通知目标漂移。链接沿用部署子路径，移除 `token` 和 `view` 查询参数，鉴权沿用 Cookie。通知继续不设置 `tag`，避免 Windows 静默替换旧提醒。

`web/public/sw.js` 的 `notificationclick` 优先唤起已显示目标会话的同源应用窗口，再通过 `pi-web-ui:notification-click` 消息让页面复用现有深链路由切换会话；没有应用窗口时直接打开目标深链。已有页面无需重载，接收点击时退出群组或其他页面并显示聊天；连接尚未就绪时由现有待处理深链机制延后切换。普通 `new Notification()` 回退也通过同一订阅入口处理点击。目标 URL 与窗口必须位于应用同源和部署作用域内，旧通知缺少目标时回到应用入口。

验证：`tests/unit/notification-click.test.ts` 覆盖前后台目标固化、Worker 缺失或失败后的页面通知、消息订阅与清理、已有窗口转发、新窗口深链、子路径及同源边界；`tests/unit/session-url.test.ts` 维护深链格式和稳定会话标识契约。

## 侧栏历史会话加载

项目内会话顺序由 `web/src/conversation-order.ts` 维护页面生命周期内的统一记录，历史行与活动行共用排序。排序键是**用户创作时间**（`editedAt`）加用户发送时的提升位（`promote`）：首次加载以服务端最新历史摘要完成初始化，允许它替换预热缓存中的旧时间；初始化完成后仍接受**更新的**用户创作时间（后导入 / 多引擎补推的历史会话按真实时间插进去，而不是一律追加到末尾），更旧的时间不会把行往下拽。

**排序键与「最近活动」是两个字段，别混用**：`SessionSummary.modified` / `ConversationSummary.modified` 是最近活动时间（引擎每吐一段、每个工具结果都会推高它，行上显示「多久前」用它）；排序只认 `editedAt`（缺省回落 `modified`，照顾还没发这个字段的旧引擎）。拿活动时间排序，后果就是「多个对话同时在跑时，谁刚出了一段就跳到最上面，用户来回切换时左栏自己重排」。`editedAt` 的推导单源是 `server/core/runtime/domains/history/edited-at.ts`（universal 侧）/ `session-list-scan.ts` 的 `lastUserMessageTime`（pi 转录扫描）：**只认用户消息的时刻**，`assistant` / `toolResult` / 系统提示都不算。

**「打开」不是「编辑」，回合收尾也不是**：`ConversationSummary.modified` / `editedAt` 只由 `ConversationMeta.lastEditedAt` 出（`beginTurn` / 带时间的改名），物化时刻与 `endTurn` 都不写 —— 点开一条已关闭的会话、或引擎把这一回合说完，都不能把行顶到最上面（`Conversation.endTurn` 只推进 `lastActiveAt`）。`ConversationMeta.lastActiveAt` 是另一回事（驻留位 / 腾位 / 别处排序的判据），它由 `createdAt` 播种、物化即算活跃，**不能**拿来当修改时间（拿它当就是「打开历史会话 = 刚编辑过」，一打开就置顶）。流式输出、工具调用、子代理创建/结束、后台通知、问卷、错误、常驻标记、打开/切换会话都不带编辑时间。只有用户成功发送消息（含插队、排队与附件消息）才额外把对应会话提升到顶部。

**排序身份也只走 `session-identity.ts`**：`conversation-order` 的别名表由 `sessionIdentityKeys` 映射到历史命名空间（`conv:`→`conversation:`、`sid:`→`session:`、`file:` 不变），不再自己写一份键规则——私有键表在「裸 token 当 path」（universal）与「从规范文件名推导 uuid」上与单源分叉，表现就是同一条会话在运行/历史两种表示下各排一个位置。占位 `sessionId`（引擎先拿对话 id 当 sessionId）不当身份，不落盘。跨端行去重同理只认 `file:`/`sid:`（`conv:` 是持有方内部编号，不同客户端会撞号），路径先归一化再比。

**排序作用域只有一个**：`("all", 项目 cwd)`。左栏按项目混排所有引擎，读的就是这一个；同一个发送再往 `(engine, cwd)` 写一份没有任何渲染方读，只会把持久化表的 512 名额翻倍。断言也走同一条口径（`use-chat-conversation-order` 用 `all` 读）。

界面 `appSend` 为 prompt 附带只在前端传递的 `userInitiated` 上下文；`useChat.send` 在 WebSocket 发送成功后更新顺序，插件直接调用发送器或显式关闭该上下文时不置顶，空白或未连接发送也不置顶。原生 CLI 只消费 `native_cli_prompt_submitted` 窄事件（Claude/Codex `UserPromptSubmit`、Pi `input(source=interactive)`），按 session 与 eventId 去重；终端输出、普通按键、粘贴和 working 状态都不能替代用户提交信号。

会话 ID、sessionId 与文件路径关联到同一位置，保证活动/历史表示切换、重新打开或过户后保留顺序。子代理保持父子树（含工作树子代理），向子代理直接发送消息时整体提升所属父树。置顶顺序通过 `/api/conversation-order` 持久化到本地 `client-state.json`（`ClientStateStore.getConversationOrder` / `mergeConversationOrder`），页面内存与 `sessionStorage` 仅作辅助缓存；项目排位见「项目（工作区）排序」。排序的写入**只发生在事件里**：`promote` 立刻落盘，渲染期 `remember()` 学到的别名只打脏标记，由 debounce 出口 `persistSessionCacheIfDirty()` 一次性写回（`buildProjectTreeModel` 在 `useMemo` 里跑，读路径带同步 IO 就是「渲染被丢弃也会改状态」）。

**历史列表出口的唯一语义：空帧是权威答案，读不到 ≠ 没有**（`server/core/runtime/domains/history/list.ts`★ · `frame.ts`★ · `app/host-frames.ts`）。`scanHistory` 用 `skipped` 区分「目录没读到」（权限 / 挂载抖动 / 目录被删 / 根解析错）与「真没有历史」：`refreshSessions` 遇到 `skipped` **一个字都不发**（客户端按超时/重试处理），并且调用方不得 `noteSentHistoryFiles([])` —— 那会把已落盘的对话判回 `open`，与历史行同时出现。`skipped` 的消费者只有这两个出口，别在别处再判一次。

**行归属的输入事实也必须单源**：`conversationRowKind` 的 `hasHistoryRow` 是**「这一帧真发过历史行」**，不是「该有历史行」。pi 侧是 `hasSentHistoryRow`（`session-surface.ts`），universal 侧是 `SentHistoryRows`（`server/universal/history-rows.ts`★，与 `limit` 截断在同一个函数里产出）。拿「该发」当判据就会在分页边界上出现「裁决为 history、历史行却没发」→ 对话在左栏整行消失（回归：`tests/unit/universal-session-list.test.ts`）。

**历史行的标题从转录投影里出，注入内容不是标题**（`server/core/runtime/injected-prompt.ts`★）：`session-list-scan` / `session-parser` 把 `name` 与 `firstMessage` 交给 `cleanTranscriptSessionName` / `cleanTranscriptUserText`。理由是引擎自己会拿「首条用户消息的头部」当会话名（pi-acp 就取前 80 字符），而 turn-prefix 引擎的用户消息被宿主挂了横幅、skill 块与每轮简报 —— 那种名字救不回来（真标题在截断点之后），只能丢掉换成首条人话。识别口径与 `server/core/conversation/text.ts`、`server/conversation-import/messages.ts` 的横幅清洗是同一条，`tests/unit/injected-prompt.test.ts` 钉着三者不许分叉。

**客户端只决定 `hasHistoryRow` 这一个输入，归属仍只由 `conversationRowKind` 裁定**（`web/src/features/sidebar/project-tree.ts` 的 `ownsOpenRow`）：有 `rowKind` 就听引擎的；旧服务端没有它时，客户端补的事实是「手上到底有没有这条历史行」（`getDiskIndex().has(c)`），**不是**「有没有 `sessionFile`」。两支都必须 fail-open——「宁可多一行，也不让对话凭空消失」；判据也**不许按项目里别的行是否存在 `rowKind` 切换**（那样同一份对话在一个项目里出运行行、在另一个项目里整行消失）。历史帧没到 / 失败 / `skipped` 时仍然要出行（回归：`tests/unit/left-panel-row-kind.test.ts`）。

**左栏行状态（角标 / 高亮 / 未读抑制）只有一个判定**：`web/src/features/sidebar/row-status.ts`★ 的 `rowStatusOf` / `rowIsActive`。三种行族（运行中对话 / 历史会话 / 跨端 elsewhere）只负责**采集事实**（`streaming` / `completionPending` / `question` / `error` / `cliRunning` / `unread`），优先级只排一次：切换 → 问卷 → 输出（含 CLI 在跑）→ 错误 → 运行（排队/收尾）→ 未读。别在行组件里另写 `? :` 链：以前三份优先级表让同一份会话在运行/历史两种表示下拿到不同图标（`completionPending` 一族转圈、另一族脉冲），切一次表示就跳一下。因此 `HistoryRunningInfo` 也不再把它折进 `isStreaming`——那是两种事实，折起来两族行就必然分叉（回归：`tests/unit/sidebar-row-status.test.ts`、`tests/unit/left-panel-history-running.test.ts`，后者直接 import 真实构建器，别再抄一份索引逻辑）。

**历史根按转录自己归属的 cwd 记**（`app/history-roots.ts`★）：`rootFor()` 里 learned 优先且一次写入永久生效，所以 `noteSessionFile` 的第二个参数必须是转录头 / CLI 进程的 cwd（`ownerCwdOf` 解析出来的那个），不是「当前打开的项目」—— 记错项目等于把那个项目的历史列表永久改成刷别人的目录。

**扁平会话根（`PI_CODING_AGENT_SESSION_DIR`）= 所有项目共用一个目录**：`HistoryRoots.resolveFor(targetCwd)` 一次给出 `{ root, matchCwd }`（learned → 扁平根下的分项目子目录 → 扁平根本体 → SDK 推导目录），帧出口 / 搜索 / **按项目删除**全部只走这一个出口。选了共用目录就必须带 `matchCwd`（`scanHistory` 按转录头的 `cwd` 过滤，头里没写 cwd 的条目丢弃）：不带的后果不是少一行，而是「删整个项目」把别人的转录删了。`limit` 与 `hasMore` 都算在过滤之后（`ScanHistoryResult.total`）。

**同一项目的扫盘有代次**（`ClientRuntime.beginSessionScan` / `shouldDeliverSessionFrame` / `noteSessionFrameDelivered`）：回合收尾的补推与用户展开触发的 `list_sessions` 可能并发，旧扫描后到的帧不能覆盖新帧（行集合 / 标题 / 条数会跟着早晚抖）。规则是「已有更新的代次发过帧，旧代次就丢」；被丢的轮次不得清「已下发」记忆（否则已落盘对话被判回 `open`）。

**持久化索引只接受「全集合」帧**：`syncEngineSessions(engine, cwd, rows, { complete })`，`complete` 缺省 true；带 `hasMore` 的一页只能 upsert，不能删——分页的帧无法证明「其余不存在」，拿它当全集会把预热缓存永久削到一页。

**在飞请求记账**（`web/src/use-session-list-requests.ts`★）：主键是**项目**（`sessions` 帧不带请求号，一条响应只能按「这个项目有了新答案」结账），不变量只有两条：表里有条目 ⇒ 一定有一颗定时器在走（`send` 失败时不动上一轮的账，否则 `pending` 永久卡住、`显示更多` 永久 disabled）；迟到的答案同样清失败标记。预热帧（`partial`）不是回执，但允许把 20 秒窗口顺延一次（整份扫描在它之后才开始）。断线复位会清掉「已请求」记忆，**请求 effect 必须把 `connectionEpoch` 写进依赖**，否则「清掉记忆」换不来「重新请求」，左栏会停在残缺列表上直到某个 dep 偶然变化（回归：`tests/unit/left-panel-session-loading.test.ts` 的重连用例）。

**一份转录只允许一个持有者（issue #1040）**：`ConversationRegistry`（`server/core/runtime/kernel/conversation/registry.ts`★）的 `sessionFile → 对话 id` 索引是单槽映射，`add()` 遇到「同一份转录已由一条**活着**的对话（`acceptsTurns`）持有」时 fail-closed 抛错，不再静默摘掉旧对话的 `sessionFile` —— 那会留下「一行空壳 + 一行顶着默认标题的副本」，用户看到的就是一条对话裂成几条。要重开的路径先 `bySessionFile()` 复用：`switchSession` 的 `openTarget` 既查复用，又按转录路径记一份**在飞表**（查空 → 读 header 的 await 窗口里，第二个请求等第一个落定再复用）；连接期恢复最近会话同样先查。`bindSessionFile` 仍返回被顶掉的对话 id，`onSessionFile`（会话实体报回转录路径）据此发 warning，而不是无声无息。回归：`tests/unit/core-domain-sessions-open-inflight.test.ts`、`tests/unit/core-kernel-conversation.test.ts`。

## 导航 op 的生命周期（进度条与兜底）

**「新建对话 / 切工作区 / 切会话」是同一个东西：一个导航 op**，它的生命周期只有一个所有者：`web/src/state/chat/navigation-ops/`（`catalog.ts` 声明判据，`ops.ts` 跑状态机）。`web/src/state/chat/actions/send.ts` 只负责 `ops.start()`，`web/src/state/chat/connection.ts` 只在帧入口调 `ops.noteFrame()`——组件与 hook 都不再决定「算不算完成」。

四条不变量由结构保证，不靠调用方记得写（原语见 `server/core/runtime/scope.ts`，语义借 cordis 的「注册即 effect，卸载自动回滚」）：

1. **唯一终态**：落地 / 服务端 `done`·`error` / 失败 notice / 断连 / 超时 / 被新 op 顶掉，六条路都只走同一个 `settle()`；它幂等，清理动作（定时器、帧监听、动画 interval）只有一份实现（dispose op 的子 scope）。
2. **必然终态**：deadline 是 scope 里的定时器（effect），到点一定收尾成 `timeout`。以前这是「20 秒静默清除」——同一个出口，只是 reason 不同；把 timeout 做成可重试的可见终态是下一步（UI）的事。
3. **只认帧不认状态**：判据输入是服务端帧（`snapshot` / `conversations` / `new_chat_result` / `transition_progress`），不读 React 状态——不受渲染时序影响。`new_chat` 的确认信号是**活动对话换了身份**（发出前那条的 id 记在 baseline），不是 cwd：在自己项目里点「+」不换工作区，拿 cwd 去比 `sessionId`/`sessionFile`/`conversationId` 永远不成立，进度条就会停在 `transition_tick` 的 start 档上限 26% 等 20 秒（#1153）。
4. **父死子亡**：op 挂在服务的 scope 上，连接关闭 → `noteConnection(false)` → 在飞 op 一律 `aborted`（以前会留僵尸进度条到超时）。

表现层仍是 `ChatState.transition`（reducer 只收不判），所以组件与样式一行未改；这次收的是**决策权**。回归：`tests/unit/navigation-ops.test.ts`（16 条：scope 原语、六条收尾路径、必然终态、`transition_*` 只允许在 `navigation-ops/` 里 dispatch 的单源守卫）、`tests/unit/conversation-navigation.test.ts`、`tests/unit/use-chat-socket-close.test.ts`。

## 帧路由（`frames/*`，一个派发点）

服务端帧 → 前端域的对照表以前是 `web/src/state/chat/connection.ts` 里一个 **900 行、119 个 case 的 `switch`**：每种新帧都要改这个文件，冲突与体积都贴在同一处（`connection.ts` 一度 1066 行）。现在拆成两层：

- **连接层**（`connection.ts`）只管连接本身：socket 生命周期、心跳看门狗、重连退避、`hello`、以及「这一帧是不是当前对话的流」的过滤；帧处理**只剩一个入口** `dispatchFrame(frameCtx, msg)`。
- **帧路由**（`web/src/state/chat/frames/`）：`index.ts` 把 6 张域表合成一张（会话 / 列表与文件 / 模型与供应商 / 交互 / 插件与集成 / 终端与外壳），`types.ts` 定义 `FrameContext`（连接层持有的全部可变状态与发送面）与 `FrameHandlerMap`（`ServerMessage["type"]` 的映射类型，键拼错或漏类型过不了 `npm run typecheck`）。

**新增一种服务端帧 = 在对应域文件里加一个键**，不再动连接层。域文件只做翻译（帧 → `dispatch` / 服务回调），不长业务判断；需要仲裁的地方走 `server/core/runtime/scope.ts` 的 `bail` 有序链（导航 op 就是这么做的）。连接期的闭包状态（`syncActiveId` / `lastReactActiveId` / 握手延迟）通过 `FrameContext` 的读写方法暴露，域文件拿到的永远是「这一条连接」的事实。

搬迁是**逐行等价**的：case body 原样搬入，`break`（包括守卫里的 `case` 内 break）改为 `return`——一帧的处理函数本身就是边界。回归：`tests/unit/frame-router.test.ts`（每域代表帧都能被认领、`notice` 仍落到通知栈、未登记帧返回 `false`、接管数 119 的棘轮、`connection.ts` 里不许再出现 `switch (msg.type)` 且行数 < 320）。

## 导入其他引擎对话（#1053）

**事实源**：扫描/解析/落盘单源 `server/conversation-import/index.ts`★（`scanImportCandidates` / `applyConversationImport`）、引擎适配器 `server/conversation-import/engines/{claude,codex,agy,opencode,dsh}.ts`★、正文清洗与消息收集 `server/conversation-import/messages.ts`★、HTTP 端点 `server/conversation-import-routes.ts`、入口与面板 `web/src/components/ImportConversationsModal.tsx`（入口在左栏「新建对话」右侧引擎下拉的底部，「新建自定义 CLI」下面，`web/src/features/sidebar/components/ProjectsSection.tsx`；不再占顶栏图标位）。

- **只导入「本机另有一份转录」的引擎**：claude / codex / agy / opencode / dsh 各有一个适配器（`ImportSource`：`available` / `list` / `read`）。`pi` 与 `durable` 不在其中——它们的会话本来就落在 keel 自己的目录，导入等于复制自己。新增引擎只加一个适配器 + 在 `SOURCES` 注册一行，路由与面板自动跟上。
- **落点由引擎自己决定**：导入写进 `dataDir/universal-sessions/<engine>/<cwd-hash>/<id>.json`，`cwd` 取自转录本身（agy 的 `workspace_uris`、claude 每条记录的 `cwd`、codex 的 `session_meta.cwd`、opencode 的 `session.directory`、dsh 的首行 `session.cwd`）。**不许**写到「当前打开的项目」：引擎原生 resume 靠「同目录 + 原生会话 ID」定位转录，写错目录等于断链。
- **保留 `driverSessionId`**：导入后沿用引擎原生会话 ID，在 keel 里接着聊仍走该引擎自己的续接（issue #1053 的做法）。
- **去重只认原生 ID**：同一引擎同目录下已有 `driverSessionId` 相同的对话 → `status: "same"`（不动）/ `"behind"`（引擎侧更晚，覆盖正文但沿用 id、标题、置顶）/ 无 → `"new"`（新建）。
- **扫描要便宜**：`list` 只 peek（claude/codex/agy/dsh 读到首条用户文本就停；opencode/agy 直接查 SQLite 索引），整份解析只发生在 `read()`。`node:sqlite` 不可用或引擎正持写锁时该引擎显示「没有本地记录」，绝不写对方的库。
- **只导人话**：`messages.ts` 统一筛掉 Codex 的 AGENTS.md/环境注入、DSH 的 `system-reminder`、agy 的 `<USER_REQUEST>` 信封外的元数据，以及 keel 自己的 Inline Markers 前导横幅；工具结果按 `role: "toolResult"` + `toolCallId` 落，单条输出截断到 4k 字。
- **agy 有两条数据根，两根都扫**：桌面 App `~/.gemini/antigravity` 与 CLI `~/.gemini/antigravity-cli` 的 `conversation_summaries.db` / `brain/<id>/…/transcript_full.jsonl` 同名同构但内容不同——App 库是 CLI 库的超集，CLI 库里上百行只是 `app_data_dir = antigravity` 的索引缓存（正文在 App 根下）。只读 CLI 根会把 177 条候选压成 23 条。顺序即优先级（App 在前，同 `conversation_id` 先命中者胜）；`ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` 任一显式指定时只认显式的那几个（测试与被收窄的部署不会顺手读到真实 HOME）。
- **agy 的六种记录只导三种**：`USER_INPUT`（剥信封）、`PLANNER_RESPONSE`（thinking + text + `tool_calls` → `toolCall`，agy 不给调用 id，按「会话 id + 步序 + 序号」造稳定 id）、`GENERIC`（工具结果 → `toolResult`，按步序与上面的调用 FIFO 配对，先去 `Created At:/Completed At:` 记账行）。`SYSTEM_MESSAGE` / `CHECKPOINT` / `ERROR_MESSAGE` 跳过——不跳的话一次 API 失败能连出 8 条重试噪声。丢掉工具调用/结果就等于只导了用户说话 + 思考（252 步只落 46 条），这正是 issue 「导入的对话和反重力 App 完全不一样」的根因。
- **刷新仍走既有路径**：导入是「服务端写盘」，面板完成后发一条普通 `list_sessions`（带 `path`）让各引擎按自己口径重读历史，左栏顺序/归属/身份判定不变。

验证：`tests/unit/conversation-import.test.ts`（claude/codex/dsh 映射、正文清洗、`new → same → behind` 与原地刷新）、`tests/unit/conversation-import-sqlite.test.ts`（agy/opencode 的 SQLite 索引；无 `node:sqlite` 时整组跳过）。

## 项目（工作区）排序

项目顺序与「最近对话」时间解耦，事实源：`server/client-state.ts` 的 `remember(clientId, cwd, { promote })` 与 `web/src/project-order-settings.ts`。

- **时间只认真实对话**：`promote`（默认）只在真的发消息时调用（pi `ClientSession.prompt`、`dsh` 与 `universal` 的 `prompt`），刷新该项目 `lastUsed` 并推 `projects`。浏览/切换/恢复（`set_cwd`、`switchConversation`、打开历史对话、连接时恢复 `lastCwd`）一律 `{ promote: false }`：只写 `lastCwd`、清 tombstone，未登记的补一条 `lastUsed: 0`，不动时间；`withCurrentCwd()` 也不再给当前项目打时间戳。否则「只是点开看看」会把项目顶到最新，下次加载顺序就变了。
- **磁盘 mtime 不参与排序**：`mergeDiscoveredProjects()`（扫盘发现历史里才有的项目）只登记**没登记过**的项目，用其磁盘 mtime 当初始排序值；已登记项目的 `lastUsed` 一概不改写。会话文件的 mtime 会被流式输出、持久化、压缩、打开重写刷新，拿它顶 `lastUsed` 就等于「切到别的项目的对话」会把那个项目顶到最上面（跨项目切换对话会 `invalidateProjectsCache()` 触发一次扫盘，症状因此表现为「有时切对话项目顺序就变了」）。回归：`tests/unit/client-state-recent-projects.test.ts`。
- **客户端两种模式**（localStorage）：自动模式（默认）按 `lastUsed` 降序，`lastUsed === 0`（从没对话过）回退到「本浏览器首次出现时间」，所以新添加的项目天然在最上方；手动模式（设置「项目顺序全靠手动」）只认持久化的拖拽/添加顺序，新出现的项目置顶，聊天不再重排。拖拽或 Alt+↑/↓ 会自动切到手动模式。切模式不跳变：自动模式持续把当前顺序镜像进存储，手动模式直接接手眼前排列。**写盘时机**：自动模式的镜像只在项目列表非空时写；手动模式的派生顺序一律不写盘，只认用户动作（拖拽 / Alt+↑↓）。渲染派生顺序的输入在刷新瞬间是残缺视图（`projects` 还没推过来，只剩 `currentCwd` 与会话快照里的项目），把派生值写回去就等于把拖好的顺序改写成残缺集合（症状：刷新后手动排序没了）。回归：`tests/unit/left-panel-stage-d.test.ts` 的「刷新后手动顺序不被过渡视图覆盖」。
- 项目行右侧时间只在 `lastUsed > 0` 时显示；验证：`tests/unit/left-panel-stage-d.test.ts`、`tests/unit/left-panel-actions.test.ts`、`tests/unit/left-panel-open-conv-order.test.ts`、`tests/unit/client-state-recent-projects.test.ts`。相邻项目节点之间使用主题边框色分隔线与间距，分隔范围覆盖整个会话子树。

「运行中对话」（`conversations`）和「历史会话」（`sessions`）是两个通道，但常常指向同一批会话，左栏必须把它们认成同一条，否则同一条会话会渲染成两行。分工：**行归属由引擎裁定、身份由客户端归一**。

- 行归属：`ConversationSummary.rowKind`（`server/core/runtime/conversation-rows.ts`★ 单源）—— `open` = 对话自占一行（运行中 / 等回答 / 一次性子代理 / 固定 / 临时草稿 / 原生 CLI / 未落盘），`history` = 已由历史行代表。**`parentId` 不参与判定**：它是树边（缩进 / 家谱），不是身份；`persist: true` 派发出来的派生对话也是“有父对话”的，但它有转录、要回历史（#1135）。三个引擎（pi `agent-service`、claude/codex `universal`、`dsh`）都在推送前算好；客户端只读 `rowKind !== "history"`，**不再自己按 `sessionFile` / `pinned` / 磁盘索引猜**。`hasHistoryRow` 未声明时默认 `open`（宁可多一行也不让对话凭空消失）。
- 身份：`web/src/session-identity.ts` 的强键（对话 id / sessionId 或规范文件名推导的 uuid / 会话文件路径）；裸 token 的 path 视为会话 id（universal 底座就是这种形态），所以引擎即使漏发 `sessionId` 也不会重复。弱键 `fn:`（裸文件名）只用于关联状态点、未读与停止按钮，不能参与去重（不同目录可能同名）。
- 引擎侧的 `conversations` 摘要必须带 `sessionId`（= 会话 id）与 `modified`，否则客户端既认不出身份、也显示不出时间、排序也不对。

兼容分支：客户端只在**整个 payload 都没带 `rowKind`**（旧服务端 / 移动端与服务器版本错位）时走 `legacyOwnsRow()` 启发式；新版本发过后可整块删除（删除条件写在函数注释里）。协议改动同步 bump `PROTOCOL_VERSION`（单源 `server/protocol-version.ts`）。验证：`tests/unit/conversation-rows.test.ts`、`tests/unit/conversation-rows-engine.test.ts`、`tests/unit/conversation-row-declared.test.ts`（引擎漏声明即红）、`tests/unit/session-identity.test.ts`、`tests/unit/left-panel-row-kind.test.ts`、`tests/unit/left-panel-universal-dedupe.test.ts`。

验证：`tests/unit/conversation-order.test.ts`、`tests/unit/use-chat-conversation-order.test.ts`、`tests/unit/left-panel-open-conv-order.test.ts` 与侧栏搜索、折叠、操作回归。

本地对话、历史会话与“另一处”对话运行完成后，尚未查看时统一在行尾显示蓝色对勾；查看后清除该标记。所有会话状态图标（加载/运行转圈、等待问题、错误、未查看对勾）通过 `ConversationRowIndicator` 共用最右侧 14px 槽位，位于类别/预设徽标之后；显示状态图标时隐藏时间，没有状态图标时才显示时间。

**未读只有一个判据、一个来源**：`unread-conversations.ts` 的 `matchesUnreadKeys`（store 内部与侧栏 `isRowUnread` 都调它，别在组件里另写 trim/lower 规则）；`LeftPanel` 直接订阅 store（`useUnreadConversationKeys`），不再接受「外部传一整份键集」的覆盖入口（App 曾把同一份 store 转发一次，等于两个答案）。清除按**任意一个键**生效，并顺着共享键扩散到同一条会话的所有记录（运行态 id 与历史 path 会各建一条）：只清「后写入的那条」会让另一条从此没有清除入口，蓝点卡到 7 天过期。7 天淘汰在每次变更时也跑一遍（不只模块加载时）。删除会话 / 删除项目时在动作层（`actions/send.ts`）同步清掉对应条目——删掉的行不会再出现，留着就是永久残留。

**左右两族行必须同口径**：`ConversationRow`（对话/运行）与 `HistorySessionRow`（历史）共用 `data-session-key` 与 `data-row-kind`，FLIP（`use-scroll-flip.ts`）只读这两个属性 —— 不用 DOM 祖先反推行类型；量位置用**容器内容坐标**（`rect.top - 容器 top + scrollTop`），否则侧栏一滚动就把滚动量混进位移。运行行要取历史行那份 `modified` 时查 `buildProjectTreeModel` 一次建好的 `SessionIdentityIndex`（不在行里对 `sessions` 做 `find()`：那是 O(n·m) 且另写一套身份比较）。改名态只挡**正在改名的那一行**（全局单值当模式位会让所有历史行点不动）；`commitRename` 发不出去就不做乐观覆盖。行尾状态角标的**渲染**只有一处（`RowStatusIndicator`：切换中 / 等回答 / 流式 / 错误 / 完成待看 / 未读），各行只声明「按自己的事实该显示哪一种」——以前两族行各写一份 `<span className="status-*">`，类名、标题与顺序必然漂移（历史行曾少一个完成待看的脉冲态）。

项目/会话的持久 UI 状态都有上界：`lp-expanded-projects`、`lp-visible-counts`、`lp-collapse-subagents` 只增不删（项目删除后 key 残留），「曾经展开过」的挂载记忆只保留最近 `LP_KEEP_MOUNTED_PROJECTS` 个（收起动画要子行还挂着，但不能永久挂着）。

刷新时会先恢复项目及展开状态，再建立连接。`LeftPanel` 只在 `ready` 且 `status === "open"` 后请求已展开项目的历史会话，且只有 `panelSend` 成功才登记已请求与加载状态；断线时清除请求记录，重连后自动补发。手动展开与自动恢复共用请求记录，避免重复请求。服务端返回空数组 `[]` 同样表示加载完成，应自动显示“暂无历史会话”，无需点击项目。

**历史列表只有一个来源：前端按项目 `list_sessions`（issue #1132）**。活动项目也在这条路径上——它和别的项目一样带 `path`、带条数、有在飞 / 20 秒超时 / 重试芯片；`LeftPanel` 只负责 `list_projects`，历史请求一律走 `useProjectTree` 的 `requestSessions`（`web/src/use-session-list-requests.ts`）。连接期服务端那一次 `refreshSessions()` 推送只是**首屏优化**，不是答案的必达通道：以前活动项目被排除在补发之外，那一帧少一条 / 空一条 / 归属到别的 cwd，左栏就永久停在「只剩当前开着的那一条」，只能靠点「新建对话」触发重扫才恢复。同理，一帧 `sessions` 必须是**真扫描过该项目会话目录**的结果：`HistoryRoots.rootFor()` 解析不出目录时 `pushSessionsFor` 干脆不发帧（未知 ≠ 空；空帧是权威答案，会清掉已渲染的行）；持久化索引那一帧降级为**预热缓存**（`sessions.partial: true`）：它只覆盖「跑过的引擎」，客户端拿它只填空、不缩小已渲染的行、也不当作「已答复」（`projectSessionsPartial`），所以等待与重试不会被一份不全的答案终止。同一项目的重复请求按「条数相同」判重，翻页（要得更多）必须放行。验证：`tests/unit/session-list-refresh.test.ts`、`tests/unit/session-list-skipped.test.ts`（读不到目录不发空帧）、`tests/unit/session-list-requests.test.ts`（fake timers：`send` 失败不动上一轮的账）、`tests/unit/left-panel-session-loading.test.ts`、`tests/unit/left-panel-session-refresh.test.ts`、`tests/unit/left-panel-stage-d.test.ts`、`tests/unit/unified-sessions.test.ts`、`tests/unit/universal-session-list.test.ts`（rowKind 只认已发出的历史行）、`tests/unit/unread-store-clear.test.ts`（按任意键清未读）。

删除历史会话后同时刷新当前项目与记录所属项目的列表；所属项目从删除前捕获的运行对话或转录头确定，SSH 本机缓存路径还原为逻辑工作区 URI。列表失效会递增扫描代次并解除旧扫描的复用；失效前启动的扫描不能回写文件或列表缓存，其调用方沿用原项目与分页参数重读，避免旧 `sessions` 消息重新显示已删条目。扫描结束只清理自身仍持有的在途记录。验证：`tests/unit/native-cli-conversation.test.ts` 与 `tests/unit/session-cache-bounds.test.ts`。

会话跑完一轮后按**该会话自己的 cwd** 补推一次会话列表（`ClientTurnLifecycle.scheduleSessionsPush`：首轮立刻推，600ms 内的后续轮次合并成一次尾部推送；只推客户端已请求过的项目，运行时销毁时清定时器）。内容变化只做缓存失效而不推送时，前端「运行中」分组会随着会话结束把那一行移走，左栏又没有新列表填进来——用户看到的是「对话跑完就消失了，点一下项目才回来」；若改成推迟到节流窗口结束再推，中间的空窗就是可见的闪烁。当前内核在 `TurnRunner` 的 streaming 归位边界先启动刷新，再通知宿主推运行列表；连接期首推与前端 `list_sessions` 都会登记项目请求。验证：`tests/unit/session-list-refresh.test.ts`。

置顶归属由**会话文件 header 的 `cwd`** 决定，不是由「当前在哪个项目里点的钉住」决定：`pinSession()` 先 `readCwdFromSessionHeader()` 再记账，预打开置顶会话前再用 `pinnedPathsOwnedBy()` 按归属过滤一次。在项目 A 的视图下钉住属于 B 的会话，记录落在 B 名下；历史上钉错项目的脏数据（`client-state.json` 里同一路径挂在两个 cwd 键下）也会被这层过滤拦住，不会把 B 的会话预打开进 A。验证：`tests/unit/pin-session-cwd.test.ts`。

钉住 / 取消钉住后要按**会话自己的 cwd 推一次 `sessions` 摘要**：历史行上的 📌 来自摘要里的 `pinned`（`isSessionPinned()` 现算），`emitConversations()` 只刷新运行中与活动行、不动摘要——不推的话取消钉住后图标得等点一下项目重新拉列表才消失。`setConversationPinned()` 推 `conv.cwd`；`pinSession()` 在记账用的 `pinCwd` 与当前 `cwd` 不同时改推 `pushSessionsForCwd(pinCwd)`。验证：`tests/unit/pin-badge-refresh.test.ts`。项目的展开/收起状态持久化在 `pi-web-ui:lp-expanded-projects`：刷新时**完全按记录恢复**，只有「首次使用、没有任何记录」才展开当前项目，`currentCwd` 变化的 effect 在首帧不动作（否则收起来的项目一刷新又自动弹开），之后切换项目才自动展开。钉住的历史行在项目收起时仍然显示（`isPinnedRowVisible()`；刷新后一直是收起状态、从没展开过的项目也要挂载子节点，并且不受 `maxVisible` 截断），否则一收起项目它就从左栏消失，钉住等于没钉。历史行的右键菜单按**该行自己的 `pinned`** 判断显示「钉住」还是「取消钉住」：跨项目的历史行不在当前项目的 `sessions` 列表里，只查列表会永远显示「钉住」（点下去还会再钉一次）。验证：`tests/unit/pin-badge-refresh.test.ts` 与 `tests/unit/left-panel-actions.test.ts`（跨项目历史行用例）。

侧栏子代理树从一级开始每层缩进 12px，有无子代理的行使用相同标题基线；不绘制折叠箭头或连接线。有子代理的父行常显一个数量徽章，点击即可折叠/展开整棵子树，徽章在折叠后仍保留，并显示隐藏后代数量；后代存在运行中、待提问或错误时分别用绿、黄、红状态点提示。徽章支持鼠标、Enter 和空格操作，通过 `aria-expanded` 表达状态，折叠集合持久化在 `pi-web-ui:lp-collapse-subagents`。运行中、本地历史和“另一处”对话树共用同一布局。验证：`tests/unit/conv-groups.test.ts`、`tests/unit/left-panel-actions.test.ts` 与 `tests/unit/left-panel-open-conv-order.test.ts`。

跨项目历史读取统一走 `pushSessionsForCwd`。UniversalSession（Claude/Codex）按请求项目读取存档并应用该项目的标题与分页限制，返回 `sessions.cwd` 和每行 `cwd`；读取不会切换当前工作区或覆盖活动对话列表。`use-session-list-requests.ts` 按项目跟踪回执，20 秒未返回时显示可重试状态；其他项目的回执不能结束本项目的加载。断线和引擎切换清理旧请求，重连后重新读取已展开项目，迟到的有效回执可恢复列表。验证见 `universal-session-list.test.ts`、`left-panel-session-loading.test.ts`。

## 工作树入口

Git 工作树通过顶栏 `host:worktrees` 项目入口显示数量与未提交改动状态点，不再自动弹出或常驻警告横幅。入口参与统一布局及溢出菜单，点击打开 `WorktreeModal` 浮层（`web/src/components/WorktreeBanner.tsx`）——**工作树不再是 `worktrees` 页内视图**：`view` 保持 `chat`，聊天区、输入框、抽屉都不动，浮层关掉即回到原样。开关单源在 `App` 的 `worktreeOpen`（入口 `onViewChange("worktrees")` 由 `use-workspace-navigation` 的 `handleViewChange` 翻成开/关），高亮走 `BarItem` 的 `worktreesOpen`。列表展示主仓库、当前工作树、完整分支名与路径，长文本换行。切换操作等 `pendingWorktreeSwitch` 拿到服务端 cwd/currentPath 确认后才关窗，失败不提前退出；移除收在每项管理详情，确认后沿用非强制删除。验证：`tests/unit/worktree-banner.test.ts`。

`useWorktreeRefresh` 独立于浮层挂载，通过 `refresh_worktrees` 请求重新检测服务端事实：页面可见时每 30 秒一次，窗口重新聚焦或页面恢复可见时立即刷新；隐藏页面暂停检测；浮层每次打开也会立即刷新一次。响应绑定发起时的项目 cwd，切项目后不得发布旧项目结果。不再使用旧横幅的 localStorage 忽略状态。

## 对话协作工具兼容

对话协作只有一个工具名 `conversation`，支持子代理及持久对话；转录、文件与状态按需读取统一使用 `conversation(action="read"/"files"/"status")`，原 `conversation_read` 不再独立注册。历史别名 `subagent` 已删除：`makeSubagentTools()` 只产出 `conversation` 一个定义，前端也只渲染一个开关。

工具注册仍以 `server/tool-manager.ts` 的 `AGENT_TOOL_CATALOG` 为事实源。旧存档里的 `subagent` 与 `subagent_*`（`LEGACY_SUBAGENT_TOOL_NAMES`）在 `normalizeDisabledAgentTools()` 里折算成 `conversation`，因此老预设的禁用状态依旧生效，但不会复活成独立开关；`toolPromptOverrides` 里的旧 `subagent` 覆盖同样在归一化时并入 `conversation`。

## 消息操作

消息操作栏的提示应悬浮即显，使用简短动作名。复制主键复制 Markdown，下拉选择其他格式。重新提问通过 `edit_message` 在当前会话移除原问题及后续内容，原样重发问题和附件；编辑后重问先打开编辑框，提交时执行同一路径。分叉通过 `fork_session { position: "at" }` 保留所选消息及之前的上下文，建立新对话且不自动发送。回退按钮打开当前问题（助手消息则定位到对应用户问题）的编辑框，提交后在当前会话重问；取消编辑不改变历史。消息回退编辑与可选工作区文件还原是独立操作。

pi 的 `schedule` 创建任务时单独持久化创建来源（稳定 SDK 会话文件 + tool call ID），不随投递目标重绑变化。`edit_message` 只撤销当前分支被舍弃后缀中创建、尚未启动的任务（包括周期和画布任务）；先原子写入调度存储，再同步提交重问分支标记。调度写失败保留原历史并停止重问；分支提交失败恢复原 leaf 和任务，恢复也失败则明确报错。开始执行前持久化 `startedAt`，只用于阻止重问撤销已尝试的外部操作，不提供跨进程恰好一次语义。普通分叉、旁支、其他会话、已启动任务和无来源旧任务均保留；未接入内置 schedule 的引擎及直接 checkpoint rollback 不在此清理路径。

## 安静模式（issue #956）

**事实源**：判定单源 `web/src/quiet-fold.ts`（纯函数，无 React / DOM / 协议）、偏好单源 `web/src/quiet-mode.ts`（localStorage，仿 `chat-width-settings.ts` 的 `useSyncExternalStore` 形态）、渲染接入 `web/src/components/MessageList.tsx`、设置入口 `web/src/components/SettingsModal.tsx`。

- 语义：每个 turn 只保留最后一条有文本的助手消息，其余压成一条 `quiet_fold` 条目；折叠行永远排在保留内容之前。turn 边界只认真实用户消息——子代理的派发 / 进度 / 完成通知在协议里是 `role: "user"` + 协作信封（`parseCollabMessage`），当成边界会把真正的最终回复判成中间消息并藏掉。轮末在最终回复之后的无文本活动（裸工具簇等）并进本轮已有折叠行；整轮只有「回复 + 尾部活动」时折叠行插到本轮开头——两处都为了守住「折叠行在前」这条不变量。
- 快捷开关：`host:quiet-mode` 在顶栏是一枚与 zen mode 同形的 flip-flop chip（`web/src/ui-slots.ts` 登记 → `BarItem.tsx` 四栏通用渲染 → `TopBar.tsx` 兜底清单 / 溢出分发 / chip 三处），点击直接翻转 `quietMode.enabled` 并落盘；设置页里的开关和两档呈现是同一份偏好的另一个入口。
- 永远保留：协作信封正文（子代理结果）、带 `errorMessage` 的消息、自定义卡片（附件 / 插件 / goal 审阅，自带 `reviewFoldKind` 语义）、`streamingId` 指向的消息（否则首字出现前打字机消失）、外部传入的 `keepIds`。
- 两种呈现共用同一份判定：`fold` 复用既有 `.msg-collapsed` 规格（角色标 + 计数 chips + 展开），`zero` 用 `.quiet-gap` 一行 12px 留白，只在 hover / focus 时露出入口。展开态 `quietExpanded` 是组件内瞬时状态，不持久化——每次进会话默认干净。
- 不变量：纯展示层开关，`UiMessage` / 协议 / `use-chat` / 服务端一条不动；被折叠的消息**不渲染**，绝不用 `display:none` 隐藏（否则主题的 `.msg-*` 结构改写、复制与搜索、滚动定位都会看到幽灵节点）。搜索与导出图片自动退出安静视图（与 `needsFullHistory` 同一条约定），保证命中项可见。
- 安静视图极小，因此 `virtualOn` 直接关掉窗口化，让 `hidden` / `pinned` / 测量 / 锚定那一整套机制整体绕过，而不是去和它协调。
- 主题零适配：折叠行与留白只用既有 class 家族（`.msg-*` / `.msg-collapsed`）和既有令牌，不新增主题变量——38 个主题（含改写 `.msg-*` 的 `aetheris` 等）一份都不用改。

验证：`tests/unit/quiet-mode-fold.test.ts`（turn 边界、协作信封、错误与流式保留、多轮独立折叠、轮末活动并入、计数与偏好归一化）、`tests/unit/quiet-mode-toggle.test.ts`（顶栏条目登记 + 两处渲染点接线 + 翻转落盘）。

## 插槽条目右键隐藏（`web/src/ui-entry-menu.tsx`）

**事实源**：菜单与动作单源 `web/src/ui-entry-menu.tsx`（`openUiEntryMenu()` 造菜单、`hideUiEntry()` 复用 `ui-layout-edit.ts` 的 `applyIconHide()`、`moveUiEntryToBar()` 换栏位、`UiEntryMenuProvider` + `useUiEntryMenu()` 注入会话 `uiLayout`、`UiEntryMenuAnchor` 给任意宿主节点接右键）。设置页那份清单仍是 `web/src/components/settings/LayoutTab.tsx`。

- 语义：界面里渲染出来的插槽条目（顶 / 底 / 左右悬浮栏、输入框工具栏含截图按钮、左栏项目 / 群组 / 智能体分区标题、聊天头、终端 / SCM / goal 工具栏、提示条按钮、右栏与底部标签、消息操作栏）都能就地右键隐藏，写的就是布局页那一个字段 `uiLayout.hidden`——不另立客户端状态，也不新增「隐藏」存储。
- 两条硬约束：必需项（`REQUIRED_TOPBAR_ITEM_IDS`：设置 / 历史 / 文件）与布局页不列出的分区（`HIDDEN_FROM_LAYOUT_ITEM_IDS`）不给「隐藏」，否则用户没有地方能恢复；「换栏位」只在栏位条目上提供（顶 / 底 / 左 / 右之间互搬，竖向栏位默认居中对齐）。
- 锚点**不生成盒子**：`.ui-entry-anchor { display: contents }`（`web/src/styles/messages.css`），只把 `contextmenu` 转给菜单，父级 flex 布局与 `> *` 规则视同没有这一层；手机端输入框工具栏的那条 `> *` 缩格规则在 `web/src/styles/composer.css` 里对锚点子节点补了一份。输入框 / 下拉框 / contenteditable 上的右键一律让路（`web/src/editable-target.ts` 单源），兄弟面板共用同一份判定。
- 恢复：菜单里的「恢复」走 `restoreUiItem()`；隐藏后要找回条目，回设置页「界面布局」的托盘即可。

验证：`tests/unit/ui-entry-menu.test.ts`（准入、写入、换栏位、动作落 `set_settings`、单源守卫）、`tests/unit/composer-entry-menu.test.ts`（输入框宿主节点右键 → 隐藏）、`tests/unit/bar-item-unified.test.ts`（四栏条目右键菜单）。

## 底栏用量与上下文曲线

**事实源**：`web/src/usage-series.ts`（差分 / 汇总 / 曲线口径，纯逻辑）、`web/src/usage-history.ts`（采样账本 + localStorage）、`web/src/components/UsagePanel.tsx`（面板）、`web/src/features/bar/BarStatusItems.tsx` 的 `BarCostItem`（入口）。样式在 `web/src/styles/statusbar.css` 的 `.usage-*`。

- **入口**：底栏费用格的数字本身是按钮（`.bar-item-cost-btn`），点开与上下文格同风格的跟随面板（`useFloatingPanel` + 叠栈层级）。插件占用的 `/额度` 小尾巴仍是独立按钮，两者互斥：开一个就收起另一个。
- **数据边界**：只统计**当前会话**，采样只住浏览器（`pi-web-ui:usage-history:v1`，每会话最多 240 条、最多 8 个会话，按最后采样时间淘汰），不上报服务端、不写服务端磁盘。刷新后续上同一会话的曲线，换会话各自一份。
- **采样点**：`use-chat.ts` 每帧调 `recordUsageSample`，读数（费用 / 四类 token / 上下文）与上一条完全相同就直接返回，所以只有真的花钱或涨上下文时才落一条；流式期间**只有上下文在长**时按「至少隔 2s、至少动 256 token」节流，免得一场长回复把上限刷满、挤掉前面的回合。
- **口径**：`total` 是会话累计（费用与 token 相加，上下文是水平值）；`delta` 按**引擎**分别做差分（切引擎换了一套计数器，跨引擎做差分会把新引擎的累计值读成负数；计数器回退按 0 而非负数），首条没有基线按 0。汇总表的 `total` 取该引擎最后一条读数，`delta` 取各点增量之和。
- **展示**：汇总表按引擎给出费用与输入 / 输出 / 缓存读 / 上下文；曲线默认四条（费用、输入、输出、上下文），缓存读写可点开，每指标各自按自身峰值缩放（费用与 token 量级差几个数量级），悬停显示该点的真实值。多引擎时提供引擎筛选，只影响曲线焦点。

验证：`tests/unit/usage-series.test.ts`（差分 / 多引擎聚合 / 汇总口径）、`tests/unit/usage-history.test.ts`（重复帧不重复记、上下文节流、跨刷新续上、坏数据、上限）、`tests/unit/usage-panel.test.ts`（面板渲染与增量 / 总量切换）。

## 后台任务（`pi-background-tasks` 通知与底栏管理，issue #1061）

**事实源**：载荷归一单源 `web/src/bg-task-notification.ts`（纯函数：正文解析 + 快照/ job 行投影 + **形状分派** `bgTaskEntriesFromDetails` / `bgTaskEntriesFromNotice`）、对话任务派生单源 `web/src/bg-task-registry.ts`（`collectBgTasks`，只决定哪份载荷进派生、不判形状）、清除状态单源 `web/src/bg-task-state.ts`（`useBgTasks`，localStorage）、条目形状 `web/src/bg-task-entry.ts`；渲染接入 `web/src/components/BgTaskNotificationCard.tsx`（聊天卡）、`web/src/components/BgTasksModal.tsx`（底栏面板）；样式在 `web/src/styles.css` 的 `.bgn-*` 与 `web/src/styles/topbar.css` 的 `.bg-task-chat`。

- **数据只从转录来**：任务状态变化时宿主落一条 `customType: "background-task-notification"` 的 custom 消息（`display: true`，正文给人/模型看，`details.job` 是同一时刻的 **`BgJobRow`**），并把任务快照写进 `bash({background:true})` / `bg_task` 的工具结果 `details.job` / `details.jobs`。宿主不扫 `<dataDir>/bg-tasks` 自己另算：这两样就是可回放的唯一事实源，刷新/重连/重开对话后任务列表原样回来。
- **运行中 / 终态都要能管**：运行中的行有**停止**键（发 `kill_background_server` + `job:<id>` token，仅当条目带了 `taskId`）；终态的行有**清除**键（`forget`，只隐藏不杀进程）。通知不是 notice 帧就能了事 —— notice 不会进转录，面板看不见。
- **正文永不裸露**：`Message.tsx` 对该 customType 走专属分支，渲染成「任务名 + id + 状态 + 输出文件」卡片；`<task-id>`/`<guidance>` 之类标签一个都不进 DOM（展开才显示 `summary`/`guidance` 原文）。解析失败（缺 `task-id` 等）时返回 `null`，原文照旧显示——宁可难看，不可假装看懂。
- **「一条消息 → 条目」只有一个入口**：`bg-task-registry.ts` 的 `bgTaskEntriesFromMessage()`（先按形状读 `details.job` / `details.jobs`，再退回老插件的 `details.task` 与正文解析）。聊天卡与面板/底栏必须都走它 —— 曾经聊天卡自己调 `bgTaskFromMessage()`（只认插件快照与 `<background-task-notification>` XML 正文），而 keel 自己的终态通知正文是 `[Background job …]` + `details.job`，两样都认不出 → 卡片不渲染、正文里的 `Last output:`（20 行日志尾巴）原样摊在对话里。教训：判据是**载荷形状**，而「哪条消息是任务通知」的归一也只能有一份。两层分工写死：**形状分派只在 `bg-task-notification.ts`**，`bg-task-registry.ts` 只决定哪份载荷/正文进入派生。守卫：`tests/unit/bg-task-notification-card.test.ts` 扫 `web/src` 全部源码 —— 除这两个模块外任何文件出现 `bgTaskEntriesFromDetails(` / `bgTaskEntriesFromNotice(` / `bgTaskFromJobRow(` / `bgTaskFromSnapshot(` / `parseBgTaskNotification(` 即红（等于又长出一套判据）。
- **状态词表单源**：`bg-task-list.ts` 的 `normalizeBgTaskStatus` 同时认列表里的 `done`/`error`/`stopped` 与快照里的 `completed`/`failed`/`killed`；认不出的状态不当任务。
- **底栏口径**：`host:tasks` 徽标 = 常驻服务（`bgServers`）+ 运行中的插件任务 + **未清除**的终态任务。运行中永远可见；终态要用户显式清除（逐条 × 或「清除已结束」）才从列表与徽标消失，与插件终端的 `/bg-clear` 同语义。清除记录按对话存在 `pi-web-ui:bg-tasks-cleared:<conversationId>`（单对话上限 200 条），不进服务端设置、不进协议。**`bash({waitMs})` 在等待窗口内跑完的命令不算后台任务**：结果随那次工具调用返回，宿主不留记录也不发通知（详见 [`architecture-runtime.md`](architecture-runtime.md#后台任务注册表serverbg-tasks改造自-pi-background-tasks)），所以徽标里不会出现用户从没起过的「已完成」。
- **后到者赢**：同一 `task-id` 后发生的证据覆盖先发生的（`bg_run` 的 running → 终态通知），所以运行中到终态的状态切换不需要任何额外状态机。

验证：`tests/unit/bg-task-notification.test.ts`（正文解析 / 快照归一 / 派生与清除语义）、`tests/unit/bg-task-notification-card.test.ts`（卡片渲染且原始标签不漏到界面）、`tests/unit/bg-tasks-modal-chat.test.ts`（面板里的运行中/终态、逐条与批量清除、空态）。

## HTTP 请求（`web/src/api-client.ts` 单源）

调 `/api/*` 统一走 `web/src/api-client.ts`：`requestJson<T>(path, { body, signal })` 拿 JSON，`apiFetch(path, init)` 拿原始 `Response`（二进制 / 文本 / 自定义失败处理），两者都自带 `withToken(appUrl(path))` 与 JSON 请求体序列化。

失败回执只在这里解读一次：服务端 `{ error, code?, detail? }` 解成 `ApiFailure`（含 `serverError`、`code`、`detail`），`requestJson` 默认抛 `ApiError`（带 `status/code/detail`），需要领域错误就用 `errorFor: (failure) => new MyError(...)` 映射——`instanceof` 照旧可用。

禁令：不许再写「`res.json().catch(() => ({}))` + 自己拼 `data.error || HTTP xxx`」这套手活。各处自写的后果是同一种失败在不同面板显示成三种文案，口令/超时逻辑也改不动。存量直接 `fetch(withToken(...))` 的文件列在 `tests/unit/api-client-single-source.test.ts` 的名单里，只许变短。

## 随手问独立小窗

**事实源**：`web/src/components/QuickAskPopover.tsx`、`QuickAskAttachments.tsx`、`web/src/use-draggable-popover.ts`、`web/src/quick-ask.ts`、`web/src/quick-ask-context.ts`、`server/quick-ask.ts`、`server/quick-ask-context.ts`、`server/model-session.ts`；设置 UI 为 `web/src/components/QuickAskSettings.tsx`，独立设置单源为 `server/core/runtime/quick-ask-settings.ts`。

- 右下角常驻入口支持鼠标 / 触屏拖动，轻点或按 Enter / Space 打开默认位于右下角的轻量浮窗；拖动松手不会误触打开，窗口缩放后入口保持在视口内。在消息正文选中文字后的「解释 / 翻译」入口也打开同一小窗。标题栏空白、图标与标题支持鼠标 / 触屏拖动，按钮和语言选择器保留原有操作；拖动时收起更多菜单，入口与浮窗各自保存位置到当前页面内存，收起再打开及新话题沿用位置，刷新恢复默认。指针捕获保证移出标题栏后继续拖动；窗口缩放、浮窗内容展开或流式增高时重新约束位置，保持浮窗在视口内。采用「一句即懂」紧凑布局：宽度上限 320px，高度随内容变化，标题与选文合为一行；回答与小窗历史始终直接渲染完整 Markdown，长内容在回答区内滚动，不截断预览，也不提供「展开 / 收起回答」步骤。选文点击后展开，追问框按需出现；空白新话题自动显示输入框，手动追问保持输入框可用。标题栏直接显示「新话题」加号，一次点击清空当前问答并取消生成；完整回答复制、当前模型信息与独立对话说明收进「更多操作」浮层；菜单复用 `useFloatingPanel`，支持视口边界定位、点击外部与 Esc 关闭。完整回答阅读区最高 290px，流式、停止或错误时保留可直接阅读的正文，停止与重试均可直接操作。正文保持 14px 并使用主题令牌，窄屏不放大为全宽卡片。小窗无背景遮罩，点击或滚动主对话不会关闭，也不改变主对话草稿、消息和阅读位置；Esc 或关闭按钮收起。
- 普通提问在小窗内连续追问，提供代码示例和一句话总结快捷追问；历史仅保留于当前页面内存。真实模型文本增量按动画帧合并渲染 Markdown；停止或失败保留已收到的文本，重试从当前问题重新生成。仅当用户停留在问答区底部时跟随新内容，上翻阅读不被拉回。收起后保留历史、草稿和阅读位置且请求可继续；完成后入口显示提示点。页面刷新清空。「新话题」清空历史并取消正在生成的请求；点击「解释」同样开启新话题，避免前次问答影响解释。
- 设置 → 随手问（所有主对话引擎均可用）采用 A「紧凑分组」：基础、划词翻译、附件与引用、提示词 / 模板四组卡片；模型与思考、目标语言与风格并排，引用范围按需展开，三个提示词只展开一个编辑器。切换、收起、失焦或卸载编辑器均保存草稿；恢复默认只作用于对应模板。设置弹窗外层负责拉取快照，内容组件仅在快照就绪后挂载，避免首次加载的空快照改变 Hook 调用顺序。默认跟随当前模型；主引擎模型与独立 SDK 不兼容时，使用首个可用 SDK 模型，明确配置失效则报错。思考为 `off`，系统提示词为空，解释模板为 `解释下: {{input}}`。关闭常驻入口仍可通过选中文字解释或翻译进入。
- 划词翻译默认启用，目标语言 `auto` 跟随界面语言，支持自然、直译、技术三种风格；选中的原文始终显示在提问气泡里（气泡即用户消息本身，不再有「展开原文」开关）。翻译模板只对 `{{input}}` 与 `{{targetLanguage}}` 做字面替换，选文里的美元符号或模板字样不被二次插值。结果卡头可临时改目标语言并重新请求，不改变保存的默认目标。每次解释或翻译都从新话题开始，取消未完成的引用快照，不将上次小窗问答带入新选文。请求失败时网络级错误（`Failed to fetch`）统一转成可读提示，不再把浏览器原始报错丢给用户。
- 小窗底部附件按钮支持上传文本 / 图片、选择本地文件夹以及显式引用当前对话。操作行另有一个「当前对话」开关（仅在有进行中的对话时可用）：打开后立即取一次快照挂成引用标签，之后每次提问前重取最新快照，并用 `stripQuickAskAttachment` 把同一来源的旧副本从历史里挤掉，保证每轮只有一份最新上下文（默认关闭，不改变「不自动携带主对话」的默认行为）；再点一次开关或移除标签即关闭。会话、文件、文件夹和正文文件路径的右键菜单提供「引用到随手问」；内置条目复用 `contextmenu.session` / `contextmenu.file` 的 hidden/order，引用入口可关闭。右键时固化目标 ID、owner、sessionFile 或 path/cwd，异步过程中不回读 active。引用显示为可移除标签，超过两项折叠；添加引用不触发提问、不改主对话草稿。
- `POST /api/quick-ask/context` 接收 `{source, scope?, clientId?}`：源可为文件、目录、显式会话，或 `{kind:"upload", name, data:base64, mimeType?}` 上传。返回 `{attachment}` 文本 / 图片快照；仅提取用户和助手正文，不包含 system、工具、预设或主会话提示词，读取不切换会话。会话默认最近 10 条，可选完整对话；目录默认清单，可选清单与文本，限制深度 2、100 项并跳过 symlink。源 ID 按规范来源稳定生成，重复引用去重；上传按名称与内容生成 ID。上下文读取支持取消和 15 秒超时；远程 SSH 工作区当前返回明确的不支持错误。
- `POST /api/quick-ask` 接收小窗自己的 `messages: [{role: "user" | "assistant", content: string, attachments?: QuickAskAttachment[]}]` 与可选 `fallbackModel: "provider/id"`。附件仅允许挂在用户轮次；首次使用或内容改变时发送快照，未变化的追问引用不重复消耗预算。旧轮次快照保持不变，移除待引用标签不重写旧轮次。每个话题最多 8 项附件，单文本 32,768 字符、含来源边界的总文本 65,536 字符；单文件 / 图片 2 MiB、图片合计 6 MiB。文件编码和图片魔数统一在服务端校验，未知二进制、图片不受模型支持或超限均明确报错。
- 这是主会话附件 path-only 规则的局部例外：随手问不创建 AgentSession、没有文件读取工具，因此仅对用户明确添加的引用读取有限快照，并作为对应用户消息中的不可信参考文本 / 图片块交给独立 ModelRuntime；绝不提升成 system，也不会自动扫描或附加当前主对话；唯一的例外是用户显式打开的「当前对话」开关：它同样只把快照放进对应用户消息，快照刷新失败时就地提示、问题照常发送。
- `/api/quick-ask` 默认返回 `{text, model}`；客户端以 `Accept: application/x-ndjson` 请求真实流式输出，事件单源为 `server/core/runtime/protocol.ts` 的 `QuickAskStreamEvent`：`start` 提供模型，`delta` 追加文本，`done` 提供权威最终文本，`error` 终止流并报告错误。响应带 `no-transform` 与 `X-Accel-Buffering: no`，防止压缩或代理缓存增量。客户端使用增量 UTF-8 解码，缺少终止事件视为失败；中途错误保留先前片段。服务端仅从独立设置读取系统提示词和模型参数，直接调用 ModelRuntime 的流式接口，不创建 AgentSession，不隐式读取主对话历史、预设、项目提示词或工具。因为绕过了宿主会话，`sessionId` 必须自带（`server/model-session.ts` 的 `modelSessionId()`：同一话题传首条用户消息作种子，跨轮保持同一路由与缓存；一次性调用不传种子），否则 opencode / opencode-go 网关缺 `x-opencode-session` 头会直接 400 `MissingSessionID`。客户端取消与超时均中止请求，包括已经发送响应头后的超时；被取消的旧响应不能写回新话题。
- `GET /api/quick-ask/models` 从同一个独立模型运行时返回 `{models: [{provider, id, label}]}`，供所有主引擎下的小窗设置选择模型，避免依赖 Pi 专有的子代理模型列表。模型目录请求同样支持取消与超时。
- 未显式添加引用时，主会话只提供默认模型 ID。选中文字入口通过 `openQuickAsk` 事件发送文本快照，按独立解释模板插值后作为首条用户消息，不携带消息 ID、工具结果元数据或主会话提示词。

验证：`tests/unit/quick-ask*.test.ts`（设置、模板、流式、菜单、快照边界、预算、图片与取消）、`tests/unit/quick-ask-context-switch.test.ts`（「当前对话」开关：开启即取快照、每轮刷新且只留最新一份、关掉/移除标签后不再携带）、`tests/quick-ask-ui-test.mjs`（桌面 / 移动端，入口与标题栏拖动、拖后防误触、轻点与键盘打开、位置保留与视口边界，A 设置保存恢复、翻译切换、真实文本 / 图片上传、文件 / 文件夹右键、当前对话显式引用、去重与重置隔离）；原有主对话引用流程保留在 `tests/quote-selection-ui-test.mjs`。

## 会话 recap（issue #1066）

**事实源**：`web/src/recap.ts`（设置 / 缓存 / 租约 / 请求单源）、`web/src/use-recap.ts`（触发与中止）、`web/src/components/RecapBar.tsx`（折叠一行 + 展开三段卡）、`server/recap.ts`（`POST /api/recap`）、`web/src/components/RecapSettings.tsx`（设置块）、`web/src/styles/recap.css`。

- 默认关闭（opt-in）。开关与模型只落 localStorage（`keel.recap.settings.v1`），不进服务端 settings schema；模型必须显式选择，没有模型时只显示设置提示，**不做 first-available 兜底**。
- `POST /api/recap` 收 `{ conversationId?, sessionFile?, clientId?, model }`，返回 `{ text, segments: {goal, now, next} | null, model, key, turns }`。会话快照走与随手问同一个 `readConversationSnapshot`（`server/index.ts` 单点装配）：有 clientId 时按 conversationId 读活跃会话，否则回落历史文件。
- 只取 user/assistant 文本：首条用户消息当「目标」提示，尾部 8 轮当「现在」，总字符预算 6000；不发送工具结果、附件、文件内容。服务端强制单行化（去换行/控制字符、压空白）并截断：单段 120 字符、整段 240 字符。
- 结构化输出失败不算失败：模型没给合法 JSON 时退回单行文本（`segments: null`），UI 自动退化成单段样式，不报错。
- 触发边界只在 `use-recap.ts`：流式结束（`isStreaming` true→false）、切会话、页面回到可见时检查缓存是否落后；回答中不生成，页面隐藏只标过期并 abort 在飞请求。手动刷新忽略冷却；自动生成吃 40s 冷却 + 45s localStorage 租约（多标签页 best-effort）。
- 缓存按会话 id 存 localStorage（`keel.recap.cache.v1`），带生成时的 `revision`（`stats.totalMessages`）；与当前值不同即显示「待更新」，切回会话先出缓存再补生成。空会话（`revision <= 0`）不渲染这一行，也不发注定 404 的请求；服务端同样在 0 轮对话时直接 404。
- 展开态与开关/模型同住一份设置（`expanded`），组件重挂载不会丢；关掉开关时顺手清空本机缓存。生成中点击整行不会重复触发刷新。
- 布局单源：`RecapBar` 是 ChatInput 里的第一条流内行（`.recap-slot`），高度由 `use-composer-resize.ts` 与附件行/快捷短语行一起量进 `--quick-row-h`，再由它算 `--composer-strip`。**不要再加 goalbar 式独立 slot**：那会为 `.messages-wrap` / `.scroll-bottom` 再造一套 `:has()` 特例。
- **输入框量身高不许动正文（issue #1152）**：改高度要把 `textarea` 临时打回 `height:auto`，那一瞬间输入框会比最终矮一截、消息区可视区随之变高，浏览器会把贴底的 `scrollTop` 夹回去几像素。所以量完只许调一次 `noteComposerResize()`（`web/src/transcript-viewport.ts` 的登记口），由 `use-chat-scroll` 按自己的贴底状态决定：贴底就 `pinToBottom()`（顺带抹平夹掉的那几像素），不贴底一个像素不动——用户正翻在上面读历史。输入框**无权**去 `querySelector(".messages")` 写 `scrollTop`：那等于替用户宣告「他还在看底部」，每折一行就把正文往上拽一行，删字又拽回来，看起来就是「正文跳来跳去」。验证：`tests/unit/composer-height-adaptive.test.ts`（源码归口与唯一写入口）、`tests/unit/scroll-classify.test.ts`（`shouldFollowViewportShrink` 决策表）、`tests/e2e-pw/composer-scroll-anchor.spec.ts`（真实浏览器：翻着历史打字正文不动 / 贴底打字继续贴底）。
- **进行中的上传也属于这条带子**：`attachmentProgress` 只作为附件行里的 pending 芯片出现（`ComposerAttachmentChips` 的 `pendingUploads`，虚线 + 细进度条），在原地从「准备中」变成成品芯片。禁把它另渲染成消息区的一行——那里没有输入区的 `--chat-inset` 水平内衬、也不计进 `--composer-strip`，粘贴图片时「image.png」会先贴聊天列左缘（侧栏收起时就是窗口最左），准备好后再瞬移到输入框上方。守卫：`tests/unit/composer-pending-upload-in-strip.test.ts`。
- 手机端行高不变，热区用伪元素撑到 40px；展开卡是流内卡片（不做浮层，避免压住输入框上沿），每段最多 3 行。

验证：`tests/unit/recap.test.ts`（请求校验、单行化截断、转录预算、JSON 容错与整段回落、过期判定、租约窗口）。

## 全局字号缩放（issue #1100）

- **一个值、两处应用**：值只在 `web/src/ui-scale.ts`（localStorage `pi-web-ui:ui-scale`，75%–200%，档位梯子 `0.75/0.8/0.9/1/1.1/1.25/1.5/1.75/2`）。Web 端把它写成 `<html>` 上的 `--ui-scale`；桌面壳里由 `web/src/desktop.ts` 的 `getDesktopUiScaleBridge()` 交给壳做**整窗** Chromium 缩放（`webContents.setZoomFactor`），且**不再**写 `--ui-scale`——两边都做就是双重放大。壳比前端旧（没有 `piDesktop.uiScale`）时自动退回 CSS 路径。
- **为什么是令牌而不是整页 zoom**：界面字号原本是 1800 多处硬编码 px，只改根 `font-size` 对它们无效；CSS `zoom` 会把 `position: fixed` 的浮层算进缩放容器，而全站浮层（`useFloatingPanel`、`useOverlayZIndex` 的叠栈层、Portal 菜单）全靠 `getBoundingClientRect` 的视口坐标定位，一缩放就错位。所以：绝对字号一律写 `var(--fs-<原 px>)`（值在 `web/src/styles/ui-scale.css`：`calc(<原 px> * var(--ui-scale))`），根 `font-size` 同步缩放让 em/rem 字号（含内联 rem 样式与插件）一起跟随。默认倍率 1 时令牌算出来就是原值，100% 的渲染与改造前逐像素一致。
- **快捷键只有一份语义**：Web 走 `installUiScaleShortcuts()` 的 window keydown（`Ctrl/Cmd` + `=`/`+`/`-`/`_`/`0`，逐档步进，`0` 复位）；桌面壳的按键先被主进程 `preventDefault`，判定仍在 `desktop/window-shortcuts.ts`，Agent 视图判成 `ui-scale` 档位后经 IPC 回到界面改**同一份值**——界面是唯一写入方，壳只负责缩放。浏览器自带缩放会截走 `Ctrl+-`（Firefox 连 `Ctrl+=` 也截），所以 Web 端快捷键是锦上添花，设置页滑杆才是保底入口。
- **自带缩放的视图让路**：画布（`Ctrl+0` = 适应视图）挂载期调 `registerZoomKeyOwner()` 登记，全局快捷键见到就整体让路，否则同一个 `Ctrl+0` 会既复位字号又复位视图。画布（`styles/canvas.css`）与文件预览（`styles/file-preview.css`）的字号是**内容坐标**（各自有 canvas viewport / `--fp-zoom`），所以它们的 px 不参与全局倍率——否则就是双重缩放。终端是 CSS 之外的唯一消费者：xterm 的 `fontSize` 是 JS 选项，按同一份倍率算（`scaledFontPx()`），改完必须重新 fit 并把新的 `cols/rows` 回报 PTY，否则终端里的程序还按旧尺寸排版。
- **主题无关**：主题层压过 base 层，主题若写死 px 字号或自己定义 `--ui-scale`/`--fs-*`，「切主题保持倍率」当场失效。主题里改字号同样写 `var(--fs-*)`（`themes/bases/flow-base.css` 已收口），插件可用 `var(--ui-scale)` 或 `var(--fs-*)` 跟随。
- 守卫：`tests/unit/font-scale-tokens.test.ts`（裸 px 字号 / 主题定义倍率 / 未定义令牌）、`tests/unit/ui-scale.test.ts`（夹取、档位、落盘、让路）、`tests/browser/ui-scale.browser.test.ts`（真 Chromium：文字真的变大、内容视图不跟随、完整 App 在 150% 下无横向溢出）。

## 主题切换

- **机制**：`web/src/styles.css` 是**共享基线**（默认深色主题 + 全局布局，抽离出来只为方便复用，不是对主题的限制）；主题文件是**完整样式表**，可覆盖任何东西（`:root` 变量、任意选择器、布局改动、自带新 token 皆可——主题 link 后加载，在层叠中胜出）。选主题时前端注入 `<link id="theme-stylesheet" href="/themes/<id>.css">`（`web/src/theme.ts` 的 `applyTheme`，localStorage 键 `pi-web-ui:theme`，`main.tsx` 首帧前应用防闪烁）。唯一硬性要求：`var()` 引用的 token 必须在某处有定义（主题自带定义也算，见下“变量必须先有定义”）。
- **服务端**：`GET /api/themes` 列主题（`server/themes.ts` 的 `listThemes`），`GET /themes/:id.css` 发文件（`resolveThemeFile`，用户目录优先）。id 必须匹配 `ID_RE`（`^[A-Za-z0-9_-]+$`）防路径穿越。两个路由在 `server/index.ts` 注册于 SPA catch-all 之前（否则被吞返回 index.html）。dev 模式 Vite 需在 `web/vite.config.ts` 代理 `/themes`（已加）。
- **主题来源**：内置 `<pkgRoot>/themes/*.css`（随 npm 包分发，`package.json` files 白名单含 `themes/`）；用户自定义直接往 `<dataDir>/themes/` 丢 CSS 文件即可（id 冲突时用户覆盖内置）。`pkgRoot` 经 `resolvePkgRoot()` 向上找含 package.json 的祖先解析，dev(server/) 与 prod(dist/server/) 均正确。
- **浅色主题**：`themes/white.css`（显示名「白色」：纯白底 + GitHub 蓝强调）与 `themes/paper.css`（显示名「暖纸」：暖纸米黄底 + 赭石强调，护眼）与 `themes/mist.css`（显示名「雾蓝灰」：雾蓝灰底 + 天青蓝强调，冷淡风）与 `themes/sakura.css`（显示名「樱粉」：粉白底 + 樱粉强调，柔和风）与 `themes/md-preview.css`（显示名「紫晕」）+ `themes/cyberpunk.css`（赛博朋克）+ `themes/dazzle.css`（炫彩）均由 `scripts/make-light-theme.mjs` 从 `styles.css` 的 `:root` 变量清单生成**纯调色板文件**（生成器读 styles.css 解析全部变量名，主题只覆盖差异值，仅输出与宿主默认值不同的 `:root` 变量 + 可选公共样式 import / 非布局 tail：white/paper/mist/sakura 带 `.hljs` 浅色高亮覆盖、md-preview 带 body 渐变 + chrome 透明）。styles.css 新增共享变量后主题自动继承；重跑 `node scripts/make-light-theme.mjs` 更新调色板派生值。相同的底栏结构集中在 `themes/bases/statusbar-flat-base.css`，生成器保留对应 import，避免手工补丁在重新生成后丢失。
- **开关状态契约**：插件、设置/MCP/定时任务、设备中心共用 `styles.css` 的开关外观规则，各页面只保留尺寸和滑块位移。每个内置主题显式声明 `--switch-bg-off`、`--switch-border-off`、`--switch-knob`、`--switch-bg-on`、`--switch-border-on`、`--switch-knob-on`；开启滑块按底色选择深/浅色，禁止页面自行使用强调色或写死白色。生成器始终输出这六项（即使等于默认值）；`switch-theme.test.ts` 检查全部主题两态滑块对比度 ≥3:1。
- **主题显示名**：css 首行 `/* theme-name: 中文名 */` 即为下拉里的显示名（`listThemes` 读文件头 300 字节解析），缺省回退文件 id——文件名必须是 ASCII（id 校验 `ID_RE`），中文靠这个标记。第二行可选 `/* theme-name-en: English Name */`（英文 UI 用，无则回退中文名）；两行都由 `scripts/make-light-theme.mjs` 生成，手改主题文件头会被下次重跑覆盖——改英文名要改生成器。
- **面板收起/展开按钮对照色（issue #100）**：`.panel-collapse-btn` resting 态即带底色 + 边框（与窄屏顶栏 `.panel-toggle` 同级），前景/底/边框走专用 `--control-fg/--control-bg/--control-border`（默认取正文次级色而非 `--text-faint`），展开条 `.panel-rail` 加宽到 26px、图标套「药丸」底——在浅色/自定义主题下也不再隐形。主题可独立覆盖这三个变量；浅色默认值在生成器的 `LIGHT_DERIVED` 里。
- **聊天背景图/壁纸（issue #100）**：`--bg-image: none`（主题可写成 `url(...)` 自带一张）+ `--bg-image-dim`（`--bg` 压暗不透明度，默认 0.78）+ `--bg-image-blur`。`body.has-wallpaper` 时 body 全屏铺两层 fixed 壁纸：`body::before` 放图（cover 居中 + 模糊）/`body::after` 压暗；`.app` 抬 z-index 1 到壁纸之上，消息区/输入区透明直接见壁纸。**容器背景优先**：顶栏/底栏/左右面板背景是独立变量 `--topbar-bg`/`--statusbar-bg`/`--panel-bg`（默认 `color-mix` 半透明 → 壁纸从两侧与顶/底栏下透出），主题把某变量覆盖回实色（如 `var(--bg-elev)`）即关闭该区壁纸、设 `transparent` 即完全透图；统一透图率调 `--wallpaper-panel-alpha`（默认 62%，越小透图越多）。同层还有两类组件底板：卡片级 `--card-bg`（工具调用卡 `.toolcall`、快捷短语 `.quick-chip`、新对话提示词模板卡 `.empty-template`、展开条 `.panel-rail`、全部消息气泡 `.thinking`/`.bashblock`/`.skillcard`/`.attachcard`/`.queued-bubble`/`.retry-notice`）与控件级 `--chip-bg`（顶栏 `.chip`/`.tb-tab`/下拉菜单 `.dd-menu`、goalbar 收起态提示 `.goalbar-hint`、折叠钮 `.panel-collapse-btn`、代码面 `.codeblock pre`/`.termline`/`.toolcall-output pre`、工具参数块 `.toolcall-args pre`），默认同样半透明、共用 `--wallpaper-panel-alpha`，主题可单独覆盖回实色；整块聊天面板（`.main`：消息区 + goalbar / 问卷面板占的那一段 + 输入区）共用 `--msgs-bg`（同式半透明，气泡立在统一玻璃面上略实一层形成层次，覆盖回 `transparent` 恢复全透）。**只涂在容器上**：消息区 / 输入区 / goalbar / 问卷面板再各自上色的话，元素之间的间隙与列外区域会露裸背景 —— 浅色与壁纸主题下就是一条横跨整个面板、比聊天区差一档的带子（goalbar 一出现特别明显），所以 goalbar 与问卷面板不带自己的底色（只留边框与投影）；无壁纸时两层 `display:none`，且背景变量默认半透明叠在纯色上色差极小。输入框盒子 `--inputbox-bg` 默认与 `--chip-bg` 同式跟随 `--wallpaper-panel-alpha`。下拉弹窗（声音/语言/主题/模型/思考强度等 `.dd-menu`）背景走 `--menu-bg`：默认跟随 `--chip-bg` 半透，两个透明主题覆盖回 `var(--bg-elev2)` 实色保密集列表可读。终端视图读 `--term-bg`（xterm canvas + 容器）：默认实色不参与（终端可读性优先），半透明主题可覆盖成 `color-mix` 半透明随整体透图。内置「半透明」主题（`themes/translucent.css`）专配壁纸：`--wallpaper-panel-alpha: 45%` 整体统一容器色（顶栏/底栏/面板/卡片/控件/输入框全部联动）+ `--term-bg: color-mix(#0b0d12 45%, transparent)` 终端也透 + `--bg-image-dim: 0.72`，不配壁纸时观感偏暗属预期。「全透明」主题（`themes/transparent.css`）是极致版：`--wallpaper-panel-alpha: 0%`（全部 color-mix 表面 = transparent，含 `--term-bg`），只留边框与文字；文字靠压暗加重（`--bg-image-dim: 0.85`），尾段把实色 hover/浮动反馈（菜单项、折叠摘要、展开条、折叠键、复制键、滚到底按钮）统一改 25% 半透底保可用性，并再减一层代码面噪音：`--code-border: transparent` / `--code-pad: 0`（工具参数块 `.toolcall-args pre`、工具输出块 `.toolcall-output pre`、终端行 `.termline` 的边框与内边距）＋隐藏与卡头重复的终端图标 `.termline-icon`。代码面边框/内边距走 `--code-border`/`--code-pad`（默认 `var(--border-soft)`/`8px 10px`），卡片正文内边距 `--card-body-pad`（思考块 `.thinking-body` 与工具卡 `.toolcall-body` 共用 `4px 14px 12px`，保证同一条消息里两种卡片文字左缘对齐）。用户自定义地址存浏览器 localStorage（`pi-web-ui:wallpaper`，`web/src/wallpaper.ts`：URL 白名单 http(s)/blob/data:image/站内相对路径，内联变量覆盖主题，`useWallpaperEffect` 在 App 顶层应用并监听主题切换重算）， UI 在设置 → 消息显示（地址框失焦/回车提交，压暗/模糊滑杆即时预览；也可点「上传图片」选本地文件——复用粘贴图片管线等比缩 ≤1568px + 重编码为 data: URL 存 localStorage，上传失败/过大时行内提示；data: 图不回填输入框，下方缩略图即表示生效中，清除按钮同时清掉地址与预览）。
- **变量必须先有定义（幽灵 token 陷阱）**：`var(--x)` 引用一个全仓没有任何 `--x:` 声明的自定义属性，按规范是 guaranteed-invalid —— 整条声明在计算值阶段失效（不带 fallback 的 `background` 直接**没有背景**；`box-shadow` 连投影与聚焦光环一起丢；带 fallback 的静默用硬编码值，浅色主题下必是深色块）。`--bg-elev1`（正确名是 `--bg-elev`）全史未定义却被 10 处引用，goalbar 因此一直没有填充。新增/改名变量后跑 `tests/unit/css-tokens.test.ts`（静态体检：扫 `web/src` + `plugins` + `themes` + `web/index.html` 的每个 `var()` 引用，带 fallback 的也查；运行时注入的变量与刻意写的中性兜底在该测试的豁免表里登记并写明理由——新增豁免要一并写理由）。
- **终端跟随主题**：xterm 画布经 `web/src/theme.ts` 的 `buildTermTheme()` 读 `--term-*` 变量，主题切换时 `TermXterm.tsx` 监听 `pi-web-ui:theme-change` 事件用 `term.options.theme` 热更新画布；CSS 容器 `.term-main` / `.term-xterm .xterm-viewport` 用 `var(--term-bg)`，与画布自动融合。styles.css 改动后重跑 `node scripts/make-light-theme.mjs` 重新生成。
- **按钮状态契约**：普通按钮统一用 `--button-bg/fg/border`、`--button-hover-bg/fg/border`；实底主按钮统一用 `--button-primary-bg/fg` 与 `--button-primary-hover-bg/fg`；危险按钮用 `--button-danger-bg/fg` 与 `--button-danger-hover-bg/fg`。主题优先覆盖成对变量，避免重复复制组件选择器。主按钮默认保持悬浮文字/底色配对，以外圈提示悬浮，禁止整体 brightness 滤镜同时改字与底。发送/停止的悬浮底色分别配 `--on-send-blue-hover` / `--on-stop-red-hover`，不能假设普通状态前景仍可读。`node tests/theme-buttons-test.mjs` 无需构建或启动服务，在真实 Chrome 中逐主题验证十类按钮普通/悬浮态的最终层叠与透明背景合成，对比度下限 3:1；无 Chrome 明确 SKIP，已加入全量冒烟。
- **回归**：`theme-test.mjs`（端口 8937，隔离 data-dir）：列表/内置/用户主题、注入 link、浅色生效、刷新持久、用户主题可应用、回默认移除 link。

## CSS 分层（`@layer guard, base, theme, drawer;`）

- **为什么分层**：`web/src/styles.css` 是共享基线、主题是后加载的完整样式表，两者在同一份文档里争权重。分层重构前，能跨文件夺权的唯一手段就是 `!important`（叹号 important）：基线 218 处、主题侧 613 处（`bases/obsidian-base.css` 220、`bases/zhujian-base.css` 143、`bases/zhupi-base.css` 132、`aetheris.css` 118），主题要压住基线只能继续加码，越改越沉——典型的军备竞赛。改成显式分层 + 无层覆盖区后基线只剩 1 处（mermaid 运行时内联 style，见下），胜负由**层序**决定，叹号 important 不再是夺权工具。
- **四层职责**（顺序声明只有一处：`web/src/styles.css` 顶部的 `@layer guard, base, theme, drawer;`，早于所有层块，层序按此固定）：
  - `@layer base`：整份基线样式（`web/src/styles.css` 内容）。默认层，正常写选择器，不加 `!important`。
  - `@layer theme`：主题样式。**服务端统一下发**——`server/themes.ts` 的 `readThemeCss()` 内联展开 `@import` 后把整份文本包进 `@layer theme { … }`（只包最外层一次；递归内联的子文件原样返回，否则会变成嵌套层）。`themes/**/*.css` 源文件因此**不需要**自己写 `@layer`，也不需要 `!important`：只要写在主题里就天然压过 base。
  - `@layer drawer`：底部面板与源码管理面板（`web/src/drawer.css`，经 `@import … layer(drawer)` 引入）。它排在最后，因此能压过 base 里的同名规则，**不必靠复合类提权**；新增组件层只能追加到这个位置之后。
  - `@layer guard`：唯一活口是 mermaid——它用 d3 `.style()` 把字号写成 SVG 内联 `style`，任何普通声明都压不住，只能留这一处叹号 important（`styles.css` 末尾，写明原因）。guard 先声明，层序反转后它的 important 恒胜。别把普通样式挪进来偷懒。
- **无层覆盖区**（`styles.css` 末尾、所有层块之后）：需要盖过主题或未分层三方库（highlight.js `github-dark.css`，bundle 里后加载）的结构性复位放这里——代码行清零（同为无层后靠更高权重盖过 `pre code.hljs`）、折叠态 `.goalbar.goalbar-collapsed` 抹皮（无层一句盖住 theme 层面板皮）、xterm 视口底色（`xterm.css` 的 `#000` 会把终端底部漏成一条黑边，层内写同属性是空转）。**未分层的普通声明永远胜过任何层内的普通声明**，所以这里不需要叹号 important。分包引入的 CSS（如 `web/src/model-management.css` 经 `@import … layer(base)`）与插件样式同样必须进层，不能裸奔成无层。
- **层序规则（两个方向相反，最容易踩）**：普通声明按**层声明顺序**后者胜（`theme` > `base` > `guard`）；带叹号 important 的声明**反向**——先声明的层胜（`guard` > `base` > `theme`）。所以 guard 层的价值恰在于它**先**声明：mermaid 那一处例外放进去就能盖住运行时内联；而 base/theme 里写叹号 important 只会把自己钉死，越写越糟。另注：**未分层的样式永远胜过任何层内的普通声明**——这正是「无层覆盖区」能零提权盖住主题与 highlight.js 的原因。
- **新增样式时的规矩**：① 主题里**禁止**叹号 important，一律靠 theme 层胜出；② 基线里同层权重不够时用**复合类提权**（如 `.canvas-dropdown-item.canvas-inline-create`），不准加叹号 important；③ 要盖主题/三方库普通声明时用文件末尾**无层覆盖区**，不准加叹号 important；④ 只有运行时内联 `style`（如 mermaid）才配写，必须写明原因并收进 `@layer guard`；⑤ 主题不要再写 `#root .foo` 这类 ID 加权选择器和基线抢权重（层序已解决，残余的 ID 加权属于历史包袱，改到即删）。守卫：`tests/unit/css-layers.test.ts`（基线叹号 important ≤ 1、`themes/**/*.css` 必须为 0、层声明与 guard 位置、文档契约）。
- **视觉回归闸门**（改了任何样式都必须过）：`npm run audit:themes`（当前树截图 → `.theme-audit/current`）→ `npm run audit:diff`（与 `.theme-audit/baseline` 逐像素比对）。固定 fixture DOM（含气泡/Markdown/表格/代码/思考卡/工具卡/胶囊流/输入岛/顶栏/侧边停靠栏/快捷短语/插件图标/`hide-model-row` 紧凑模式）+ 每个主题一张图（35 个主题），单主题差异 > **0.05%** 即退出码 1。
  - 基线快照 `.theme-audit/baseline` 是「分层重构完成时」的状态（已 gitignore）。要拿**重构前**的基线只能开一个 `HEAD` 的 git worktree 再拍：`git worktree add ../baseline HEAD` → `node scripts/theme-audit.mjs --root ../baseline --out .theme-audit/pristine`。
  - 只有当差异确属「有意改进」时才允许重建基线；否则先查层序（`theme` 被 `base` 压住是最常见的错）。
- **已接受的有意差异（主题为准）**：分层后 `theme` 层恒胜 `base`，以下 4 处历史上是基线的 `!important` 赢、现在按主题样式渲染 —— 这是**定案，不是缺陷**，不要再用对齐块把它们打回旧值（zhujian/zhupi/aetheris 顶栏那组对齐块是历史特例，后续新主题姿态请以主题直出为准）：
  1. `flow` / `flow-light` / `wallpaper-flow`：`.msg-assistant` 上下 padding 取主题的 `0`（原被基线紧凑模式的 2px/4px 盖）——夹具差异 ~2.0%；
  2. `flow` / `translucent` / `transparent`：`.quick-chip.active` 取主题底色（原被基线强调底盖）——差异 ~0.5%；
  3. `aetheris`：`.chip` 圆角与 `.bar-item` 内边距取主题值；
  4. `wallpaper-obsidian`：插件图标 `.plugin-icon-svg` 颜色取主题值。

## 中央列几何（消息列与输入框永远等宽对齐）

- **唯一事实源**：`.main` 上的四个 token —— `--chat-pad`（列最小左右留白：桌面 20px / 手机 14px）、`--chat-cap`（正文阅读宽度上限 860px，也是「还剩多少余量」的参照，宽屏聊天列**不重置**它）、`--chat-rail`（提问导航条让位，桌面 48px）、`--chat-inset`（最终左右内缩，两套算法：默认 `max(--chat-pad, (100% - --chat-cap) / 2, --chat-rail)`，宽屏聊天列 `max(--chat-pad, --chat-rail, min((100% - --chat-cap) / 6, 260px))`）。消息列、输入框、goalbar、`/` 命令菜单、扩展问卷面板一律只用 `--chat-inset`（`.inputbar` 用它做左右 padding，子元素全是自适应宽度），**不允许**再出现 `max-width: 860px; margin: 0 auto` / `calc(100% - Npx)` 这类逐元素校正——两列等宽只是同一个值的两个使用点。
- **宽屏聊天列不能按视口断点判**：它是「取消上限 + 留白只吃超出上限那部分宽度的 1/6」的容器相对公式，所以任何宽度下都铺满（窄屏只留 `--chat-pad` / `--chat-rail`）。曾经的 `@media (min-width: 1860px)` 写法只在视口超宽时生效：窗口不够宽、或侧栏展开把主列压到 1200px 时，视口照样越过断点却按 260px 双侧固定留白算，正文被挤成窄条（就是「开了宽屏中间更窄」的根因）。
- **百分比基准**：`--chat-inset` 内含百分比，只在「包含块宽度 == `.main` 内容宽」的元素上使用（`.messages` / `.inputbar` / `.goalbar` / `.dialog-inline`）；fixed 浮层（文件预览的 markdown 缩放列、`/help` 面板）自成包含块，仍走定距写法。
- **滚动容器补偿**：`.messages` 带 `scrollbar-gutter: stable both-edges`，内容盒左右各被扣掉一条 gutter，所以它用 `padding-inline: max(0px, calc(var(--chat-inset) - var(--msgs-gutter)))`（外面那层 `max(0px, …)` 是防御：负 padding 会让整条声明失效、内容直接贴边）；`--msgs-gutter` 由 `web/src/scrollbar-gutter.ts` 维护——首帧前用与 `.messages` 同设置的探针给初值（必须 `overflow-y: auto` + `stable both-edges`，用 `overflow-y: scroll` 量到的是叠加层滚动条 0px，与实际占位宽度不符，这正是历史上「消息列比输入框窄 20px」的根因），`.messages` 挂载后改用真实元素实测并覆盖，窗口尺寸变化时再校一次。
- **提问导航条让位**：`qn-rail` 钉在消息区右侧 14~38px，桌面（≥641px，rail 仅此时存在）恒定预留 `--chat-rail: 48px`，左右同时加 → 两列依旧等宽、左右边缘依旧对齐；主列够宽时（居中留白 > 48px）`max()` 取原值，宽屏观感不变。恒定预留而非「有 rail 才预留」是为了避免第一条消息发出、rail 出现时整列突然缩 28px。
- **回归**：`tests/chat-column-align-test.mjs`（多视口 × 宽屏聊天列开关 × 手机，逐一比对 `.msg` / `.msg-text` / `.msg-collapsed` / `.retry-notice` / `.inputbox` / `.goalbar` / `.slash-menu` / `.dialog-inline` 的左右边缘与宽度，并断言 rail 不压消息列）。

## 前端架构分层与功能边界

前端代码按职责分层组织（详见 [`docs/proposals/frontend-architecture-optimization.md`](proposals/frontend-architecture-optimization.md)）：

- **`web/src/app/`**：应用外壳与跨功能编排（`WorkspaceShell`、通知/TTS、附件协调、工作区导航、UI 槽位与插件宿主桥），`web/src/App.tsx` 只保留顶层装配。
- **`web/src/state/`**：聊天状态单源（`chat-types`、`chat-state`、`session-cache`、分段 `chat-reducer-*` 与 `use-chat-controller`），`web/src/use-chat.ts` 作为兼容门面保持对外导出不变。
- **`web/src/features/`**：按业务域垂直切片——`settings/`、`sidebar/`、`messages/`、`composer/`，各自封装领域模型、Hooks 与子组件；门面组件（`SettingsModal`、`LeftPanel`、`Message`、`ChatInput`）只保留对外 props 契约与顶层布局。
- **`web/src/styles/`**：按领域拆分的子样式（`canvas.css`、`device-center.css`、`device-groups.css`、`file-preview.css`、`mcp.css`、`inspector.css`、`plugin-manager.css`、`installed-plugins.css`、`scm.css`、`scheduler.css`、`template.css`、`prompt.css`、`smart.css`、`engine.css`、`tpl.css`、`dsh.css`、`preset.css`、`skills.css`、`toolflow.css`、`providers.css`、`question-card.css`、`slash-menu.css`、`terminal.css`、`sidebar.css`、`settings.css`、`icon-editor.css`、`topbar.css`、`messages.css`、`composer.css`、`quick-ask.css`、`workspace.css`、`dialogs.css`、`browser.css`、`plugins-ui.css`、`sound.css`、`attachments.css`、`statusbar.css`、`plan-board.css`、`present.css`），统一通过 `web/src/styles.css` 顶部的 `@import "./styles/..." layer(base);` 显式入层，不破坏 `@layer guard, base, theme, drawer;` 层序。
- **守卫**：
  - `tests/unit/frontend-arch-guard.test.ts`：存量巨型文件行数棘轮（只许降、不许升）。
  - `tests/unit/frontend-boundaries.test.ts`：冻结 `web -> server` 运行时导入 allowlist（禁新增、清陈旧），禁止 `features/` 与 `components/` 反向依赖 `app/` 或 `App.tsx`，并校验 `./styles/` 子样式必须带 `layer(...)`。
