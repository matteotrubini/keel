# Canvas 协同：编辑版本、运行与产物

画布入口是 `web/src/components/canvas/CanvasStudio.tsx`，独立 WebSocket 在 `canvas-client.ts`。服务端协议单源为 `server/core/runtime/protocol.ts`；`canvas-dispatch.ts` 处理用户请求，`canvas-agent-tool.ts` 提供 AI 编辑和调试入口。两者共用存储及调度器。

## 本地化

Canvas 界面与内置模板的展示文案在 `web/src/i18n/messages/canvas/`，后端系统状态和日志在 `canvas-runtime/`；两个模块均维护全部 14 种语言，共用全局翻译运行时。后端广播消息 key 与参数，由各浏览器按自己的当前语言渲染；用户内容和 AI 回复保留原文。字典维护、兼容字段与同步流程见 [`i18n.md`](i18n.md)。

Pstack 技能目录同理只存一份内容：正文、描述、图标、分类在 `server/canvas/pstack-skills-content.ts`；服务端视图 `server/canvas/pstack-skills-data.ts` 只补中文名，前端视图 `web/src/components/canvas/pstack-skills-data.ts` 只补 i18n 名称键。新增技能改内容层加两份标签，守卫见 `tests/unit/canvas-pstack-skills.test.ts`「Pstack 技能内容单源」。

## 对话调用与引用

输入框 `@` 候选包含保存的画布工程，可用 `@画布`、`@canvas`、`@工作流` 或名称检索。列表通过当前聊天连接请求，不缓存跨项目列表；选中后发送 `mode: "canvas"` 附件，`path` 保存稳定 graphId。引用不会启动工作流，也不作为工作区文件读取。

服务端验证工程存在后注入精简 `<canvas-ref>`，模型先通过 `canvas` 的 `get` 读取最新配置，再根据用户要求调用 `run_all`、`stop` 或 `get_log`。pi 会话在延迟加载开启时对捕获的目标 session/Conversation 加载现有工具，保留开关、预设和权限门控；工具不可用时显示提示，不自动放宽权限。

## 编辑与保存

`CanvasGraph.rev` 只随拓扑保存增加，运行进度不推进编辑版本。保存带 `baseRev` 与 `requestId`；服务端成功回执才确认保存。冲突返回 `canvas_error/rev_conflict` 和权威图，不能用旧图覆盖或把冲突当成功。

拓扑保存保留磁盘上的节点、边运行字段和 `graph.run`，避免旧浏览器快照抹掉进度。运行态保存仅合并相同 ID 的运行字段，不能回滚节点配置、重建已删除图。画布载入响应绑定请求；其他图的广播不得切换当前工程。草稿与日志都按 graphId 隔离。

`canvas-validation.ts` 校验节点、边、枚举、唯一性、端点、大小及正向无环；受限返工边不参与前向环判断。导入和 AI 修改也必须经过校验。工具 details 保持在 64KB 以下，大图可通过文字结果取回。

画布工具动态返回文案的 `pick()` 必须显式传入插值变量，键名与语言包 `serverStrings` 的 `{表达式}` 槽位逐字一致（如 `"card.title"`、`"nodes.length"`），避免向用户返回未替换的占位符。

## 定时触发

内置定时任务支持 `target: "canvas"` 与稳定 `graphId`，面板和 `schedule` 工具共用存储及 cron/间隔/单次规则。未指定目标的旧任务继续执行对话。保存画布任务前校验工程存在和图结构；触发时重新读取最新配置，传入任务 prompt 与 cwd 作为本轮输入和运行根，不改变节点各自的引擎或模型。

`canvas-scheduled-task.ts` 复用同一个 `CanvasOrchestrator.runAll`，等待该轮执行结果并在任务历史中保存 graphId/runId。人工审批暂停、阻塞、错误、取消、删除或运行被替换均不得报告完成；同一工程的运行与等待审批状态由调度器统一拒绝重入。画布删除后定时任务会失败，不会复活 default 工程。单次任务消费由 `SchedulerStore` 统一持久化，记录失败仍推进内存状态，防止每个 tick 重复执行。定时任务的预算到点 / 停机中止走 `stopAll()`（与人工「停止」同一支），所以「超时」是真的把图停下，不只是调度器自己不等了。

## 事件触发与无人值守

时间触发仍只归 `SchedulerStore`。画布另有 `webhook`、`watch`、`poll` 三类事件源，真值存储在 `<dataDir>/canvas/triggers.json`，由 `canvas-trigger-store.ts` 通过 `openVersionedDoc` 读写；版本或形状不认识时保留原文件并拒绝写入。源保存图 ID、本地运行根、检查间隔、合并策略、有界重试和运行态；凭据只存 SHA-256，列表与广播永不返回 token 原文。

- `canvas-hooks.ts` 只处理精确的 `GET|POST /api/canvas/hooks/:triggerId`，在全局口令闸门之前自行验证 webhook token；`/api/canvas/**` 的其余路径仍走主认证。POST body 上限 64 KiB，`Idempotency-Key` 优先，否则按去掉 token 的载荷取指纹；重放返回上次 runId。
- `canvas-trigger-poller.ts` 是 `kind: "boot"` 的 `canvas-triggers` 执行者，30 秒单循环评估，不重叠。watch 只扫本机目录、不跟随符号链接、单次最多 5000 项；首次扫描建立基线，之后按路径/大小/mtime 或内容哈希去重。poll 支持 HTTP 状态、HTTP JSON、文件存在和文件大小条件，只在状态变化且新状态满足条件时触发。HTTP 探测走 `safeFetch`，默认阻断私网与元数据地址。
- `canvas-triggers.ts` 是事件唯一运行入口：重读并校验最新图，按图 FIFO（上限 32）执行，支持 queue/drop/latest。触发输入挂在 `CanvasRun.input`，根节点保留自己的 instruction，并追加独立 `[Trigger input]` 块；不改变定时任务原有 prompt 覆盖语义。事件只从图根启动。
- 运行结束重新读盘核对 runId 与状态，删除、替换、审批暂停或取消都不记成功。评估失败按源配置退避，超过次数自动停用；`runtime.history` 留 20 条，去重记录留 200 条/7 天。健康快照进入 `/api/health` 的 `canvas-triggers` 执行者。

画布工具栏与 `cron`/`webhook` 锚点节点可打开触发器面板；`cron` 使用现有定时编辑器，`webhook` 绑定事件源。锚点本身只传递事件输入，不自行创建定时器或监听目录。

## 语音节点与媒体

`speech` 是确定性节点，`config.mode` 分 `stt`/`tts`，provider/model 放扁平 `config`，不扩展 LLM `CanvasEngineId`。STT 走 `server/stt-service.ts` 的宿主注册表；`voice-input` 在服务端激活时注册 `voice-input-local` 与 `voice-input-remote`，远端沿用插件的 OpenAI 兼容基址、密钥和原始模型 ID，可填 OpenRouter 兼容端点。插件缺失、运行时未安装或端点不兼容时节点明确失败，不静默切换引擎。无人值守调用禁止临时安装依赖。

TTS 直接复用 `ttsService.synthesize()`，不新建合成队列或凭据目录。节点可校验引擎实际返回格式，但不承诺转码；语速、音色和引擎选择沿用 TTS 中心契约。

音频产物写入 `<dataDir>/canvas/media/<graphId>/<runId>/`，`CanvasArtifact.media` 记录路径、MIME、字节数、SHA-256 和可选时长/转写文本。STT 读取上游媒体、显式工作区路径或 watch 输入文件；下游仍只接收文本交接，但编排器自动把 `[audio] <path> …` 附到交接文本，保持原 DAG 数据通道。浏览器只能通过认证后的 `/api/canvas/media/:graphId/:runId/:file` 下载，路径规范化后限制在媒体根内。取消或删除后不得继续写媒体、发布产物或派发下游。

## 每轮执行

`CanvasGraph.run` 记录运行 ID、起始图版本、开始/结束时间与范围。节点的 runId、attempt、artifact 和实际引擎/模型属于运行态；边的激活、交接及返工计数也须持久化。

调度按本轮激活边判断前驱就绪。未选分支标 skipped，避免分支汇聚等待永不执行的节点。审批批准与驳回有独立边；返工有次数边界，不能将 reject/review/loop_back 当普通完成边无条件触发。停止和删除撤销运行代次，跨 await 后必须检查取消与身份，旧执行不得清除新执行或继续派发。

服务启动调用 `markInterruptedCanvasRuns`，把磁盘遗留的 running/queued 标成 paused，并记录中断原因；磁盘运行标签不能代表真实引擎仍存在。恢复通过明确重跑完成。

`cron`/`webhook` 是触发源锚点，只直通事件输入；`memory`/`loop` 等尚无确定性执行器的角色不得伪装成功。引擎或模型不可用应明确失败；不能在界面仍显示原配置时静默替换。

## Git 隔离与产物

`canvas-workspace.ts` 提供 prepare/capture/cleanup 三个 Canvas 边界，共享的异步 Git、路径和工作树身份校验、scratch index 快照与补丁原语位于 `server/workspace-handle.ts`。设备代码任务通过独立的 `device-center/task-workspace.ts` 适配相同原语，不借用 graph/run/node 身份；协议与证据约束见 [`device-collaboration.md`](device-collaboration.md#21-版本化契约与代码任务)。Canvas 的类型、产物层语义和公开 API 继续由本适配层维护。隔离目录位于 dataDir/canvas/workspaces/graph/run/node-attempt；使用 detached worktree，保留原 cwd 子目录。不会 reset 用户分支、自动 commit 或合并主树。

隔离要求本地 Git 和干净源基线；不支持的 SSH/非 Git 隔离、脏基线、路径逃逸、创建失败均明确报错，不回落为共享目录。dataDir 必须在源仓库外。

节点产物用临时 Git index 生成树和 binary patch，覆盖 tracked、删除和非 ignored 新文件；不修改用户 index。产物层包括 SHA-256、统一 baseline 和来源，按顺序去重共同祖先。下游有上游隔离产物时，即使 useWorktree=false，也在集成 worktree 应用上游层；冲突停止并保留工作区。QA 验证的因此是组合产物。

`CanvasArtifact` 保留完整交付正文与 workspace 证据，短摘要仅用于阅读。待采纳 patch 与工作区保留供用户检查，不自动写回主分支。清理是显式且非强制的，只清理干净、未产生额外提交的隔离目录，不删除产物。

## 验证

相关单测以 `canvas-*` 命名，覆盖保存确认/冲突、断线丢 ACK 后核对恢复、运行态不覆盖拓扑、删除迟到完成、分支汇聚、审批返工与产物继承、模板与导入、交互纯算法、临时 Git 仓库产物集成。触发器另覆盖版本化存储拒写、幂等重放、FIFO 排空、watch 基线/内容去重、poll 上升沿、精确 Webhook 认证与媒体下载；语音节点覆盖 TTS→STT 下游传递、取消 fencing 与缺失引擎诊断。测试不得使用用户画布、真实模型或修改用户仓库。

`node tests/canvas-browser-test.mjs` 使用 `tests/lib/ensure-build.mjs` 与 Chrome 探测器，自起隔离服务验证首屏工程加载、保存 ACK 与草稿清理、Portal 菜单、零 token 条件汇聚、后台运行不切图，以及 390px 窄屏布局。截图写入 `.artifacts/canvas/`。真实引擎与真机触屏体验仍需另外验证。
