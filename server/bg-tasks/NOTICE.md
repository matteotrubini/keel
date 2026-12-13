# 第三方来源与许可

本目录（`server/bg-tasks/`）的后台任务壳机件**改造自** [pi-background-tasks](https://github.com/ismailsaleekh/pi-background-tasks) v2.6.10，
按 keel 的契约重写（不走 npm 依赖、不加载那个 pi 扩展）。原项目以 ISC 许可发布，其许可与版权声明按 ISC 要求
随源码保留如下。

## 改动说明（相对上游）

搬进来的只有 shell 任务这一半，且做了裁剪与重写：

| 本目录文件    | 上游来源                                            | 改动                                                                                                                      |
| ------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `types.ts`    | `src/core/common.ts`                                | 只留 shell 任务的规格/快照与状态词表；删掉 delegate / fusion / attested / 遥测 / token&tool usage 全部字段                |
| `shell.ts`    | `src/core/shell-policy.ts`                          | 收敛为「一行命令 → spawn 目标」两个函数（原项目的 shell 能力协商、reload 交接不带过来）                                   |
| `durable.ts`  | `src/core/task-durable.ts` + `common.ts` 的日志读取 | metadata 改走 keel 的 `server/core/runtime/versioned-doc.ts`；输出读取改为按字节窗口 + UTF-8 残片丢弃                       |
| `registry.ts` | `src/core/registry.ts`                              | 只保留起停/超时/看门狗/终态真值；新增「终态任务留存」与「重启对账」（上游靠 EventBus 宿主接口与 reload 交接，这里不需要） |
| `host.ts`     | 无（keel 自有）                                     | 宿主单例 + `<dataDir>/bg-tasks` 目录单源                                                                                  |
| `index.ts`    | 无（keel 自有）                                     | 对外入口 + `CompatJobRegistry`（旧 `JobRegistry` 形状的迁移壳）                                                           |

**没有搬**：`src/extension.ts`（pi 扩展注册面）、`src/core/host-api.ts` / `host-protocol.ts`（EventBus host v1）、
`src/core/host-results.ts`、`src/core/delegate/**`、`src/core/fusion/**`、`src/core/attested-*`、`src/core/pi-launch.ts`、
`src/core/context/**`、`src/core/update-check.ts`、`src/ui/**`（TUI dock）、`src/core/reload-shell-owner.ts`。

## 上游许可（ISC，原样保留）

```
ISC License

Copyright (c) 2026

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```
