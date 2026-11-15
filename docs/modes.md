# 三种运行模式（off / single / multi）

> 卡：T-20261115205827。模式是**流程强度**开关，不是权限系统；同一份台账可以在模式间切换，既有字段保留、不删。

## 1. 三态定义与真实差异

| 维度 | off（未开启） | single（单主会话） | multi（多主会话） |
|---|---|---|---|
| 台账 | 无 `.agents/flow`（工具报 usage，先 init）或 `runtime.mode=off`（写任务 skipped） | 有台账，一个主会话写 | 多主会话共享台账 |
| 建卡 | 不建卡也能干活；`flow_task` 写操作返回 `skipped` | 建卡 + 九阶段 | 建卡 + 九阶段 + 子卡聚合 |
| claim/回执 | 无 | 无（写操作直接生效） | 必须有 open claim，收口要 outcome=ok |
| mount | 无 | 不要求 | 主卡 →implementing 必须有合法 mount |
| round/attempt | 无 | 无上限 | 工单轮次/尝试上限生效 |
| 子卡聚合 | 无 | 不支持 | 支持（children/聚合死锁检查） |
| worktree | 无 | 不用 | 每线一树、`worktree merge` |
| 门禁 | 仅手动 `flow gate run` | 约定跑 precommit/tests（无硬守卫） | 全部门禁 + 门 A/门 B |
| 决策台账 | 可选/不启用 | 可选（不阻塞） | 决策阻塞收口 |
| 面板/CLI | 只读面板 + 手动 CLI | 显示 mode=single | 按会话过滤、显示 mode=multi |

## 2. 什么时候用哪一种

- **off**：试用、一次性脚本、只想看面板；不需要审计与门禁。
- **single**：一个人 + 一个主会话推进项目；要卡与门禁，但不需要 claim/mount/worktree。
- **multi**：多个会话/子代理并行、需要写域互斥、worktree 隔离、决策阻塞和完整审计。

## 3. 状态与 schema

`flow.json` 字段（顶层 `mode` 已被 simple/full 占用，三态用 `runtime.mode`）：

```json
{ "schema": 1, "runtime": { "mode": "single" } }
```

- `runtime.mode` ∈ `off|single|multi`；坏值在 `sanitizeContract` 记 `manifest-invalid` 并回退 `multi`。
- **解析单点**：`resolveMode(contract)`（`lib/store/contract.mjs`）→ `{mode, source}`；`source=project|default`。
- **向后兼容**：旧 `flow.json` 没有 `runtime.mode` → 视为 `multi`（保持既有门禁行为，不静默放宽）。
- **迁移**：只加字段，不删既有 `claims/mount/dispatch` 段；切回 multi 立即恢复全部门禁。

## 4. 权限后果与错误码

| 入口 | off | single | multi |
|---|---|---|---|
| `flow task add/update` | 无台账：`code=usage`（run flow init first）；有台账且 `runtime.mode=off`：`code=skipped`，不新建任务文件 | 允许 | 允许（+claim/mount 门） |
| `flow decision *` | 允许（不阻塞） | 允许 | 允许（收口阻塞） |
| `flow gate run` | 允许（手动） | 允许 | 允许 |
| `dispatch` | 拒绝：`skipped` | 允许（单角色，无 claim） | 允许（全量） |

越权错误码：`usage`（无台账，需先 `flow init`）、`skipped`（有台账且 `runtime.mode=off` 时写任务）、`invalid`（single 下显式要求 multi 能力，如 worktree/aggregate）。

> `source` 说明：`flow config explain runtime.mode` 的 `source` 在 CLI 路径恒为 `project`——`sanitizeContract`
> 会把缺省 `runtime.mode` 补成 `multi`，所以读不到 `default`；`resolveMode()` 对**未经 sanitize 的裸契约**
> 才会返回 `source=default`。这是实现事实，不打算为显示而改 sanitize（避免把「缺省」和「显式 multi」混为两种状态）。

## 5. 查看与切换

```bash
flow config get runtime.mode
flow config explain runtime.mode   # {value, source=project|default}
flow config set runtime.mode single
```

## 6. 本卡范围

只做模式判定 + 读写守卫 + 显示；**不做**多主会话的并发合并算法（另开卡）。