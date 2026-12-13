<!-- prettier-ignore-start -->
# AGENTS.md — keel 关键功能 → 单源 → 文档

> **本文件是热层，只做路由**：改什么、去哪读。**细则、禁令、守卫对照表全在 `docs/`**（红线细则与「禁令 → 守卫测试」对照表见 [`agent-rules.md`](docs/agent-rules.md)），别再往这里堆段落——体积与死链由 `tests/unit/agents-md.test.ts` 守卫。改完在 pi 里 `/reload`。

## 0. 是什么

pi 编码智能体（`@earendil-works/pi-coding-agent` SDK）的 Web 聊天界面：浏览器对话、文件树、附件、内置终端、模型管理、插件市场、设备中心/群组、画布工作流、桌面壳。
技术栈：Node（>= 22.19.0）+ Express + `ws` · React 19 + Vite · xterm.js + node-pty · 单文件 `web/src/styles.css`。版本号在 `package.json` 与 `package-lock.json` 两处同步。

## 1. 关键功能 → 单源 → 文档

> 每行只留**一个入口**（★ = 该能力的唯一单源）；其余实现文件按 [`directory-reference.md`](docs/directory-reference.md) 的目录树查，或从单源的 import 关系追（该文档未逐文件覆盖到的，以源码为准）；文档主题、权重与阅读路线在 [`docs/README.md`](docs/README.md)。

| 功能 | 单源 | 文档 |
| --- | --- | --- |
| **CLI 短命令 / 服务生命周期 / 自升级** | `bin/keel.mjs`★ | [`deployment.md`](docs/deployment.md#cli) |
| 快照驱动 / 出帧闸 / 协议单源 / 多对话并发 | `server/core/runtime/domains/snapshots/channel.ts`★（`server/snapshot-channel.ts` 只是 re-export） | [`architecture-core.md`](docs/architecture-core.md) |
| 侧栏排序 / 置顶 / 行归属与身份 | `web/src/conversation-order.ts`★ | [`architecture-ui.md`](docs/architecture-ui.md#侧栏历史会话加载) |
| 安全边界（loopback/Origin/Cookie/appUrl/口令） | `server/auth-throttle.ts`★ | [`architecture-core.md`](docs/architecture-core.md) · [`agent-rules.md`](docs/agent-rules.md#一通信协议与数据安全) |
| 单源判定（路径/回包/投影/错误/转录所有权） | `server/core/runtime/path-boundary.ts`★ | [`agent-rules.md`](docs/agent-rules.md#四架构与运行态约束) |
| 前端 HTTP 请求（URL + 口令 + 失败回执） | `web/src/api-client.ts`★ | [`architecture-ui.md`](docs/architecture-ui.md#http-请求websrcapi-clientts-单源) |
| 安静模式（只显示每轮最终回复 / 零痕迹） | `web/src/quiet-fold.ts`★ | [`architecture-ui.md`](docs/architecture-ui.md#安静模式issue-956) |
| 随手问 / 选中文字解释 | `server/quick-ask.ts` | [`architecture-ui.md`](docs/architecture-ui.md#随手问独立小窗) |
| 系统提示词组装 / 设置保存回执 | `server/prompt-composer.ts`★ | [`architecture-system-prompt.md`](docs/architecture-system-prompt.md) |
| **mermaid 图表** | `web/src/mermaid-render.ts`★ | [`architecture-plugin-ui.md`](docs/architecture-plugin-ui.md#fenced-code-渲染插件renderer-plugins) |
| **ACP 引擎层 / 适配器安装 / 原生子会话** | `server/universal/acp/`★ | [`architecture-runtime.md`](docs/architecture-runtime.md) · [`architecture-pi-acp-engine.md`](docs/architecture-pi-acp-engine.md) |
| 工具开关 / 工具提示词 / 内置工具覆盖 | `server/tool-manager.ts`★ | [`agent-rules.md`](docs/agent-rules.md#二工具定义与提示词规范) · [`tool-context-budget.md`](docs/tool-context-budget.md) |
| 上下文预算 / 延迟加载 / 证据外置 | `server/soft-cap.ts` | [`tool-context-budget.md`](docs/tool-context-budget.md) |
| **完整性单源** | `server/core/runtime/versioned-doc.ts`★ | [`agent-rules.md`](docs/agent-rules.md#四架构与运行态约束) · [`architecture-kernel.md`](docs/architecture-kernel.md#31-界面资源缺失) |
| **会话退役 / 唯一喂轮出口** | `server/core/runtime/session-turns.ts`★ | [`architecture-core.md`](docs/architecture-core.md#会话退役与扩展运行态958) |
| **入站投递**（压缩门 / 流式插队） | `server/core/runtime/domains/turns/gate.ts`★ | [`architecture-runtime.md`](docs/architecture-runtime.md#压缩期的入站投递一个门一个队列一个排空点issues929) · [轮中注入](docs/architecture-runtime.md#流式期的轮中注入一种新的投递形态1138) |
| 工具审批门禁与规则库 | `server/core/runtime/tool-approval.ts` | [`architecture-runtime.md`](docs/architecture-runtime.md#审批队列与共享展示) |
| 桌面更新（状态机 / 单源结论 / 演进设计稿） | `desktop/updater.ts`★ | [`architecture-desktop-update.md`](docs/architecture-desktop-update.md) · [`architecture-desktop-runtime.md`](docs/architecture-desktop-runtime.md) |
| Windows 系统集成（默认浏览器 / 文件关联） | `desktop/system-integration.ts`★ | [`architecture-system-integration.md`](docs/architecture-system-integration.md) |
| 内置浏览器 / 桌面三模式 / Web 原生桥 / 快捷键 | `desktop/window-shortcuts.ts`★ | [`architecture-browser.md`](docs/architecture-browser.md#窗口级快捷键与窗口状态只有一个真相) |
| 凭据保险库（密码/TOTP/Passkey/扫码） | `browser/renderer/vault.ts`★ | [`architecture-browser.md`](docs/architecture-browser.md#凭据保险库密码--totp) |
| 页面脚本注入（`browser_script`） | `server/browser-script-tool.ts` | [`architecture-browser.md`](docs/architecture-browser.md) |
| 自定义新标签页 / 主题覆盖（`browser_design`） | `browser/runtime/customize.ts`★ | [`architecture-browser.md`](docs/architecture-browser.md#自定义新标签页与主题覆盖用户改--agent-设计) |
| 左上角设备浮层（列表 / 手机抽屉） | `web/src/components/DevicePanel.tsx`★ | [`device-center.md`](docs/device-center.md#左上角设备浮层桌面浮层--手机抽屉) |
| 手机 App / 多设备切换 / 原生通知 | `mobile/` | [`mobile.md`](docs/mobile.md) |
| 终端 PTY / 原生 CLI / bash 接管 / SCM | `server/terminal-query.ts`★ | [`architecture-terminal.md`](docs/architecture-terminal.md) |
| **Windows bash 来源**（候选 / 随包 / 安装期下载） | `server/windows-bash.ts`★ | [`development.md`](docs/development.md#windows-bash-的来源) |
| 终端右键引用（终端 / 输出文字） | `web/src/terminal-quote.ts`★ | [`architecture-terminal.md`](docs/architecture-terminal.md#终端右键引用终端对象与引用输出文字) |
| 命令防卡死 / 硬超时 / 后台托管 / shim 解析 | `server/bg-tasks/`★ | [`development.md`](docs/development.md#命令执行防卡死) · [`agent-rules.md`](docs/agent-rules.md#七终端命令执行防卡死) |
| 附件 / 图片预览 / OCR / 标注 / 系统截图 | `server/file-save.ts` | [`architecture-attachments.md`](docs/architecture-attachments.md) |
| 插件体系 / UI 插槽 / MCP 项目运行态 | `server/plugin-facade.ts`★ | [`architecture-plugins.md`](docs/architecture-plugins.md) · [`architecture-plugin-ui.md`](docs/architecture-plugin-ui.md) |
| 插件物化 / 状态目录 | `server/plugin-paths.ts`★ | [`architecture-plugins.md`](docs/architecture-plugins.md#插件目录代码是纯缓存状态独立存放plugin-pathsts--plugin-materializets) |
| 引擎自带插件行（DSH profile） | `server/dsh-plugin-overlay.ts`★ | [`architecture-plugins.md`](docs/architecture-plugins.md#引擎自带插件行dsh-profile) |
| **独立 keel 引擎**（目标形态设计稿） | `keel-engine/src/index.ts`★ | [`architecture-keel-engine-target.md`](docs/architecture-keel-engine-target.md) |
| 统一 TTS / 系统语音 / 插件音色 / QQ 语音 | `server/tts-service.ts`★ | [`architecture-tts.md`](docs/architecture-tts.md) |
| 子代理 / 通信 / 工作树 / 过户 | `server/core/runtime/app/subagent-settlement.ts`★ | [`architecture-runtime.md`](docs/architecture-runtime.md) · [`root-cause-boundaries.md`](docs/root-cause-boundaries.md) |
| 目标模式 2.0 / 委派 / 计划模式 | `server/goal-run-rounds.ts` | [`goal-conversation-design.md`](docs/goal-conversation-design.md) |
| 无人值守 / 常驻执行者 / `alwaysOn` 插件 | `server/background-executors.ts`★ | [`unattended-operation.md`](docs/unattended-operation.md) |
| 沙盒工作区 | — | [`architecture-sandbox.md`](docs/architecture-sandbox.md) |
| 设备中心 / 群组 Bot / 远程桌面 / 文件同步 | `server/device-center/` | [`device-center.md`](docs/device-center.md) · [`device-collaboration.md`](docs/device-collaboration.md) · [`device-desktop.md`](docs/device-desktop.md) |
| **Bot 独立化 / 私聊** | `server/device-center/bot-chat.ts`★ | [`agent-bot-design.md`](docs/agent-bot-design.md) |
| Hub 在线升级 / 发布包验收 | `bin/hub-upgrade.mjs`★ | [`device-center.md`](docs/device-center.md#hub-在线升级) · [`release.md`](docs/release.md#hub-发布包升级验收) |
| 画布协同 / 语音 / 自动触发 | `server/canvas/canvas-triggers.ts`★ | [`architecture-canvas.md`](docs/architecture-canvas.md) |
| 导入其他引擎对话 | `server/conversation-import/`★ | [`architecture-ui.md`](docs/architecture-ui.md#导入其他引擎对话1053) |
| 预设导入导出 / 社区分享 | `server/preset-share.ts` | [`preset-sharing.md`](docs/preset-sharing.md) |
| 本地化 / 模块字典 / 语言包同步 | `web/src/i18n/catalog.ts`★ | [`i18n.md`](docs/i18n.md) |
| UI 布局 / 主题 / 样式红线 | `web/src/ui-scale.ts`★ | [`agent-rules.md`](docs/agent-rules.md#三ui-布局与样式规范) |
| 文件落位 / 临时产物（根白名单、脚本落点） | `.gitignore` | [`agent-rules.md`](docs/agent-rules.md#八文件落位与临时产物) |

## 2. 工程流

开发 / CI / 测试规范：[`development.md`](docs/development.md)（`npm run dev` · `typecheck` · `test` · `ci:local`） · 发布：[`release.md`](docs/release.md) · 部署：[`deployment.md`](docs/deployment.md) · 环境变量：[`env-vars.md`](docs/env-vars.md)。

## 3. 红线（一句话索引；每条禁令的细则与守卫测试见 [`agent-rules.md`](docs/agent-rules.md#九红线与守卫对照表)）

- **安全/协议**：`details` ≤64KB · 服务端 URL 必包 `appUrl()` · 口令表单必须原生 `POST /__pi/auth`
- **提示词/工具**：三处职责分离、纯英文精简 · schema 只留字段名/类型 · 只走结构化槽位
- **运行态**：出帧只走 `snapshot-channel.ts` · 喂一轮只走 `session-turns.ts` · 服务端禁同步子进程
- **前端/插件**：实底文字走 `--accent-contrast` · 叠栈浮层走 `useOverlayZIndex()` · 失效门面拒而不抛
- **终端/文档**：长驻走 `bash({background:true})`、死命令走 `safe-exec` · 文档中文单版本

## 4. 提交前三连验（CI 硬门禁）

1. `npx prettier --write <改动文件>`
2. `npm run typecheck`（6 个 tsconfig 零错误；单测 mock 用 `{} as any`）
3. `npx vitest run <相关单测>`
<!-- prettier-ignore-end -->
