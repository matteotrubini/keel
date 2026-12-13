# keel 提示词组装归谁（决策记录）

> **性质**：决策记录（○ 参考材料）。回答一个具体问题——系统提示词由**宿主**产出、还是由**引擎**产出；顺带回答「`keel-driver.ts` 要不要设行数上限」（结论：**不设**）。
> **关联**：[`architecture-keel-engine-target.md`](architecture-keel-engine-target.md)（§四 `PromptSlot` 端口、§六.6 适配层收敛） · [`architecture-system-prompt.md`](architecture-system-prompt.md)（宿主提示词单源） · [`agent-rules.md`](agent-rules.md)（提示词三处分离）

---

## 一、现状：三段式，宿主产文案、引擎只拼接

```mermaid
flowchart LR
    S["宿主设置<br/>stateStore.getSettings()"] --> D["驱动 buildPromptState()<br/>server/keel-engine/keel-driver.ts"]
    R["工具注册面<br/>host.get('tools').listAll()"] --> D
    C["项目上下文 / 技能<br/>PromptContextSource"] --> D
    D --> P["buildKeelPrompt() 纯函数<br/>server/keel-engine/keel-prompt.ts"]
    T["宿主机文案单源<br/>server/prompt-composer.ts<br/>BUILTIN_SOUL / resolveSectionTexts"] --> P
    P -->|effectiveSystemPrompt| SL["三段提示词槽<br/>soul / planMode / delegateMode"]
    G["模式门禁策略"] --> SL
    SL --> H["引擎 PromptComposer（只拼接）<br/>keel-engine/src/runtime/prompt-composer.ts"]
    A["宿主附录槽 host-appendix<br/>driver.syncAppendixSlot()"] --> H
    H -->|compose()| L["TurnLoop 每轮取一次<br/>runtime/turn-loop.ts:103"]
```

关键事实（都可核对）：

| #   | 事实                                                                                        | 位置                                                                                                 |
| --- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 1   | 引擎的 `PromptComposer` **只按优先级拼接**，不解析文本、不产文案                            | `keel-engine/src/runtime/prompt-composer.ts:33`                                                      |
| 2   | `compose()` 全仓只在 `TurnLoop` 被调用一次                                                  | `keel-engine/src/runtime/turn-loop.ts:103`                                                           |
| 3   | 提示词文案单源在宿主：`BUILTIN_SOUL` / `DEFAULT_PROMPT_TEMPLATE` / `resolveSectionTexts`    | `server/prompt-composer.ts`（387 行）                                                                |
| 4   | keel 的组装是**纯函数**，只吃快照（设置 / 注册面 / 上下文 / 技能）                          | `server/keel-engine/keel-prompt.ts`（149 行）                                                        |
| 5   | 驱动持有的是**取数 + 判定**：读设置、读注册面快照、发现上下文、`replace` 模式判定、附录槽   | `keel-driver.ts`（`buildPromptState` / `planPromptReplacesSoul` / `syncAppendixSlot`，合计约 70 行） |
| 6   | 引擎里唯一的产品级英文字面量是段标题 `## Tool Guidelines` 与 compactor 的内部 system prompt | `prompt-composer.ts:41`、`compactor.ts:130`                                                          |

结论：**文案归宿主，拼接归引擎，取数/判定归驱动**。三段职责清晰，但中间那层"取数/判定"长在驱动里，所以驱动看起来"什么都干"。

---

## 二、三种归属方案

| 方案                          | 做法                                                                                                              | 实现成本                                          | 边界纯度                         | 可测性                   | 与 pi 的对齐风险                                      | 对驱动行数                            |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------- | ------------------------ | ----------------------------------------------------- | ------------------------------------- |
| **A（现状）宿主产出完整文本** | 宿主渲染成 `effectiveSystemPrompt`，交给引擎槽位；引擎只拼                                                        | 0（已实现）                                       | 中：引擎不认识设置，但驱动要穿线 | 高：组装是纯函数，已单测 | 低：文案单源，pi 与 keel 同文                         | 641                                   |
| **B 引擎产出**                | 引擎拿"设置端口 + 上下文端口 + 技能端口"自己渲染文案                                                              | 大：文案（含 i18n）要进引擎或契约包；每个引擎一套 | 低：引擎开始认识"设置页语义"     | 中：需要假设置夹具       | **高**：pi 的文案在 `server/core/runtime`，两套文案必然分叉 | ~500（但契约包暴涨）                  |
| **D 宿主切片 + 引擎拼接**     | 宿主把 identity / tooling / context / skills 切成**结构化片段**交给多个槽，引擎按优先级拼；顺序与切分规则在契约包 | 中：要定切片协议 + 迁移现有模板                   | 高：引擎只知道"有若干片段"       | 中：切片协议需新守卫     | 中：pi 也要改成同一套切片                             | ~570（`buildPromptState` 可整个搬走） |

被否决的路线：**B**（把文案搬进引擎）——它直接违反 §二 公理 1「引擎不认识设置页 / Bot / WebUI」，而且会让 pi 与 keel 各持一份文案，正是设计稿 §六.2 想消灭的那类重复。**D** 只在需要「引擎侧能自己拼片段」时才值得做——它换来的是切片协议（新的契约面），而不是删掉逻辑；为了行数去做它不划算。

---

## 三、决策

1. **保持 A，并把它写成显式契约**（不再是"事实上的现状"）：
   - 引擎 `PromptComposer` 只拼接：不产文案、不解析已渲染文本、不读设置；
   - 宿主提示词文案单源是 `server/prompt-composer.ts`；keel 侧只经 `keel-prompt.ts` 纯函数取用；
   - 驱动只做取数与判定，不持有文案字面量。
2. **不设行数上限**（这是对「≤150 / ≤300」这类目标的正式撤销）。行数不是这类适配层的有效指标：真正该守的是**能力全走端口、装配只有一处、不出现第二份文案**。已经做过的收敛按**职责**外移（1017 → 641 行，18 个模块）；剩下的多是薄转发与接线，为凑数字继续搬只会在 600 行附近来回挪，风险（装配顺序、闭包穿线）高于收益。
3. 若将来继续动这块，唯一有意义的理由是**职责**而不是行数：`buildPromptState` 归 `keel-prompt-state.ts`、三段槽位归 `keel-host.ts`。这是可选清理，不是验收项。

---

## 四、验收（可执行）

| 断言                                                                                             | 守卫                                  |
| ------------------------------------------------------------------------------------------------ | ------------------------------------- |
| 引擎不认识宿主提示词文案（`keel-engine/src` 不引用 `BUILTIN_SOUL` / `DEFAULT_PROMPT_TEMPLATE`）  | `tests/unit/prompt-ownership.test.ts` |
| `compose()` 只有一个调用点（每轮取一次，不会一轮拼两次）                                         | 同上（源码扫描 + 计数）               |
| keel 侧组装从宿主文案单源取（`keel-prompt.ts` 引用 `../prompt-composer.js`），驱动不含文案字面量 | 同上                                  |
| 组装是纯函数、可脱离会话测                                                                       | 已有 `keel-prompt.test.ts`            |

**变更规则**：要让引擎产出文案，必须先改本文与 [`architecture-keel-engine-target.md`](architecture-keel-engine-target.md) §二 公理 1，并同步 pi 侧；不允许"先在 keel 里加一段英文再说"。
