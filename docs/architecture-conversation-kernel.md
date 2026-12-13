# 对话内核（`server/core/conversation`）：端口与适配器 + 引擎可插拔

> **一句话**：把「对话」做成一个零宿主依赖的组件——规范记录 + 可插拔的引擎适配器 + 可插拔的存储，
> 装配只有一个工厂函数 + 六个端口，**不引微内核、不建事件总线**（理由见 §3）。
> 对外只暴露一个稳定门面。转换不是复制文件，是**把一份规范化记录投影成目标引擎的原生转录，并读回验证**。
>
> 参考实现（GitHub `makecindy/cindy`）：`session-import/`（21 个 source 适配器 + 事务写入）· `session-share/`（`.cshare` 归档）· `maker-ipc/agentHandoff.ts`（交接预算）。**借它的策略，不照搬它的分层**——它是 Electron 主进程里的一组模块，不是一个能对外提供接口的组件。

## 1. 目标 / 非目标

**目标**

| #   | 目标         | 判据                                                                                                             |
| --- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| G1  | 完全解耦     | 组件内 `import` 不出现 `server/`、`web/`、`desktop/`、`@earendil-works/*`、`express`、`electron`（守卫测试强制） |
| G2  | 对外提供接口 | 宿主只通过 `ConversationApi` + `ConversationPort` 形状加购，不认识内部 service                                   |
| G3  | 引擎可插拔   | 新增引擎 = 一个适配器文件 + `engines:` 数组里加一项；不碰转换器、不碰存储                                        |
| G4  | 保真度诚实   | 每次投影都产出 `dropped` / `coverage` / `reason`，UI 能如实展示「丢了什么」                                      |
| G5  | 可组合       | 桌面 / 手机 / CLI / 测试用同一个选项对象换实现，不改代码                                                         |

**非目标**（明确不做，避免范围膨胀）

- 不做渲染、不做快照出帧、不做投递队列——组件只认「对话的内容」，不认「对话怎么上屏」。
- 不做账号 / 多租户隔离。宿主要就传 `scope` 字符串。
- 不接管引擎进程生命周期。适配器只读写文件/库，不 spawn、不通信。
- 不发明新的消息语义。块类型只收各引擎**实际存在**的并集。

## 2. 解耦边界

```text
server/core/conversation/         ← 内核（零宿主依赖）
        ↑ 依赖（单向）
server/ · mobile/ · CLI · tests   ← 宿主：提供 store / locator / 引擎清单 / profile patch

server/ ──✗──→ 组件内部实现       ← 宿主只能 import 门面与类型
内核   ──✗──→ 宿主任何东西        ← 守卫测试：tests/unit/conversation-kernel-boundary.test.ts
```

这条边界的价值不在洁癖，而在**它把本仓最脏的那件事挡在了组件外**：宿主有两个引擎族（`pi` 的 SDK 会话文件、universal 的 JSON 记录），
组件不需要知道这件事——它只认 `store` 服务。哪一族，由宿主在装配时选择「会话真值落在哪」的具体实现。

**代价要提前说**：组件不能直接复用 `server/protocol.ts` 的 `UiMessage`（它带着 `ModelErrorReport` 这类宿主类型）。
所以规范模型由组件自己声明，宿主侧写一层**唯一的投影函数**（`toUiMessage` / `fromUiMessage`，带往返测试）——
这是「完全解耦」必须付的账，一次性付清，别让它长成两套模型。

## 3. 装配：端口 + 工厂函数，**不引微内核**

先说结论：这个组件**不需要内核**。上一版为了对齐「DSH / Cordis 的方式」把装配机制写成了设计，那是把手段当成了目的。理由逐条：

| 内核能力                          | 这个组件需要吗 | 为什么                                                                                                  |
| --------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| 拓扑排序式激活                    | 不需要         | 六个端点的依赖图是**常量**，用构造函数参数顺序就排完了；TS 编译期就能查出缺依赖，不需要运行期 fail-fast |
| Profile 的 insert/replace/disable | 不需要框架     | 宿主的差异只有两处：用哪个 store、挂哪些引擎。这就是一个选项对象，`disable` 等于「不传」                |
| `ctx.fork` + `effect` 级联回收    | 不需要         | 一次转换只有一个作用域、两三个资源（tmp 文件、锁）。`withUnitOfWork()` 20 行解决，见 §8                 |
| `ctx.inject` 响应式重挂           | 不需要         | 没有任何端点会在运行期被替换：store 实现不热换，引擎适配器是无状态的格式函数                            |
| 事件总线（emit/bail/waterfall）   | 不需要         | 三个真实挂点，用三个可选回调表达更清楚（`beforeWrite` / `composeDigest` / `normalizeBlock`）            |

更硬的三条依据来自本仓已经做过的裁决（[`architecture-universal-cordis.md`](architecture-universal-cordis.md)§四）：

1. **「全面 Cordis 化」已被否决**（§四.1）：把已单源的逻辑再包一层，结果是「一个上帝类变成一组互相引用的上帝插件」，行数不减反增，`dispose` 顺序成为新的隐式契约。
2. **「把 `keel-engine/src/kernel/` 搬进 `packages/`」已被否决**（§四.2）：`server/core/runtime/kernel/` 这个名字已被对话内核占用，语义完全不同；且会让 `keel-engine` 反向依赖发布产物，破坏 `L4→L3→L2→L1` 单向规则。上一版提议的 `packages/kernel/` 是同一个坑的新名字。
3. **「用事件地图替代纯函数规划器」已被否决**（§四.4）：结论是「新增编排决策一律写成 `plan*` 纯函数，不新增框架」。本组件的 `converter` 正好是编排——它该是纯函数 + 显式副作用点，不是事件图。

**那要借 DSH / Cordis 的什么？借「形状」，不借「机制」**：

| 借                                       | 不借                                           |
| ---------------------------------------- | ---------------------------------------------- |
| 服务面清单：能力按名字枚举，宿主只认名字 | 容器：注册、查找、激活顺序                     |
| 引擎 = 一个可注册的实现（插槽式）        | Profile patch 引擎：insert / replace / disable |
| 编排决策写成纯函数（`plan` / `decide`）  | 事件总线：bail / waterfall                     |
| 显式 composition root 在宿主侧           | 作用域树与 effect 级联                         |

组件内部因此只剩三样东西：**接口**（端口）、**纯函数**（plan / verify / digest）、**一个工厂**（`createConversationHost`）。没有容器，没有全局单例，没有隐式顺序。

**收益**：上一版要求的「把 kernel 提到 `packages/kernel/`」这个前置改动**整条消失**——`keel-engine` 一行都不用动，`server/` 也不用先有内核实例。这是这一版最大的简化。

## 4. 端口与装配

### 4.1 六个端口（`ConversationPorts`）

```ts
interface ConversationPorts {
	store: ConversationStore; // 规范记录读写（唯一事实源，按 scope 分区）
	locator: TranscriptLocator; // 会话 → 目标引擎转录的落点解析（cwd + 引擎 → 路径 / 库表）
	engines: EngineCatalog; // 引擎适配器清单（source / sink 查找 + 能力声明）
	bundle: BundleCodec; // 归档编解码（见 §7）
	digest: DigestComposer; // 有界交接摘要（见 §7.3）
	files: FilePort; // 最小文件系统面（readFile / writeFileAtomic / rename / rm / stat）
}
```

契约要点：

- **`store`** 只做「按 (scope, id) 存取规范记录 + 列表 + 删除」，不做引擎感知。实现：`store-fs` / `store-sqlite` / `store-memory`。
- **`locator`** 是唯一知道「某引擎的转录住哪」的地方（`claude` → `~/.claude/projects/<sanitize(cwd)>/`、`pi` → `<agentDir>/sessions/`……）。它不读内容，只算路径，**且必须由会话的 `cwd` 算，不许看「当前打开的项目」**。
- **`engines`** 只是清单：`list()` / `source(id)` / `sink(id)`。没有注册时机、没有生命周期。
- **`files`** 是唯一碰 fs 的地方（含 `uniqTmp` / `rename`）。有了它，`store-memory` + `files-memory` 就能把整个组件跑在内存里做单测，不需要 mock 框架。
- **`converter` 不是端口**，是组件内的一个纯函数模块（§8）；它只跟上面六个端口说话，不 import 任何具体引擎。

### 4.2 装配（工厂函数 + 选项对象）

```ts
export function createConversationHost(config: {
	ports: Partial<ConversationPorts>; // 只传覆盖项，其余用默认实现
	engines?: readonly EngineAdapter[]; // 不传 = 空清单（测试/只读场景）
	hooks?: ConversationHooks; // 三个可选回调，见 §4.3
}): ConversationHost;
```

三种宿主的装配差异，就是一个对象字面量：

```ts
// 桌面：默认 fs 存储 + 三个本地引擎
createConversationHost({ ports: { store: createFsStore(dataDir) }, engines: [claude, codex, pi] });
// 手机 / 轻端：换存储，砍掉开不了本地库的引擎
createConversationHost({ ports: { store: createSqliteStore(db) }, engines: [claude, pi] });
// 测试：全内存，零磁盘
createConversationHost({ ports: { store: createMemoryStore(), files: memoryFiles() } });
```

配置审计由工厂返回的 `host.dump()` 给出（用的哪些实现、挂了哪些引擎、缺哪些端口在用默认值）——一行 `JSON.stringify` 就能贴进 issue。不需要 Profile 的「谁替换了谁」这类图灵完备的表达。

### 4.3 三个钩子（对应内核的三态事件，但不建总线）

```ts
interface ConversationHooks {
	/** 准入：返回拒绝即中止本次转换，一个字节都不写。 */
	beforeWrite?(req: { id: string; target: EngineId }): Promise<Refusal | undefined>;
	/** 定制：给交接摘要追加宿主素材（工作树状态 / PR 引用 / 未完成目标）。 */
	composeDigest?(base: string, ctx: { record: ConversationRecord; target: EngineId }): Promise<string>;
	/** 修正：目标引擎的私有块字段（`raw` 的最后一公里）。 */
	normalizeBlock?(block: Block, engine: EngineId): Block;
}
// 观测走工厂返回值的订阅口：host.on("migrated", fn) / host.on("saved", fn)
```

三个钩子**都是可选参数**，不是事件表：没有注册顺序语义、没有短路谁先谁后、没有「两个监听器打架」的可能。`beforeWrite` 只拦「要不要写别人的库」这种一次性准入，不承担任何单源判定（本仓的投递门禁红线不在此列）。

## 5. 规范模型

```ts
interface ConversationRecord {
	schemaVersion: 1;
	id: string;
	title: string;
	scope: string; // 项目 / 对话列表的归属键（宿主定义，组件只当不透明字符串）
	cwd: string; // 引擎定位转录用，必须是会话自己的目录
	createdAt: number;
	updatedAt: number;
	pinned?: boolean;
	messages: MessageRecord[];
	/** 谁在承载这份对话、它被搬到过哪。 */
	provenance: {
		engine: EngineId;
		driverSessionId?: string; // 引擎原生续聊句柄
		origin?: OriginStamp;
		migrations?: MigrationReceipt[];
	};
	extensions?: Record<string, unknown>; // 宿主私有字段，组件原样保管
}

interface MessageRecord {
	id: string;
	role: "user" | "assistant" | "tool" | "system";
	at: number;
	blocks: Block[];
	toolCallId?: string;
	model?: string;
	provider?: string;
	extensions?: Record<string, unknown>;
}

type Block =
	| { type: "text"; text: string; truncated?: boolean }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; argumentsText?: string }
	| { type: "toolResult"; callId: string; isError?: boolean }
	| { type: "image"; dataUrl?: string; mimeType?: string }
	| { type: "notice"; text: string; level?: "info" | "warn" }
	| { type: "custom"; customType: string; data: unknown }
	| { type: string; raw?: unknown; [k: string]: unknown }; // 开放臂：引擎私有块

interface MigrationReceipt {
	id: string;
	at: number;
	from: EngineId;
	to: EngineId;
	mode: "restore" | "synthesize" | "handoff";
	targetSessionId?: string;
	targetPath?: string;
	coverage: "complete" | "condensed";
	dropped: { thinking: number; toolCalls: number; toolResults: number; images: number };
	messages: number;
	bytes: number;
	reason?: "no-sink" | "verify-failed" | "cwd-missing" | "window" | "engine-unavailable";
}
```

三条规则：

1. **开放臂不是垃圾桶**：`raw` 只为「原样带过去」存在，`converter` 不解释它；目标不认就丢并计数。
2. **`at` 必须单调**：重放时严格递增（同毫秒并列会让引擎按时间排序打乱轮次）。
3. **`extensions` 只由宿主读写**：组件保证往返不丢（这是宿主把 `errorInfo`、`sessionFile` 一类字段挂上去的地方）。

## 6. 引擎适配器：读 / 写各一套契约

```ts
interface ConversationSource {
	id: EngineId;
	available(): boolean;
	list(limit: number): Promise<SourceSessionMeta[]>; // 便宜 peek，不整份解析
	read(meta, ctx: ReadContext): AsyncIterable<MessageRecord>; // 有界流式
}

interface ConversationSink {
	id: EngineId;
	capabilities: {
		native: boolean; // 能不能被目标引擎 resume
		blocks: Partial<Record<Block["type"], boolean>>;
		maxPromptBytes?: number;
	};
	plan(record: ConversationRecord, ctx): Promise<SinkPlan>; // 只算不写：落点 / 将丢什么 / 预算 / 警告
	write(record, plan, ctx): Promise<SinkReceipt>; // 写 tmp；返回最终路径与 sessionId
	verify?(receipt, record): Promise<VerifyOutcome>; // 缺省实现见下
}
```

两条决定：

1. **`verify` 的缺省实现就是 `source.read`**：「写对了没有」只有一个判据——**它自己的读能不能把这份转录读回来**，且前 N 条块级等价。不要每个引擎另写自检；cindy 的 claude 适配器写完后正是再读自己的 jsonl 找 `sessionId`，把这条上升成契约缺省值即可。
2. **`plan` 与 `write` 分离**：转换有损，宿主必须在动手前看到「会丢 3 条 thinking、2 张图」。UI 上是一次预览，代码里是一次 dry-run；`dropped` 预测在 commit 时用实测覆盖。

**一致性测试包（conformance kit）是这套设计能撑住 20 个引擎的前提**：`server/core/conversation/testing/conformance.ts` 导出 `runAdapterConformance(adapter)`，每个适配器跑同一组断言：

| #   | 断言                                                                  |
| --- | --------------------------------------------------------------------- |
| A1  | `list()` 在目录缺失时返回空且不抛；`available()` 与实际目录一致       |
| A2  | 写 → 读回，前 N 条**块级等价**（截断项除外）                          |
| A3  | 孤儿 `toolResult` 被丢弃、孤儿 `toolCall` 被补桩                      |
| A4  | 时间戳严格递增                                                        |
| A5  | 无 sink 的引擎被断言「只能 handoff」，不得偷偷写库                    |
| A6  | `plan()` 是纯函数：同输入两次调用结果字节相同，且不产生任何磁盘副作用 |

## 7. 保真度四级 + 归档双表示

cindy 的关键结论（README 原文）：「跨 Harness 时会交接或重建引擎上下文，**并非把不同引擎的内部状态原样搬过去**」。
它的 `native` 只在「源引擎 == 目标引擎」时成立（复制转录 + 改 id/cwd），跨引擎一律交接文本。所以本组件要补的是第四级：

| 级               | 做法                                     | 成立条件                         | 代价                                |
| ---------------- | ---------------------------------------- | -------------------------------- | ----------------------------------- |
| **R** restore    | 归档里原样带着源引擎转录 → 写回 + 改身份 | 目标引擎 == 源引擎               | 无损、能原生 resume                 |
| **N** synthesize | 由规范记录**生成**目标格式               | 有 sink 且格式可写               | 有损（工具/思考/元数据），能 resume |
| **H** handoff    | 不碰目标库，投一条有界摘要               | 无 sink / verify 失败 / 窗口不够 | 有损、受窗口限制                    |
| **X** refuse     | 返回可解释拒绝，不改任何状态             | 目标引擎不可用、cwd 不存在       | —                                   |

两条由**格式自身**决定的硬规则（不是偏好，所以不需要谁拍板）：

- **thinking 绝不合成进 Claude 转录**：Anthropic 侧 replay thinking 需要合法 `signature`，而源适配器读取时签名字节已经丢失（cindy 也只留 `{ text, isRedacted }`）。伪造签名会让引擎侧调用直接失败。所以 thinking 只存在于规范日志与交接文本里，`synthesize` 时一律丢弃并计数。
- **`pi` 的 sink 用 SDK 的 `SessionManager.create(cwd, sessionDir)` / `appendMessage`**（公开静态工厂，裸进程可用，parent 链由它自己串），不手写会话文件；cindy 因为只做「同引擎搬家」才敢逐行改 header。

**R 级是压舱石**：有了它，A→B→A 能无损回来，且根本不需要「合成 A 的格式」。所以通用存储不是一份 schema，而是**双表示**：

```text
<bundle>
  manifest.json        格式版本 / minReaderVersion / 源 engine / 标题 / 原始 cwd / 计数 / sha256 清单 / exportFidelity
  conversation.json    规范记录头（不含 messages，避免重复）
  messages.jsonl       规范日志（任何引擎都能读）
  transcripts/<engine>/ 源引擎原生转录**原样字节**（R 级的素材，禁止二次序列化）
  media/<kind>/… + media-map.json   图片附件外置，正文只留引用
```

规则：`manifest.entries[].sha256` 逐条校验；`minReaderVersion` 是版本闸门（读不了就明说，不做半懂不懂的解析）；`exportFidelity` 如实标注（带原生转录 `full`，只有规范日志 `condensed`）；可选口令加密（scrypt + AEAD，只包 payload 不包魔数）。

### 7.3 `digest`：交接摘要有自己的预算模型

复用本仓现有的 `buildRebuiltContext` 是错的：它是 `[role] text` 扁平化 + 尾部 64k 字符截断，**工具调用与结果全丢**，服务的是「同引擎回滚重建」。跨引擎交接要的是**工作状态**：

- 最近 4 轮原文 + 早期用户请求压到 120 字 + 工具台账（改了哪些文件 / 跑了哪些命令 / 哪失败了）；
- 预算按**目标**窗口比例算（窗口 30%，硬上限 32k token / 100KB UTF-8——这是 cindy `agentHandoff.ts` 的量级）；
- `watermark`：第二次迁移只带增量；
- 摘要里显式声明「以下是上一会话的交接摘要」，别让目标模型当成用户原话；
- 采集时过滤 `provenance.migrations` 产物，**否则 A→B→A 是「摘要的摘要」指数膨胀**。

## 8. 迁移编排：单元工作即事务

```ts
// 组件内唯一的「副作用壳」：成功清空清理栈，失败逆序回滚。约 20 行，无级联、无作用域树。
async function withUnitOfWork<T>(fn: (u: UnitOfWork) => Promise<T>): Promise<T> { … }

async function convert(id: string, target: EngineId, opts?: ConvertOptions): Promise<ConvertResult> {
	return withUnitOfWork(async (u) => {
		const record = await ports.store.load(id);
		if (await hooks.beforeWrite?.({ id, target })) return { refused: true }; // 一个字节都不写
		const sink = ports.engines.sink(target); // 可能 undefined → H 级
		const plan = sink ? await sink.plan(record, { locator: ports.locator }) : undefined;
		if (sink && plan) {
			const tmp = await ports.files.uniqTmp(plan.target); // 先登记，失败即删
			u.onCleanup(() => ports.files.rm(tmp));
			const receipt = await sink.write(record, { ...plan, target: tmp });
			const ok = await (sink.verify ?? defaultVerify)(receipt, record);
			if (ok) {
				await ports.files.rename(tmp, plan.target); // 唯一提交点
				u.commit();
				return commit("synthesize", receipt); // store 换 engine + 记 receipt
			}
		}
		return commitHandoff(); // H 级：摘要 + 首条上下文
	});
}
```

四条不妥协：

1. **写 tmp 再 rename**：`rename` 是唯一提交点；rename 之前任何失败 = 目标库零痕迹。
2. **tmp 与锁登记进单元工作**：失败逆序回滚，不留半份文件。这层壳只有一次嵌套——不需要级联，也不需要框架。
3. **回退链是判定结果，不是异常处理**：`reason` 必须落进 receipt，UI 直接展示；「看起来成功了」是禁止态。
4. **幂等**：`(conversationId, target)` 的历史 receipt 有 `targetSessionId` 就原地重写（等价导入的 `behind` 刷新），不产生第二份文件。

## 9. 对外接口三面

```ts
// 面 1：TS 门面（宿主唯一入口；不暴露 ctx 内部）
export interface ConversationApi {
	list(q: { scope?: string; limit?: number }): Promise<ConversationSummary[]>;
	get(id: string): Promise<ConversationRecord | null>;
	append(id: string, records: MessageRecord[]): Promise<void>;
	engines(): Promise<EngineCapability[]>;
	plan(id: string, target: EngineId): Promise<SinkPlan | null>; // 预览：会丢什么
	convert(id: string, target: EngineId, opts?): Promise<ConvertResult>;
	exportBundle(id: string, opts?): Promise<Uint8Array>;
	importBundle(bytes: Uint8Array, opts?): Promise<ImportResult>;
}
export interface ConversationHost extends ConversationApi {
	on(event: "saved" | "deleted" | "migrated", fn: (p: { id: string; engine?: EngineId }) => void): () => void;
	dump(): HostDump; // 用了哪些实现、挂了哪些引擎、哪些端口在用默认值
	dispose(): Promise<void>;
}
// 同步工厂：装配没有异步激活，不需要 await（见 §4.2）
export function createConversationHost(config: ConversationHostConfig): ConversationHost;
```

- **面 2：`ConversationPort`** —— 与 `api` 同构的 request/response 形状（纯数据，无类实例、无函数），宿主任意套 HTTP / WS / JSON-RPC / IPC。放在 `server/core/conversation/ports.ts`，与 `api` 的关系由类型测试固定（形状漂移 = 编译失败）。
- **面 3：版本闸门** —— `SCHEMA_VERSION`（记录）/ `BUNDLE_FORMAT_VERSION` + `MIN_READER_VERSION`（归档）。跨进程 / 跨机器的兼容判断只认这三个数。

## 10. 不变量（写成测试）

| #   | 不变量                                                                                        |
| --- | --------------------------------------------------------------------------------------------- |
| I1  | `provenance.engine === target` 只在 `mode === "restore" \| "synthesize"` 且 verify 通过时成立 |
| I2  | 失败 / 取消 → `store` 里这条记录**字节级不变**（前后哈希比对）                                |
| I3  | 写出的转录被同引擎 `source.read` 读回，前 N 条块级等价（截断项除外）                          |
| I4  | 重放 `at` 严格递增；重复转换不产生同秒并列                                                    |
| I5  | A→B→A 之后 digest 体积增长 < 20%（不嵌套）                                                    |
| I6  | 目标路径由 `record.cwd` 推出，与「当前打开的项目」无关                                        |
| I7  | 一条会话同一时刻只有一个转换在跑（单元工作内的锁）                                            |
| I8  | 组件内不出现宿主依赖（守卫测试扫描 import 图）                                                |
| I9  | 宿主能在 20 行内被装起来：内存 store + 空引擎清单即可构造、可 `list`（不需要任何框架）        |     |

## 11. 分期

| 期     | 内容                                                                                                                                                                                                      | 交付判据                                                            |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **P0** | `server/core/conversation` 骨架：五个端口 + `createConversationHost` + `withUnitOfWork` + `store-memory`/`store-fs`/`files-memory`/`files-node` + claude/codex 两个 sink + conformance kit（落地情况见 §14） | 组件能在测试里独立跑（零宿主 import），pi↔claude 双向转换通过 I1–I8 |
| **P1** | `bundle` 编解码（双表示 + sha256 + 版本闸门）+ `digest` 预算模型 + 防回环                                                                                                                                 | 导出→导入→再导出，字节级幂等；digest 不嵌套                         |
| **P2** | 宿主接线：`server/` 把现有 `conversation-import` 的 5 个 source 迁进组件、加 `/api/conversation/*` 门面、Projection 单源（`toUiMessage`）                                                                 | 现有导入回归不变；左栏历史与真实转录一致                            |
| **P3** | 其余引擎 sink（按需）；API 格式导出（OpenAI / Anthropic / Markdown）                                                                                                                                      | 只承诺可读，不承诺 resume                                           |

## 12. 与 cindy 的对照

**借鉴**

| cindy 的做法                                                                               | 出处                                          | 落点                    |
| ------------------------------------------------------------------------------------------ | --------------------------------------------- | ----------------------- |
| 归一化消息（`user/assistant/tool_use/tool_result/thinking`）+ 21 个瘦适配器                | `session-import/types.ts` · `sources/*.ts`    | §6 `ConversationSource` |
| `materialize()` 写完再 `verify()` 读回，失败降级并记原因                                   | `sources/claude.ts:315-356`                   | §6 `verify` 缺省实现    |
| 批量事务写：400 行 / 4MB、`clientId` 幂等、`createdAt` 单调 floor                          | `session-import/writer.ts`                    | §5 规则 2 · §8 幂等     |
| 迁移产物标记过滤，防摘要嵌套                                                               | `session-import/handoff.ts:17`                | §7.3                    |
| 归档双表示：manifest + `messages.jsonl` + `transcripts/<engine>/*` + media + sha256 + 加密 | `session-share/sessionShareExport.ts:676-820` | §7 `bundle`             |
| 交接文案预算：窗口 30%、跨引擎 32k token、ACP 100KB、full/delta 双模、`coverage` 二值上报  | `maker-ipc/agentHandoff.ts`                   | §7.3 `digest`           |

**不借鉴**

1. **把 `agentMeta` 塞进 content 的 JSON 字符串**（`writer.ts: toRow`）：类型靠约定、读时要 parse。→ `provenance` / `extensions` 显式字段。
2. **消息真值放 SQLite + 24 个 session 迁移**（drizzle）：那是宿主选择，不是组件的形状。→ `store` 是可替换服务。
3. **账号作用域那套**（`ownerScopeKey` / `pushStamp` / `dbEpoch`）：单机场景用不上。→ `scope` 只是一个不透明字符串。
4. **一条 marker 消息 = 交接**：语义靠读的人约定。→ 交接是 `receipt` + 首条上下文，可审计。
5. **Electron 主进程式的隐式装配**（模块级单例 + IPC 直连）：它的 `executor.ts` 直接 `getDbClient()` 取全局库。→ 端口显式传入，测试可全内存。

## 13. 验证计划

- `tests/unit/conversation-kernel-boundary.test.ts`：扫 `server/core/conversation/**` 的 import 图——第三方依赖、以及任何逃出内核目录的相对引用即失败（I8）。
- `tests/unit/conversation-conformance.test.ts`：claude / codex / pi 三个适配器跑同一套 A1–A6。
- `tests/unit/conversation-convert.test.ts`：R/N/H/X 四级各自的路径 + verify 失败降级（带 `reason`）+ 失败后记录哈希不变（I2）+ 二次转换复用 id（I4/I7）。
- `tests/unit/conversation-bundle.test.ts`：导出/导入字节幂等、sha256 校验、`minReaderVersion` 拒绝、加密往返。
- `tests/unit/conversation-digest.test.ts`：孤儿修复、图片外置、截断、预算、watermark 增量、不嵌套（I5）。
- `tests/unit/conversation-port-shape.test.ts`：`ConversationApi` 与 `ConversationPort` 形状一致（编译期 + 运行期各一次）。
- `tests/unit/conversation-host-assembly.test.ts`：20 行装起一个宿主（I9）；缺端口走默认实现；`dump()` 如实反映装配，不撒谎。

## 14. 落地记录（P0，已完成）

代码：`server/core/conversation/`（23 个文件，零宿主依赖）；测试：`tests/unit/conversation-{kernel-boundary,host-assembly,convert,conformance}.test.ts`。

> 路径沿革：P0 落地时在 `server/core/conversation/src/`，P2 整包搬到 `server/core/conversation/`（见 [`architecture-packages-retirement.md`](architecture-packages-retirement.md)）。下文 P0 表格里的旧路径保留为历史记录。

落地时有五处按第一性约束做了调整，都是「设计稿写的时候还没碰到真代码」：

| #   | 设计稿                                            | 落地                                                                | 为什么改                                                                                                                                                                                                 |
| --- | ------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | P0 含 **pi** sink（走 SDK `SessionManager`）      | **pi 适配器移到宿主侧**，组件只带 claude / codex                    | 组件不许依赖 `@earendil-works/*`（I8 守卫），否则「零宿主依赖」当场失效。pi 的格式属于那个 SDK，就该住在有 SDK 的地方                                                                                    |
| 2   | 六个端口（含 `bundle`）                           | P0 五个端口：`store` / `locator` / `engines` / `files` / `digest`   | `bundle` 是真·P1（归档编解码要定 manifest + 哈希 + 加密）；P0 先做通「一份记录 ↔ 两个引擎」。**顺手发现必须补第六个端口 `files`**——没有它，适配器只能自己 `import node:fs`，「内存里跑组件」也就无从谈起 |
| 3   | `locator` 决定**完整落点**                        | `locator.rootFor(engine)` 只给**数据根**，文件名/日期分片由适配器算 | 落点规则 = 引擎的格式知识。拆到两处必然漂移（claude 的 `sanitize(cwd)` 目录名、codex 的 `YYYY/MM/DD` 分片都只有适配器知道）                                                                              |
| 4   | `verify` 读最终落点                               | `verify` 读 **tmp**                                                 | 提交点是 `rename`，验证发生在它之前——读最终落点等于读空气。这条是被 A6 一致性断言顺手抓出来的（见下）                                                                                                    |
| 5   | `targetSessionId` 用 `randomUUID()`，有回执就复用 | 由 `(会话 id, 目标引擎)` **确定性推导**                             | `plan()` 得是纯函数，否则「预览」和「执行」指向两个不同文件。确定性顺带把幂等变成结构性保证：同一份会话搬去同一引擎只有一个目标会话                                                                      |

**一致性测试包抓到的第一个真 bug**：`plan()` 里调 `randomUUID()` 让 A6（plan 纯函数）当场红。这正是它存在的意义——适配器写得再多，边界也不会因为人肉 review 而消失。

### P1 落地记录（归档双表示 + `restore`）

代码：`src/bundle.ts`（容器编解码）· `src/archive.ts`（导出/导入）· `host.exportBundle/importBundle` · claude/codex 的 `sink.restore`；测试：`tests/unit/conversation-bundle.test.ts`（10 条）。

| #   | 设计稿                       | 落地                                                                                      | 为什么改                                                                                                        |
| --- | ---------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 6   | 归档是 zip（cindy 用 jszip） | **零依赖自描述容器**：`magic "CVBNDL01"` + header JSON + 连续 payload，每 entry 带 sha256 | 组件的 import 守卫只允许 `node:` 与包内相对引用（I8）。宿主随时能用 `ports.bundle` 换成 zip，格式不外泄到业务层 |
| 7   | 归档含 `media/`              | 只带 `conversation.json` / `messages.jsonl` / `transcripts/<engine>/*`                    | 组件还没有媒体端口；图片在规范化阶段已外置成 mime 标记，媒体落地属于 P2                                         |
| 8   | —（未预见）                  | scrypt 必须显式 `maxmem`                                                                  | `128·N·r` 正好顶到 Node 默认的 32MB 上限，不传就抛 `memory limit exceeded`——写“对口令”用例时踩到                |

三条实现细节值得记住：

1. **`restore` 之前先落记录**：还原失败也不能把这份会话丢掉（宁可交接，也不许“导进来什么都没有”）。
2. **`restore` 拒绝改写**：转录里的 `sessionId` / `session_meta.id` 与文件名不一致就返回 `null`（它是原件，改了就不是了）。
3. **id 撞车不覆盖**：同 id 已存在时重排 id 并在结果里留 `remappedFrom`——导进来的是“那一份”，不是“那一格”。

**尚未落地**：`digest` 的 watermark 增量（P1 余项）、媒体条目（P2）、`pi` 适配器接线（P2）、宿主侧 `toUiMessage` 投影与 `/api/conversation/*` 门面（P2）。
