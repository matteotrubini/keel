# `packages/` 退役与 `server/core/` 收敛（迁移文档）

> **定位**：一次**纯搬家**的施工图。目标不是重构，而是把「独立模块」从 `packages/` 挪进 `server/` 下的一个文件夹，让 `packages/` 能被整体删除，且删掉时不牵动任何功能。
> **判据（唯一的验收标准）**：`git mv` 之后**行为零变化**——`npm run typecheck` 六个 tsconfig 全绿、`npx vitest run tests/unit` 全绿、`tests/unit/tree-independence.test.ts` 的边数与迁移前**逐条对齐**（该降的降，其余不变）。
> **关联**：[`architecture-keel-engine-target.md`](architecture-keel-engine-target.md)（三条公理与八个端口） · [`agent-rules.md`](agent-rules.md) §四（路径边界 / 原子写 / 版本化文档） · [`directory-reference.md`](directory-reference.md)（目录树，每阶段同步）

## 一、为什么可以安全废弃

| 检查                                           | 结果                                                                                                       | 含义                                                                                                                         |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 根 `package.json` 有 `workspaces` 吗           | **无**                                                                                                     | `packages/*` 不是 workspace 成员，只是三个源码目录                                                                           |
| 有代码按包名 `@earendil-works/keel*` import 吗 | **无**（全是相对路径）                                                                                     | `packages/keel/package.json` 的 `files: ["src"]` 是历史遗留，**没有人消费**                                                  |
| 构建产物路径                                   | `tsconfig.server.json` 的 `rootDir: "."`、`outDir: "dist"`                                                 | 源码搬进 `server/core/` 后产物自动变成 `dist/server/core/*`，`dist/packages/` 自然消失；`files` 里的 `dist/packages/` 可以删 |
| 跨树依赖                                       | `server → packages/keel` 242 条、`web → packages/keel` 21 条、`keel-engine → packages/keel-contracts` 7 条 | 全是相对 import，用脚本重写即可，无需改任何语义                                                                              |

结论：这是一次**路径迁移**，不是一次架构变更。会疼的只有两件事——import 重写与文档路径同步。

## 二、目标布局

```
server/core/
├── contracts/       ← 原 packages/keel-contracts/src（8 个文件，跨树薄契约）
│                      引擎、前端、宿主都依赖它；零实现，只有类型 + 文案
├── conversation/    ← 原 packages/conversation/src（23 文件 / 3259 行）
└── runtime/         ← 原 packages/keel/src（355 文件 / 54224 行）
                       内部五层原样保留：contracts ← kernel ← domains ← adapters ← app
```

**为什么叫 `runtime`**：`packages/keel/src` 里已经有一层 `contracts/`（内部端口契约），与 `server/core/contracts/`（跨树薄契约）是两个东西。`runtime/` 这个名字把「产品运行时」与「共享契约」分开，避免两层 `contracts` 混名。

路径映射表（**唯一权威，脚本照此实现**）：

| 旧                                   | 新                                |
| ------------------------------------ | --------------------------------- |
| `packages/keel-contracts/src/<x>.ts` | `server/core/contracts/<x>.ts`    |
| `packages/conversation/src/<x>.ts`   | `server/core/conversation/<x>.ts` |
| `packages/keel/src/<...>.ts`         | `server/core/runtime/<...>.ts`    |

## 三、四个阶段

### P1 契约层（最小、可立即验证）

1. `git mv packages/keel-contracts/src server/core/contracts`
2. 重写 15 处 import（`keel-engine` 7、`packages/keel` 7、`server/keel-engine` 1），按新路径算相对深度
3. `tsconfig.server.json` / `tsconfig.tests.json`：`packages/keel-contracts/src/**/*.ts` → `server/core/contracts/**/*.ts`
4. 守卫：`treeOf` 特判 `server/core/contracts/` → 树名 `core-contracts`；`ALLOWED` 把 `keel-contracts` 全部改名为 `core-contracts`
5. 文档：15 处 `packages/keel-contracts` 路径替换

**验收**：`tree-independence` 里所有 `→ keel-contracts` 的边变成 `→ core-contracts`，**数量不变**；typecheck + unit 全绿。

### P2 `conversation`（小而独立）

`git mv packages/conversation/src server/core/conversation`，重写引用，tsconfig 与守卫同步。

**实测修正（实施时发现）**：文档原以为存在 `server → packages/conversation` 生产边，实际**没有**——该内核今天只有 5 个测试文件引用（`conversation-{bundle,conformance,convert,host-assembly}`、`injected-prompt`），`server/` 一行都没 import。所以搬家不影响任何运行时路径，验收指标也变成“边集不变”。

**守卫真实收益**：原来的 `conversation-package-boundary` 靠「说明符里含 `server/`」判越界；搬进 `server/` 后这条子串判据失效（相对说明符本就不带树名），改成**按解析落点**判——任何逃出内核目录的相对引用直接失败，严格强于原来。测试文件随之改名 `conversation-kernel-boundary.test.ts`。

**验收**：`tree-independence` 边集**逐条不变**（内核出边为 0）；内核边界测试 3 例绿。

### P3 `runtime`（主体）

**实施修正：整树一次搬，不按层分批。** 原计划「按层分批」的理由是「出问题无法二分」，但那条理由不成立：树内 import 全是相对路径，**整树平移不改变任何一条**——按层搬反而要逐层重算深度（每一批都制造 200+ 处本可避免的改动）。真正的风险面在树外引用，而它们同样是机械映射。所以：

1. `git mv packages/keel/src server/core/runtime` + 顶层 `.md` 一并搬进 `server/core/runtime/`；
2. 删 `packages/keel/{package.json,tsconfig.json}`（发布产物退场，包名/exports 断言随之作废）；
3. 脚本重写**树外**说明符：按「文件目录 → 目标绝对路径」求最小相对路径（411 个文件命中）；
4. 分段形态 `join(root,"packages","keel","src",…)` 同步改；
5. 六个 tsconfig 与 `package.json` 的 lint 路径同步。

**验收（实测）**：

- `tree-independence`：`server → core` 242、`web → core` 21、`core → core-contracts` 7、`core → shared` 1——与搬迁前 `packages/keel` 那一列**逐条相等**（树名换了，数字没动）。
- 守卫内部跟着换坐标的有：`core-boundaries` 的 `layerOf`（段深度不变，只换前缀）、`guard-roots` 的 `KEEL_SRC` 与扫描根去重（**运行时已在 `server/` 里，再单列一次就是双扫**）、`orphan-modules-guard`（同样去重，并把 `keel-engine/src` 计入生产消费方、把 `testing/` 助手排除）、`exclusive-publish-single-source` 的 OWNER 改指运行时真实现、四个「老树口径」normalizer（`^packages\/keel\/src\/` → `^server\/core\/runtime\/`）。
- `keel-package.test.ts` 断言的是已退场的发布包骨架，改名 `runtime-tree.test.ts`，保留仍然值钱的三条：树边界（相对引用不出 `server/core`）、根依赖声明、新旧两处不许各留一份实现。
- 文档：228 处路径整批替换（`docs/**` + `AGENTS.md`），`docs/directory-reference.md` 的顶层树新增 `server/core/{contracts,conversation,runtime}` 三行；历史条目与已否决提案里的旧名字保留。

### P4 删除与封口

1. `git rm -r packages/`（确认无残留 import）
2. `package.json` 的 `files` 删掉 `dist/packages/`；确认构建产物只剩 `dist/server/core/*`
3. `tree-independence` 的 `TREES` 删掉三处 `packages/*`，并**加一条反向守卫**：`packages/` 目录存在即红（防止有人再建回来）
4. `docs/README.md` 与 `docs/directory-reference.md` 更新；本文改为「已完成」并记录最终数字

**验收**：`grep -r "packages/keel" server web desktop keel-engine tests` 为空；六个 tsconfig 全绿；`npm run build:server` 产物路径正确。

## 四、契约层放哪：一个必须记录的取舍

`keel-engine` 只 import `contracts`（7 处）。契约层搬进 `server/` 之后，路径上变成「引擎依赖 server」。

- **采用方案 A（本迁移）**：`server/core/contracts/`，守卫把它登记为**独立树** `core-contracts`（与 `server` 分开记账）。`keel-engine → core-contracts` 仍是**唯一合法出边**，所以「删掉宿主与产品树，引擎仍能单独编译」这条不变量**一字不变**——变的只是目录名。
- 若将来更在意路径语义的纯度，可整体 `git mv server/core/contracts keel-contracts`（一次移动 + 一次守卫改名），引擎侧零改动。这条退路必须保留，所以**禁止**让契约层 import `server/` 里任何东西。

## 六、进度

| 阶段              | 状态    | 实际结果                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1 契约层         | ✅ 完成 | `server/core/contracts/` 8 个文件；19 处 import 重写（`keel-engine` 7 / `packages/keel` 5 文件 7 处 / `server/keel-engine` 1 / `tests` 6）；`tsconfig.server.json` + `tsconfig.tests.json` 同步；`tree-independence` 的树名改为 `core-contracts`（边数与迁移前完全一致）；`keel-contracts.test.ts` 路径与垫片断言同步。验收：6 个 tsconfig 零错误、相关 9 个测试文件 48 例全绿。 |
| P2 `conversation` | ✅ 完成 | `server/core/conversation/` 23 个文件；6 处 import 重写（5 个测试文件，生产代码零引用）；`tsconfig.server.json` 删掉已冗余的 include 条目（`server/**` 已覆盖）；`tree-independence` 删掉 `packages/conversation` 树名与 2 条空边；边界守卫改名并改为“按解析落点判越界”。验收：6 个 tsconfig 零错误，9 个测试文件 54 例全绿。                                                    |
| P3 `runtime`      | ✅ 完成 | 355 个文件 + 4 份顶层 md 一次搬完（`server/core/runtime/`）；411 个文件重写说明符；`tsconfig.server.json`、`package.json#lint`、`guard-roots`、`orphan-modules-guard`、`exclusive-publish-single-source`、4 个 normalizer、`keel-package.test.ts` → `runtime-tree.test.ts` 同步。验收：6 个 tsconfig 零错误、6 条边数与搬迁前逐条相等、相关守卫全绿。                            |
| P4 删 `packages/` | ✅ 完成 | `packages/` 已不存在；`tree-independence` 的 `packages` 扫描根、树名与 6 条过渡边全部删除；`repo-hygiene` 的根白名单去掉 `packages`。**保留项**：`package.json#files` 与 `desktop/*.yml` 里的 `dist/packages`——它们只是「匹配不到的目录」，删了要连带改桌面打包断言，纯收益为零。                                                                                                |

**P4 之后仍然红着的守卫（都与本次搬家无关，属工作区里别人的未提交改动）**：`core-boundaries` 的行数预算（`app/engine-sessions.ts` 613 行，HEAD 是 598，多出来的 14 行来自 pending-checkpoint sidecar 未提交改动）、`sync-atomic-write-ratchet`（`writeAtomicSync` 从 `ensure-bash.ts` 挪进 `windows-bash.ts` 未同步棘轮表）、`prompt-render-parse-guard`（新增 `delegate-bridge.ts` / `plan-mode-bridge.ts`）、`frontend-arch-guard`（`LeftPanel.tsx` 531 行）、`env-registry` / `locales` 等未提交改动引发的漂移。**这些不修**：它们标记的是别人正在写的功能，搬家不该顺手把棘轮改宽。

**文档里的旧路径怎么处理**：历史条目（`architecture-keel-engine.md` 的 P33/P36/P37/P38/P39/P47）与设计理由段落（`architecture-keel-engine-target.md` §三决策 2、§七步骤 1）**保留原样**，因为它们记录的是“当时为什么这么做”；只改“当前它在哪里”的引用（已更新的：`architecture-auto-mode.md` 5 处、`architecture-keel-engine-target.md` §一 的现状句）。

## 七、风险与回滚

| 风险                                 | 处理                                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| import 重写算错相对深度              | 用脚本按「文件所在目录 → 目标绝对路径」求 `path.relative`，禁止手写 `../..`；每批后用 typecheck 卡住 |
| 一次搬太多，出问题无法定位           | 每阶段/每层一次提交，提交信息带 `migrate(Pn):` 前缀                                                  |
| 文档路径不同步导致守卫红             | 每阶段末尾跑 `npx vitest run tests/unit/docs-index.test.ts tests/unit/agents-md.test.ts`             |
| 运行时按字符串拼 `dist/packages/...` | P4 前 `grep -rn "dist/packages" scripts server bin` 清零                                             |
| 回滚                                 | 每阶段一个提交，`git revert` 即可；`git mv` 保留历史，无需重建文件                                   |

## 八、明确不做

- **不做**：顺手改名/拆文件/调整分层（那是重构，不是搬家）。`runtime` 的五层结构与文件边界一字不动。
- **不做**：把 `server/` 的 370 个顶层文件一起整理（另立任务；本文只保证 `server/core/` 落地后 `server/` 顶层不再增加）。
- **不做**：动 `keel-engine/`（除 P1 的 7 行 import）与 `shared/`。
- **不做**：为了让路径好看而引入路径别名（`@core/…`）——相对路径是本仓库现有约定，别名会让 `tree-independence` 的解析失效。
