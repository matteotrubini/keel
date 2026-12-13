# 单源收口清单（同一能力只留一份实现）

> 一次系统性审计 + 分批修复的执行清单：哪些「同一能力」还有第二份实现、是否**已经**分叉、按什么顺序收、每批的守卫是什么。
> 判据与豁免见 §一；修复进度在 §六 滚动更新（打完勾的条目不要删，它们是后续回归的依据）。

## 一、判据：什么算「缺单源」

**同一能力**：两处以上在回答同一个问题、守同一条不变量——同一句判定、同一个上限常量、同一份词表、同一份映射。
**缺单源**：这两处各自维护它，且改一处不会带动另一处（要么现在就已经不一致，要么下一次改动必然漏）。

不算重复（豁免，别报也别改）：

- `server/X.ts` 里 `export * from "../server/core/runtime/X.js"` 的纯 re-export shim；
- 各引擎 driver 实现同一个**冻结端口**（`BaseAgentDriver` / `AgentEventSink` / `EngineService` 的签名）——那是端口，不是第二份业务实现；
- `locales/*.json`、`web/src/i18n/messages/**` 词典；
- `tests/**` 的替身与夹具；
- `bin/lib/*.mjs` 这类由 `scripts/lib/bin-mirrors.mjs` 生成的镜像件（生成物，靠 `bin-mirror` 守卫防漂移）；
- 语义不同的同名概念（例：`quick-ask-context.ts` 的 2MB 是「随手问读文件上限」，与「内联图片 2MB」不是同一条）。

**顺带修的真 bug**（审计中撞见、与单源同因）：设置缺省值绕过了环境变量（`KEEL_SUBAGENT_AUTO_WAKE_MAX_TURNS` 对新建客户端无效），见批次 A。

## 二、P0：已经分叉（会产生错误行为）

| #   | 能力             | 多份实现                                                                                                                                                                                                                         | 现在的后果                                                                                                                                                                        | 归一方向                                                                        | 状态      |
| --- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------- |
| A   | 设置项缺省值     | `settings-schema.ts:371` `retryMaxAttempts: 3` / `:309` `codemodeInlineBudget: 3000` / `:320` `keepRecentMessages: 15` / `:329-330` skills 两项 / `:368` `subagentAutoWakeMaxTurns: 5` vs `settings-normalize.ts` 的 `DEFAULT_*` | 老配置缺字段：新建客户端得 3、归一化路径得 6（`DEFAULT_RETRY_MAX_ATTEMPTS`）；且 `subagentAutoWakeMaxTurns: 5` 是**裸字面量**，新建客户端不认 `KEEL_SUBAGENT_AUTO_WAKE_MAX_TURNS` | schema 的默认对象一律引用 `settings-normalize.ts` 导出的 `DEFAULT_*` / 默认函数 | ✅ 批次 A |
| B   | 内联图片上限 2MB | web：`image-paste.ts:9`、`use-chat-attachments.ts:377`、`ImageLightbox.tsx:253`；server：`attachments.ts:181/190/496/591`、`core-attachments-adapter.ts:38`                                                                      | 只改一侧时「端口已落盘返 hash，消息构造仍按 >2MB 跳过」，用户拿不到图且提示里的阈值是假的                                                                                         | `shared/` 一条常量，web + server 全引                                           | ✅ 批次 B |
| C   | 设备任务状态词表 | `device-center/store.ts:256` `isTerminal` vs `relay.ts:1499` 手抄数组 vs `hub.ts:3762` 再抄一遍                                                                                                                                  | 加一个终态（如 `canceled`）后 relay/hub 会丢掉设备的最终结果帧，任务永不收尾                                                                                                      | 词表与判定只在 `store.ts`（`TaskStatus` 旁边）导出一处                          | ✅ 批次 C |

## 三、P1：现在一致，但改一处必漏

| #   | 能力                          | 多份实现                                                                                                                                                                                                                                                                                                                               | 漂移后果                                                                                           | 状态      |
| --- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------- |
| D1  | 时长格式化                    | 单源 `web/src/tool-time.ts:3`；`features/toolcall/toolcall-helpers.ts:14` 整段复制（同文件 `:3` 又 import 单源版并起别名），`ToolCallBlock.tsx:76` 把副本再导出                                                                                                                                                                        | 改单源不会改到工具卡；两套格式早晚不一致                                                           | ✅ 批次 D |
| D2  | 界面语言存储键                | `web/src/i18n.tsx:12` 与 `web/src/ui-locale.ts:5` 各写 `"pi-web-ui:lang"`（后者另有私有 `readSavedLocale`）                                                                                                                                                                                                                            | 换键/加版本前缀时口令页读不到语言，静默回落 `navigator.languages`                                  | ✅ 批次 D |
| D3  | 叠栈浮层 z-index              | 单源 `web/src/overlay-stack.ts:20` `OVERLAY_STACK_BASE = 100000`；仍写死：`Dropdown.tsx:332` 9999、`ModelPickerModal.tsx:54` 1200、`settings/SkillsTab.tsx:467` 1200                                                                                                                                                                   | 守卫只扫 CSS，扫不到 JSX 字面量 → 叠栈顺序已可能错                                                 | ✅ 批次 D |
| D4  | 子代理完成通知的辨识串        | 单源 `server/core/runtime/subagent-notices.ts:57` `SUBAGENT_NOTICE_HEADER`；`web/src/features/messages/message-helpers.tsx:129` 硬编码中文串 + 另造英文串；死格式化器 `server/subagent-notify.ts:50` 第三串                                                                                                                            | 渲染器一旦本地化，通知会被当成裸 user 消息（不折叠、不套样式、安静模式藏不掉）                     | ✅ 批次 D |
| E1  | 插件**代码目录**              | 单源 `server/plugin-paths.ts:23` `pluginCodeDir()`；直构 `join(dataDir,"plugins",id)`：`plugin-bundled.ts:13/62`、`plugin-updater.ts:40/79`、`plugin-installer.ts:66`，以及 `join(dataDir,"plugins")` 在 `plugin-updater.ts:281`、`dispatch-plugin-handlers.ts:445`                                                                    | 目录规则一改，物化/更新/安装/列举各走各的                                                          | ✅ 批次 E |
| E2  | bash 默认超时（模型可见文案） | 单源 `server/core/runtime/adapters/tools/bash-timeout.ts` `DEFAULT_BASH_TIMEOUT_SEC = 120`；文案里写死 `120`：`server/tool-prompts.ts:12`、`:17`                                                                                                                                                                                       | 改默认值后提示词对模型撒谎                                                                         | ✅ 批次 E |
| F   | 路径归一键                    | 单源 `server/core/runtime/projects-schema.ts:52`；本地副本 `app/connection-init.ts:218`（同名）、`app/session-delete.ts:32` `normalizeForCompare`、`domains/bots/refs.ts:27` 自制大小写比较                                                                                                                                            | SSH/盘符/尾斜杠在副本下比出不同键 → 会话去重、Bot 私聊复用、草稿共用、删转录保护各自漏判           | ✅ 批次 F |
| G1  | 上下文占用百分比              | `server/universal/universal-session.ts:1031`（`applyContextUsage`，注释自称唯一写法）vs `:1219`（`nextSnapshotState` 重算）                                                                                                                                                                                                            | 压缩/换窗口后「库里的百分比」与「帧里的百分比」可能不同                                            | ✅ 批次 G |
| G2  | 版本号比较                    | **8 份**：`server/update-check.ts:14`（只比 3 段数字，预发布被 `parseInt` 吃掉）、`server/plugin-updater.ts:156`（完整预发布序）、`server/sdk-origin.ts:143`、`desktop/runtime-manifest.ts:227`、`desktop/kernel-upgrade.ts:53`、`scripts/lib/npm-version.mjs:7`、`scripts/ensure-latest-engine.mjs:40`、`bin/lib/cli-upgrade.mjs:119` | `1.0.0-rc.1 → 1.0.0` 在插件更新判「有新版」、在 webui/引擎更新判「相等」→ 预发布版永远升不到正式版 | ✅ 批次 G |
| G3  | 出帧闸（★ 声明失真）          | AGENTS 标 ★ `server/snapshot-channel.ts`，但 `server/core/runtime/domains/snapshots/{publisher,snapshot-plan,content-key}.ts` 是另一套，`content-key.ts:14` 注释自认「与 server/snapshot-channel 逐字对齐」                                                                                                                            | 任一侧改内容键/截断口径 → 静默多推或少推帧                                                         | ✅ 批次 O |

## 四、P2：冗余与待核（证据在，未逐行比对）

| #   | 能力                                | 位置                                                                                                                                                                                   |
| --- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | 思考档位词表（8 份）                | `server/universal/driver-base.ts:232`、`universal-session.ts:367/724/1253`、`durable/durable-models.ts` ×4；keel 侧已有 `THINKING_LEVELS`（`subagent-templates.ts:8`）                 |
| P2  | 图片扩展名 → MIME（3 份）           | `server/attachments.ts:111`、`server/text-sniff.ts:182`、`server/index.ts:1223`（pptx 媒体接口）                                                                                       |
| P3  | 工作区遍历排除名单（4 份）          | `server/files-service.ts:139`（`IGNORED_ENTRIES`）、`:708`（watcher 只认两项）、`:1599`（`IGNORED_ENTRIES_WIN`）、`:1678`（远程 `find -prune`）                                        |
| P4  | 延迟加载划分                        | `server/core/runtime/tool-catalog.ts:506` 自注「单源」，`lazyLoadingDisabledTools` 之外的调用方未全部走它                                                                              |
| P5  | HTTP 失败回执                       | `web/src/api-client.ts` 的 `readApiFailure`；手写兜底在 `GroupRouterSettings.tsx:47`、`GroupWorkItems.tsx:78`、`GroupBotPresets.tsx:16`、`LocaleModal.tsx:17/37/57`、`quick-ask.ts:96` |
| P6  | 剪贴板                              | `web/src` 十余处直调 `navigator.clipboard`，`DevicePanel` / `GroupWebhooks` 各自写了 `copyText`                                                                                        |
| P7  | 画布主题色兜底                      | `web/src/styles.css:547` `--accent: #8b5cf6`，但 `CanvasNodeCard.tsx:417-419`、`CanvasTypes.ts:22-23`、`CanvasSvgEdges.tsx:87/215` 写死另一支紫 `#a855f7`                              |
| P8  | 引擎服务 `activeConversations` 口径 | `server/universal/universal-service.ts`「全对话活回合」vs `server/durable/durable-agent-service.ts`「当前对话在跑」（与 §五 席位脚手架同源）                                           |

> **P1 / P2 / P3 已在批次 I 收口**，**P5 / P6 / P7 已在批次 K 收口**（HTTP 失败回执 / 剪贴板 / 画布主题色）；**P4 已在批次 L 收口**，K1 的遗留手写回执也已清零；只剩 P8（死模块清理）与 §五 的闸合并。

## 五、结构性重复：单独立项，不按本清单逐条修

这几处是**架构层**的重复，改法要求先定归属层（谁拥有这份能力、谁能 import 谁），不适合混在小修里：

1. **出帧闸两套**（✅ 已收口，见 §六 批次 O）：内容键 ✅ 批次 J、决策表 ✅ 批次 N，最后把**闸本体 + 帧组装 + 每 sink 基线**并入 `server/core/runtime/domains/snapshots/channel.ts`；`server/snapshot-channel.ts` / `server/snapshot-sinks.ts` 只剩 re-export。pi 与通用引擎现在走同一份 `SnapshotSinkSet`。
2. **`universal` / `durable` 席位脚手架**（✅ 已收口，见 §六 批次 H）：`server/universal/universal-service.ts`（301 行）与 `server/durable/durable-agent-service.ts`（260 行）方法名与顺序几乎逐行相同，且**已经分叉**：
   - `detach(clientId, send?)`：universal 无 `send` 时 `dispose()` + 摘除；durable 永不清理（幽灵席位）；
   - `applyPluginMarkers()`：durable 是空实现（`durable-agent-service.ts:246`），插件标记变更后不 `pushSettings()`。
     归一：抽 `engineSeatService`（或 durable 继承 universal 的基类），只留 `driverFactory` / `store` / `engine` 三个参数。
3. **版本比较 8 份（G2）**（✅ 已收口，见 §六 批次 G）：横跨 `bin/`（生成镜像件）、`scripts/`（.mjs，需能被 bin 复用）、`desktop/`（壳）、`server/`（服务端）四个构建边界。动手前先定语义基线（`plugin-updater` 的完整 semver 序），再决定共享件放 `shared/`（web/server/desktop 可用）还是 `bin/lib/`（bin/scripts 可用）。

## 六、执行记录

> 每批的「实际改动 + 守卫 + 行为变化」都记在这里。⚠️ 标记是**有意的行为变化**，不是回归。

### 批次 A：设置项缺省值（P0）✅

- 单源：`server/core/runtime/settings-normalize.ts`（它本来就是「归一化 + 缺省值」的主场，几乎所有读路径已经走它）。
- 改动：`settings-schema.ts` 的 `DEFAULT_DARK_MINIMAL_SETTINGS` 改为引用 `DEFAULT_CODEMODE_MODE` / `DEFAULT_CODEMODE_INLINE_BUDGET` / `DEFAULT_KEEP_RECENT_MESSAGES` / `DEFAULT_SKILLS_*` / `DEFAULT_RETRY_MAX_ATTEMPTS` / `defaultSubagentAutoWakeMaxTurns()`。
- ⚠️ 行为变化：**新建**客户端的模型报错重试 3 → 6（与既有归一化路径一致；老配置不受影响）；`KEEL_SUBAGENT_AUTO_WAKE_MAX_TURNS` 对新建客户端开始生效（之前被裸字面量 `5` 盖掉）。
- 守卫：`tests/unit/settings-defaults-single-source.test.ts`。

### 批次 B：内联图片 2MB 上限（P0）✅

- 单源：`shared/payload-limits.ts` 的 `MAX_INLINE_IMAGE_BYTES` / `MAX_INLINE_IMAGE_MB`；服务端经 `server/payload-limits.ts` 再导（服务端仍只有一个 import 面）。
- 改动：`web/src/image-paste.ts`、`web/src/app/use-chat-attachments.ts`、`web/src/components/ImageLightbox.tsx`、`server/attachments.ts`（4 处 + 2 条提示文案改为插值）、`server/core-attachments-adapter.ts`。
- 守卫：`tests/unit/payload-limits-single-source.test.ts`（这五个文件不许再出现 `2 * 1024 * 1024`；`quick-ask` 与 `MAX_PATH_IMAGE_BYTES` 是别的语义，明确不合并）。

### 批次 C：设备任务状态词表（P0）✅

- 单源：新增 `server/device-center/task-status.ts`（纯常量 + 纯函数，store / relay / hub 都引它，不成环）：`TASK_STATUSES`、`REPORTABLE_TASK_STATUSES`、`TERMINAL_TASK_STATUSES`、`isTaskStatus` / `isReportableTaskStatus` / `isTerminalStatus`。
- 改动：`store.ts` 的 `TaskStatus` 与 `isTerminal` 改为从单源导出；`relay.ts` 的帧校验 + 收尾判定、`hub.ts` 的帧校验全部改调判定函数（relay 里收窄后的 status 先取一份局部常量，避免闭包里丢窄化）。
- 守卫：`tests/unit/task-status-single-source.test.ts`。

### 批次 D：web 四小件（P1）✅

- D1 `formatDuration`：删 `toolcall-helpers.ts` 的副本与 `ToolCallBlock.tsx` 的转发导出；`CodemodeCard.tsx` 改从 `tool-time` 取；`tests/unit/format-duration.test.ts` 改为 import 单源。
- D2 语言键：`ui-locale.ts` 导出 `LANG_STORAGE_KEY` / `readSavedLocale()` / `saveLocale()`，`i18n.tsx` 只调用（cookie 优先的顺序保留在 i18n）。
- D3 z-index：`Dropdown`（portal 菜单）、`ModelPickerModal`、`SkillsTab`（技能详情模态）改 `useOverlayZIndex()`。
- D4 通知辨识串：web 改为 import `SUBAGENT_NOTICE_HEADER`；**另加** `LEGACY_SUBAGENT_NOTICE_HEADER_EN`（历史英文标题只用于识别，旧转录里还有），两份标题都只由单源提供。随之删掉 i18n allowlist 里一条已不存在的硬编码文案。
- 守卫：`tests/unit/web-single-source.test.ts`（D1/D2/D3）、`tests/unit/subagent-notice-single-source.test.ts` 增加「前端只能引常量」；`i18n-hardcoded-guard` 的 allowlist 同步收缩。

### 批次 E：插件代码目录 + bash 超时文案（P1）✅

- E1：`plugin-paths.ts` 补 `pluginsRootDir()`，`pluginCodeDir()` 走它；`plugin-bundled`（2 处）、`plugin-updater`（2 处 + 根目录）、`plugin-installer`、`dispatch-plugin-handlers` 全部改引。
- E2：`tool-prompts.ts` 的 guideline 与 `timeout` 参数说明改为 `${DEFAULT_BASH_TIMEOUT_SEC}` 插值。
- 守卫：`tests/unit/plugin-path-single-source.test.ts`（同时钉住文案里不再出现 `defaults to 120s` / `default 120;`）。

### 批次 F：路径归一键（P1）✅

- 删 `app/connection-init.ts` 的同名本地 `normalizePathKey`、`app/session-delete.ts` 的 `normalizeForCompare`、`domains/bots/refs.ts` 的 `sameWorkspace` 自制比较，全部改引 `projects-schema.normalizePathKey`（顺带获得 `ssh://` 与盘符尾斜杠的归一）。
- 守卫：`tests/unit/path-key-single-source.test.ts`（`server/core/runtime` 下只许有一个定义）。

### 批次 G：上下文百分比 + 版本比较（P1）✅

#### G1 上下文占用百分比

- 单源：新增 `server/core/runtime/context-usage-percent.ts` 的 `contextUsagePercent(tokens, contextWindow)`（取整 + 夹 0..100，拿不到就 `null`）+ `ContextWindowSource` 类型。
- 改动：`server/core/runtime/adapters/sdk/session-stats.ts`（pi 侧原本是**不取整、不夹 100** 的 `(tokens / window) * 100`）、`server/universal/universal-session.ts` 的 `applyContextUsage` 与 `nextSnapshotState`；`contextWindowSource` 现在只在 `applyContextUsage` 落一次（出帧只把窗口换成当前模型的窗口，来源读已存值）。
- ⚠️ 行为变化：pi 引擎底栏的上下文百分比从「可能带小数/超过 100%」变成「整数且封顶 100」，与通用引擎、与前端自身取整一致。
- 不做：客户端 `ContextUsage.tsx` / `BarStatusItems.tsx` 自己算百分比是**另一条不变量**（分母是「软上限与窗口取小」），不并。
- 守卫：`tests/unit/context-usage-single-source.test.ts`。

#### G2 版本号比较（8 → 1）

- 单源：新增 `shared/version-compare.ts`（`compareVersions` / `isNewerVersion` / `parseSemver`），语义基线取 `plugin-updater` 的**完整 semver 序**；`bin`/`scripts`（纯 .mjs）走生成镜像件 `bin/lib/version-compare.mjs`（已登记 `scripts/lib/bin-mirrors.mjs`，`npm run gen:bin-mirrors` 生成，`bin-mirror` 守卫逐字节比对）。
- 改动：`server/update-check.ts`、`server/plugin-updater.ts`、`server/sdk-origin.ts`、`desktop/runtime-manifest.ts`、`desktop/kernel-upgrade.ts` 全部改为「import 单源 + 保留原导出面」；`scripts/lib/npm-version.mjs`、`scripts/ensure-latest-engine.mjs` 引镜像件；`bin/lib/cli-upgrade.mjs` 只留一层**严格包装**（`keel upgrade` 对非法 semver 仍要报错）。
- ⚠️ 行为变化（这次的**目的**）：
  - `1.0.0-rc.1` 不再被判成等于 `1.0.0`：桌面运行时防降级闸门允许 rc → 正式版升级（原来会拒绝，预发布版永远升不上去）；
  - `server/update-check` / `engine-update` / `sdk-origin` 的「是否有新版」对预发布版给出正确结论；
  - `tests/unit/desktop-runtime-manifest.test.ts` 里原来钉住旧语义的断言已改为 `-1` 并注明原因。
- 守卫：`tests/unit/version-compare-single-source.test.ts`（语义词表 + 「仓里只有单源/镜像/CLI 严格包装三处实现」+ 五个导出面语义一致）、`tests/unit/bin-mirror.test.ts`（镜像逐字节）。

### 批次 G 验证

- `npm run typecheck`：6 个 tsconfig 零错误；`oxlint` 改动文件零 error。
- 定向：`version-compare-single-source` / `context-usage-single-source` / `bin-mirror` / `cli-upgrade` / `npm-version-check` / `desktop-runtime-manifest` / `desktop-kernel-upgrade` / `update-check` / `sdk-origin` / `plugin-updater` / `keel-package` 全绿。
- 全量 `npx vitest run`：**15519 passed / 9 failed**，失败的就是那 9 条缺外部 CLI 的环境用例（与批次 A–F 基线一致），无新增回归。

### 踩到的边界（留给后来人）

- 新模块命名会撞 `tests/unit/keel-package.test.ts`：`server/core/runtime/<x>.ts` 若在 `server/<x>.ts` 已有真实现，会被判成「两套实现」。所以百分比模块最终叫 `context-usage-percent.ts`（`server/context-usage.ts` 是**上下文 token 估算**，另一件事，别合并）。
- `bin`/`scripts` 是纯 .mjs，**不能直接 import TS**：新共享件必须登记到 `scripts/lib/bin-mirrors.mjs`，再 `npm run build:server && npm run gen:bin-mirrors` 生成镜像件；改单源后忘了重新生成，`bin-mirror` 守卫会红（这正是它存在的意义）。

### 批次 H：引擎席位脚手架（结构性 P0）✅

- 单源：新增 `server/universal/engine-seat-service.ts` 的 `EngineSeatService`（`implements EngineService`）：一个客户端一个 `UniversalSession`、attach/detach、Socket 计数、静默/恢复、席位接管、插件钩子（agentTools / commandCatalog / markers）、`serviceStatus`、`activeConversations`、`getCapabilities`、`getMessagesOfConversation`、`refreshBackgroundServers`。
- 两个引擎变成**只声明差异**的薄子类（313 行二人转 → 313+40+35）：
  - `server/universal/universal-service.ts`（40 行）：`engine ?? "claude"` + 注入的 `driverFactory`（默认 Mock）+ `DEFAULT_UNIVERSAL_CAPABILITIES`；
  - `server/durable/durable-agent-service.ts`（35 行）：`engine: "durable"` + `DurableAgentDriver` + `DEFAULT_DURABLE_CAPABILITIES`。
- 一并收掉的四处分叉（都是 durable 侧缺的，统一按 universal/字段语义的口径）：
  1. `detach(clientId, send?)`：无 `send` = 整个席位下线（dispose + 摘除），两个引擎同一语义（durable 原来永不清理 → 幽灵席位）；
  2. `applyPluginMarkers()`：两个引擎都重推设置（durable 原来是空实现）；
  3. `activeConversations()`：统一数「有活回合的对话」（durable 原来数「在跑的席位」，一个席位多条对话只算 1）；
  4. durable 补上 `getMessagesOfConversation()` 与 `getCapabilities()`（原来缺失 → 历史读取与引擎能力帧拿不到）。
- `refreshBackgroundServers()` 统一为都推一次 bg 服务表（universal 原来空实现；同一 session 类，幂等）。
- 守卫：新增 `tests/unit/engine-seat-service-single-source.test.ts`（两个引擎都继承基类、不再自己写席位方法、无 `send` 的 `detach` 真下线、无席位时能力集正确、统计口径唯一）；`tests/unit/engine-service-single-source.test.ts` 的「显式对契约表态」改为「直接 implements 或继承实现了它的基类」，并补一条钉住基类自己 `implements EngineService`。

### 批次 H 验证

- `npm run typecheck`：6 个 tsconfig 零错误；`oxlint` 三个改动文件零告警。
- 定向：`engine-seat-service-single-source` / `engine-service-single-source` / `engine-interface-conformance` / `engine-layout-and-model-isolation` / `engine-hot-switch` / `engine-owner-route` / `engine-capabilities` / `universal-agent` / `durable-engine` / `durable-projects-sessions` / `codex-engine-wiring` / `core-engine-plugin-hooks` / `core-domain-engine-extras(+-host)` / `core-app-engine-elsewhere` / `cross-engine-queue` / `conversation-import` / `delete-project-sessions` 全绿（共 88 条）。
- 全量 `npx vitest run`：**15523 passed / 9 failed**，仍是那 9 条缺外部 CLI 的环境用例，无新增回归。

### 批次 I：静态词表三件套（P2/P3）✅

#### I1 思考档位词表（12 份 → 1）

- 单源：新增 `server/core/runtime/thinking-levels.ts`（`THINKING_LEVELS` / `ThinkingLevel` / `isThinkingLevel`）；`server/core/runtime/subagent-templates.ts` 改为再导（旧 import 面不变）。
- 改动：`server/universal/driver-base.ts`、`drivers/agy.ts`（`THINKING_ORDER`）、`universal-session.ts`（收窄顺序 + 两处 fallback）、`server/durable/durable-models.ts`（4 处）、`server/model-admin.ts`（删本地词表与 `ThinkingLevel` 别名）、`server/slash-commands.ts`、`server/device-center/group-router-runtime.ts`（改 `isThinkingLevel`）、`web/src/thinking-levels.ts`（`THINKING_VALUES` 再导）、画布两处 `availableThinkingLevels`。
- **不动**：Bot 草案（6 档）、模型管理默认（5 档）、quick-ask（6 档）、群组路由校验（6 档）这些**子集**——它们是刻意的产品选择，不是同一份词表。
- 守卫：`tests/unit/thinking-levels-single-source.test.ts`（全量 7 档只许出现在单源；子集不误报）。

#### I2 图片 MIME 表（3 份 → 1）

- 单源：`server/text-sniff.ts` 的 `imageMimeOfExt` / 新增 `imageMimeOfName`（带不带点、整段文件名都认）。
- 改动：`server/attachments.ts`（删本地 `MIME` 表，改调单源 + `?? "image/png"` 兜底）、`server/index.ts`（pptx 媒体接口删 `mimeMap`，svg 作为「能直接展示」的特例单独判）。svg 仍不算「图片输入模型」，保持原有语义。
- 守卫：`tests/unit/file-type-tables-single-source.test.ts`。

#### I3 工作区排除名单（4 份 → 1）⚠️ 有行为变化

- 单源：`server/files-service.ts` 的 `IGNORED_ENTRIES`（合并了 Windows 的 `desktop.ini`）；新增 `ignorePruneArgs()` 由名单生成远程 `find -prune` 参数（引号走 `shell-quote` 单源）。
- 改动：删掉 `IGNORED_ENTRIES_WIN` 与「按平台选表」的分支；Windows 盘符浏览、远程 SFTP 列表、远程搜索、文件变更 watcher 全部改引同一份。
- ⚠️ 行为变化（一致性优先，POSIX 侧本来就是这样）：
  - Windows 本地树 / 远程 SFTP 列表不再显示 `.svn .hg dist .next .nuxt .cache .venv venv __pycache__ coverage`（原来 Windows 精简表只看 7 项）；
  - 远程搜索不再列出这些目录（`find -prune` 由同一份名单生成，原来只 prune 3 项）；
  - watcher 不再为这些目录发 `file_changed`（原来只看 `node_modules` / `.git`，构建时会把整棵树刷一遍）。
  - 远程 SFTP 列表原来误用 Windows 名单（`IGNORED_ENTRIES_WIN`）——这次一并纠正。
- 守卫：同上。

### 批次 J：出帧内容键（结构性，leaf 部分）✅

- 单源：`server/core/runtime/domains/snapshots/content-key.ts` 新增 `snapshotContentKey(state)`（剔 `messages` / `rev` / `version` 后序列化）与 `sameIdSequence(a, b)`；`buildKey` 改为调它们（不再自己拼）。
- 改动：`server/snapshot-channel.ts` 删掉本地 `snapshotContentKey` 与 `sameIds`，改为 **import keel 的那两个函数 + 同名再导**（`snapshot-sinks.ts` / `universal-session.ts` 的 import 面不变）；闸的判定逻辑一字未改。
- **闸本身仍是两处**：`server/snapshot-channel.ts`（通用引擎，每 sink 一份基线）与 `server/core/runtime/domains/snapshots/{publisher,snapshot-plan,builders}.ts`（pi 引擎，内核树里的同形闸）——它们的合并要先定「基线归谁」，属于独立设计，不在本轮。既有守卫 `snapshot-channel-single-source.test.ts` 已把这份清单钉成「只许变短」。
- 守卫：`tests/unit/snapshot-content-key-single-source.test.ts`（**函数引用相等**——闸导出的就是内核那个函数；口径语义：rev/version/messages 不参与、其他字段变则键变；身份序列全等判定）。

### 批次 I / J 验证

- `npm run typecheck`：6 个 tsconfig 零错误；`oxlint` 改动文件零告警。
- 定向：`thinking-levels-single-source` / `file-type-tables-single-source` / `snapshot-content-key-single-source` / `attachments` / `core-attachments-adapter` / `attachment-route` / `core-domain-files` / `durable-models` / `durable-engine` / `canvas-node-interactions` / `model-admin` / `slash-commands` / `snapshot-channel(+-single-source)` / `core-domain-snapshots(+-since)` / `universal-window-snapshot` / `bottombar-metrics-universal` 全绿（共 229 条）。
- 全量 `npx vitest run`：**15535 passed / 9 failed**，仍是那 9 条缺外部 CLI 的环境用例，无新增回归。

### 批次 K：web 三处（P5 / P6 / P7）✅

> 这一批由 3 个子代理分派完成（文件集互不重叠、接口冻结、各自跑 typecheck + 定向单测），主线程逐处复核并补了画布样式的漏网项。

#### K1 HTTP 失败回执（P5）

- 单源：`web/src/api-client.ts`（`requestJson` / `apiFetch` / `readApiFailure`）——**一行未改**，契约本来就够用。
- 收口 6 个文件：`GroupRouterSettings` / `GroupWorkItems`（改 `requestJson`，删手写 `data.error || Request failed (…)`）、`GroupBotPresets` / `LocaleModal`×3（失败分支改 `readApiFailure`）、`quick-ask.ts`（`!ok` 分支改 `readApiFailure`）。
- ⚠️ 细微变化：无服务端 `error` 时兜底文案由 `Request failed (500)` 变 `HTTP 500`；抛出类型由 `Error` 变 `ApiError`（`instanceof Error` 仍成立，多带 `status/code/detail/body`）；有服务端 `error` 时文案逐字不变。
- 未改但已登记：`BotEditorForm` / `GroupNativeInteractions` / `LocalBots` / `GroupCanvasBinding` / `DeviceCenter` / `QuickAskSettings` / `quick-ask-context` / `NativeCliCreateModal` / `NativeCliPanel` / `use-scm-controller` 等 —— 全部冻结进新守卫的 `LEGACY_HANDWRITTEN`（只许变短）。
- 守卫：`tests/unit/web-api-failure-single-source.test.ts`。

#### K2 剪贴板（P6）

- 单源：新建 `web/src/clipboard.ts` 的 `copyText()`（Clipboard API → `textarea`+`execCommand` 回退，**不抛**、回布尔）+ `fallbackCopyText`。
- 17 处文本复制调用点全部改调（文件菜单 / 会话菜单 / 终端 / 代码卡 / MCP 面板 / 设备面板 / 群任务 / Webhooks / 技能页 / 插件宿主桥…）；各处 toast 与计时（900/1500/2000ms）原样保留——**故意不合并反馈逻辑**，因为状态形状与时长各异。
- 不动：图片复制（`SaveImageDialog` / `image-preview-actions` 的 `ClipboardItem`）、读剪贴板文件、桌面剪贴板同步 —— 不同能力。
- 遗留：`use-copy-feedback.ts` 保留 `copyTextToClipboard = copyText` 别名（既有单测与 5 个调用点还在用旧名，实现只有一份）。`NativeCliPanel` 失败提示文案由插异常串变为 `t("copyFailed")`（唯一一处渲染文案差异）。
- 守卫：`tests/unit/clipboard-single-source.test.ts`。

#### K3 画布主题色（P7）

- 单源：新建 `web/src/components/canvas/canvas-colors.ts`（`CANVAS_ACCENT_FALLBACK` / `CANVAS_ACCENT_CONTRAST_FALLBACK` / `resolveCanvasColorVar` / `canvasExportColorVars`）。画布内联 style 与 SVG 属性直接用 `var(--accent)`，只有离屏导出（html-to-image 克隆树里没有 `:root`）才落具体值。
- 改动：`CanvasNodeCard` / `CanvasTypes` / `CanvasSvgEdges` / `CanvasStudio`（导出时给根节点临时写令牌，`finally` 还原）；**主线程补漏**：`web/src/styles/canvas.css:1758` 的 `var(--accent, #a855f7)` 也改成 `#8b5cf6`，并把该文件纳入守卫扫描。
- 不动：引擎身份色 `#6366f1`、节点状态语义色（`STATUS_COLORS`）——不是主题强调色。
- 守卫：`tests/unit/canvas-accent-single-source.test.ts`（`styles.css` 的 `--accent` 与常量双向锁定 + 画布 ts/tsx 与 `styles/canvas.css` 都不许出现漂移紫 + 不许在内联样式里给 accent 写字面色）。

### 批次 K 验证

- `npm run typecheck`：6 个 tsconfig 零错误；`oxlint` 新模块与 6 个收口文件零告警。
- 定向：`web-api-failure-single-source` / `clipboard-single-source` / `canvas-accent-single-source` / `api-client-single-source` / `copy-feedback` / `frontend-boundaries` / `web-single-source` / `canvas-node-interactions` / `canvas-workspace` 全绿；画布系全量 29 文件 / 271 条由子代理跑过。
- 全量 `npx vitest run`：**15545 passed / 9 failed**，仍是那 9 条缺外部 CLI 的环境用例，无新增回归。

### 批次 L：延迟加载划分（P4）+ K1 遗留回执清零 ✅

#### L1 延迟加载划分

- 单源：`server/core/runtime/tool-catalog.ts` 的 `partitionLazyTools`（常驻 / 待延迟 / 已延迟加载）。
- 改法：`pendingLazyToolNames`（`domains/tools/lazy-load.ts`，`load_tools` 目录）与 `lazyLoadingDisabledTools`（门控禁用名单）都改成它的**薄适配**：
  - `pendingLazyToolNames` 仍多一步「已激活的不再列」——那是过渡态（有转录但 loaded 集合还没跟上）的真实语义，写在函数注释里；
  - `lazyLoadingDisabledTools` 不再自己算 `all - keep`，`core` 入参现在**真的生效**（`isNeverLazyTool(name, core)` 之前忽略了这个参数，属顺带修的隐患）。
- 不动：**激活集**是另一条不变量（还要减禁用、过平台支持），漏斗仍在 `domains/tools/gating.ts`；`partitionLazyTools` 的旧注释「所有调用方共用」改成如实描述（划分共用、激活不共用）。
- 守卫：`tests/unit/lazy-partition-single-source.test.ts`（等价性：两个旧入口 vs `partition.pending` 同输入同输出；`core` 覆盖生效；孤儿名单项不进任何一堆；划分循环只写一处）。

#### L2 K1 遗留手写回执清零

- 子代理把 `LEGACY_HANDWRITTEN` 的 10 个文件处理完：`BotEditorForm` / `GroupNativeInteractions` ×2 / `LocalBots` / `GroupCanvasBinding` ×2 / `DeviceCenter` / `QuickAskSettings` / `quick-ask-context` ×2 / `NativeCliCreateModal` 改走 `requestJson` 或 `readApiFailure`；`NativeCliCreateModal` 因原单测精确断言 fetch init，只换失败回执读取（守卫单列 `SHARED_FAILURE_READ`）。
- 两个「看着像、其实不是 HTTP」的分支被显式登记为 `NON_HTTP_ERROR_READS`（WS 的 `scm_data` 回执、终端控制回执），守卫额外断言这两个文件**根本不发请求**——避免下次被当成漏项。
- `LEGACY_HANDWRITTEN` 现在是**空集合**（只许删，加一条即失败）。
- ⚠️ 文案变化（无服务端原因时）：`500` / `"Canvas binding failed"` / 空串等统一成 `HTTP <status>`；有服务端 `error` 时逐字不变。
- ⚠️ 覆盖面变化：`/api/quick-ask/models`、`/api/quick-ask/context` 现在经 `apiUrl` 会带上 `?token=`（与其它已收口站点一致；服务端 cookie 校验不变）。

### 批次 L 验证

- `npm run typecheck`：6 个 tsconfig 零错误；`oxlint` 改动文件零告警。
- 定向：`lazy-partition-single-source` / `core-domain-tools-lazy-gate` / `core-domain-tools-lazy-state` / `lazy-window` / `load-tools-tool` / `plugin-agent-tool-gating`（72 条）+ `web-api-failure-single-source`（5 条）+ 子代理跑的 11 个受影响组件单测（105 条）全绿。
- 全量 `npx vitest run`：**15552 passed / 9 failed**，仍是那 9 条缺外部 CLI 的环境用例，无新增回归。

### 清单收尾状态

- P0：A / B / C 全部收口。
- P1：D1–D4 / E1–E2 / F / G1 / G2 全部收口。
- P2：P1（思考档位）/ P2（MIME）/ P3（排除名单）/ P5（HTTP 回执）/ P6（剪贴板）/ P7（画布主题色）收口；**P4 已于批次 L 收口**。
- 结构性：H（席位脚手架）/ J（出帧内容键）收口；`AGENTS.md` ★ 声明里只剩 **§五 第 1 项的「闸合二为一」** 一件没做（需要先定基线归属）。
- 死代码链已于批次 M 清理：`server/subagent-notify.ts` / `subagent-helpers.ts` / `conversation-identity.ts` / `goal-service.ts`（共约 2.4k 行，0 生产 import）。

### 批次 M：死代码链清理（P8）✅

- 删除（共 2,363 行，全部 0 生产 import；孤立集合用反向依赖扫描确认无级联）：
  - `server/subagent-notify.ts`（旧版通知格式化器，早已被 `server/core/runtime/subagent-notices.ts` 取代）
  - `server/subagent-helpers.ts`（旧引擎的子代理快照/配额帮手，仅被上面那个引用）
  - `server/conversation-identity.ts`（旧 `exec-` 身份方案；现役快照根本不写 `executionId`）
  - `server/goal-service.ts`（旧目标循环 1,892 行；活实现是 `goal-run-rounds.ts` + `core-goal-run-adapter.ts` + `domains/goals/`）
- 测试：删 `goal-delegated` / `goal-wizard-target`（测的是旧 `GoalService` 类）；`goal-review-pure` **改指活实现** `server/goal-run-rounds.js`（同一批纯函数：`parseReviewerVerdict` / `buildDiffFingerprint` / `GIT_DIFF_CAP`，行为断言全部保留）；`subagents.test` 删掉两个只测旧 helpfers 的用例；`model-error.test` 与 `orphan-modules-guard` 的对应条目同步删除（棘轮只许变短）。
- 文档：`AGENTS.md` 去掉 `server/conversation-identity.ts` 这个失效入口；`directory-reference.md` 删 `goal-service.ts`；`goal-conversation-design.md` 顶部声明「行号引用的是已删除的旧实现」；`contracts/goals.ts` 注释改指活实现。
- 顺带发现：`server/goal-run-rounds.ts` 与旧 `goal-service.ts` 各自实现过一份 `parseReviewerVerdict` / `buildDiffFingerprint`——删掉旧的之后，这份能力也只剩活实现一处。

### 批次 M 验证

- `npm run typecheck`：6 个 tsconfig 零错误。
- 守卫：`orphan-modules-guard`（棘轮表无陈旧条目、无新增孤儿）/ `keel-package` / `model-error` / `subagents` / `subagent-notice-single-source` / `goal-review-pure` / `agents-md`（体积 20441B ≤ 20480，路径全部存在）/ `docs-index` / `repo-hygiene` / `core-boundaries` 全绿（139 条）。
- 全量 `npx vitest run`：**15501 passed / 9 failed**，仍是那 9 条缺外部 CLI 的环境用例，无新增回归。用例总数比上一轮少 51 条——即删掉的两个旧 `GoalService` 测试文件（其覆盖对象已不存在）。

### 至此清单状态

P0 / P1 / P2 / 结构性内容键 / 席位脚手架 / 死代码链全部收口。**唯一未做的**是 §五 第 1 项里「两套出帧闸合二为一」——它需要先决定「基线归谁」（每 sink 一份 vs 每会话一份），属于设计决策，不适合顺手改。

### 批次 N：出帧闸决策表（结构性，最后一项）✅

**做了什么**：把「跳 / 增量 / 全量」这张决策表收成一份——`domains/snapshots/snapshot-plan.ts` 的 `planSnapshot`。扇出闸 `server/snapshot-channel.ts` 改为调用它（`immediate: true`，因为时间合并由 `universal-session` 的调帧层负责），自己只保留**每 sink 一份基线 + 帧组装 + 交付回执**。判定顺序（force → 无基线 → 换会话 → 内容未变 → 间隔）现在只有一处。

**为什么基线仍是「每 sink 一份」**：扇出是多 sink（多 tab / 多设备 / 共享 viewer），各连接进度不同。共用会话级基线时落后方必然 `baseRev` 失配 → 客户端 `get_state` → 再发全量，于是同一份内容被连发多遍（首屏 4 帧 356KB 全量的来源）。pi 引擎的 publisher 也是「每个运行时一份」，语义同一。

**为什么帧组装没有合并**：两边的帧形状不同——扇出闸从生产者给的 `light/messages` 直接拼 `UiState`；pi 引擎走 `builders`（含 `fullExtras`、draft 回显、reason 埋点）。强行合并等于把 builder 层塞进扇出闸，收益是 0、风险是整条出帧主链路。

**验证**：`tests/unit/snapshot-gate-decision-single-source.test.ts` —— 同一张场景表（9 种：首帧 / 重复 / 纯追加 / 非追加 / 换会话 / force / since 命中 / since 失配 / 交付被丢）**同时驱动 `planSnapshot` 与真实 `SnapshotChannel`**，断言两边种类一致；另外钉住「交付被丢时基线停在上一帧，下一帧增量按已提交基线切」（`baseRev` + `appended` 都验）。源码层再断言：两套闸都 import `planSnapshot`、扇出闸不再有自己的一套 `wantsFull`。

### 批次 N 验证

- `npm run typecheck`：6 个 tsconfig 零错误。
- 定向：`snapshot-gate-decision-single-source`（10 条场景表）/ `snapshot-channel`（13 条）/ `snapshot-channel-single-source` / `snapshot-content-key-single-source` / `core-domain-snapshots(+-since)` / `universal-window-snapshot` / `golden-snapshots` 全绿（76 条）。
- 全量 `npx vitest run`：**15511 passed / 9 failed**，仍是那 9 条缺外部 CLI 的环境用例，无新增回归。

### 清单完成

P0 / P1 / P2 / 结构性（席位脚手架、出帧内容键、**出帧决策表**）/ 死代码链——全部收口。
后续若要继续推进，只剩等待 CI 跑绿后提交。（批次 O 补上了当时列为「不做」的帧组装合并——理由与该判断已被推翻，见上文。）

### 批次 O：出帧闸合并（结构性，G3 遗留项）✅

**做了什么**：把「谁来判全量 / 增量」这件事从**引擎里**挪到**宿主里**，两个引擎共用同一份实体。

- 实体下沉：`server/core/runtime/domains/snapshots/channel.ts` —— `SnapshotChannel`（每 sink 一份基线 + 交付回执）、`SnapshotSinkSet`（扇出叶子）、`buildSnapshotProduct`、`fullSnapshotFrame`。必须在核心里：pi 的宿主 `CoreEngine` 也在内核，闸留在 `server/` 就只能给通用引擎用。
- 生产者只产内容：`SnapshotPublisher` 从 209 行收到 151 行（只留 rev + 合并节流），交出去的口子是 `TransportPort.publishSnapshot()`；`createSnapshotBuilders` → `createSnapshotProductBuilder`（产品 = `light` + `messages`）。
- 宿主按 sink 出帧：`app/snapshot-host.ts` 的 `SnapshotHost`（一个客户端运行时一份，随运行时销毁）。`respondWithSnapshot(send)` 真正只答那条连接。

**为什么这不是「合并收益低风险高」**：pi 侧的闸原先长在引擎里，引擎不知道这个客户端开了几个 tab，基线只能到客户端级——于是「落后的一方向来收不到该补的帧」这条 pathology 只是换了个作用域又出现一次；而且 `TransportPort.send()` 没有返回值，背压丢帧会被当作已送达。合并之后，pi 也会发 `snapshot_delta`（流式期只传 `light` 里的 `streamingMessage`，不再每 60ms 重发整个消息窗口）。

**顺带删掉的死分支**：`noteDelta()` 全仓没有调用方 → `STREAMING_SNAPSHOT_INTERVAL_MS(2s)` 与 `reason:"streaming-merged"` 不可达；再往下查发现`planSnapshot` 的整道间隔闸也没有调用方（唯一调用方恒传 `immediate:true`/`now:0`）。决策表现在**只看内容不看时间**（`snapshot-plan.ts` 86 → 45 行），节流与合并只在生产者一处。对 pi 来说 60ms 才是对的节奏——帧已经是增量了，2s 合并会让文字两秒一跳。

### 批次 O 验证

- `npm run typecheck`：server / web / tests 本次改动零错误。
- 定向：`snapshot-channel`（新增 `SnapshotHost` 扇出 / 定向出帧 2 条）、`snapshot-channel-single-source`（GATE 表改成实体路径 + 新增「pi 宿主也走同一份叶子」）、`snapshot-gate-decision-single-source`、`snapshot-content-key-single-source`、`core-domain-snapshots(+-since)`、`core-boundaries`（`core-engine.ts` 597 行）、`core-engine-connect`（新增「pi 纯追加发 `snapshot_delta` 且不重发消息窗口」）、`core-app-client-runtime` / `scheduled-conversation-open`（旁观观众也过闸）/ `universal-stream-consistency` 等 **25 文件 354 条 + 13 文件 165 条**全绿。
- 全量 `npx vitest run`：16122 passed；失败集中在并行的另一条改动线（`handoff_conversation` 未重新生成 `dispatch-surface.ts`、`universal-session.ts` 行数棘轮、`drivers/agy.ts` 已删）与本机 Windows 的 `rmSync EPERM` 清理失败，均与出帧路径无关。

## 七、复核命令

```bash
npx prettier --check <改动文件>
npm run typecheck
npx vitest run <相关单测>                 # 每批至少跑自己的守卫 + 受影响文件
NODE_OPTIONS=--max-old-space-size=8192 npx vitest run tests/unit/orphan-modules-guard.test.ts
```

本轮（批次 A–F）验证：

- `npm run typecheck`：6 个 tsconfig 零错误。
- 定向 27 个单测文件 / 262 条全绿（含 7 个新守卫）。
- 全量 `npx vitest run`：**15503 passed / 10 failed**。其中 9 条是环境问题（`dsh-acp-driver` / `opencode-acp-driver` / `native-cli-session`：本机缺对应 CLI，改动前基线同样是这 9 条）；另 2 条（`global-interactions` / `ssh-host-trust`）在全量并发下超时，**单跑通过**，与本次改动无交集。
- `oxlint`：改动文件零 error（`universal-session.ts` 两条 unused-import warning 是既有代码，不在本清单范围）。
