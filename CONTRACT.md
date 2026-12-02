# project-flow 契约（schema 2）

> 目标真源：[docs/GOALS.md](docs/GOALS.md)（最重要：减少 AI 思考机会与长度；核心：明确流程 /
> 明确验证 / 清晰语义 / 并行不冲突；扩展：框架可见 / 语义变化 / 会话状态）。本契约与代码
> 的所有取舍以此为准。

`project-flow` 现在是**项目的流程台账**，面板是它的只读视图（唯一例外：「初始化」按钮
POST `/api/project-flow/init`，仍走同一 `packages/core/lib/core.mjs`）：实验（含 parent 谱系）、
任务、门禁定义与门禁运行记录都写在项目自己的 `.agents/flow/` 目录里。写入只有两个入口——
`packages/core/lib/core.mjs`（Host 工具与 `packages/cli/bin/flow.mjs` 共用）——面板、脚本、代理都不要直接改 JSON。

- 存储根：`<root>/.agents/flow/`（首次 `flow init` 创建）
- 契约文件：`<root>/.agents/flow/flow.json`，`schema: 2`
- 单一写者：`packages/core/lib/core.mjs`；CLI 只做参数解析与输出，校验/加锁/原子写全部在 core
- 写操作前若 `flow.json` 不存在 → `FlowError('usage', 'run flow init first ...')`
- 只依赖 `node:fs` / `node:path` / `node:child_process`，无 npm 依赖、不联网

## 1 目录布局

```
<root>/.agents/
  flow/
    flow.json               契约（schema 2）
    logs/<gateId>/<ts>.json 门禁运行记录，<ts> 为 started_at 把冒号换成连字符
    .lock                   写锁（临时文件，含 pid/host/token；30 秒未刷新可接管；不要提交、不要展示）
  experiments/<id>.json     实验记录，如 E-20261028-01.json
  tasks/<id>.json           任务记录，如 T-20261028-57.json
  gates/<id>.json           门禁定义，如 precommit.json
  decisions/<id>.json       决策记录，如 D-20261031-01.json
  description/              项目描述台账（project.json / files/ / tasks/）
  heartbeat/                心跳（运行时产物，不入库）
```

`flow/` 只承载契约与门禁运行日志；五类记录目录（experiments/tasks/gates/decisions/description）
与 `flow/` 平级，均在 `<root>/.agents/` 下。

子目录可由契约覆盖（见 §2），但覆盖值必须留在项目根内；`<id>` 一律是安全路径段（不含 `/`、`\`、`.`、`..`）。

### 1.1 代码模块职责

上面是**数据**布局，这里是**代码**布局。依赖方向只有一种：上层指向下层，**无环**。

| 模块 | 职责 | 谁依赖它 |
|---|---|---|
| `packages/dsh-plugin/index.js` | 插件入口：注册工具/技能/HTTP 路由/宿主事件监听 | 宿主 |
| `packages/dsh-plugin/host/*.mjs` | Host 装配拆分（2026-11-08 框架会话）：`shared`=常量/工作区作用域/HTTP 助手；`session`=心跳/提醒/捕获/会话钩子；`state`=快照池与 HTTP 读路由；`team`=团队板读面；`routes`=init/gate 写路由；`enforce`=P2 权限面；`tools`=工具定义与注册；`skills`=技能注册。**`packages/dsh-plugin/index.js` 只做 `apply` 装配** | `packages/dsh-plugin/index.js` |
| `packages/core/lib/aspect-lock.mjs` | **aspect 占用登记 + 租约**（T-20261112183138；2026-11-28 T-20261128121901 把它从 `host/` 目录上移到 core 根，断 cli↔plugin 反向边）：`acquire` 有界轮询排队、`renew` 续租、`release`/`sweep` 回收；判活复用心跳 `livenessOf`，租约过期优先于 pid 存活；存储 `.agents/aspect-locks/<aspect>.json`。**不留 re-export 兼容 shim** | `packages/dsh-plugin/host/session.mjs`、`packages/core/lib/dispatch.mjs`、`packages/cli/lib/cli/aspect.mjs`、`packages/cli/lib/cli/health.mjs` |
| `packages/core/lib/tool-trace.mjs` | **工具调用自动留痕**（T-20261115111549；同日 T-20261128121901 从 `host/` 目录上移到 core 根）：监听宿主 `tool/call`/`tool/result` 追加 `.agents/flow/tool-trace.jsonl`，只记工具名/参数 key 与长度/状态/耗时/错误码，5MB 轮转；`FLOW_TOOL_TRACE=0` 关闭 | `packages/dsh-plugin/index.js`（`registerToolTrace`）、`packages/cli/lib/cli/trace.mjs` |
| `packages/cli/bin/flow.mjs` | CLI **薄入口**（2026-11-11 拆分后 520 行）：SPEC/参数解析/dispatch/退出码；命令实现全部在 `packages/cli/lib/cli/` | 人、脚本、门禁 |
| `packages/cli/lib/cli/*.mjs` | CLI 命令实现（Phase 1 第 4 期）：`shared` 信封与助手、`tasks`/`exp`/`gates`/`decisions`/`heartbeat`/`desc`/`check`/`state`/`misc` 按域拆分；`contract` 是 `--json` 契约的机器可读单一真源；`mcp-server` 暴露完整查询/写入工作流，`packages/core/lib/mcp/orchestrator.mjs` 负责 queued 任务领取、本地 runner 派工与父子聚合；所有写盘仍经 core 门面与同一把 store 锁 | `packages/cli/bin/flow.mjs`（含 `mcp-serve` 子命令） |
| `packages/core/entry/{backend,state,dispatch,fs,records,checks,desc}.mjs` | **core 公开面（B2，T-20261128134104；B3 终态 T-20261128144212）**：七个 barrel，只做 `export { … } from '../lib/…'` 的 re-export，不写逻辑；导出集合 = 跨包实际用到的符号（按需列举，不用 `export *`，避免同名歧义静默丢名）。`backend`=后端 API 面、`state`=阶段/快照/团队板/否决/捕获/指令、`dispatch`=派工/模式/简单卡/worktree/命令识别/aspect 锁/MCP 编排、`fs`=util/atomic/backup、`records`=心跳/门禁/任务/单元记录原语、store、检查与工具留痕、`checks`/`desc`=**惰性专用**入口（`lib/checks.mjs`、`lib/desc.mjs` 允许缺失，调用方必须 `import(new URL('…/entry/checks.mjs', import.meta.url))` 并降级成可读错误；并进共享 barrel 会让任何静态 import 都把它变成加载期硬依赖，等于取消这条降级语义）。**包模型是一个包可以有多个根**：`cli = packages/cli/bin/ + packages/cli/lib/cli/`（最长前缀优先），两根互引是**包内引用**、不经公开面。**方向矩阵（2026-11-28 用户裁定，`scripts/package-boundaries.mjs` 的真实规则）**：`plugin → core` 只许 `packages/core/entry/`（深引用红）；`cli → core` **放行，深引用也可以**（cli 与 core 不要求 0 依赖）；`plugin → cli`、`core → cli`、`core → plugin`、`cli → plugin` 一律禁止；包内引用（含 cli 两根互引）不判。矩阵与红→绿反例见 `test/t-20261128134104-package-boundaries.test.mjs`。**B3 已收口**：① 历史 40 条 cli→core 深引用已改走 `entry/`；该方向现已**放行**，`allowedCliToCore` 只作观测计数（不判红、不设预算，2026-11-28 用户裁定）；② 内部文件级非 import 耦合 **1 条，且登记为 `allowed-exception`**——`packages/dsh-plugin/host/state.mjs` 的 state worker 脚本路径：worker 入口必须是实现文件本身，走 barrel 会把公开面整棵 re-export 图拖进 worker、并废掉「没有 core 也能降级」的语义；指向 `entry/` 的惰性加载与 cli 包内的惰性加载都**不计**债务（与规则①同一口径：写死公开面不泄露内部结构）；③ `packages/core/lib/core.mjs` 的 `pluginBinPath()` **不再内置默认值**——只认 `PROJECT_FLOW_CLI_BIN`（`packages/cli/bin/flow.mjs` 启动时自己设置）或 `initProject(root, { cliBin })`（宿主 init 路由注入），两者都没有就抛 `FlowError('invalid')` 并让种子降级成一条 `default-gate-failed:` warning，**core 不再知道 cli 装在哪** | `packages/dsh-plugin/**`（`packages/cli/bin/flow.mjs` 只经 `dispatch` 取 `simple/cards` 的 `modeOf`/`writeMode`）、`packages/cli/**` |
| `packages/core/lib/core.mjs` | **契约装配与对外门面**（Phase 1 后 501 行）：gate seeds、`initProject`、只读聚合 `readStoreState`，其余 97 个 API 从各域 import 后原样 re-export；域模块之间不 import core，全部写盘仍经同一把 store 锁 | 工具层、CLI、快照 |
| `packages/core/lib/desc.mjs` | **描述台账模型**（纯函数）：`description/` 三族记录的校验、build 回填（哈希/import）、模块图推导（`moduleEdges`）、漂移检查（`checkDescription`）、确定性渲染。**不 import core**（与 `checks.mjs` 同一策略：模型只算，锁内编排与写盘在 core） | core |
| `packages/core/lib/ignore.mjs` | 仓库级统一忽略目录（`.worktrees`/`.agents`/`node_modules` 等）单点真源；`packages/core/lib/desc.mjs` 描述 walk 与 `scripts/module-domain.mjs` 扫描共用（T-20261115195135） | `packages/core/lib/desc.mjs`、`scripts/module-domain.mjs` |
| `packages/core/lib/source-scan.mjs` | 零依赖源码扫描器（仅 import `./util.mjs` 的 `FlowError` 用于非法入参）：JS/TS/JSX 的注释剥离与顶层声明、Python 的 `def`/`class`/顶层赋值/import；产出 `declarations`（含 `identifiers`）供模块归属推导。**不 import 其它 lib 模块**（扫描器不认识项目，只认识文本） | `packages/core/lib/desc.mjs` |
| `packages/core/lib/store/contract.mjs` | **契约与存储路径**（Phase 1）：schema-2 默认值、类型修复/归一、契约读写、记录目录解析（containment）、`assertInitialized`、**唯一的锁入口 `withLock`**。零业务规则 | core |
| `packages/core/lib/store/git-root.mjs` | **git 探测与项目根归一**：`gitProbe` / `gitMainWorktree` / `resolveProjectRoot`（只重定向工作树根，普通目录不 spawn git）。契约层与心跳共用一份规则 | core |
| `packages/core/lib/store/records.mjs` | **记录层原语**（2026-11-11 Phase 1）：目录读集合、单条读、id 生成、占用保护、入参校验原语、排序与 status 计数。零业务语义、不 import core；core 从这里 import | core |
| `packages/core/lib/lock.mjs` | 写锁与 CAS 接管（30 秒过期、`takeover-claim`） | core |
| `packages/core/lib/atomic.mjs` | 原子写（临时文件 + fsync + 改名 + 目录 fsync + 重试） | core、lock |
| `packages/core/lib/paths.mjs` | 路径 containment（拒绝绝对路径、`..` 逃逸、真实路径越界） | core |
| `packages/core/lib/proc.mjs` | **进程树杀灭的唯一实现**（POSIX 进程组 / win32 `taskkill /T /F` + grace 兜底） | core、checks |
| `packages/core/lib/gates/records.mjs` | **门禁域**（Phase 1）：门禁定义与步骤归一、CRUD、按 phase 运行、运行日志读取。运行时只取锁写日志，步骤执行在 `packages/core/lib/runner.mjs` | core、CLI |
| `packages/core/lib/runner.mjs` | 门禁步骤执行（spawn、超时、输出截断、`expect` 求值） | core |
| `packages/core/lib/util.mjs` | 零依赖叶子：`FlowError`、warning 通道、深拷贝、时间格式、`isPlainObject`、`pad` | 上面全部 |
| `packages/core/lib/experiments/records.mjs` | **实验域**（Phase 1）：七字段校验、谱系、分流与 counts；直接 import tasks（单向） | core、CLI |
| `packages/core/lib/decisions/records.mjs` | **决策域**（Phase 1）：D- 记录生命周期、答案、GC、提醒；直接 import tasks/gates | core、CLI |
| `packages/core/lib/description/records.mjs` | **描述台账编排**（Phase 1）：build/set/plan/apply/render 的锁内读写；纯规则仍在 `packages/core/lib/desc.mjs` | core、CLI |
| `packages/core/lib/description/gate.mjs` | **描述阶段门**：stage×计划状态判定，供 tasks 注入调用 | core |
| `packages/core/lib/tasks/records.mjs` | **任务域**（Phase 1）：记录校验/构建/投影、九阶段、父与 owner 校验、归档与清扫。描述门与实验 id 由 `configureTasks` 注入 | core、CLI |
| `packages/core/lib/heartbeats/records.mjs` | **心跳域**（Phase 1）：心跳根归一、存活证据、读写 API、GC 与面板投影。不 import core；任务建卡能力由 `configureHeartbeats` 注入 | core、CLI |
| `packages/core/lib/backup.mjs` | 台账本地快照与体检：`createBackup`/`listBackups`（跳过 `worktrees`/`tmp`、按 `keep` 剪枝）、`doctorReport`（契约/目录/git 忽略/快照新鲜度）、`backupHealthWarning`。**不 import core**，供 CLI 与宿主使用 | CLI、`packages/dsh-plugin/host/session.mjs` |
| `packages/core/lib/stage.mjs` | 九阶段状态机（`stage` 表/边/`stage→status` 派生）**唯一真源**；只有数据，不捕获不派工（派工在 `packages/core/lib/dispatch.mjs`） | core |
| `packages/core/lib/worktree.mjs` | 每线一 worktree：`flow worktree new/list/merge/remove/gc`、`list --stale` 待回收视图、manifest `.agents/flow/worktrees.json`、派工时的线分配（A1，T-20261113153750；回收与 scope 线 T-20261115195135-02） |
| `packages/core/lib/dispatch.mjs` | P3b 派工核心：`queued-* → 角色` 映射（analyzer/implementer/reviewer）、角色提示词、派工回执（写 `checkpoints`）、`subagents` 服务取用。**不 import core**（core 由工具层注入），纯函数可单测 | `packages/dsh-plugin/tools/tasks.mjs` |
| `packages/core/lib/capture.mjs` | P1 捕获流水线（**2026-11-11 起默认关闭，`config.capture: true` 才开**）：pre-step 过滤/去重后**立即落盘**（`captureTurnStart`），turn-stopping 的 `captureTurnStop` 只作兜底（pending 空即 no-op）；产出 §9 状态块与栈顶选取。**不 import core**（core 由 `packages/dsh-plugin/index.js` 注入） | `packages/dsh-plugin/index.js` |
| `packages/core/lib/checks.mjs` | `flow check` 的脚本类检查执行器。**不 import core**（可独立工作） | `packages/cli/bin/flow.mjs`（动态 import） |
| `packages/core/lib/instructions.mjs` | 面板指令 inbox 的**唯一归档实现**（T-20261115110334）：`readInbox`（未归档项，at 倒序）、`unreadCount`、`ackInstructions`（移入 `inbox/archive/` + 追加 `instruction-audit.jsonl`）。HTTP ack 路由与 CLI `flow instruction list|ack` 共用；纯文件操作，不 import core/host | `packages/dsh-plugin/host/routes.mjs`、`packages/core/lib/state-snapshot.mjs`、`packages/cli/lib/cli/instructions.mjs` |
| `packages/core/lib/state-snapshot.mjs` | 面板只读快照装配；同时是**降级网关**（`requireCore`/`coreModule`）：除 MCP 外所有 adapter 均经 `packages/core/lib/backend/api.mjs`，网关只服务 `packages/dsh-plugin/index.js` 的启动降级探测与 state-degradation 测试（正常读写路径不再走它） | `packages/dsh-plugin/index.js`（降级探测）、`packages/dsh-plugin/plugin/*`（warnings） |
| `packages/dsh-plugin/tools/subtasks.mjs` | P4 `flow_subtask` 工具：`add`（子任务直接落 `queued-analysis`）/ `update`（仅 notes+stage，走 `assertTransition`）/ `remove`（**软关闭**：`stage=done` + `notes` 追加 `[removed]`，不物理删除）；写入一律走 core 的 `addTask`/`updateTask` | `packages/dsh-plugin/index.js` |
| `packages/core/lib/commands.mjs` | D-02 命令解析（`建议/继续/暂停/开始/决策/状态`）：**只识别、不执行**；capture 对 `/` 前缀不入账，reminder 只注入一行给模型看 | `packages/dsh-plugin/index.js`（reminder） |
| `packages/core/lib/veto.mjs` | P4 分析期否决：`vetoSubtask`（会话自决、不建决策）/ `vetoTask`（建 modify\|delete 决策、任务停在 analyzing）/ `applyVetoAnswer`（modify 回 queued-analysis，delete 到 done）；**不碰团队板** | `packages/dsh-plugin/index.js`（`flow_veto`） |
| `packages/core/lib/team-sync.mjs` | 团队板对账 + 本地挂载：读面 `readTeamBoard(ctx, agent)`（真实宿主 API 以 `caller` 为授权凭据）与 `reconcile`（matched/missing/orphaned）**零写入**；`linkTask`/`unlinkTask` 是**本地写者**（只改记录的 `team` 字段，经 `api.tasks.updateTask`，每次调用各自取锁，不碰 Team 服务）；**不映射** `TeamTaskView.status` 与九阶段 | `packages/dsh-plugin/index.js`（工具/面板读路径）、`packages/cli/lib/cli/tasks.mjs`、`packages/dsh-plugin/tools/tasks.mjs` |

| `packages/dsh-plugin/tools/*.mjs` | 模型侧工具定义（function schema + 处理函数） | `packages/dsh-plugin/index.js` |
| `packages/dsh-plugin/plugin/*.mjs` | 子插件挂载骨架（`mount`）与共享参数（`shared`） | `packages/dsh-plugin/tasks.js`/`packages/dsh-plugin/gates.js`/`packages/dsh-plugin/experiments.js` |
| `packages/core/lib/backend/*.mjs` | **后端单一 API 层**（T-20261112154526）：CLI/工具/MCP 等 adapter 的唯一入口；按命名空间薄转发 core（锁、校验、写盘、警告仍在 core），本层不做 DTO/缓存/跨调用事务；adapter 不得直接 import core | `packages/cli/lib/cli/check.mjs`、`packages/cli/lib/cli/state.mjs`（迁移中） |
| `packages/dsh-plugin/client.js` | 浏览器 bundle：**零 import、无构建步骤**，因此不能放进 `packages/core/lib/`，2026-11-28 随插件面搬进 `packages/dsh-plugin/`；宿主按经典脚本原样下发，2026-11-11 评估后**保持单文件 + `#region` 分区**（见 `docs/module-boundaries.md` §7.1） | 面板 |
| `packages/dsh-plugin/` 下的 `tasks.js`/`gates.js`/`experiments.js`/`tui-host.js` | 子插件/TUI 入口，**被根 `package.json` 的 `exports` 逐条点名**（目标为 `./packages/dsh-plugin/…`），是 npm 包契约的一部分；装载 target 仍是仓库根，**不要再搬到独立子包**（T-20261128124810） | 宿主 |

三条**由测试守着**的结构纪律（`test/t-20261107-module-boundaries.test.mjs`）：
`packages/core/lib/checks.mjs` 不得 import `packages/core/lib/core.mjs`；`packages/core/lib/*` 依赖无环、`util.mjs` 是叶子；
`spawnSync('taskkill'` 全 lib 恰好一处。

**去重判据**（踩过坑，写下来防复发）：判断两个同名函数能否合并，先分四类——
**过时前提**（注释理由已失效 → 可删）、**等价但刻意自足**（如 `state-snapshot` 的
`isPlainObject`，worker 不许 import 宿主 → 不动）、**语义分叉**（如 `timeValue` 无效值
`-Infinity` 是排序哨兵 vs `util` 的 `0` → 绝不能合）、**同名不同物**（如 `packages/cli/bin/flow.mjs`
的 `pad` 按显示宽度补表格 vs `packages/core/lib/util.mjs` 的 `pad` 是时间戳补零 → 绝不能合）。
`state-snapshot.mjs` 的路径 containment 是**算法重复但 sink 刻意分开**：它把拒绝写进
本次 payload 的 `warnings[]`，`packages/core/lib/paths.mjs` 写全局通道——混用会让面板轮询偷走 core
警告，`test/warnings.test.mjs` 的《面板读路径 drain 后丢弃》用例守着这个隔离。

**已知结构债（有意欠的，不是疏忽）**：`packages/dsh-plugin/tools/*` 曾为了拿 `requireCore` 静态 import
`state-snapshot.mjs`（1200+ 行），而实际只用其中 2–3 个纯函数——约 **70% 依赖体积不可达**。
**2026-11-13 T-20261112154526 切片 3 已收口**：`packages/dsh-plugin/tools/{tasks,subtasks,gates,experiments}.mjs`
与 `packages/dsh-plugin/host/tools.mjs`、`packages/dsh-plugin/host/routes.mjs` 改走 `packages/core/lib/backend/api.mjs`，不再 import
`state-snapshot.mjs` 的 `requireCore`/`coreModule`（只留 `taskCountsOf`/`pickInteger` 等纯助手）。
`packages/dsh-plugin/host/session.mjs` 已于同片收口（走 api，不再懒取 core）；bin 的 `setCoreRef`/`ctx.core`
注入面同时退场（`drainCoreWarnings` 改走 api，仍是同一条 core 警告通道）。
切片 5 收尾：`packages/dsh-plugin/index.js`、`packages/dsh-plugin/host/enforce.mjs`、`packages/dsh-plugin/host/team.mjs` 已改走
`packages/core/lib/backend/api.mjs`；末片（MCP，T-20261113131413）把 `mcp-server` 自建 `loadCore` 与
orchestrator 的 core shim 收进 api。**至此全部后端 adapter（CLI / MCP / 插件工具 / 宿主）
均经 api；全库静态/动态 core import 只剩 `packages/core/lib/backend/api.mjs`。**
网关（`requireCore`/`coreModule`/`coreAvailable`）只作**降级探测**保留在
`packages/core/lib/state-snapshot.mjs`（`packages/dsh-plugin/index.js` 启动时的一条 `core-unavailable` 警告、
`test/t-20261107-state-degradation.test.mjs` 的降级断言），正常读写路径不再经过它。
**api 软加载（T-20261113125709）**：`packages/core/lib/backend/api.mjs` 用顶层 `await import('../core.mjs')`；
core 缺失时仍可装配，成员退化为调用即抛的可读错误（`FlowError` 形状、`code:'io'`，文案与
`state-snapshot.requireCore` 一致）。降级语义固定为：`TASK_TYPES`/`DESCRIPTION_ENFORCE_MODES`
空表、`drainWarnings()` 空数组、`noteWarning` no-op、`initialized()` false；其余成员调用即抛。
⚠ 搬的时候**不要动** `clip`/`isoLocal`/`timeValue`/`toPosix`/`isPlainObject`——它们与
`util` 同名不同契约，`packages/dsh-plugin/index.js` 依赖的是快照变体。

### 1.1.1 单一可执行与 MCP 兼容策略（T-20261112154655）

后端只有**一个可执行**：`flow`（`packages/cli/bin/flow.mjs`）。它同时承载两件事——

- `flow <command> [--json]`：人类与脚本的 CLI，也是**前后端唯一接口**（形状见 `docs/cli-contract.md`）；
- `flow mcp-serve [--root <dir>] ...`：MCP stdio adapter，和 CLI **平级、共用同一份 core**
  （实现在 `packages/cli/lib/cli/mcp-server.mjs`，不是第二份实现）。

**MCP 的两条执行路径（T-20261113131413 收口）**：

- **10 个工具走 CLI 子进程**：`cliArgsFor` 生成 `flow <command> --json` argv
  （experiments / gates / decisions / heartbeat / desc / check / status / doctor / backup / init），
  与 CLI 共用同一入口与输出契约；
- **3 个进程内工具**（`flow_task` / `flow_subtask` / `flow_orchestrate`）：写台账经
  `packages/core/lib/backend/api.mjs`（方法集与原 core shim 一致：getTask/addTask/updateTask/listTasks/taskRevisionOf），
  `expectedRevision` CAS 与派工能力不变；
- 不存在第三条直连 core 的路径；`packages/cli/lib/cli/mcp-server.mjs` 不再自建 core loader。

**兼容策略**：旧入口 `flow-mcp`（`packages/cli/bin/mcp.mjs`）保留为**兼容别名**——它直接复用
`packages/cli/lib/cli/mcp-server.mjs` 的 `main`，不 spawn 子进程、不复制实现，只在 stderr 排一行弃用提示
（stdout 全程留给 JSON-RPC）。理由：直接删除会让已有 MCP 客户端配置在升级后静默失效。
`package.json` 的 `bin` 声明 `flow`（主入口）与 `flow-mcp`（向 `packages/cli/bin/mcp.mjs` 的弃用别名）；
新配置一律写 `flow mcp-serve`，已有 `flow-mcp` 配置继续可用。

## 2 `flow.json`（schema 2）

`flow init` 写入下面这份完整默认值：

```jsonc
{
  "schema": 2,
  "name": "<basename(root)>",
  "store": { "root": ".agents/flow" },
  "experiments": { "source": "store", "dir": ".agents/experiments", "enabled": false },
  "tasks": { "source": "json", "dir": ".agents/tasks", "current": null, "recentLimit": 6,
             "archiveAfterDays": 7 },
  "gates": { "dir": ".agents/gates", "logs": ".agents/flow/logs" },
  "heartbeats": { "source": "json", "dir": ".agents/heartbeat", "max": 20 },
  "decisions": { "dir": ".agents/decisions" },
  "description": {
    "dir": ".agents/description",
    "enabled": true,
    "enforce": "auto",          // auto | on | off（§3.7「强制语义」）
    "testGate": "tests",        // "" = 关闭测试证据要求
    "include": ["**/*.mjs", "**/*.js", "**/*.cjs", "**/*.ts", "**/*.tsx", "**/*.jsx", "**/*.py"],
    "exclude": ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/coverage/**",
                 ".dsh/**", "test/**", "**/*.test.mjs", "**/*.spec.mjs",
                 ".selftest/**", ".scratch/**", ".agents/**", "docs/**"],
    "render": "",               // 非空 = 生成文档的仓库相对路径（§3.7）
    "minSemanticsChars": 10,
    "maxFiles": 2000,
    "maxScanBytes": 1048576,
    "gitCheck": true
  }
}
```

合并规则：缺的键补默认值，对象递归补，数组整体替换；未知键**保留**（向前兼容）。
`loadContract` 返回 `{ contract, source, warnings }`，`source` 为 `.agents/flow/flow.json`
或 `defaults`（文件不存在）；文件坏掉时回退默认值并带 `manifest-invalid` warning。
`schema` 不是 2 时只记一条 warning，仍按 schema 2 归一化。

**类型校验（容错，绝不抛）**：每个顶层 section 必须是对象，成员类型如下。某键存在但类型
不对时**回退该点的默认值**，并由 `loadContract` 记一条
`manifest-invalid: <key>: expected <object|string|number>, got <actual>`（`<key>` 是
`store` / `store.root` / `tasks.current` 这类点号路径；`got` 可能是 `array`/`null`）：

| key | 形状 | 违约处理 |
|---|---|---|
| `name` | 非空 string | `<basename(root)>` |
| `schema` | number | 归一化为 2（文案见上） |
| `store` | object，`root` 为 string | 整节默认；`store.root` 错型 → `.agents/flow` |
| `experiments` | object：`source` / `dir` string、`enabled` boolean | 逐字段回退 |
| `experiments.enabled` | boolean（**默认 false**：面板隐藏实验区、`check experiments` skip） | 非 boolean → 回退 `false` 并记 `manifest-invalid: experiments.enabled: expected boolean, got <type>` |
| `tasks` | object：`source` / `dir` string、`current` string\|null、`recentLimit` / `archiveAfterDays` number | 逐字段回退 |
| `tasks.archiveAfterDays` | 有限 number（manifest **只校验类型**，不校验范围；`0` = 关闭自动归档） | 非 number / 非有限 → 回退默认值 7 并记 `manifest-invalid`；负数与越界不在 loadContract 报错，运行期降级（见下） |
| `tasks.requireAcceptance` | string：`warn`（默认）\| `strict` \| `off`；控制「任务没有可执行验收项（`cmd:` / `gate:`）」时的推进策略 | 非 string → 回退 `warn` 并记 `manifest-invalid`；未知值按 `warn` 处理 |
| `claims.enforce` | string：`hard`（默认）\| `warn` \| `off`；派工回执阶段门的强制模式（§3.2 claim/release） | 缺省/非 string/未知值 → `hard`；测试入口可用环境变量 `PROJECT_FLOW_CLAIM_GATE` 覆盖（注意与写域门禁的 `PROJECT_FLOW_CLAIMS_GATE` 不是同一个开关） |
| `gates` | object：`dir` / `logs` 为 string | 逐字段回退 |
| `heartbeats` | object：`source` / `dir` string、`max` number | 逐字段回退 |
| `decisions` | object：`dir` 为 string | 逐字段回退 |
| `description` | object：`dir` / `enforce` / `testGate` / `render` string、`enabled` / `gitCheck` boolean、`include` / `exclude` `string[]`、`minSemanticsChars` / `maxFiles` / `maxScanBytes` number | 逐字段回退 |
| `description.enforce` | string，枚举 `auto` \| `on` \| `off`（**默认 `auto`**） | 非 string / 非枚举 → 回退 `auto` 并记 `manifest-invalid: description.enforce: expected auto\|on\|off, got <type>` |
| `description.include` / `description.exclude` | **`string[]`（新增类型 kind）**：数组元素必须**全是** string | 非数组、或任一元素非 string → **整条回退默认值**（不逐元素过滤）并记 `manifest-invalid: description.<key>: expected string[], got <type>` |
| `description.testGate` | string（空串 = 关闭测试证据要求） | 非 string → 回退 `tests` |
| 其他键（含 legacy `runs`、任意未知键） | **不校验** | 原样保留、**无 warning** |

`tasks.archiveAfterDays` 是**任务自动归档阈值**（天），默认 **7**：`0` 关闭归档；缺键补默认
值 7（`flow init` 把它写进 manifest）；存在但不是 number 时回退默认值 7 并按上表记一条
`manifest-invalid: tasks.archiveAfterDays: expected number, got <type>`。运行期取值（manifest
归一值，或 `--older-than N` 的覆盖值）先 `Math.floor` 向下取整（`7.9` → `7`），再判范围：
负数 / `NaN` / 非有限值按 `0`（关闭）处理，`> 3650` 截到 `3650`，两种情况各记一次
`tasks-archive-days-invalid` warning，命令仍退出 0。取整后为 `0`（例如配置 `0.5`）即关闭
归档，且**不**记 warning。

`experiments.enabled` 是**实验面板开关**，默认 `false`（`flow init` 写入 `false`；缺键补
`false` 且**不**记 warning，只有类型不对才回退 + `manifest-invalid`）。关闭时 `GET state` 的
`experiments` 节只返回 `{enabled:false, total, counts}`（**无** items/tree，见 §9.1.4），
面板不渲染实验区、任务区单列；`check experiments` **直接 exit 0 跳过**（不阻断 CI）。它**只
影响展示与该门禁步**——`flow exp …`、`flow_exp` 工具与写路径照常可用。旧项目缺 `enabled`
且目录里已有实验记录时**仍按关闭处理**：由**面板读路径**（`state-snapshot.mjs`，`GET state`
投影时）记一次性引导 warning `experiments-disabled-legacy: N experiment(s) are hidden…`
（提示设为 `true`），`check experiments` 不读目录、为此**不**发该 warning；**绝不自动开启**。
开启就是把 `flow.json` 的 `experiments.enabled` 改成 `true`，下一次面板请求即生效。

`description` 是**项目描述台账**（规则见 §3.7）：`dir` 是记录目录（`flow init` 创建，
`storePaths()` 解析新增 `description` 一项，走与其它节相同的 `resolveDir` containment）；
`enabled: false` 关闭整族的检查与阶段门（`check description` 与描述阶段门跳过、`flow status`
不显示描述行），**不**删除已有记录——关开关不等于删数据；`enforce` 是**语义更新的强制级别**（`auto` 默认：
store 里已有 ≥1 条文件记录才约束 `updateTask` 的阶段推进；`on` 恒约束；`off` 只关阶段门、
`flow check description` 仍可手动跑，见 §3.7/§7）；`include` / `exclude` 是扫描范围
（最小 glob：`**/` 匹配零或多段、`*` 匹配段内任意、`?` 单字符）；`maxFiles` / `maxScanBytes`
是单次 build 的规模上限（超出记 warning 并截断，不 OOM）；`render` 非空时 `check description`
把该文件与现算内容比对（`render-stale`）；`gitCheck: false` 关闭 `unplanned-change` 的 git 对账。
`include` / `exclude` 的 `string[]` 是**新增的类型 kind**，且**整条校验**：一半合法一半违规的
白名单比默认值更难预测，所以只做「全对才收」——违约时整条回退默认并记 `manifest-invalid`。

`normalizeContract`（`storePaths` 与每个 API 都会调用）只做静默修复、**绝不 warning**——
否则一次坏契约会让每条命令重复堆积诊断。只有 `loadContract` 把 issue 转成 warning。
因此 `{"store":"x"}` 这类坏契约下 `flow status --json` 仍退出 0 并携带 warning，而不是
`TypeError`/IO 错误。

`experiments.source` 与 `tasks.source` 声明读法，store 模式固定为 `store` / `json`。
`heartbeats.source` 只有 `none` 一个真实开关（关闭整个心跳小节）；心跳只读
`contract.heartbeats.dir` 下的 `*.json`。旧 manifest 残留的 `gate` / `runs` 等键按未知键
保留，但不再被读取，也不再参与默认值或面板投影。

`decisions.dir` 是决策记录 `D-` 的目录（默认 `.agents/decisions`，缺键自动补默认值）。

`storePaths(root, contract)` 解析出的绝对目录（`store` / `experiments` / `tasks` /
`gates` / `logs` / `decisions` / `description`）。`store.root` 改成别的相对路径时，未自定义的各子目录跟随新 store 根。
解析结果永远落在项目根内；不安全的值按下述规则降级并产生 warning。

**台账根 = 项目主工作区**（2026-11-09）：`loadContract` / `storePaths` / `assertInitialized` /
`initProject` 在解析前先把 `root` 归一到 `git worktree list` 的第一条——worktree 会话与 CLI
读写同一份台账，不再各自长出一份会漂移的副本（此前实测四个 worktree 分别有 100 / 96 / 99 / 2
条任务，心跳却都在主工作区）。判据是「root 本身是不是工作树根」：普通子目录（含仓库里的嵌套目录）
保持自己的作用域，不会静默继承父仓库的台账；非 git 目录就是它自己。`flow status` 在两者不同时
多打印一行 `台账根`。

### 2.1 manifest 路径 containment

manifest 声明的所有路径（`store.root`、`experiments.dir`、`tasks.dir`、`gates.dir`、
`gates.logs`、`tasks.current`、`heartbeats.dir`、`decisions.dir`）都必须是**项目根内的相对路径**。core 的
`containedPath` 与 Host 侧的本地镜像按同一规则校验：

- 绝对路径输入（`store.root` 例外，见下）、`..` 解析后逃出根、以及符号链接逃逸
  （目标已存在时看 `realpath`；目标不存在时逐级向上检查最近已存在的祖先，例如
  `link -> /etc`）一律**拒绝**；
- 拒绝后不抛异常，也不读取根外内容，而是按该 section 的默认值降级：
  `store.root` → `.agents/flow`，各节目录 → 该节的默认目录，`tasks.current` → `null`；
- 每个被拒绝的原值记一条概括性 warning：
  `manifest-path-rejected: <key>: <原值>: <原因>`（只回显原值，不回显文件内容）。
- 唯一例外：`store.root` 写成绝对路径时，若 `realpath` 后仍在项目根内则照常使用
  （兼容旧 manifest）；否则回退 `.agents/flow` 并 warning。
- **面板 `tasks.current` 的派生**：manifest 声明了合法相对路径时原样作为 `current` 回显；
  未声明（`null`）时，Host 的面板投影把它派生为**队列头**——`active` 中**父不在 `active`
  集合内的根任务**（`parent` 为空或指向非 active 任务，失效即按根）里 `created_at` 最老
  的一条的 `id`（同刻按 id 升序；只读投影，不回写 `flow.json`，manifest 仍是 `null`）；
  没有根（例如 active 全部成环）时退回 `active[0]`，没有 `active` 时为 `null`。manifest
  声明了但被 containment 拒绝时 `current` 保持 `null`（记原 warning），**不回退**队列头。

合法相对路径的解析结果与旧行为完全一致。

## 3 记录格式

### 3.1 实验 `experiments/E-YYYYMMDD-NN.json`

新实验写 `schema: 2`（假设必须可判定）；`schema: 1` 的存量记录**只读兼容**，不迁移、不补字段。

```jsonc
{
  "schema": 2,
  "id": "E-20261104-01",
  "title": "短标题",                       // 必填，非空字符串
  "hypothesis": "可证伪的假设",             // 可选，默认空串
  "direction": "降低 tie 率",              // 必填：自由文本 ≤120 字符（方向是措辞，不设枚举）
  "expected": "tie_mean<=1.0",             // 必填：可判定的期望结果（含阈值）
  "primaryMetric": "tie_mean",             // 必填：唯一主指标名
  "guardrails": ["p95_ms", "error_rate"],  // 必填：护栏指标名，至少 1 项、每项非空 string
  "falsify": "tie_mean>1.05 或任一护栏恶化 >5%", // 必填：证伪条件
  "windowDays": 7,                         // 必填：观测周期（正整数，≤3650 天）
  "stopLoss": "p95 恶化 >10% 立即停止",     // 必填：止损线
  "status": "open",                        // open|confirmed|refuted|abandoned|inconclusive|pivoted
  "learned": "",                           // 终态结论（refuted/pivoted 硬性；inconclusive 建议）
  "cleanup": { "flags": [], "code": [], "data": [] },
                                           // 清理对象：开关/代码/数据，每类 ≤20 项；空数组=无
  "cleanupAt": null,                       // 只由 `flow exp cleanup` 写（ISO）；refuted 必填
  "productizedAt": null,                   // 只由 `flow exp productize` 写（ISO）
  "productizeGate": null,                  // { id, runAt, log }；只由 productize 写
  "factor": "",                            // 分组键，可为空
  "parent": null,                          // 另一实验 id 或 null（转向=新实验指向旧实验）
  "scale": "small",
  "measured": "",
  "metrics": {},
  "commits": [],
  "notes": "",
  "created_at": "...",
  "updated_at": "..."
}
```

- **七字段必填（仅 schema2）**：`direction`（≤120 字符）/ `expected` / `primaryMetric` /
  `guardrails`（数组，**至少 1 项，每项均为非空 string**；当前无独立条数上限，`cleanup` 的
  三数组才各 ≤20 项）/ `falsify` / `windowDays`（正整数，≤3650）/ `stopLoss`。缺任一或
  空值 → `FlowError('invalid')`，消息点名缺哪个键；**不再**降级为 warning。
- id：自动 `E-YYYYMMDD-NN`（本地日期，两位序号，遍历现有 id 递增）；显式指定必须匹配
  `^[A-Z]+-\d{8}-\d{2}$`，已存在 → `FlowError('conflict')`。
- `parent` 必须指向已存在实验或为 `null`/空串；指向不存在 → `FlowError('invalid')`；指向自己
  → `invalid`。历史坏数据在 `experimentTree` 里按根处理（未知 parent、成环、自引用都不会丢
  记录）。
- `created_at` 不可改；更新自动刷新 `updated_at`；`id`/`schema`/`created_at` 出现在 patch 里
  → `invalid`。`cleanup`/`cleanupAt`/`productizedAt`/`productizeGate` 是**系统维护字段**，
  只由 `cleanupExperiment`/`productizeExperiment` 写，直接 patch → `invalid`。
- **legacy schema1 只读**：读路径（list/show/tree/面板投影）同时接受 `schema: 1` 与 `2`，旧
  四态照旧显示；写路径（`updateExperiment`/`cleanupExperiment`/`productizeExperiment`）对
  `schema: 1` 记录抛 `invalid`（消息建议新建 schema2 实验并用 `parent` 指向它）。`parent` 可以
  指向 schema1 记录，谱系保持完整；未知字段保留。
- **终态规则（仅 schema2）**：`confirmed` 必须 `measured` 非空且 `metrics` 至少一项（硬）；
  `pivoted` 必须 `learned` 非空且存在 `parent` 指向它的**后继实验**（硬）；`inconclusive` /
  `refuted` 的 `learned`（以及 `refuted` 的 `cleanupAt`）在写路径只记 warning，由
  `flow exp cleanup` + `check experiments` 收口。
- **结果分流（四分支）**：
  | 判定 | 状态 | 必做动作 | 之后 |
  |---|---|---|---|
  | 成功（主指标达标、护栏未破） | `confirmed` | 写 `--measured`/`--metrics`；过 `release` 门禁（`finished_at ≥` 该实验 `updated_at`）后 `flow exp productize` | 合并/上线，`productizedAt`/`productizeGate` 已记录 |
  | 不确定（窗口内证据不足） | `inconclusive` | `--learned` 记结论（建议，不阻断） | 继续验证或调整假设；新实验可 `--parent` 指向它 |
  | 失败（证伪条件命中） | `refuted` | `--learned`，再 `flow exp cleanup …` 写 `cleanup` + `cleanupAt` | 停止并丢弃实现，保留学习与清理记录 |
  | 转向（保留部分资产换假设） | `pivoted` | `--learned`，新建后继实验 `--parent` 指向旧实验 | 旧实验不再更新，后继沿用资产 |
  `abandoned` = 主动放弃且不判定（`learned` 建议不强制；`check experiments` 只 warning）。

### 3.2 任务 `tasks/T-YYYYMMDD-NN.json`（兼容既有台账格式）

```jsonc
{
  "schema": 1,
  "id": "T-20261028-57",
  "title": "任务标题",                  // 必填
  "type": "feat",                       // 必填（add）：feat|fix|docs|style|refactor|perf|test|chore|build|ci
  "status": "draft",                    // draft | active | done | archived | cancelled
  "owner": "",
  "parent": null,                        // 可选（T-13）：父任务 id；null/空串 = 根
  "experiment": null,                    // 可选：关联实验 id（可省略，新建任务默认不写该键）
  "scope": { "allow": [], "deny": [] },  // 数组元素必须为字符串
  "acceptance": [],                      // 字符串数组
  "checkpoints": [],                     // 对象或字符串数组
  "commits": [],
  "notes": "",
  "created_at": "...",
  "updated_at": "...",
  "done_at": null,                      // 可选（T-09）：进入 done 的时刻；回 active/draft 清空
  "archived_at": null,                  // 可选（T-09）：进入 archived 的时刻；归档保留 done_at
  "cancelReason": "",                   // 可选（T-20261113163505）：撤销原因，进入 cancelled 必填
  "cancelled_at": null,                 // 可选：进入 cancelled 的时刻
  "mergedInto": null,                   // 可选：合并去向（源卡撤销时指向目标卡；预留）
  "veto": { "by": "analysis", "reason": "...", "at": "..." }, // 可选（P4）：分析期否决记录，历史永不清
  "decision": "D-20261107-01",          // 可选（P4）：主任务否决生成的待办决策 id；答完清为 null
  "artifacts": [{                       // 可选（2026-11-13）：交接产物指针，系统字段（只存指针+摘要）
    "role": "implementer", "stage": "implementing", "summary": "…",
    "path": ".agents/reports/<task-id>/implementer-<ts>.md", "sha256": "…", "agent": "…", "at": "…"
  }],
  "verification": {                     // 可选（2026-11-11）：flow task verify 的回执，系统字段
    "ok": true, "at": "...", "stage": "implementing",
    "signature": "…",                   // acceptance 内容的指纹：验收项改过即视为过期
    "steps": [{ "index": 1, "kind": "cmd", "target": "node --test test/", "ok": true,
                "exit": 0, "durationMs": 1234, "tail": "…" }]
  }
}
```

- **消息卡归档（2026-11-09，任务模块；2026-11-12 M4 改为直接归档）**：`flow task sweep
  [--older-than-hours N]`（默认 24 小时，`--dry-run` 只报告）把「只是某句话」的捕获卡**归档**——严格
  同时满足才动：`source.kind === 'utterance'`、`stage === 'queued-analysis'`、
  `notes`/`commits`/`acceptance`/`checkpoints` 全空、不是子任务也没有子任务、`owner === ''`
  （活会话的待办不动）、年龄超过阈值。归档 = `stage/status: archived` + `archived_at` + `notes`
  追加 `[auto-archive] …`（**不先落 `done`，也不写 `done_at`**；噪声卡不进「完成」统计）；
  `source: 'internal'`，不走描述门。结果里的 `closed` 是**历史字段名**，内容就是本次归档的卡。
  这与 `tasks.archiveAfterDays` 的归档 sweep 是两条路：后者只把 `done → archived`（§3.2.1），
  **`cancelled` 永不被任何 sweep 清扫**。宿主在每次捕获落盘后自动跑一遍，窗口由
  `config.tasks.autoSweepHours` 控制（默认 24；`0`/`false` 关闭，非法值回落默认）。
  另有结构性排除：`background job …` 开头的后台任务完成通知在捕获阶段就按 `prefix` 丢弃，不建卡。

- **验收门（2026-11-11，任务模块）**：`acceptance` 条目支持可执行形式 `cmd:<shell 命令>` 与
  `gate:<gateId>`（另兼容旧对象形状 `{cmd, expect}` / `{gate}`）。`flow task verify <id>` 按顺序
  全跑（不短路，一次拿全证据），把结果写进系统字段 `verification`（含 `signature`：验收项改过
  即视为过期），失败退 `1`。进入 `reviewing` / `done` 前**必须**已有通过且未过期的回执，否则
  `FlowError('invalid')` 并提示先跑 `verify`；`source: 'internal'`（sweep/否决/迁移）豁免。
  任务没有可执行验收项时按 `tasks.requireAcceptance` 处理（默认 `warn` 只提示；`strict` 拒绝；
  `off` 关闭）。插件派工（`source: 'plugin'`）进入 `reviewing` 只警告不硬拦——否则带验收项的
  任务会卡在 `queued-review`（派工器不会自己跑 verify）；真正的判定点是 `reviewing → done`。
- **id 分配（T-08 / D-20261105-05 timestamp）**：新任务 id = `T-<YYYYMMDDHHMMSS>`
  （**本地时间 14 位**，如 `T-20261105212130`）。同一秒创建第二张起追加 `-NN`（两位，从
  `02` 起，例 `T-20261105212130-02`）；同秒上限 **99**，超出抛
  `conflict: no free T id left for <stamp> (same-second limit 99)`。
- **天然单调、不复用**：时间戳只前进，删除记录后**不会回填旧号**；因此任务 id **不需要**
  `flow.json` 计数器（契约里没有该键）。旧 `T-YYYYMMDD-NN` 历史 id **继续可读、
  可被引用**（`parent`、`decisions.blocks`、heartbeat `task`），**不迁移、不回填**。实验 id
  仍为 `E-YYYYMMDD-NN`，本规则只适用于任务 `T-`。
- **跨分支同秒撞名 = git 合并冲突**：多个分支/worktree 在同一秒创建会生成相同 id（概率低但
  可能）；合并时**人工重编号**，**禁止** `git merge -X ours` / `-X theirs` 静默丢弃（会静默
  丢掉一条任务或实验）。重编号需同步文本引用：`decisions` 的 `blocks`、heartbeat 的 `task`、
  任务的 `parent`、实验的 `commits` 等；批量工具 `flow task renumber` 尚未提供，属后续可选卡。
- 更新时 `scope` 逐键合并（`{allow:[...]}` 不会清掉 `deny`），其余字段整体替换。
- **`owner`（会话归属，D-20261108-05 = extend-owner）**：任务所属的**会话**。捕获流水线创建任务时
  自动写为捕获会话 id；`''` = **未指定会话**（任何会话可领取）。
  - **活跃会话保护**：`owner` 指向一个**活跃**会话时，其他会话不能改写或释放该任务——工具端以宿主
    `agents` 注册表为活性证据，CLI 以心跳 pid/boot 活性为证据；拒绝文案统一含
    `owned by active session`。该会话自己可以释放（`owner: ''`）。
  - **领取 / 释放**：`flow_task update {owner:<自己的会话>}` 领取未指定（或已失效）的任务，且只能
    领取到**调用会话自己**；CLI `flow task update <id> --owner <会话|none|null>`。`none`/`null`/`''`
    表示释放回未指定会话。
  - **失效自动释放**：会话结束（心跳 `status:'done'`）或 pid/boot 判死、且宿主注册表不再报告活跃时，
    插件在 `agent/created` 扫描把该会话的任务 `owner` 清空为 `''`，供其他会话领取。外主机心跳
    （`liveness:'foreign'`）与没有心跳记录的 owner（角色名/手写值）**不释放**——"无法证明死了"不是"死了"。
  - `owner` 仍是可更新白名单字段，但改写要过上述会话守卫；`owner` 不参与阶段机，改它不触发描述门禁。
- **派工回执 claim / release（T-20261113163323）**：`checkpoints` 里的回执协议，阶段门据此判定
  「这张卡现在由谁在做、做完了没有」。
  - **open 回执（claim）**：`flow task claim <id> --agent <name> --role analyzer|implementer|reviewer`
    `[--session <会话id>] [--reason <说明>]` 追加
    `{kind:'claim', role, agent, session?, note?, from, to, at}`（`--reason` 写 `note`）；`from` 是当前阶段，`to` 是该角色对应的
    working 阶段（analyzer→analyzing、implementer→implementing、reviewer→reviewing）。给了
    `--session` 时同一次写入把 `owner` 设为该会话（旧 owner 是别的**活**会话时拒绝抢占）。
  - **闭合（release）**：`flow task release <id> --agent <name> --outcome ok|aborted [--reason <说明>]`
    关闭同一 agent 的**最后一条** open claim，补 `closedAt` 与 `outcome`（`--reason` 写 `note`）；
    写入后不可再改。没有匹配的 open claim → `invalid`（exit 2）。
  - **互斥**：同一 agent **全局**只能有 1 条 open claim（跨卡扫描，冲突文案点名对方任务 id）；
    同一卡同时只能有 1 条 open claim（冲突文案点名当前持有者）。派工器写的
    `kind:'dispatch'` 回执（§10.1）也计入「同卡 open」，但只有阶段门能自动收口它。
  - **阶段门（硬校验，`FlowError('invalid')`，不是 warning）**：
    | 边 | 要求 |
    |---|---|
    | → `implementing` | 必须存在 role=`implementer` 的 open claim（claim 或 dispatch 回执） |
    | → `queued-review` | 必须存在已关闭 `outcome:'ok'` 的 `implementer` claim；`aborted` 不算 |
    | `reviewing` → `done` | 必须存在已关闭 `outcome:'ok'` 的 `reviewer` claim；没有时可用
      `flow task update <id> --stage done --no-dispatch --reason <原因>` 显式覆盖（写一条
      `{kind:'no-dispatch', stage:'done', reason, at, from}` 回执 + 一条
      `task-dispatch-override` warning）。`--no-dispatch` 缺 `--reason` 是 usage（exit 1）。 |
    拒绝文案必须点名缺哪一步与补法（`flow task claim …` / `flow task release …`）。
  - **强制模式（`claims.enforce`，T-20261113163323）**：`hard`（默认）= 上面的 `invalid` 拒绝；
    `warn` = 同一条边只发 `task-dispatch-warn:` warning 后放行（不改台账、不写 legacy 标记）；
    `off` = 完全不检查。优先级：显式 `claimGate` 选项 > 环境变量 `PROJECT_FLOW_CLAIM_GATE` >
    契约 `claims.enforce` > `hard`。**非 hard 绝不静默**：生效模式不是 hard 时，同一次写入的
    warnings 必带 `claim-gate-bypassed: mode=<mode>（降级来源）`；`PROJECT_FLOW_CLAIM_GATE`
    只用于测试/排障，**不是生产开关**（它能让任何进程绕过三道门）。
    **历史测试为什么用 warn**：描述门/提醒/决策用例验的是别的门，
    不应被派工门改写语义，所以这些文件在进程入口设 `PROJECT_FLOW_CLAIM_GATE=warn`；claim 的
    三条边仍有专门 hard 用例与 warn 放行用例，不靠环境变量掩盖。
    `source:'internal'`（插件记账）豁免；`analyzing → done`（汇总轮收口）不要求父卡自己的
    reviewer 回执，审查证据在子任务上。
  - **派工回执的自动收口**：`kind:'dispatch'` 是插件回执，不要求人工 release；
    `implementing → queued-review` 自动把 open 的 `implementer` dispatch 回执补成
    `closedAt + outcome:'ok'`，`reviewing → done` 同样处理 `reviewer` 回执。
  - **legacy 放行（一次性）**：只有 **`LEGACY_CUTOFF_AT` = 2026-11-13T17:00:00+08:00 之前创建**的卡
    （常量单一真源在 `packages/core/lib/tasks/records.mjs`，改它必须同步本节与测试夹具）、且没有任何
    `kind:'claim'` 与 `kind:'legacy-bypass'` 回执时，三条门写一条
    `task-dispatch-legacy:` warning 并在**同一次写入**追加
    `{kind:'legacy-bypass', stage, from, at}` 标记后放行。标记落盘后该卡不再享受 legacy，
    之后的每条边都必须 claim/release 闭合。`owner` 不参与 legacy 判定——存量 owner 卡
    同样享受这一次放行，不会一上来就被硬拦。
  - **孤儿检测（读投影）**：`flow task list` 给有 open 回执的行补可选字段
    `claim:{kind, role, agent, session?, at, orphan}`；`session` 非空且心跳 liveness 不是
    `live`（`dead`/`stale`/`unknown`）时 `orphan:true`，文本列表行尾加 `[orphan]`。
    没有 session 的回执无法判活，不算孤儿。面板另片。
  - 工具面：`flow_task` 本片**不**加 claim/release 动作（只有 CLI）；`task add --stage <目标>` 是
    创建而非阶段推进，不跑派工门（验收门在 add 有单独挂载，后续卡再统一）。
- **交接产物 artifacts（T-20261113170144）**：代理间的大量信息写进**任务**（任务随阶段在角色间流转），
  记录里只放指针 + 摘要，正文落 `.agents/reports/<task-id>/<role>-<ts>.md`（`.agents/` 不进 git）。
  - **形状**：可选 `artifacts: [{role, stage, summary, path, sha256, agent, at}]`；`path` 必须是
    `.agents/reports/<task-id>/` 下的相对路径（必须含**本卡 id 段**、不含 `..`），`sha256` 是正文
    64 位小写十六进制摘要。写入源只接受**项目根内普通文件**：`lstat().isFile()` + `realpath`
    必须落在根内，绝对路径/`../`/软链一律拒绝。
  - **写入口**：`flow task art put <id> --role R --summary S --file <报告>` 拷贝正文并追加指针；
    `flow task art list <id> [--role R]` 列指针；`flow task art show <id> --role R` 返回最近一条指针
    + 正文（`content`，文件缺失时为空串）。每卡每角色只保留最近 **3** 条指针，超出剪枝最旧指针
    （报告文件不删）。
  - **与 claim/release 对齐**：`flow task release <id> --agent A --outcome ok --file <报告> --summary S`
    在同一次写入里登记产物，并把指针挂到被关闭的 claim 回执的 `artifact` 字段——不另造第二套回执。
  - **阶段交接硬门（T-20261114161025）**：analyzer 在 `analyzing → queued-implementation` 前、
    reviewer 在 `reviewing → done` 前必须有对应角色产物（implementer 的 `implementing → queued-review`
    仍只警告）。产物路径固定 `.agents/reports/<task-id>/<role>-<ts>.md`，正文骨架四段：
    `## 结论` / `## 证据（文件:行）` / `## 风险` / `## 建议动作`，全文 **≥200 字符**；缺产物或骨架
    不合格 → `invalid`（文案给出缺哪类、去哪写、怎么写）。确需豁免：`flow task update <id>
    --stage <目标> --no-artifact <理由>`，会在同一次写入追加 checkpoint `kind:'no-artifact'`
    并在 notes 留痕；没有 reason 的豁免不算数。**落地口径**：CLI（用户/前端路径）显式按硬门执行；
    `flow_task`/插件等程序化调用暂按 warning（插件侧尚未统一写产物），避免把自动流水线卡死——
    插件接入产物写入后统一切 hard（与 T-20261114161527 决策强制化一并推进）。
  - **消息信封（七字段，唯一交接格式）**：会话之间只发信封，正文留在 artifact 与任务里，不复制叙事。
    字段固定为 `task`（T-id）/ `role`（analyzer | implementer | reviewer）/ `status`（working | blocked |
    done | failed）/ `artifact`（`.agents/reports/<task-id>/<role>-<ts>.md`，无产物写 `n/a`）/
    `sha256`（正文内容的 64 位小写十六进制摘要，接受方校验一致后才引用）/ `verdict`（accept | reject |
    request-rebase，仅审查者填）/ `needs`（一句话待办，无则 `n/a`）。`reject` / `request-rebase` 的
    `needs` 必须指向 artifact 里逐条编号的必改项；字段缺失或指针失效视为**未交接**。
- **`source`（来源事实，create-only）**：捕获来源 `{kind:'utterance'|'control', key, at, text?, attachments?, branch?}`，
  或建卡 git 绑定 `{line: {branch, base}}`（T-20261128085512；两种可与共存，也可以只有 `line`）。
  只有 `line` 的形状由 `flow task add --branch`（建卡即开线）与 `flow worktree adopt`（登记既有分支）写出。
  由捕获流水线写入；`control` 只是遗留只读值（不再写出）。`key` 是跨进程去重主料；`at` 是消息时间戳
  （payload 带 `timestamp` 时），否则是 pre-step 捕获时刻；`text` 保留整句（超过 4000 字符显式标截断）。
  - **`attachments`**（可选，仅非空时写）：消息携带的耐久附件引用，**只存引用、不存字节**：
    `{kind:'image', attachmentId, mediaType, bytes, width, height, name?, offloaded?}` 或
    `{kind:'file', attachmentId, name, bytes}`。`attachmentId` 是宿主附件服务的存储标识（文件为字节
    sha256）；`offloaded:true` 表示该图在模型侧已由占位文本替代（引用仍保留）。畸形引用在捕获侧
    跳过（不造 0 值假数据），core 对越过校验的非法形状抛 `invalid: source.attachments[i].…`。
    `source` 整键不可更新（不在 `TASK_UPDATABLE_KEYS`），附件与 `key` 一样是**创建时事实**。
    唯一例外是 `source.line`：由窄入口 `bindTaskLine()` 追加（adopt / `task add --branch` 的绑定步），
    且**一张卡只绑一条线**——已绑定别的分支时拒绝改绑（`conflict`）。
  - **`branch`**（可选，2026-11-09 审计项 11）：捕获时工作区所在 git 分支
    （`git branch --show-current`，一次 flush 只探一次）。非 git 仓库/分离 HEAD/git 不可用时不写该键；
    面板任务行读它渲染分支徽标，手写/旧记录为 `null`。非法（非字符串/空串）抛 `invalid: source.branch`。
  - **无文字消息**：image/file 块存在而纯文本为空时仍建任务，`source.text` 为 `''`，`title` 兜底为
    `[附件] 图片 ×N` / `[附件] 文件 ×N` / `[附件] 图片 ×N、文件 ×M`。
  - **去重身份**：宿主 `UserMessage` 是 `{id, role, content, source}`，**有稳定 `id`、无 `timestamp`**；
    `key = sha256(['id', id, text, ...attachmentIds].join('\0'))`（无附件时没有尾部分隔符）。
    无 `id` 的旧消息/夹具回落到 `sha256([timestamp, text, ...attachmentIds].join('\0'))`。
    因此**同文不同消息是两条任务**，同一条消息（同 id）重放仍是一条。
- **不可改字段（`applyTaskPatch` 单点拦截）**：`id`、`schema`、`created_at`、`title`、`type`。
  任何一条出现在 update patch 里都抛
  `FlowError('invalid', 'task <key> cannot be changed')`（CLI 映射 `exit 2`，`flow_task` 工具
  冒泡同一句，两端文案一字不差）。理由：`id` 被台账/`parent`/`decisions.blocks`/心跳 `task`
  引用；`title` 是任务身份，且面板标题是 `type: title` 的展示面；`type` 参与按类型统计，
  可改则历史漂移。**唯一例外**是 core 内部迁移函数 `normalizeTaskFormat()`（见下方「旧格式
  迁移」），`updateTask` 对外零例外。
- **可更新白名单（显式）**：`status`、`stage`、`owner`、`notes`、`commits`、`scope`、
  `acceptance`、`experiment`、`parent`、`veto`、`decision`。白名单之外的自造键一律 `invalid`
  （同一条「cannot be changed」文案），不做静默写入。`veto` 可写是因为否决可能发生在创建之后
  （`flow_veto`）；它**从不被答案清除**——历史保留靠"没有清理路径"，不是靠不可写。
  `decision` 是待办指针：否决时写入，用户答 `modify`/`delete` 后清为 `null`。
- **系统维护键例外**：`updated_at`（每次 patch 恒刷新）、`done_at`、`archived_at`
  （`stampTaskTimes` 权威管理）**接受**写入但被写路径覆盖，**不**列入不可改清单。
  `checkpoints` 由 `flow task claim/release`（派工回执）与派工器写入；普通 `task update` 没有
  `--checkpoints` 参数，手工改该键仍属未定义行为。
- **`type`（必填，T-15）**：conventional commit 类型，枚举 `feat` / `fix` / `docs` / `style` /
  `refactor` / `perf` / `test` / `chore` / `build` / `ci`。`task add` **必须**
  提供（缺 → `invalid: type is required`），非法值 → `invalid: type must be one of …`；
  `task update` **不接受** `type`（见上「不可改字段」）。
- **旧记录的 `type` 缺失有三种落盘形态，语义一律是「缺失」**：键不存在、`type: null`、
  `type: ''`。三者行为统一（T-20261106124556）：
  - **读投影不迁移**：键不存在 → 投影补 `type: null`；手写 `null`/`''` → **原字面值原样返回**。
    面板降级只显示 `title`（§9.1.4）。
  - **`update` 其它字段可用**：`status`/`owner`/`notes`/`commits`/`scope`/`acceptance`/
    `parent`/`experiment` 都能正常改；三态**都不会被 update 补写或改写** `type`
    （值原样留在盘上，"不迁移"的承诺不变）。实现上只在 `applyTaskPatch` 把缺失语义
    归一后再校验——`buildTask`（新建必填）与 `normalizeTaskFormat`（见下）的严格性不受影响。
  - **补写只走迁移**：`normalizeTaskFormat({fix:true, typeById})`。
  - **非空的非枚举字符串**（如 `"nope"`）**不是缺失**：`update` 仍抛
    `invalid: type must be one of …`，只能经上述迁移通道按 `typeById` 改正。
  > 迁移路径的约束（B7）：一条缺 `type` 的记录在**没有合法 `typeById`** 时，迁移**整条不写盘**
  > ——否则会删掉残留 `goal` 却补不上 `type`，留下半修记录。这与「update 可用」互不矛盾：
  > update 不碰 `goal`/`type`，迁移才负责删与补。
- **`title` 承载标题与目标（goal 已合并，D-1/D-2）**：`goal` **不再是任务字段**——
  `TASK_DEFAULTS` 不写、`task add`/`flow_task add` 不收（`--goal` 是未声明参数 → 用法错误
  `exit 1`；工具侧 `invalid: flow_task add does not accept "goal"`），`task update` 不能复活
  （`invalid: task goal cannot be changed`）。**旧记录磁盘上的 `goal` 键原样保留**：读路径
  （`listTasks`/`getTask`/`flow task show`）**照原样返回、不拼进 `title`、不删不清空**，
  因为它是格式门禁与 AI 的迁移素材；面板行与详情**不显示** `goal`（行形状见 §9.1.4，由 ③ 落地）。
  更新其它字段时 `goal` 既不删也不搬。迁移完成前，旧记录的「目标」文本只在 CLI/门禁可见，**这不是数据丢失**。
- **旧格式迁移（`normalizeTaskFormat`）**：`title`/`type` 不可改之后，旧记录的唯一修复通道
  是 core 内部函数（不进 CLI flag、不进 `flow_task` 参数表）：
  `normalizeTaskFormat(root, contract, {fix?, typeById?})`。
  `fix:false`（默认）**只读零写盘**（不取锁），返回
  `{ok, issues:[{id, kind:'legacy-goal'|'missing-type', title, goal, suggestion}], fixed:[]}`；
  `fix:true` 在写锁内逐条迁移并原子写，返回同样的 `issues`（本次发现的问题）与
  `fixed:[id]`，`ok` = 是否已无待迁移项。迁移规则（**幂等**，第二遍写 0 字节）：
  1. `goal` 非空且 `title` 非空且两者不同 → `title = "<旧 title> — <旧 goal>"`
     （半角破折号 + 两侧空格，单行），然后删 `goal` 键；
  2. `goal` 为空/缺失/等于 `title` → 只删 `goal` 键；
  3. `type` **仅在当前缺失**（键不存在，或手写为 `null`/`''`）且 `typeById[id]` 是上面 10 个
     枚举之一时补齐；已有 `type` 的记录**永不改动**（迁移函数不穿透 ④ 的语义）。
  4. 一条记录同时带残留 `goal` 又缺 `type`，且 `typeById` 没给它合法值时：`goal` 的合并/删除
     **应当**发生，但 `validateTaskFields` 会因缺 `type` 拒绝写盘，该条被跳过并留
     `task-normalize-skipped` 警告（`{fix:true}` 返回的 `ok:false`）。因此门禁**必须**为每条
     待迁移记录提供 `typeById`。
     实测边界（与规则 3 的「缺失」定义相关）：`type` 键**不存在**时 `validateTaskFields` 放行、
     不抛错，此时 `goal` 的合并/删除照常写盘而 `type` 仍缺，跳过分支走不到；只有 `type` 写成
     `null`/`''` 时才会抛错并被跳过。两条路径都是 `fixed` 无该条 + `ok:false`。
     **三种「缺失」形态的当前行为分叉**（P2-4，`review-panel` task-13 实测）：

     | `type` 形态 | `validateTaskFields` | 迁移动作 | 磁盘结果 |
     |---|---|---|---|
     | 键**不存在** | 放行 | `goal` 照常合并/删键 | **被改写**：`goal` 消失、`title` 合并、`type` 仍缺 |
     | `null` | 抛错 | **整条跳过** | **零改写**：`goal` 原样保留 |
     | `''` | 抛错 | **整条跳过** | **零改写**：`goal` 原样保留 |

     `null`/`''` 这条是**永久态**：该条记录**一条都不会被改写**（goal 不搬、type 不补），
     门禁会**永久**报 `missing-type`（`ok:false` 恒不收敛），除非给了 `typeById`——因此**必须**
     为该条提供 `typeById` 才能解除。给了之后同一遍既能补 `type`，`goal` 也随之正常合并
     （合并与补 type 在同一次写盘里完成，不会退化成"只补 type、goal 仍留着"）。
     （`P2-4` 的 P2-3 修复落地后，`null`/`''` 与键不存在将统一走合并路径；届时本节相应收敛。）
  **parent 等缺省键的默认化是既有行为，不属于规则 1–4**：迁移写盘前会过一遍
  `validateTaskFields`，它顺带补齐记录缺省的键——`parent: null`、`owner: ''`、`notes: ''`、
  `scope: {allow:[],deny:[]}`、`acceptance: []`、`checkpoints: []`、`commits: []`——这是所有
  写路径共有的行为，不是本次迁移引入的语义变更。P3 归一时 49 条里有 **36 条**因此多出
  `parent: null`，属正常。`done_at`/`archived_at` **不**由它默认化（归 `stampTaskTimes`
  权威管理，见上「系统维护键例外」）。
  **P3/P4 必须成对 revert**：`check tasks` 一旦接入 precommit，台账归一（P3）与门禁接入（P4）
  **必须成对 revert**——只 revert 台账归一会让 `check tasks` 立刻 exit 1，此后每次提交都被
  门禁挡住。
  迁移**不刷新** `updated_at`（格式归一不是编辑，不得重排「最近完成」），也不动 `done_at`/
  `archived_at`。
  **CLI 通道**：写盘只走 `flow task normalize [--type-map <file.json>] [--dry-run]`（§5.1），
  `--type-map` 是 `{ "<T-id>": "<type>" }` 草稿文件（`.dsh-ops/`、不进库），任何坏形态
  （不存在/坏 JSON/非对象/值非十枚举）一律用法错误、早于 core 调用；`--dry-run` 走
  `fix:false`（不取锁、零写盘、恒 exit 0）。`flow check tasks` 只读、不带 `--fix`，
  所以带合法 map **也不会**消掉 `missing-type`（只改变 `suggestion` 文案）；清零必须真跑本条命令。
- **`parent`（可选，T-13）**：父任务 id，与 `experiment` 同一宽松引用规则
  （`^[A-Za-z][A-Za-z0-9_.-]{1,60}$`）；`null`/空串 = 根；CLI 传
  `task add|update --parent <T-id>`，`--parent ''` / `none` / `null` 清空为根
  （`flow_task` 工具同名参数与 CLI 同规则：`''`/`none`/`null` 大小写不敏感 → 根）。
  写路径要求父**已存在**（否则 `invalid`，消息含 `parent-not-found`）、**禁自指**、**禁环**
  （沿 parent 链上溯回到自己 → `invalid`，消息含 `parent-cycle`）。读路径（`listTasks`/
  `getTask`/state 投影）对父不存在或成环**不报错、按根处理**（投影成 `parent: null`）：
  行仍返回、**不迁移、不写回**；删除父任务后子任务自动变根。父子是单向引用（任务→父），
  父记录不回写子 id。
- **`experiment`（可选）**：关联一条实验 id。写路径（`task add|update --experiment`）用**宽松
  引用格式**校验：字母开头、长度 2..61、只允许字母/数字/`_`/`.`/`-`
  （`^[A-Za-z][A-Za-z0-9_.-]{1,60}$`，与 `parent` 引用同一宽松规则）——这样 Myai 等项目的
  legacy 实验 id（如 `H-normalize`、`H1-baseline`）也能被任务链上。空串 / 超长 / 含其它字符
  → `FlowError('invalid')`；格式合法但现存实验里没有 → 只记一次 `task-experiment-missing`
  warning，**照常写入**（实验可能已被删除或尚未开启，引用不阻断任务）。`null`/空串表示解除
  关联；引用是**单向**的（任务→实验），实验记录不回写任务 id。
- **归档 = `status` 位**：`archived` 是合法状态之一（`draft|active|done|archived|cancelled`），记录文件
  不移动、不删除；随时可 `task update <id> --status done|active` 反向恢复。归档改 `status`、
  刷新 `updated_at`、写 `archived_at = now`，并**保留原 `done_at`**（T-09 起完成日不再被
  归档日覆盖）；`created_at`/`id`/`scope`/`acceptance`/`checkpoints`/`commits`/`notes`
  原样保留。
- **完成/归档时刻（T-09，可选字段）**：`updateTask` 进入 `done` 写 `done_at = now`；状态已是
  `done` 时后续 patch **不覆盖**首个完成时刻；回到 `active`/`draft` 时清空 `done_at`/
  `archived_at`。`archiveTasks` 进入 `archived` 写 `archived_at = now`（`done_at` 原样保留）。
  两个字段都是可选 ISO 字符串；**旧记录缺字段不迁移、不批量写**，读路径（`listTasks`/
  `getTask`/state 投影）回退到 `updated_at`（归档记录无法还原真实完成日，只能近似）。
  回填发生在**读投影副本**上：`done_at`/`archived_at` 取自 `updated_at` 时该行另带
  `doneAtEstimated: true` / `archivedAtEstimated: true`（**只标记副本、不写回文件**），趋势
  据此把对应日起标 `≈`（见 §9.1.4）。
  时间戳写入异常只记 `task-time-stamp` warning，不破坏任务主写入。
- **只从 done 归档**：`cancelled` 是撤销终态，永不进入归档 sweep（`archived` 才表示完成退役）；
  `archiveTasks` 只选 `status === 'done' && stage === 'done'`。`flow task sweep`（§3.2 消息卡归档）
  同样不清扫 `cancelled`——撤销是终态，任何 sweep 都不改它。
- **归档判定仍按 `updated_at`**：`status === 'done'` 且
  `now - Date.parse(updated_at) >= archiveAfterDays * 86400e3`（默认 **7**，边界含端点）。
  `done` 之后的 patch 仍会刷新 `updated_at`，因此判定窗口以最后一次工单活动为准；`done_at`
  只承载**真实完成时刻**（供趋势/报表），不改变归档触发条件。
- **幂等**：已 `archived` 的任务不再参与判定；同一时刻重复 sweep 写 0 个文件、返回
  `archived: []`，第二次运行不改任何记录的字节。
- **触发面只有显式命令与门禁步**：`flow task archive`（§5.1）与 `precommit` 的归档步
  （§3.3.1）。`GET state`/TUI 面板等读路径**永不**归档（§9.1 的只读与请求代价契约），也不
  存在后台定时器或 watcher。
- **写约束**：先无锁找候选，0 候选直接返回；有候选才进 `withLock`，锁内重读重校，只对仍然
  到期的任务 `applyTaskPatch(record, {status:'archived'})` + `stampTaskTimes`（写
  `archived_at`、保留 `done_at`）后原子写。单条记录坏掉时跳过它并
  记 `task-archive-skipped` warning，不中断本次 sweep（门禁步不会被一条脏记录卡住）。写锁被
  占用（`conflict`）时跳过本次、记一条 `archive-locked` warning，命令仍退出 **0**（`--json`
  带 `locked:true`）；`--dry-run` 不写、不取锁，只报告候选。

- **撤销 = `cancelled`（T-20261113163505，终态）**：与 `done`/`archived` 区分——撤销**不表示完成**，
  归档只表示「完成退役」。规则：
  - 边：任意非终态（`created`…`reviewing`）→ `cancelled`，actor=session；`cancelled` **无出边**，
    `done`/`archived` 不能被撤销。写该边必须带非空 `--reason`（落 `cancelReason` + `cancelled_at`），
    缺失 → `invalid`；`status: 'cancelled'` 不得单独写。
  - 移除：`flow task rm <id> --reason R` = 撤销（台账保留、返回 `removed:false/cancelled:true`）；
    物理删除只允许显式 `--purge`，删前写审计 `<logs>/task-purge/<id>-<ts>.json`。
  - 合并（预留）：撤销时可带 `mergedInto: <目标卡 id>`（目标必须存在、禁自指）；本版只落字段，
    不自动搬 `commits`/`acceptance`。
  - 读投影/统计：`stageCounts.cancelled` 与 `stages.cancelled` 是独立「撤销」桶；`status` 计数单列
    `cancelled`，**不混入 done**；`cancelled` 不进入 active/recentDone/归档候选。

- **挂载语义 `mount`（T-20261113165239，单值）**：任务可选字段 `mount: {kind:'module'|'aspect', id}`。
  - **单值**：只能挂一个切片/模块；`kind` 只能是 `module`/`aspect`，不允许同时挂两者或多值
    （形状里多一个键、传数组都 → `invalid`）。
  - **主卡无 mount 不能直接处理**：`parent === null` 的卡没有 `mount` 时，
    `flow task claim --role implementer` 与任何 → `implementing` 一律 `invalid`，文案要求先拆子卡
    （`flow_subtask add`）或显式 `--mount-kind module|aspect --mount <id>` 并在 notes 写明理由；
    有 mount 的卡按普通卡处理。子卡（有 parent）不受这条约束。
  - **责任冲突**：`id` 在 `docs/module-domain.json` 的对应表（module→`modules`、aspect→`aspects`）
    里不存在 → `invalid`，提示可能是切片/模块划分冲突；文件缺失时只记
    `task-mount-unverifiable` warning（无法校验≠冲突）。
  - **观察期口径**：`kind:'module'` 时 `scope.allow` 与模块 `owns`/`shared` 的一致性本轮只记
    `task-mount-files-outside` warning，**不阻断**（避免存量卡被一刀切）；`kind:'aspect'` 天生横向，
    不校验跨模块/跨层 files。
  - **「无 mount 主卡不可实现」只在项目存在模块图时强制**：有 `docs/module-domain.json` 的项目，
    无 mount 主卡的 claim/implementing 硬门照上表执行；**无图项目降级为 `task-mount-required` warning**，
    原因是无法校验挂载目标（挂不了也验不了），硬拦会让刚 `flow init` 的新项目连 `implementing`
    都进不去。`task-mount-unverifiable` 只用于「已经给了 mount、但无图可校验 id」这一种情况。
  - **存量兼容**：与 claim 门同口径，切换点（`LEGACY_CUTOFF_AT`）之前创建的主卡第一次走
    claim/implementing 时按 legacy 放行并写 `legacy-bypass` 标记（warning `task-mount-legacy`），
    之后必须显式挂载或拆子卡。`add --stage implementing` 同样跑这道门（不能靠 add 绕过）。
  - **模块图坏文件**：`docs/module-domain.json` 存在但 JSON 无法解析 → `invalid`（不再 fail-open
    降级）；文件不存在才按无图降级。
  - **与 `claims.enforce` 同闸**：挂载门复用 claim 门的 hard/warn/off 模式（含
    `PROJECT_FLOW_CLAIM_GATE` 测试降级），避免同一批测试开关对这条门无效。
  - CLI：`flow task add|update … --mount-kind module|aspect --mount <id>`（成对给出；
    `--mount none|null` 清空）。

- **派工工单 `dispatch`（T-20261113155234，阶段 1）**：把「派工请求」持久化成任务上的**单条工单**，
  与执行权 claim 分开记账——**工单 = 派工请求的持久化事实，claim = 执行权**。
  - 形状：`dispatch: {id, createdAt, expiresAt, requester, agent, role, round, attempt, ackedAt?, closedAt?, outcome?, reason?}`；
    每卡最多 **1 条未关闭**工单；`expiresAt` 默认 `createdAt + 10min`（`--ttl` 秒可改）。
  - **round + attempt 双计数**：上一单 `outcome:'ok'` 后再入队 → `round+1, attempt=1`（回到入口即新一轮，
    不会被 attempt 卡死）；上一单 `failed|expired` → 同一轮 `attempt+1`，**上限 3** 只约束 attempt；
    旧卡没有 `round` 字段时读投影按 **1**（向后兼容）。
  - `dispatch-queue`：只写工单，不 spawn、不推进阶段；同卡已有未关闭工单 → `invalid` 并点名持有者
    （id/agent/role/createdAt）；`done/archived/cancelled` 禁止下单；同一轮 attempt 用尽 → `invalid`；
    `--ttl` 上限 **3600 秒**。
  - `dispatch-ack` 支持显式 `--session`/`--requester`（多会话/宿主派发不依赖 `DSH_SESSION_ID`）。
    读侧 `expiresAt` 非法时按 **stale** 处理，ack 也会拒绝。
  - `dispatch-ack`：必须 agent 匹配且未过期；**复用 claimTask 的同一次写入**写 open claim，工单只补
    `ackedAt`——不造第二套回执。阶段仍要过阶段门（ack 不替代 claim/挂载/验收门）。
  - `dispatch-close`：写 `closedAt/outcome(ok|failed|expired)/reason`。**ok 只允许已 ack 的工单**；
    pending 只能 `failed|expired`；已过期但 open 的工单允许 `--outcome expired` 兜底。任何 outcome
    都在**同一次写入**释放匹配的 open claim（claim.agent === dispatch.agent；claim outcome：
    ok→`ok`，failed/expired→`aborted`）——**插件完成路径只需 `dispatch-close --outcome ok` 一次**，
    claim 同批收口，不必再单独 release。agent 不一致 → `invalid`，确认释放需 `--force` 且**必须带
    `--reason`**，reason 写进 claim 的 note（审计）。
  - `dispatch-list [--stale] [--orphan] [--session <会话id>] [--agent <name|role>]`：跨卡列出工单；`status` 为 closed 的
    outcome 或 `pending/acked`；`stale` = 未关闭且已过期（`restartExpired:true` 即「重启后仍 open 且已过期」）；
    `orphan` = 已 ack 但没有 open claim，或 open claim 的 session 心跳判死不活。`--stale` 只保留
    stale 或 orphan；`--orphan` 只保留孤儿；`--session` 按执行权 claim.session（或 requester）找回工单。
    行投影带 `taskId` 与 `claim:{agent,session,at,closedAt,outcome}`（最新一条本工单角色的 claim）。
    `--agent` 支持**精确名**（`role:taskId`，含 `:`）与**角色前缀**（只写 `analyzer|implementer|reviewer`，
    匹配该角色的全部卡）；精确名永远不会被前缀匹配误伤。

**插件派工走队列（T-20261113155234 阶段 2）**：`dispatchTaskRecord` 在任何 spawn 之前先
`dispatch-queue`（`agent=<role>:<taskId>`、`requester=父会话`）；同卡未关闭工单 / 同轮 attempt 用尽 → **不 spawn**、
记 `dispatch-queue skipped:` warning、卡留原阶段。spawn 成功后立即 `dispatch-ack --session <childId>`
（显式传 session/requester，不依赖 `DSH_SESSION_ID`）；`checkpoints` 顺序为
`dispatch(closed, outcome ok)` 后接 `claim(open)`——阶段门按最后一条本角色回执判定执行权。阶段推进仍走
`updateTask` 的 plugin 边，ack 不替代 claim/挂载/验收门。子会话结束（`subagent/end`，兜底
`agent/disposed`）由插件 `dispatch-close` **一次**收口：任务仍停在本角色 working 阶段 → `failed`，
已离开该阶段 → `ok`；进程重启后按 `dispatch-list --session <child>` 找回工单。`packages/core/lib/dispatch.mjs`
只经 `packages/core/lib/backend/api.mjs` 的 `tasks`（api∩core 同引用）消费队列，不直接 import 记录层。

**自动派工开关单一真源（T-20261113234534）**：自动派工以**项目契约 `contract.dispatch.auto`** 为第一真源
（`packages/core/lib/dispatch.mjs` 的 `resolveAutoDispatch(config, settings, contract)`；改 `flow.json` 后无需重启）；
`config.dispatch.auto` 是插件 mount 配置，`config.autoDispatch` 与宿主 `settings.autoDispatch` 是**已废弃旧键**，
仍被尊重（优先级 `contract.dispatch.auto` > `config.dispatch.auto` > `config.autoDispatch` > `settings.autoDispatch`），但读到时写一次
`deprecation warning`（按进程去重）。都没写时按当前 hard 默认 **关**；默认值本卡不翻转。

**重启/中断后的补偿扫描（T-20261115102534-02）**：插件 mount 后**一次**延时扫描（不引入周期扫描），
默认 `5s`，`ctx.effect` 内 `setTimeout` + `unref`，dispose/重新 apply 时清掉未触发的定时器。
开关：`contract.dispatch.resume` > `config.dispatch.resume`（默认 true），`false` 或 env
`PROJECT_FLOW_RESUME_SCAN=0|off|false|no` 关闭；延时 `dispatch.resumeDelaySeconds`（0–600，默认 5）/
env `PROJECT_FLOW_RESUME_SCAN_DELAY_MS`；冷却 `dispatch.resumeCooldownSeconds`（默认 60，按卡）。
扫描根：活 root 会话的 `agents.roots()` 经 `resolveProjectRoot` 去重（linked worktree 归一到主树），无 root 时退 `workingDirectory`。
候选 = 六个派工入口阶段（`queued-analysis|analyzing|queued-implementation|implementing|queued-review|reviewing`）
中**无活 claim** 的卡，外加非入口阶段上的遗留 open 工单（记 `skip:stage:<stage>`）。
逐卡判定：`cancelled|archived` → `skip:cancelled|archived`，并把遗留 open 工单以 **`outcome:'expired'`**（不是 `failed`）收尾、
`claim.outcome='aborted'` 释放；活 claim → `skip:claim-live`；死 claim → 先 expired 收口再重派；
冷却内 → `skip:cooldown`；派工失败 → `skip:dispatch-failed`（detail 进缓存）。**从不写 stage**；
`dispatch.auto=false` 时逐候选记 `skip:auto-off`、零写入。
幂等：`.agents/flow/resume-scan.json`（schema 1 + `attempts` ≤200 条，原子写），**只在真的派工/回收时落盘**；
缓存只是提示，`tasks` 里的 open 工单仍是最终互斥。
已知边界：① 判活只看本进程 `agents` 注册表，跨 DSH 进程可能重复 spawn（台账锁只能挡第二张工单）；
② 遗留 open `dispatch` 回执（无队列入单）记 `skip:claim-unknown`，需人工 `dispatch-close`；
③ 撤销卡 failed 噪音的根因在 settle/`closeDispatchedChild` 路径，本扫描只保证自己不再产出 failed。

**单元编辑：edit_unit（T-20261114212257-02）**：入参 `{path,unitId,expectedRevision,edits[]}`。校验链：unitId 必须属于 path → path 必须在调用者当前卡 `scope.allow` 内 → 文件 sha256 必须匹配 → 每条 `oldText` 命中的行区间必须完整落在单元 `range` 内；任一失败整笔拒绝（越界错误带行号与所属单元，未命中/歧义/重叠同样拒绝）。成功返回 `{ok,path,unitId,revision,previousRevision,applied}`。单元缺失提示 `flow unit add`。`units.enforce` 开启后 write/edit 应改走本工具；生成类工具（desc build/doc-counts/gate add）豁免。

**窄工具：run_tests / git_read（T-20261114144117-02）**：`run_tests` 只接受 `test/` 内相对路径，先词法 containment 再 `realpath`，绝对路径/越界/symlink 逃逸/非 test 文件一律拒绝；无 path 跑 `node --test test/`；spawn 数组参数、固定 120s 超时、输出 tail ≤4000 字符，返回 `{ok,exitCode,tail}`。`git_read` 只允许 `status|diff|log` 且参数走白名单（其他参数/动作直接拒绝），绝不执行写操作。

**配置写入面（T-20261114105732）**：`flow config get|set|explain dispatch.auto` 是用户/前端改这个开关的
唯一写入面（agent 只提议）。键白名单：`dispatch.auto`、`dispatch.presets`（整体对象）与 `dispatch.presets.<analyzer|implementer|reviewer>`（单角色）。
preset id 为 1–40 位 `[A-Za-z0-9-]`，空串/`--unset` 表示显式禁用该角色（代码侧会拒绝静默回退）；
解析优先级 **项目契约 `dispatch.presets` > 插件 mount `config.dispatch.presets`**（T-20261114210721，与 `dispatch.auto` 同源）；契约显式空串时不得回退到 config；
`get/explain dispatch.presets[.<role>]` 返回角色→preset 映射/来源；同一写路径仍走 config-audit 与 rules 留痕。

**pf-worker 组合（T-20261114144117 / T-20261114160329 / T-20261114214939）**：程序化注册时从 roster 过滤
`dsh-tool-bash`、`dsh-tool-bash-persistent`、`dsh-tool-executor-ptc` 与 `dsh-ops`，并把 `dsh-tool-fs` 以
`config:{read:true, readImage:true, write:false, edit:false, applyPatch:false}` 挂入。三类写入口都关闭：
① `dsh-tool-fs` 的 write/edit/applyPatch；② `dsh-ops` 的 `ops_write_file`/`ops_edit_file`/`ops_remove`（它在无 fs 包时仍注册，是后门）；
③ bash 两包与 PTC executor（`run_code` 会把工具以 SDK 绑定暴露）。实现者最终只有读（read/read_image/glob/grep）、
`edit_unit`、`run_tests`、`git_read`；写文件唯一入口是 `edit_unit`。

`set` 走 `flow.json` 的**写锁 + CAS**（`--expected-revision` 取 sha256 前 16 位，
不匹配报 `conflict`）、只接受 `true|false`（未知键/非法值 `usage`），`--unset` 清除；写入前后回显 diff，
并**追加**一行审计到 `.agents/flow/config-audit.jsonl`：`{at, actor, key, from, to, reason?}`。
`actor` **只是审计标签**，不参与权限/身份判定；HTTP 路由接受调用方传入，CLI 缺省用 `DSH_SESSION_ID` 或 `cli`。
`writeContractConfig` 的返回值带 `writtenRoot`（`resolveProjectRoot` 之后的真实写入根）：linked worktree
调用会写主工作树，并在 store 层再次断言目标路径 containment，越界直接 `invalid`。
`explain` 输出生效值 + 来源（`project|legacy-config|settings|default`），优先级复用
`packages/core/lib/dispatch.mjs` 的 `resolveAutoDispatch`/`autoDispatchSource`，不另写一套。
**settings 快照输入（T-20261114142801）**：宿主把 **mount config 的只读视图**（当前只含已解析的 `autoDispatch`
布尔）随 state 请求送进快照，`payload.settings.autoDispatch.value/source` 由 `resolveAutoDispatch(contract, settings)`
统一解析（优先级见上）；`writable` = 台账已初始化且 `flow.json` 可写（只读 `access` 检查，不写盘）。
没有 mount 证据且契约也没写该键时，投影必须标 `degraded:true`（当前生效值可能来自插件配置，不能自称
`default`/`project` 已完备）；契约写明时优先级已确定，可 `degraded:false`。
**CAS revision 的可编程入口（T-20261114190334）**：`flow.json` 的 CAS 令牌 = 原始字节 sha256 前 16 位（与
`flow config get` 的 `revision`、错误体完全一致）。state 响应给出两处：`payload.settings.autoDispatch.revision`
（与值/来源/可写性并列；CLI enrichment 可能整体重写 `settings.autoDispatch`，所以另给顶层 `payload.configRevision`，
它在 enrichment 后仍保留）。不可读时省略 `settings.autoDispatch.revision`、顶层 `configRevision` 为 `null`——不给假值。
`POST /api/project-flow/config` 缺 `expectedRevision` 返回 400 `missing-expected-revision`，错误体
`data.revision` / `data.expectedRevision` 带当前值（文案也点名）；`409 conflict` 同样回当前 revision。
面板拿到响应即可机械重试，不需要额外 GET state。

**agent 提议面（T-20261114140210 / T-20261114142801）**：自动派工开关只能由用户/前端改（唯一写入面 `flow config set dispatch.auto`）。
agent **只能提议**：写法是往目标卡 `notes` 追加一行 `[auto-dispatch-proposal] by=<id> <原因 + 影响面>`
（`by=` 可省略，此时 `by` 为空、整行保留在 `raw`；**不得**把卡 owner 当提案作者），**不得自行调用 `flow config set`**。
状态快照把它投影成 `payload.settings.proposals[]`：每行 `{taskId, title, by, reason, raw, updated_at}`
（一套键，无别名；面板对旧 payload 的 `task`/`agent` 只做兼容读），只取**未终态**卡，按 `updated_at` 倒序、
最多 **20** 条；无标记/坏行/降级都返回数组（空提议 = `[]`，不抛错）。面板只读展示，**提议不等于批准**。

**派工入口矩阵（T-20261113212311）**：analyzer = `queued-analysis | analyzing`；implementer =
`queued-implementation | implementing`；reviewer = `queued-review | reviewing`；其它组合仍拒绝。
同阶段重派（如 analyzing → analyzing）不写阶段边，只追加 dispatch/claim 回执，因此可安全用于
`settleDispatchAfterClose` 的补派；round/attempt 仍按工单规则推进。

**turn 结束信号（T-20261115100647）**：可续聊子代理 turn 结束不一定发 `agent/disposed`/`subagent/end`；`agent/status` 的 `idle`（无驱动在跑）是可靠信号。子代理 idle 且**已有 open claim** 时，插件幂等调用 close+settle（工单已关则 close 返回 null，不重复派工）；刚 spawn 未 claim 的 idle 不收口。

**settle 落盘诊断（T-20261114210100）**：`subagent/end` 在调用 settle 前/成功后/异常时分别写
`kind:'settle'` 的 checkpoint（`phase:'called' | 'settled' | 'error'`）；settle 内部在入口写
`phase:'invoked'`，子卡分支再写 `entered`/`dispatch`/`skip`。真机若完全没有 `settle` 记录，说明
`subagent/end` 分支条件未成立或 handler 未注册；有 `called` 无 `invoked` 则看 noteWarning/异常。

**工具调用 trace（T-20261115111549）**：插件监听宿主 `session/event` 的 `tool/call`/`tool/result`（与宿主事件留痕同一套埋点），追加 `.agents/flow/tool-trace.jsonl`：`{at,tool,agent,session,args:{keys,lengths},status,durationMs,errorCode?}`；不记参数内容/密钥。默认开启，`FLOW_TOOL_TRACE=0` 关闭；文件超过 5MB 轮转为 `.1`。`flow trace summary [--since 24h]` 按工具/agent 输出次数、失败数与失败率；`--json` 返回 `{total,tools,agents}`。

**mode：uninitialized | simple | multi（T-20261115211221，2026-11-18 三模收口）**：真源 `packages/core/lib/modes/index.mjs` 的 `MODES = ['uninitialized','simple','multi']`，判定单点 `resolvePluginMode({root})`（返回 `{mode,source,reason,capabilities}`）。`uninitialized` = 无 `.agents/`、无 `flow/flow.json` 或 JSON 损坏：只读，写操作报 `code=usage` 并提示 `flow init`（默认落 simple，`flow init --multi` 落 multi）。`simple` 只有三命令——`flow new <title>`（建卡 + worktree + 分支）、`flow done <id>`（rebase→测试→`git diff --check`→`merge --no-ff`→写回 sha→删树；持 `.agents/flow/merge.lock`，失败即中止主线不变）、`flow list`（进行中/待合流/已完成由 git 推导）；full 命令面在 simple 下输出 `mode=simple 已跳过 X` 并 exit 0。`multi` = 全量（claim/回执、mount、门禁、dispatch）。写入面是 `flow mode set simple|multi`，落 `flow.json` 的 `flowMode` 键。
**旧值别名（只读兼容，不再写入）**：`runtime.mode=off → uninitialized`、`runtime.mode=single → simple`、`runtime.mode=multi → multi`；顶层 `mode=simple → simple`、`mode=full` / `flowMode=full → multi`；缺字段默认 multi。命中旧值时 `source='legacy'` 并在 `reason` 提示改用 `flow mode set simple|multi`。详见 `docs/modes.md` §5。

**preset：pf-worker / pf-lead（T-20261114214939 / T-20261115212101）**：两者都由 `packages/dsh-plugin/index.js` 在 `agentPresets` 服务可用时程序化注册，共用排除规则——无 `dsh-tool-bash`、`dsh-tool-bash-persistent`、`dsh-tool-executor-ptc`（无 `run_code`）、无 `dsh-ops`；`dsh-tool-fs` 以 `{read:true,readImage:true,write:false,edit:false,applyPatch:false}` 挂载。`pf-worker` 用于实现者，`pf-lead` 用于主会话：只建卡/调度/看状态，保留全部 `flow_*`、`send_message`/`subagent`/`list_agents`/`interrupt_agent`/`todo_write` 与只读查看。主会话切换由用户 profile 的 `agentPreset` 决定，插件不自我切换。

**派工回执规范（T-20261115110732）**：派工 prompt 默认包含「回执规范」段：必填 `task/role/status/verdict/needs`；`sha256` 只写「N 个文件已改，hash 见卡」；单封 ≤40 行；原始输出仅 `blocked` 时贴且 ≤15 行；不贴完整 diff/日志/测试清单。目的是压缩对话 token，同时保留可验收的最小字段集。

**分析与实现合并（T-20261115104803-02）**：`contract.dispatch.mergeAnalysisImplementation` > `config.dispatch.mergeAnalysisImplementation`，默认 false。开启后同一张卡的 analyzer 与 implementer 由**同一个 builder 代理**依次承担：analyzer 派工 spawn `builder`，implementer 入口命中同卡 builder 且无 open claim 时用 `deliverPrompt` 复用（不新 spawn）；但**复用前必须校验工具面**：builder 的 `preset` 与当前角色要求的 preset 不一致时放弃复用，按 preset 重新 spawn（宁可多一个代理，不让受限角色复用全量代理）。阶段机与回执不变（仍记 analyzer/implementer，role 字段不改成 builder）。reviewer 始终独立 spawn，且绝不复用同一张卡的 builder。关闭时行为与 per-task 完全一致。
**与 preset 的交互（T-20261115195451）**：复用前比对 builder 派工时记录的 preset 与本次目标 preset，
不同则**放弃复用**、按目标 preset 新 spawn（否则 merge 开启时 preset 被完全绕过，实现者会拿到 analyzer 的父组合）；
相同才 `deliverPrompt` 复用，回执照记 `preset/tools/reused`。

**作用域派工（T-20261114214939-02）**：`contract.dispatch.scoped` > `config.dispatch.scoped`，默认 false（保持 per-task）。开启后 scope 来源：`mount.kind=aspect → aspect:<id>`，`mount.kind=module → layer:<layer>`（layer 来自 `docs/module-domain.json` 的 `layers`，未命中回落 module:<id>）。agent 命名 `role@scope`；工单与 dispatch checkpoint 增加独立 `scope` 字段（taskId 不变）。派工先查同 (role,scope) 且无 open claim 的进程内代理：命中用 `sendMessage` 复用并重述当前卡/写域/验收；同 scope 仍有 open claim → 返回 `{queued:true}`，不 spawn、不写工单，任务留在入口阶段。提示词要求先 claim 再动手。

**agent 命名与互斥（T-20261113205947）**：插件派工的 agent 统一为 `role + ':' + taskId`
（`queue` / `ack` / `close` 三处同一个名字；工单的 `role` 字段仍只存角色）。claim 的互斥规则
保持「全局 1 条 open claim / agent」不变，因此互斥落在**同一张卡**而不是同一角色：同角色的两张卡
可以同时 queue + ack，各自持有自己的 open claim；同一张卡的第二个未关闭工单仍被拒绝。
`closeDispatch` 用 claim 与**本卡工单**的 agent 精确比对释放，不会碰另一张卡同角色 agent 的 claim。

**分析者结构化拆分（T-20261113210219）**：analyzer 拆子卡时必须给每张子卡**单值 mount**
（`mountKind: module|aspect` + `mount: <id>`）与非空写域 `scope.allow`，并带 `noDispatch: true`
（只建卡，不立即派实现者；普通手工 `flow_subtask add` 仍默认立即派工）。analyzer 收口时插件校验：
每张子卡有合法 mount、有非空写域、兄弟写域两两不重叠、parent 正确。**不合格** → 该 analyzer 工单
`outcome: failed`（同批释放 claim、attempt+1），父卡留在 `analyzing`，问题写入父卡 notes 的
`[dispatch-gate]` 行与 warning，交给下一轮分析者；同一轮连续 **3 次**失败后不再自动重派，写
`[needs-human]` 并停止。校验**通过** → 工单 ok，子卡留在 `queued-implementation`，由实现者派工
路径接手；不新增 `analyzing → queued-analysis` 阶段边。


**审查 reject 自动回退（T-20261113210219-02）**：reviewer 走**既有** `reviewing → queued-implementation`
回退边（不新增边）。reviewer 子会话结束、卡已在该回退目标时：工单以 `outcome: ok` 收口
（`round+1, attempt=1`，下一轮实现完成后可重新审查），并追加一条 `kind:'review', decision:'reject'`
回执；若带 `--artifact-report`（宿主为 `artifact`）则登记 role=reviewer 的交接产物。连续 **3 次**
reject 后写 `[needs-human]` 并停止自动重试。reviewer 结束但卡仍停在 `reviewing`（没有判定）仍按
`failed` 收口，与既有「子会话无明显进展」口径一致。

#### 3.2.1 任务阶段 `stage`（P0：只落数据）

`stage` 是行为层，`status`（`draft|active|done|archived|cancelled`）是**兼容视图**——面板队列、
归档 sweep、心跳认领仍读 `status`，它们的行为不因本字段改变。

| `stage` | 中文 | 后继 | 推进者 |
|---|---|---|---|
| `created` | 已创建 | `queued-analysis` | plugin |
| `queued-analysis` | 待分析 | `analyzing` | plugin |
| `analyzing` | 分析中 | `queued-implementation` | session |
| `queued-implementation` | 待实现 | `implementing` | plugin |
| `implementing` | 实现中 | `queued-review` | session |
| `queued-review` | 待审查 | `reviewing` | plugin |
| `reviewing` | 审查中 | `done`（通过）**或 `queued-implementation`（打回）** | reviewer |
| `done` | 已完成 | `archived` | plugin |
| `archived` | 已归档 | —（终态） | — |
| `cancelled` | 已撤销 | —（终态，无出边） | — |

**边表**（`STAGE_MACHINE[x].next` 的每一项；边级 actor 是"谁能走这条边"，为 P2 的 guard 铺路）：

| 边 | actor | 标记 |
|---|---|---|
| `created → queued-analysis` | plugin | |
| `queued-analysis → analyzing` | plugin | |
| `analyzing → queued-implementation` | session | |
| `queued-implementation → implementing` | plugin | |
| `implementing → queued-review` | session | |
| `queued-review → reviewing` | plugin | |
| `reviewing → done` | reviewer | 通过 |
| `reviewing → queued-implementation` | reviewer | **`back`**（打回） |
| `done → archived` | plugin | |

- **两级 actor**：上表"推进者"列是**阶段默认**（`STAGE_MACHINE[x].actor`，"谁负责把任务推出
  阶段 x"）；边表里每条边还有**自己的 actor**（"谁能走这条边"）。今天两者逐条相等，并由测试
  断言锁死；给单条边开特权必须显式标 `actorOverride`，那条断言会提醒同步阶段级 actor。
- **唯一后退边**：`reviewing → queued-implementation`（审查打回），也是唯一带 `back: true`
  的边。`reviewing → done` 是通过路径；两条后继在阶段表里 actor 相同，**靠 `back` 区分**。
- **边表是唯一真源**：`nextStages(stage)` / `edgeOf(from, to)` / `actorForEdge(from, to)` 都是
  从边表派生的**投影**，不另存数组；`canTransition` 与 `assertTransition` 只走这三个投影，
  不直接读 `next`。未知边返回 `null`（不抛）。
- **`stage` → `status` 派生**（写路径）：`created → draft`；`queued-analysis` / `analyzing` /
  `queued-implementation` / `implementing` / `queued-review` / `reviewing → active`；
  `done → done`；`archived → archived`；`cancelled → cancelled`。写 `stage` 时同批把派生的 `status` 写回，保证两者
  不矛盾；**同时给 `stage` 与 `status` 且不一致 → `invalid`**。
- **只写 `status` 仍然合法**：既有调用方（归档 sweep、心跳认领、`task update --status`）不改，
  此时 `stage` 原样不动。**例外**：`status: 'cancelled'` 不得单独写（会绕过阶段边与原因校验），
  必须与 `stage: 'cancelled'` 同批并带 `--reason`，否则 `invalid`。
- **存量记录**没有 `stage` 键：读投影（`listTasks`/`getTask`/`updateTask` 的返回）**按 `status`
  反推**——`archived → archived`、`done → done`、`active → queued-analysis`（唯一歧义项：`active`
  对应流水线六阶段，取最早者作"在管道中"标记）、其它 → `created`。**不写磁盘**；只有显式写
  `stage` 才会落盘，且**显式 `stage` 永远优先于 `status` 反推**。映射函数是 `packages/core/lib/stage.mjs` 的
  `legacyStageFromStatus()`（唯一真源，投影只调用、不手写 if 链）。
  反推必须按 `status`：一律补 `created` 会让 done/archived 的存量记录被当成未完成、进待办栈顶并
  虚增 §9 状态块的计数（task-68 的真 bug）。台账回填是独立的显式操作，不是读路径行为。
- **校验**：非法值 → `invalid: stage must be one of created, queued-analysis, analyzing,
  queued-implementation, implementing, queued-review, reviewing, done, archived, cancelled`（CLI 映射
  `exit 2`）。`stage` 在**可更新白名单**内，不在不可改清单内。
- **实现位置**：`packages/core/lib/stage.mjs` 是唯一真源（阶段表、边、派生、`canTransition`/`assertTransition`）；
  `packages/core/lib/core.mjs` 只 import 它的 id/派生用于校验与投影，不复制表。
- 本版**只有数据**：没有捕获、没有 guard、没有派工；`stage` 不会自行推进，
  `assertTransition` 已用于子任务更新（`packages/dsh-plugin/tools/subtasks.mjs`）；CLI 的 `--stage` 仍不校验边
  （操作员通道，见 §5.1），插件/工具侧的阶段推进按边表校验。

#### 3.2.2 薄卡阶段派生（M4 / T-20261202131547）

`projectedFrom: 'remote'` 的**薄卡不自维护九段状态机**：它的阶段是 **GitHub 事实的函数**（issue
状态、issue 评论、关联 PR、PR checks、PR merged），由纯函数
`packages/core/lib/tasks/stage-derive.mjs` 派生，取值只有六种：

| 派生阶段 | 事实 |
|---|---|
| `created` | issue open、无分析评论 |
| `analyzing` | issue open、有分析评论（issue 评论区任意一条即算） |
| `implementing` | 关联 PR 未合并、checks 未全完成 |
| `reviewing` | PR 未合并、checks 已结束/失败/有 review 请求 |
| `done` | PR merged（**最高优先级**：issue 仍 open 也是 done） |
| `cancelled` | issue closed **且**无关联 PR |

- **事实来源**：`remote.pr{number,state,checksConclusion,mergedAt}` + `lastKnown{issueState,prState,
  mergedAt,syncedAt,hasAnalysisComment,checksConclusion,manualReview}` + `reviewMode`。派生**不联网**；
  刷新事实是显式动作 `flow task sync <id>|--all`（adapter 拉取，离线保持上一次快照且不写盘）。
- **合并只认 merged 布尔**（`mergedAt` 是否有值），不按 `state=closed` 推断——「关掉没合」的 PR 不算完成。
- **审查两类**：`reviewMode: remote|manual|both`（缺省 `remote`，由**人**显式声明，不按验收条目关键词猜）。
  `reviewing` 下派生待审项 `reviewPending: [remote, manual]`：remote = checks 未绿/有待 review；
  manual = 声明含 manual 且 PR 评论里**最后一条** `flow:manual-review=pass|fail` 不是 pass。
  两者都清空才算审查完成，但阶段仍由 PR merged 决定 done。
- **不手写 stage**：core 拒绝给薄卡写 `stage`（`task update --stage` → `invalid`），否则九段状态机会
  在薄卡上复活。收口事实记 `syncState='closed'`（`flow task done` 通过后写）。
- **收口门**（`flow task done`）：必须能在线核对远端、PR merged、`reviewMode` 含 manual 时人工验证为
  pass；任一不满足 `exit 4` 且卡一字不动。
- **老厚卡不变**：没有 `projectedFrom: 'remote'` 的记录继续走 §3.2.1 的九段状态机，行为一字不改。

### 3.3 门禁 `gates/<slug>.json`

```jsonc
{
  "schema": 1,
  "id": "precommit",                    // ^[a-z0-9][a-z0-9-]{1,40}$
  "title": "提交前检查",
  "phase": "commit",                    // commit | release | manual
  "scope": "project",                   // global | project，默认 project；global 只能由插件模板提供
  "enabled": true,
  "kind": "behavior",                   // structure | behavior，默认 behavior（见下方分类规则）
  "mount": { "level": "feature" },      // level: layer|module|feature|aspect；module/aspect 必须带 target
  "failFast": false,                    // 默认 false = 分段执行（结构红了也把行为步骤跑完）
  "steps": [
    {
      "id": "tests",                    // 步骤内唯一；缺省 step-N
      "run": "ctest --test-dir build/x --output-on-failure",
      "expect": "exit 0",               // exit 0 | exit N | contains:文本
      "timeoutSeconds": 600,            // 整数 >= 1，默认 600
      "kind": "behavior",               // 可覆盖门禁的分类；默认继承 gate.kind
      "allowUnknownExpect": false       // 仅显式容错时为 true；见下方 expect 规则
    }
  ],
  "created_at": "...",
  "updated_at": "..."
}
```

- 未指定 id 时用标题推导 slug（小写、非字母数字转 `-`，截 40），推不出则要求显式 `--id`。
- **范围（`scope`）**：`project`（缺省，落 `.agents/gates/<id>.json`）与 `global` 两类。
  `global` 只由插件内置模板（`packages/core/lib/gates/global.mjs`）提供，不依赖项目 store：
  **未初始化**的项目也能 `flow gate list` 列出、`flow gate run <id>` / `--phase` 运行；
  `flow init` 后全局与项目门禁合并展示（项目记录一律 `scope=project`）。
  项目**可增不可减**：`gate add` 不能用 `scope=global`、不能用模板 id 影子化全局门禁；
  `gate update/rm` 全局 id 直接 `usage` 拒绝。禁用全局门禁只能改契约
  `gates.disabled.<id> = { reason, by?, at? }`（`reason` ≥ 4 字，否则 sanitize 丢弃并记
  `manifest-invalid`，门禁保持启用）；改 `flow.json` 本身由 rule-guard 要求
  `flow gate rules --record --reason ...` 留痕。`gate enable/disable` 的开关只适用于项目门禁。
- **分类（`kind`）与挂载（`mount`）**：`structure` 门禁验证「结构/归属没被破坏」，可挂四层
  `layer|module|feature|aspect`；`behavior` 门禁验证「功能被做出来没有」，**只准挂
  `mount.level=feature`**。挂 `module`/`aspect` 时必须给 `mount.target`
  （`^[a-z0-9][a-z0-9-]{1,40}$`），否则 `invalid`；行为门禁挂错层同样在**定义期**直接
  `invalid`（退出 2，不落盘），不是运行期警告——分类错了不会让门禁红，只会让「结构绿」
  被误当成「功能可用」。缺省 `kind='behavior'`、`mount={level:'feature'}`。
  CLI 对应 `--kind structure|behavior`、`--mount-level`、`--mount-target`、`--fail-fast`；
  `flow_gate` 工具用同名参数 `kind` / `mount` / `failFast`。
- **`failFast` 默认 `false`（分段执行）**：某一步失败后仍继续跑剩下的步骤（这样结构失败
  时行为结果仍然可见，两类问题一次跑完）；`failFast: true` 才回到「首败即停」。单步的
  `kind` 可覆盖门禁分类，允许同一条链里结构步骤与行为步骤并存。
- 步骤未写 `expect` 时统一落盘为 `exit 0`（core 与 CLI 一致）。**未知写法在定义期直接拒绝**
  （`invalid`，退出 2，不落盘）：错误消息点名步骤 id、原始 `expect` 与合法写法
  `exit N` / `contains: TEXT`。确需容错时显式传 `--allow-unknown-expect`（core 选项
  `allowUnknownExpect: true`，`flow_gate` 工具同名参数）：此时落盘
  `step.allowUnknownExpect: true`、定义期记 `gate-expect-unknown` warning，运行时按
  `exit 0` 放行并每次留 warning。历史记录里没有该标记的未知 `expect` 在运行时**判失败**
  并记 `gate-expect-invalid` warning——绝不再静默当成 `exit 0`。
- `gate update` 的 `--step` 是**整体替换** `steps`，不是追加。写盘前先比较前后步骤：
  **数量减少**或**已有步骤 id 消失**（数量增加时替换+新增混写也算）→ `usage` 拒绝并打印
  `步骤 N → M；缺失: <id>, …`；显式 `--force` 才放行，放行后仍打印同一差异。数量不变但 id
  集合变化（重命名/替换）不拦，打印 `id 变更: a → b`。成功路径统一打印一行 `步骤 N → M`。
- `enabled` 是真实开关，不只是面板标记：
  - `runGate(...)`（单条）在 `enabled === false` 时抛
    `FlowError('usage', 'gate <id> is disabled; pass --force to run it')`，
    只有 `options.force === true`（CLI `--force`）才执行。
  - `runGatesByPhase(...)`（按 phase 批量）直接**跳过** disabled 的门禁并在
    `skipped` 里记 `{id, reason:'disabled'}`；批量运行不会因为 `force` 唤醒它们。
  - `gate enable <id>` / `gate disable <id>` 是 `gate update --enabled true|false` 的糖。

### 3.3.1 `flow init` 种入的默认门禁

`initProject` 在 **gates 目录为空** 时种入下表 5 条（`seededGates` 返回 id 数组）。
只要目录里已有一条门禁就一条都不加（幂等）；`options.noGates: true` / CLI `--no-gates`
跳过。种子是尽力而为的：任一条构造/写入失败只记 `default-gate-failed:` warning，
不会让 `flow init` 失败，也不计入 `created` 清单。

| id | phase | enabled | 步骤（`expect` 均为 `exit 0`） | 标题 |
|---|---|---|---|---|
| `session-open` | manual | true | `"<包内绝对路径>/packages/cli/bin/flow.mjs" heartbeat status --require-active` | 会话心跳检查 |
| `precommit` | commit | true | `git diff --cached --check` + `"<包内绝对路径>/packages/cli/bin/flow.mjs" check decisions` + `"<包内绝对路径>/packages/cli/bin/flow.mjs" check description` + `"<包内绝对路径>/packages/cli/bin/flow.mjs" task archive` | 提交前暂存区检查（含阻塞决策、描述漂移与到期任务归档） |
| `tests` | commit | false | `node --test test/` | 单元测试（默认关闭，按项目自填命令） |
| `staged-files` | commit | false | `"<包内绝对路径>/packages/cli/bin/flow.mjs" check staged --allow src` | 暂存文件归属检查（占位） |
| `release` | release | false | `"<包内绝对路径>/packages/cli/bin/flow.mjs" check release-baseline --marker RELEASE` + `"<包内绝对路径>/packages/cli/bin/flow.mjs" check experiments` + `"<包内绝对路径>/packages/cli/bin/flow.mjs" check description --strict` | 发布基线检查（占位）+ 实验结果/产品化检查 + 描述严格检查 |

种子步骤里的 CLI 用**绝对路径**（门禁的 cwd 是项目根，不能假设根下存在 CLI）。这条路径
**由调用方注入，core 不再自己算**（B3，T-20261128144212：旧的「本包相对 `bin/flow.mjs`」默认值
就是一条 core→cli 耦合，已删除）：
- `PROJECT_FLOW_CLI_BIN`（非空）——`packages/cli/bin/flow.mjs` 启动时把自己的绝对路径写进这个
  变量，`flow init` 因此天然可用；宿主进程也可以自己设置；
- 或 `initProject(root, { cliBin })` 的显式参数——宿主 init 路由按仓库布局传
  `packages/cli/bin/flow.mjs`（app 层的部署知识，不进 core）。
两者都没有：`pluginBinPath()` 抛 `FlowError('invalid')` 并点名这两条通路，种子按「尽力而为」
退化成一条 `default-gate-failed:` warning（`flow init` 不失败，但门禁不种）。`cliEntryPath()`
是 MCP 入口的包内相对解析，属 cli 包内引用，不受此约束。
`tests` / `staged-files` / `release` 默认关闭：`node --test test/` 与 `--allow src`
只是模板，必须由项目改成自己的命令/路径后再 `gate enable`。`precommit` 的第二步
`check decisions` 是内置检查（见 §6.1.1）：阻塞决策命中暂存文件时提交被拦下；第三步
`task archive` 按 `tasks.archiveAfterDays`（默认 **7** 天）归档到期任务（该值为 `0` 时这一步
等价空操作，语义见 §3.2/§5.1；种子步骤 id 为 `tasks-archive`）。已有项目不会自动补这两步，
需要手动
`flow gate update precommit --step '<原步骤>' --step 'decisions=…>>exit 0' --step 'tasks-archive=…>>exit 0'`
（`--step` 是整体替换，必须带上原步骤）。

`release` 的第二步 `check experiments` 同样是内置检查（见 §6.1.2）：`experiments.enabled`
为 `false` 时它**直接 exit 0 跳过**，为 `true` 时拦住「schema2 缺七字段 / `refuted` 缺
`learned`+`cleanupAt` / `pivoted` 缺 `learned` 或后继 / `confirmed` 未产品化」，`open` 超期
只是 warning。注意 `release` 种子**默认 `enabled: false`**，须项目执行
`flow gate enable release` 才生效；已有项目缺这一步时手动
`flow gate update release --step '<原步骤>' --step 'experiments=…>>exit 0'`。

**本版新增的描述步同样只对空 gates 目录生效**：`precommit` 多一步 `check description`（与
`check decisions` 同一个内置路由，见 §6.1.4），`release` 多一步 `check description --strict`。
**已有项目两条都要手动补**：

```bash
flow gate update precommit --step '<原步骤>' \
  --step 'description="<包内绝对路径>/packages/cli/bin/flow.mjs" check description>>exit 0'
flow gate update release --step '<原步骤>' \
  --step 'description="<包内绝对路径>/packages/cli/bin/flow.mjs" check description --strict>>exit 0'
```

`--step` 是整体替换：漏带原步骤等于把原步骤删掉——这是「种子不自动补步」的真实代价，写在这里防复发。
`precommit` 用非严格模式（新文件只是 warning，不拦提交），`release` 用 `--strict`（发布不允许有
`undescribed-file` 的欠账）。注意 `enforce` 只约束 `updateTask` 的阶段门，**不改变**这两步的判定：
记录一旦存在就照常检查；跳过只发生在「关掉 `description.enabled`」或「`auto` 且零记录」时。

### 3.3.2 强制点矩阵与 git pre-commit hook（T-20261113163505）

门禁定义本身不是强制点：它只有在被某个**事件**触发、且失败能让该事件失败时才成立。
本项目同时存在（也允许并存）下面几层，各管一段，不要把任何一个说成「唯一的门禁」：

| 强制点 | 触发事件 | 覆盖范围 | 失败后果 | 现状 |
|---|---|---|---|---|
| 任务验收 `gate:<id>` | `flow task verify <T-id>` 的 acceptance 项 | 单条任务完成前 | verify 退出 1，任务不能算完成 | 已有 |
| git pre-commit | `git commit`（`.git/hooks/pre-commit`） | 所有 `phase=commit` 且 `enabled !== false` 的门禁 | hook 打印失败并退出 1，提交被拦下 | 本版新增，**默认不自动安装** |
| CI | push / PR（未来接入） | 由 CI 配置挑 phase（通常 commit + release） | CI job 失败 | 未来；CI 现在就可以直接跑 `flow gate run --phase ...` |
| 插件写入门禁 | `updateTask` 等宿主写路径 | 记录写入期 | 抛 `FlowError` 拒绝写入 | **不建议**，理由见下 |

- **为什么并存**：验收 gate 只覆盖单条任务；pre-commit 覆盖「人真的在本机敲 git commit」；CI 覆盖
  「`--no-verify` 绕过本地 hook、或换一台机器提交」。重叠是**冗余**，不是重复；任何一层单独绿
  都不能证明整体绿。
- **新增 commit 阶段门禁自动纳入 hook**：hook 执行的是按 phase 动态取数的
  `flow gate run --phase commit`，所以 `flow gate add --phase commit ...` 之后**不需要重装 hook**；
  phase 不是 commit 的门禁不会进 pre-commit。
- **插件写入门禁不建议**：那会把「写台账」的成败绑到任意命令的退出码上，在锁内执行慢命令、失败
  语义变成「拒绝记录」而不是「拒绝提交」，还可能递归触发写入。宿主写入已有 P2 权限面与阶段门
  （`config.enforce`），不要再由 gate 定义动态扩大。

#### 安装 / 幂等 / 卸载

```bash
flow gate install-hook                # 写 .git/hooks/pre-commit + commit-msg（可执行，自带 shebang）
flow gate install-hook --force        # 已有非本工具生成的 hook 时才需要：显式覆盖
flow gate install-hook --uninstall    # 只删带标记行的本工具 hook
flow gate install-hook --phase commit # 唯一支持的 phase（pre-commit 只对应 commit）
```

- **落点按 git 根解析**：安装时用 `git rev-parse --show-toplevel` 找根。**先认 `core.hooksPath`**
  （husky / 自定义 hooks 目录）：`git config --path --get core.hooksPath` 命中就写到该目录（`~` 由 git 自己展开，
  相对路径按 git 根解析），并在命令输出里明确告知；未配置时才用
  `git rev-parse --git-path hooks/pre-commit` 解析 `.git/hooks`（linked worktree 的 `.git` 是文件，
  直接拼会写错位置）。hook 运行时也先 `cd` 到 git 根再执行，**不写死安装机的绝对路径**。
- **影响面是全仓库**：linked worktree 共享同一份 `.git/hooks`（或同一个 hooksPath），从 worktree
  安装的 hook 会让主工作区的提交也走它；hook 运行时门禁的 root 是 `cd` 到的 git 根（worktree），
  不是安装时的会话工作区。
- **调用**：hook 优先用 PATH 上的 `flow`，否则回退 `node packages/cli/bin/flow.mjs`（相对 git 根）；两者都
  找不到时打印可读错误并退出 1。
- **幂等与覆盖**：hook 用标记行 `# project-flow-managed-hook: pre-commit` 自证身份。内容一致时
  重复安装不改文件（`changed: false`）；已有**非本工具生成**的 hook 默认不覆盖（退出 1 并提示
  `--force`），`--force` 才覆盖；`--uninstall` 只删带标记行的文件，非本工具 hook 拒绝卸载。
- **默认不自动安装**：`flow init` / `flow gate add` 都不写 `.git/hooks/`；装 hook 是显式动作。
- **失败判定**：`gate run` 对门禁失败仍 `exit 0`（§5.2），因此 hook 把
  `flow gate run --phase commit --json` 交给 `node -e` 解析：只有信封 `ok===true` 且
  `data.runs[].ok` 全为 true 才放行（步骤 stdout 里出现 `ok:false` 字样不会误拦；`data.runs`
  缺失同样拦截）。缺 `node` 时
  fail-closed：打印可读原因并退出 1。成功时 hook 保持安静，失败时把 JSON 与一行可读原因打到
  stderr 并退出 1。

### 3.3.3 门 B：策略文件提交的决策 trailer（`gate decision-trailer`，T-20261114211710-02）

precommit 的第 5 步 `decision-trailer`（`flow gate decision-trailer`）约束**策略文件**的提交：

- **策略文件**（命中任一即触发）：`CONTRACT.md`、`docs/agent-context.md`、`.agents/flow/flow.json`、
  `.agents/gates/**`、`packages/core/lib/stage.mjs`，以及「改默认值」的注册表 `packages/core/lib/store/contract.mjs` / `packages/cli/lib/cli/contract.mjs`。
  命中来源：优先 `git diff --cached --name-only`；暂存区为空时回退 `git diff --name-only`（只认已跟踪文件；
  未跟踪文件不算——否则整目录 gitignore 的 `.agents/**` 会把每次提交误判成策略改动）。
  本仓库流程是「先 precommit 再 add」，不回退就等于门没生效；结果里的 `filesSource` 标记 `staged|worktree`。
- **要求**：commit message 末段必须有一条 `Decision: D-YYYYMMDD-NN` trailer，且该决策 `status=answered`
  （open / withdrawn / superseded 都不算）。缺 trailer、指向未知 id、或未拍板 → 步失败（exit 1），
  输出 staged 策略文件、当前 open 决策（≤5 条）与示例 `Decision: <id>`。
- **白名单**（即使含策略文件也放行）：首行 `Merge …`（merge）、`Revert "…"`、`chore(deps):` / `chore(deps-dev):`。
- **消息来源**：`FLOW_COMMIT_MESSAGE`（env，最高）→ `FLOW_COMMIT_MESSAGE_FILE`（env，指向消息文件）→
  git 的 `COMMIT_EDITMSG` / `MERGE_MSG`。**git 限制**：`pre-commit` 阶段看不到 `git commit -m` 正文；因此
  `flow gate install-hook` 同时安装 **commit-msg hook**（`$1` 是消息文件，脚本导出 `FLOW_COMMIT_MESSAGE_FILE` 后
  跑 `flow gate decision-trailer`），真实 `git commit -m` 由 commit-msg 阶段拦截。
  装了本工具 commit-msg hook 时，pre-commit 的 `decision-trailer` 步返回 `deferred-to-commit-msg`（不误拦、
  也不假装通过——真正的判定在 commit-msg）；未装 hook 时，暂存区为空的 C 回退路径**要求** env 传入消息，
  否则按「缺 trailer」失败并提示如何提供。
- 非策略文件的提交不读消息、直接通过（`skipped:true`，`code=no-policy-files`）；非 git 工作树跳过。
### 3.3.4 precommit 性能档（T-20261115211300）

`flow gate run` 运行阶段门禁时支持三档收缩，总时延由最慢步骤决定：

- `--scope changed`（默认）：只改 `*.md`/`docs/` → 跳过 `tests`/`selftest`（步骤 `skipped:true, reason:'docs-only'`）；
  改 `packages/core/lib/x.mjs` → `tests` 步只跑 `test/*x*.test.mjs`（无匹配回退全量）。`--scope full` 与旧行为等价（仍注入超时）。
- `--fast`：只跑 whitespace/decisions/tasks-format/commit-scope/description/module-domain 等秒级步骤；其余标 `reason:'fast'`。
- `--step <id>`：只跑指定步骤（失败后单步重跑，不逼全量）。

时间纪律：`node --test` 统一注入 `--test-timeout=60000`（单用例 60s）；`tests`/`selftest` 整步 wall-clock 上限 180s；
超时按失败处理，步骤 tail 保留卡住的用例名。秒级步骤并发执行、`tests`/`selftest` 串行。
每条运行记录带 `skippedSteps`、`slowestSteps`（Top3）、`scope`、`docsOnly`；人类输出打印「慢步骤 Top3」与失败步骤的
`重跑单步：flow gate run <gate> --step <id>`。

### 3.4 运行记录 `logs/<gateId>/<timestamp>.json`

```jsonc
{
  "gate": "precommit",
  "title": "提交前检查",
  "kind": "behavior",                  // 本次运行沿用的门禁分类
  "mount": { "level": "feature" },     // 本次运行沿用的挂载点
  "failFast": false,                   // 本次运行实际采用的策略
  "started_at": "2026-10-28T16:00:00+08:00",
  "finished_at": "2026-10-28T16:00:12+08:00",
  "durationMs": 12000,
  "ok": false,
  "segments": {                        // 分类计分：只统计**已执行**的步骤
    "structure": { "kind": "structure", "total": 1, "passed": 1, "failed": 0, "ok": true, "steps": ["module-domain"] },
    "behavior":  { "kind": "behavior",  "total": 2, "passed": 1, "failed": 1, "ok": false, "steps": ["decision", "description"] }
  },
  "steps": [
    {
      "id": "tests", "run": "...", "expect": "exit 0",
      "kind": "behavior",             // 实际生效的分类（单步覆盖或继承门禁）
      "exit": 1,                       // 被信号杀死 / 启动失败时为 null
      "ok": false, "durationMs": 11000,
      "tail": "最后 40 行，每行截 400 字符"
    }
  ]
}
```

- 步骤顺序执行。**`failFast: false`（默认）时分段执行**：一步失败后继续跑后续步骤，
  直到跑完；`failFast: true` 才「首个失败即停」（没跑到的步骤不执行、不进记录）。
- `segments.structure` / `segments.behavior` 是**已执行**步骤的分类计分
  （`{kind,total,passed,failed,ok,steps[]}`，`steps` 是步骤 id）。`failFast` 下没跑到的
  步骤不计入任何一段——把「没跑」算成「通过」就是假绿。整体 `ok` 仍是「所有已执行步骤
  都通过」，与分段 `ok` 分开表达。
- `tail` 合并 stdout+stderr，默认取最后 40 行（`options.tailLines` 可调），每行截 400；
  输出总量截到 512 KiB。
- 文件名由 `started_at` 生成（冒号/点替换为 `-`）；同一秒内两次运行会写同一个文件名
  （后者覆盖前者），这是已知限制。
- 批量运行 `runGatesByPhase(root, contract, phase, {force?, timeoutMs?, tailLines?})`
  按 id 升序跑该 phase 下所有 `enabled !== false` 的门禁，返回
  `{phase, runs:[运行记录], skipped:[{id, reason}]}`；单条失败/抛错**不中断**后续，
  抛错的门禁以 `{gate, title, ok:false, steps:[], error:{code,message}}` 形式进入 `runs`。
  `phase` 必须是 `commit|release|manual`，否则 `FlowError('invalid')`。

### 3.5 心跳 `<heartbeats.dir>/<session>.json`（schema 1）

心跳只面向**主会话**：同一项目可能同时开多个主会话（不同窗口、不同工作树），心跳是它们
互相避让的登记簿；**子会话（subagent / teammate 子代理）不登记心跳**。心跳根固定为
**项目主工作区**：即使会话 cwd 在某个 `git worktree` 里，读写仍落到主工作区的
`contract.heartbeats.dir`。解析方式：`git -C <cwd> worktree list --porcelain` 的第一条
worktree 即主工作区；失败时用 `git rev-parse --git-common-dir` 推导主 checkout；仍失败或
主工作区没有 store 时降级到当前 cwd，并记 `heartbeat-root-degraded` warning。
目录不存在会自动创建（`.agents/` 已在 `.gitignore` 里）。文件名就是 session id，
一个主会话一个文件。

```jsonc
{
  "schema": 1,
  "session": "session-79c1c4e6-ecf5-40a9-98c2-fd7a373a2a85",
  "agent": "lead",
  "goal": "当前任务名或 AI 自定义的一句话目标",
  "task": "T-20261029-01",              // 所属任务 id，可为 null
  "claims": ["packages/core/lib/core.mjs", "packages/cli/bin/flow.mjs"],
  "status": "working",                  // working | idle | waiting | done | missed
  "title": "会话标题",                  // 宿主 ctx.sessionTitle 快照（可选，display-only）
  "turn": 3,
  "last_action": "本轮正在做的事",
  "started_at": "2026-10-29T11:10:37+08:00",
  "updated_at": "2026-10-29T11:14:02+08:00",
  "ended_at": null,
  "stats": { "turns": 3, "missed": 0 },
  // 存活证据（T-10）：宿主进程写全部四个字段；CLI 只补缺失的 host、不覆盖已有证据
  "host": "my-laptop|linux",            // machine_id = hostname|platform
  "boot_id": "f0e1…",                   // /proc/sys/kernel/random/boot_id
  "pid": 48213,                         // 宿主进程 pid
  "pid_start": 9943211,                 // /proc/<pid>/stat 第 22 字段（pid 复用判定）
  // 分支溯源（2026-11-08，可选）：台账由项目所有 worktree 共享，心跳记录会话实际所在分支
  "branch": "main",                     // 会话 cwd 的分支；detached/非 git 时缺省
  "worktree": ".agents/worktrees/abc",  // linked worktree 相对主工作区的路径；主工作区时缺省
  // 供给来源（2026-11-13，可选）：记录这条心跳由哪种环境下文登记
  "provenance": "host-session"          // host-session | env-session | cli-process；旧记录缺省
}
```

- **`provenance`（可选，2026-11-13）**：只描述**来源**，不参与判活——判活仍是
  `host`/`boot_id`/`pid`/`pid_start` + TTL。三种取值：`host-session`（宿主 agent id）、
  `env-session`（`DSH_SESSION_ID`）、`cli-process`（无会话上下文的 CLI 进程，session 为
  `cli-<host>-<pid>`，host 段让 WSL 与 Windows 共挂 /mnt/d 时不同名）。旧记录没有该键；读投影
  （`heartbeat list` 行、`heartbeat status`）只在有值时透出，
  面板/CLI 据此显示供给来源。

- **`claims` 语义**：本主会话**独占写入的文件域**，默认取所属任务的 `scope.allow`。自
  2026-11-08 起它既是广播约定、也是**强制写域**：`edit` / `write` 的目标必须落在本会话心跳的
  claims 内，否则被 Host 的 guard 拒绝（空 claims = 无写权限）；子代理不做心跳、由父会话的
  文件域负责；`config.claims: false` / `PROJECT_FLOW_CLAIMS_GATE=off` 关闭该门。core 的写 API
  本身不受此门限制——门在工具派发面（§5.4），CLI 仍是人的逃生口。
- **主会话判定**：Host 用 `agents` 服务——`roots()` 返回的活根代理即主会话，`list()` /
  `get(id)` 用来识别「活着但不是 root」的子会话；宿主不提供该服务时回退会话日志 header
  （`origin === "subagent"` 或 `delegationDepth > 0` 判为子会话；fork 出的新主会话仍算主
  会话）。`flow_heartbeat` 的 update 与 CLI `flow heartbeat start/update/end`
  在子会话里**明确拒绝**（工具报错、CLI 退出 1），list/status 只读放行。
  **注意**：`packages/core/lib/core.mjs` 不感知会话类型，拒绝发生在 Host 工具与 CLI 层；直接调 core
  API 的脚本自行负责只从主会话写入。
- `session` 缺省取 `DSH_SESSION_ID`；仍为空 → `FlowError('usage')`。session 会当文件名用，
  因此按 Windows 与 POSIX 的交集校验，任一不满足 → `FlowError('invalid')`：长度上限 80；
  禁止 `/`、`\`、`..`、控制字符与 `[<>:"|?*]`（`:` 同时挡掉 NTFS ADS `name:stream`）；
  禁止**结尾点或空格**（Windows 会静默去掉，导致 `a.` / `a ` 与 `a` 同名碰撞）；禁止
  Windows 保留设备名 `CON`/`PRN`/`AUX`/`NUL`/`COM1`-`COM9`/`LPT1`-`LPT9`——大小写不
  敏感，带扩展名同样拒绝（`con.txt`、`nul.tar.gz`），按第一个点之前的词干判定。
- `status` 的 `working` / `idle` / `waiting` 算 active；`done` / `missed` 是结束态。
  `waiting` 表示会话的 turn 已关、但名下仍有运行中的子会话（等待子会话），与 `idle` 同为
  「会话存在但不在产出」的活跃态。`ageSeconds` 按 `updated_at` 计算（解析失败回退文件
  mtime），`> 6h`（`HEARTBEAT_STALE_SECONDS`）记 `stale`。
- **会话标题 `title`（2026-11-08，display-only）**：由 Host 写入，取 `ctx.sessionTitle` 的
  最新快照；上限 160 字符，空串清除字段（读投影回退为空串，面板用 goal/session 兜底）。
  CLI/工具可显式写 `title`，但常规路径只有插件同步；`session/title` 事件到达时刷新。
- **归档移除（2026-11-08）**：会话被归档（`workspace` 域全局状态里 `archivedSessionIds`
  新增该会话，或 `workspace/session-stop` 点名）时，插件调用 `removeHeartbeat` 删除记录；
  删除是**幂等**的（文件不存在返回 `removed: false`，不报错）。归档是动作不是持久状态，
  因此不存在 `status: archived` 的记录。
- **存活证据与 `liveness`（T-10）**：`host` / `boot_id` / `pid` / `pid_start` 由**宿主进程**
  写入（`process.pid`、`/proc/<pid>/stat` 第 22 字段、boot id）。**CLI 子进程不写自己的
  pid/boot_id/pid_start**；记录里已有的 `host`/`boot_id`/`pid`/`pid_start` **一律保留**
  （跨机记录不会被本机 CLI update 抹成 `dead`），只有记录原本没有 `host` 时才补一个。
  `livenessOf(record, {now, host, bootId, mtime})` 是只读判定：

  | 证据 | liveness | reason |
  |---|---|---|
  | 记录 `host` 与当前机器不同 | `foreign` | `other-host`（跨机器只标记，绝不判死） |
  | 同机、`boot_id` 不同 | `dead` | `boot-changed`（宿主重启） |
  | 同机同 boot、`pid` 已不存在 | `dead` | `pid-gone` |
  | 同机同 boot、`pid` 存活但 `pid_start` 不匹配 | `dead` | `pid-reused`（pid 被复用） |
  | 同机同 boot、`pid` 存活且 `pid_start` 匹配 | `live` | `pid-alive` |
  | 无任何证据且 age ≤ 6h | `unknown` | `no-liveness-evidence` |
  | 无任何证据且 age > 6h | `stale` | `no-liveness-evidence` |

  **非 Linux 降级**：没有 `/proc` 的平台读不到 `boot_id` 与 `pid_start`（两个字段为空），
  于是跳过「boot 变更 / pid 复用」判定，退化为 `pid` 存活探测（`process.kill(pid, 0)`）+
  6h 年龄兜底：探不到 pid → `dead`，探到 → `live`；记录没有 pid 证据时仍按 `unknown`/`stale`。

  `ageSeconds`（及 liveness 的年龄兜底）按 `updated_at` 计算；`updated_at` 不可解析时
  回退心跳文件的 mtime，**不会**因为坏时间戳而误判 `stale`。旧记录缺字段按
  `unknown` / `stale` 兜底，不报错（向后兼容）。`heartbeatStatus` 返回
  `{active, liveness, reason, ageSeconds, record}`；`active` = `status ∈ {working,idle,waiting}` 且
  （`liveness === "live"` → 直接 active（**pid 证活不受 6h 门槛**），否则
  `liveness ∉ {dead,foreign,stale}` 且 `ageSeconds ≤ 6h`）。
  `heartbeatStatus(root, contract, session, {live:true})` 是给宿主的正向证据入口（`agents`
  服务命中该会话）：判定覆盖为
  `live`/`agent-live`，忙碌但 >6h 未续写的活跃会话仍 active；没有记录时不会凭空造 active。
  因此 `flow heartbeat status --require-active` 对死会话/陈旧/跨机心跳退出 1（`session-open`
  门禁不再对死会话假绿）。
- 写操作（start/update/end）与 store 共用同一把锁与原子写（`withLock` +
  `writeJsonAtomic`），要求项目已 `flow init`（否则 `usage`）；宿主写操作刷新存活证据，
  CLI 写操作只补缺失的 `host`、保留已有证据（F1）。
- `endHeartbeat` 只写 `ended_at` 并保留文件（面板仍要列出），不删除。
- **旧子会话心跳**：已移除的「子代理自动开合心跳」留下的 `agent: "subagent"` 记录是历史
  数据。读侧把它投影为 `legacy: true` / `hidden: true`，**不进入面板与 CLI list**，只计入
  `counts.hidden`；`flow heartbeat gc [--dry-run] [--older-than-hours N] [--older-than-hours N]` 清理这些文件。
  2026-11-09 起再加一条回收口径：**判死（boot 变了 / pid 没了）或自己声明结束（status=done
  且有 ended_at）且年龄超过 N 小时**的记录也清理；`idle`/`working` 且 pid 还活着、或 `foreign`
  （另一台机器可能在跑）一律保留。不给 `--older-than-hours` 时只清 subagent 遗留，行为不变。
- **读取只认 `*.json`**（心跳目录下的 `.md` 不再读取）：`readHeartbeats` 保留旧形状
  `{file,title,statusLine,ageSeconds,mtime}`（隐藏旧子会话记录）；`readHeartbeatSection`
  返回富形状 `{root,dir,items,counts}`，item 含
  `{file,session,agent,legacy,hidden,goal,title,task,claims,status,last_action,started_at,updated_at,ended_at,ageSeconds,stale,turn,stats,mtime,liveness,reason}`，
  计数 `{total, active, stale, dead, hidden}`（total/active/stale/dead 统计
  `heartbeats.max` 截断后的**全部行**，与 visibility 无关；
  `active` 口径见上：status active 且（live 或 fresh 且非 dead/foreign/stale）；`dead` 计
  `liveness === "dead"`；`stale` 计 `ageSeconds > HEARTBEAT_STALE_SECONDS`（6h）的行，
  **可与 `dead` 重叠**（一条记录可同时 stale 与 dead）；**没有 `foreign` 计数键**——跨机记录
  计入 `total`/`stale`，但不计 `active`、不计 `dead`；存活判定只读，GET state 读路径不写
  心跳文件；`root` 是解析后的
  主工作区绝对路径，降级时另带 `degraded: true` 与 `reason`）。
- **读侧可见性（T-13）**：`readHeartbeatSection(root, contract, {visibility:'active'|'all'})`，
  默认 `'active'`——`items` 只含 `live`，或 `unknown`/`foreign` 且 `ageSeconds ≤ 6h` 的行；
  `dead` 与 `stale` 整行隐藏（`--all` 或等价的 `includeEnded:true` 即 `visibility:'all'`，
  返回全量）。`counts` 口径**不变**（仍统计全部行），另带 `hiddenByVisibility` = 被隐藏行数
  （`visibility:'all'` 时为 0；空目录/`source:'none'` 也是 0）。读路径**零写入**：不删文件、
  不改内容、不动 mtime——隐藏只发生在内存投影里。

### 3.5.2 运行模式（三模：uninitialized / simple / multi，T-20261118-modes 取代旧口径）

`flow.json` 的 `flowMode` 是唯一写入键（`simple|multi`；`full` 是 `multi` 的旧写法），判定单点
`resolvePluginMode({root})`（`packages/core/lib/modes/index.mjs`，`MODES = ['uninitialized','simple','multi']` 唯一真源）。
缺省/坏值/无台账一律回退只读语义，旧台账缺字段按 `multi` 解释。

- `uninitialized`：无 `.agents/`、无 `.agents/flow/flow.json` 或 JSON 损坏 → 只读；写操作报 `code=usage`
  并提示 `flow init`（`--force` 重建，默认 simple，`--multi` 落 multi）。`flow mode set` 拒绝把台账设为
  uninitialized。
- `simple`：任务/卡三命令（`flow new|done|list`）；gate 与 dispatch 面关闭，full 命令输出
  `mode=simple 已跳过 X` 并 exit 0。
- `multi`：全量（claim/回执、mount、round/attempt、聚合、worktree、决策阻塞、门禁）。

**旧值别名（只读兼容，不再写入）**：`runtime.mode=off → uninitialized`、`runtime.mode=single → simple`、
`runtime.mode=multi → multi`；顶层 `mode=simple → simple`、`mode=full → multi`。命中任一旧键时
`source='legacy'`，`reason` 提示改用 `flow mode set simple|multi`；`flow init` / `flow mode set` 会清掉旧键。
详见 `docs/modes.md`。

### 3.5.1 判活口径：claims/心跳 与 aspect 锁是两套（2026-11-13）

两处都叫「判活」，但回答的问题不同，**证据次序与过期语义也不同**。把一处的结论套到另一处，会误回收（抢走活会话的写域）或死锁（被死会话占住 6 小时）。本节把两套口径写成正文，真源以实现为准。

**A. claims / 心跳：回答「这个会话还在不在」**

真源 `packages/core/lib/heartbeats/records.mjs` 的 `livenessOf(record, {now, host, bootId, mtime, registryLive})`（:342-380），证据次序固定为 **foreign → registry → boot → pid → ttl**：

| 次序 | 证据 | 结论 | 实现 |
|---|---|---|---|
| 1 | 记录 `host` ≠ 本机 | `foreign`（跨机只标记，绝不判死） | :355-357 |
| 2 | 宿主注册表 `sessionLive(session)` = true | `live` / `agent-live` | :359-361 |
| 2 | 注册表 = false（只对同 host 且 `pid === ownerPid` 的记录） | `dead` / `session-gone` | :362-364、:396-417 |
| 3 | 同机 `boot_id` 不同 | `dead` / `boot-changed` | :365-367 |
| 4 | `pid` 不存在 | `dead` / `pid-gone` | :368-369 |
| 4 | `pid_start` 不匹配 | `dead` / `pid-reused` | :370-373 |
| 4 | `pid` 存活且 `pid_start` 匹配（或无 `pid_start`） | `live` / `pid-alive` | :374 |
| 5 | 以上全无证据 | age ≤ 6h → `unknown`；> 6h → `stale` | :376-379 |

- **`pid` 或注册表证明存在即判活**：一条 7 小时没续期的心跳，只要 pid 还在、或注册表说该会话还在，仍是 `live`，不因「没刷新」变死。
- **6 小时老化只是最后的兜底**：`HEARTBEAT_STALE_SECONDS = 6 * 60 * 60`（`packages/core/lib/heartbeats/records.mjs:33`）只在**没有任何存活证据**（legacy 记录、CLI 只写了 host 的记录）时生效。
- claims 的使用方按同一判据决定「是否还占着写域」：`foreignClaimActive`（`packages/dsh-plugin/host/session.mjs:2392`）——`dead`/`foreign`/`stale` 不再占域，`live` 即使记录旧也照样占域，`unknown` 退回 6h 兜底；跨会话冲突见 `foreignClaimOwner`（同文件 :2413）。面板与 claims 门禁共用这一条判据（`packages/core/lib/state-snapshot.mjs:1067`、`packages/dsh-plugin/host/state.mjs:952`）。
- 负证据边界：`registryVerdictOf`（`packages/core/lib/heartbeats/records.mjs:396-417`）的 `false` 只对**本进程**（`pid === ownerPid`）写下的记录生效——别的 DSH 进程里的会话不在本进程注册表里但可能活着，不能判死；跨机记录一律 `undefined`。

**B. aspect 锁：回答「这个会话还在不在干这个 aspect」**

真源 `packages/core/lib/aspect-lock.mjs` 的 `aspectLockStateOf(record, {now, sessionLive, host, bootId})`（:217-281）：

1. **先按存活判据回收**：复用同一份 `livenessOf`（:237-252），`dead` / `foreign` 立即 `releasable = true`（:257-259）；
2. **再判租约**：`leaseExpiresAt = renewed_at + ttl_seconds`（:149-154，缺 `renewed_at` 回退 `acquired_at`），`now > leaseExpiresAt` → `expired`、`releasable = true`（:253、:260-262）；
3. 其余才是 `held`（:263-265）。

**优先级与超时释放**：`dead`/`foreign` 先于租约判定（立即 `releasable`）；租约过期则 `expired`——`pid` 证活**不能**压过过期租约。可回收的锁只在下一次 `acquire`（接管）或 `sweepAspectLocks` 清扫时释放（读路径不改盘）。

**关键差异：租约过期即 `expired`，哪怕 pid 还活着。** 锁是租约而不是存在证明——停止续期就等于放弃这个 aspect（:205-212 注释原文「停止续期即视为放弃」）。默认租约 **1800 秒**（`ASPECT_LOCK_DEFAULT_TTL_SECONDS`，:30），`acquire` 可逐次覆盖（:144-148）。

- **续租**：宿主在 `agent/turn-stopping` 对**本会话全部锁**续一次（`packages/dsh-plugin/host/session.mjs:934`（hook 入口 :906）→ `renewAspectLocksForSession`，`packages/core/lib/aspect-lock.mjs:708`）。因此**长于默认 1800s 的实现/审查必须靠 turn-stopping 续上**，否则做到一半会被别的会话接管。
- **回收**：`sweepAspectLocks`（`packages/core/lib/aspect-lock.mjs:540-574`）只删 `releasable === true` 的锁，`held` 一律保留；活锁里 `since` 超期的排队者会被顺手清掉（:555-561），锁本身不动——清理不替人做决定。
- **`waiters` 语义（排队可见 + 按 `since` 过期）**：被 `held` 挡住时，`acquire` 把 `{session, since}` 幂等登记进 `waiters`（`packages/core/lib/aspect-lock.mjs:361-375`；`since` 只记首次入队时间，轮询期间不刷新，内容没变时不写盘），最多保留最近 **20** 条（`ASPECT_WAITER_MAX`，:54；FIFO 上限截断）。排队登记超过 **10 分钟**按过期丢弃（`ASPECT_WAITER_TTL_MS`，:60；可用 `PROJECT_FLOW_ASPECT_WAITER_TTL_MS` 或调用参数 `waiterTtlMs` 覆盖，:157-163；`since` 解析不了也按过期处理、不抛错），读路径 `freshAspectWaiters`（:177-190）与清扫都会过滤。面板/CLI 只读展示「排队 n（最早 xx 前）」（`client.js:3929-3937`、`tui-panel.js:337-364`）。**排队仍只是可见性**：`acquire` 是轮询争抢（`ASPECT_POLL_MS = 100`，:50），不承诺严格 FIFO 交接。
- **`evidence`**：调用方没给注册表探针时整条标 `ttl-only`（:254），可靠性降一档；`flow aspect list` 是独立 CLI 进程，因此恒为 `ttl-only`（宿主富化层可用自己的 `agents` 服务升级，见 T-20261112183138 实现记录⑦）。

**C. 不要把锁的 `expired` 类推到 claims（反之亦然）**

两套口径的差别是**刻意的**，混用会造成两类事故：

- **反例（锁 → claims 是错的）**：宿主重启后 pid 变、记录里的旧 pid 已不存在，但会话仍被宿主注册表证明存在 → 心跳/claims 应判 `live`（注册表证据在 pid 之前，`packages/core/lib/heartbeats/records.mjs:359-361`）；而 aspect 锁在重启窗口里没人续租，租约过期 → `expired`。此时正确行为是：**claims 继续占域，锁被回收/重抢**。
- **反例（claims → 锁 是错的）**：「pid 还在就算活」只适用于 claims；套到锁上就回到本卡要修的事故——死会话或停止干活的会话会凭 pid 占着 aspect **最长 6 小时**，而这正是 `ASPECT_LOCK_DEFAULT_TTL_SECONDS` 存在的目的。
- 一句话：**claims 判「会话在不在」，锁判「会话还在不在干这个 aspect」**；前者允许「活着但很久没刷新」，后者不允许「占着但不再续期」。

**D. 操作纪律**

- 判 claims 不要读 `.agents/aspect-locks/`；判锁不要看 6h 年龄。
- `packages/core/lib/lock.mjs` 是 **store 写锁**（`open(wx)` + 30s/60s 接管宽限，:1-8、:33、:36），与上面两套存活判据都不是一回事，不能拿来判活。
- aspect 锁的消费边界（只读、先 verify、锁键用 `aspectId`、缺键降级）见 `docs/module-boundaries.md` §4.3（:154-164）。

### 3.6 决策 `decisions/D-YYYYMMDD-NN.json`

需要用户拍板的事建一条 `D-` 记录（规格见 `docs/decision-log.md`）：**提问即建记录，回答当轮
关闭，未关闭的每轮都在场**。与实验/任务/门禁同族：`schema: 1`、`created_at`/`updated_at`、
未知字段保留、同一把锁与原子写；目录由 `decisions.dir` 声明。

```jsonc
{
  "schema": 1,
  "id": "D-20261031-01",                        // 自动 D-YYYYMMDD-NN；不可改
  "question": "是否把 flow check decisions 接入 precommit 门禁？",  // 非空，≤200 字
  "kind": "approval",                           // choice | approval | input
  "options": [                                  // choice: ≥2 且 id 唯一；approval 固定 approve/reject；input 固定 []
    { "id": "approve", "label": "同意", "impact": "预提交门禁会拦住阻塞中的提交" },
    { "id": "reject", "label": "拒绝", "impact": "决策只靠提醒与面板可见" }
  ],
  "default": null,                              // 可选；必须是 option id
  "recommendation": "approve",                  // choice 必填（option id）；approval 省略时 core 写 approve；input 为自由文本
  "rationale": "门禁是唯一能在提交动作上强制拦截的表面。",   // 必填，≤300 字
  "status": "open",                             // open | answered | withdrawn | superseded
  "scope": "task",                              // task（默认）| global（T-20261114161527）
  "gate": null,                                 // scope=global 时的全局门禁 id（创建可暂缺，关闭必须有效）
  "blocks": ["T-20261030-23"],                  // 每个 id 必须已存在；非空时 affects 必须非空
  "affects": ["packages/core/lib/core.mjs", "packages/cli/bin/flow.mjs"],  // 仓库相对 POSIX 路径/前缀
  "answer": null,                               // answered 时 {choice,note,at,by}
  "asked_at": "2026-10-31T09:50:00+08:00",
  "answered_at": null,
  "withdraw": null,                             // withdrawn 时 {reason,at,by}
  "supersedes": null,                           // 被本记录取代的旧 D-id
  "superseded_by": null,                        // 系统维护（反指针）
  "fingerprint": "9b2f7c4a1e6d8035",            // 系统维护：sha256(kind+"\n"+归一化 question) 前 16 位
  "asked_session": "session-…", "asked_turn": 1,
  "created_at": "2026-10-31T09:50:00+08:00",
  "updated_at": "2026-10-31T09:50:00+08:00"
}
```

- **状态机**：新建固定 `open`；`answer` 只接受 `open` → `answered`（写 `answer` 与
  `answered_at`）；`withdraw` 只接受 `open` → `withdrawn`（写 `withdraw`，`answered_at`
  保持 null）；新 ask 带 `supersedes` 可把**任意非 `superseded`** 记录置 `superseded`
  （保留其原 `answer`/`withdraw` 供审计，写 `superseded_by`，两条互相指向）。终态不可回退：
  对已关闭记录再 `answer`/`withdraw` → `conflict`；重新决策只能新建记录并 supersede 旧记录。
- **指纹去重（唯一规则）**：`sha256(kind + "\n" + normalize(question))` 取前 16 位十六进制，
  `normalize` = NFKC → 去掉全部空白与标点 → 转小写；指纹只由 core 计算、不接受传入。ask 的
  三种结果：① 同指纹存在 `open` 记录 → 不新建，返回已有记录（`created: false`）；
  ② 同指纹存在已关闭记录 → **必须** `supersedes` 恰好指向该记录，否则 `conflict` 并回显旧
  答案；③ 无同指纹 → 新建。
- **作用域与阻塞（T-20261114161527）**：`scope` 缺省 `task`。**task 决策只阻塞两个任务收口点**：
  `queued-review→reviewing` 与 `reviewing→done`——存在 open 且 `scope:'task'`、`blocks` 含该任务 id 的
  决策时，update 直接 `invalid` 并点名决策 id；`answer`/`withdraw` 关闭后放行。`scope:'global'` 的
  决策必须引用**存在的全局门禁**（`gate: <global-…>`，来自 gate scope 卡）：创建时允许暂缺或写未来 id，
  但 `answer`/`withdraw` 关闭时必须给出有效 `--gate`（或记录里已有有效值），否则 `invalid` 并列出
  可选门禁 id。子代理只能 `ask`（propose），关闭仍由主会话完成；`list/flow_decision list` 支持
  `--scope`/`--status` 过滤。**全局决策补绑定（T-20261115105613）**：`flow decision update <id> --gate <id>`
  可给已有 global 决策补/换全局门禁（只允许 global，写 `gateHistory[]` 留痕）；`flow decision answer|withdraw --gate <id>`
  与面板 `POST /api/project-flow/decision/answer` 的 `gate` 字段都能在关闭时绑定。面板 `decisions.open` 行对
  「scope=global 且 gate 为空」的记录附 `gateOptions`（来自 global gates 模板），前端据此给下拉；未指定时
  错误仍列出可选门禁，不会死循环。
- **校验**：`blocks` 每个 id 必须已存在于 `tasks/`；`blocks` 非空必须声明 `affects`；
  `choice` 至少两个 option、id 匹配 `^[a-z0-9][a-z0-9-]{0,23}$` 且唯一，`recommendation`
  必填并命中 option，`default` 若给出也须命中 option；`approval` 由 core 固定
  `approve`/`reject`（调用方不得传 `options`），`recommendation` **可省略**：approval 省略
  `recommendation`（`undefined`/`null`/空串）时 core 写 `approve`，显式给值必须命中
  `approve`/`reject`——想推荐拒绝必须显式传 `reject`；`input` 无 `options`，
  `recommendation`/`default` 为自由文本；`affects` 不得绝对路径、不得 `..` 逃逸，
  存储时 `\` → `/`、去 `./`、去尾 `/`。任一不满足 → `invalid`（退出码 2）。
- **会话归属与可见性**：`asked_session` 是记录的所有者。agent 侧读面（每轮提醒、
  `flow_decision` 的 list/计数）只返回**本会话**的记录，`asked_session` 为空的旧记录对任何
  会话都不可见；面板与人工 CLI（无 `DSH_SESSION_ID`）保持全局视图；`flow_decision show`
  按 id 显式查询不受限；`check decisions` 仍是全库提交门禁。
- **归档清理**：Host workspace registry 的 `archivedSessionIds` 是归档真源。主会话每轮
  `agent/pre-step` 在拼提醒前调用 `core.purgeArchivedDecisions`，删除该会话的全部 `D-`
  记录（open 与已关闭都删），并清空相关任务的 `decision` 指针；幂等，无记录可删时不写盘。
- **系统字段**：`fingerprint`、`superseded_by`、`answered_at`、`answer`、`withdraw` 由 core
  维护，调用方传入 → `invalid`；`id`/`schema`/`kind`/`asked_at`/`created_at`/`question`/
  `options` 一经创建不可改（没有独立 update 命令）。

### 3.6.1 时间戳口径（T-20261114204654）

台账、审计、inbox、checkpoint、capture 等**所有项目内时间戳**一律写**本地偏移** ISO：
`YYYY-MM-DDTHH:mm:ss.sss±HH:mm`（例如 `2026-11-14T19:10:33.069+08:00`）。统一入口是
`packages/core/lib/util/time.mjs` 的 `nowIso()` / `isoAt(ms)`：跟随系统时区，**不硬编码 +08:00**；禁止直接
`new Date().toISOString()` 产出 `Z` 后缀（用户会把 UTC 误读成本地时间）。与外部协议对接确需 UTC
的例外必须在该调用点写明理由。**读侧不做迁移**：`Date.parse`/`parseIso()` 同时接受既有 `Z` 记录与
偏移记录，排序按解析后的毫秒值比较。

### 3.7 项目描述记录 `description/`

`.agents/description/` 是**语义台账**：不止记「有哪些文件」，还记「每个文件/模块是干什么的」。
为什么单开一族记录而不塞进任务：任务的 `notes` 是一次性叙事、会随任务归档沉底，而语义是**随代码
演进的长期资产**——同一个文件的语义被 A 任务改写、被 B 任务补模块、被 C 任务删除，读者只会在
「当前这一份」里找答案。所以**文件记录是当前真相**，任务的语义变更只在计划记录里留过程。

三族记录都是 `schema: 1`，写入只走 core（`buildDescription` / `setDescriptionFile` /
`setDescriptionPlan` / `applyDescriptionPlan`）；`flow desc render` 与 `check description` 只读。
直接改 JSON 的后果不是报错，而是**下一个人读到错语义**（由 `stale-hash` / `stale-module-edges`
这类检查收口）。

```text
<root>/.agents/description/
  project.json                项目级：名字 + 一句话语义 + revision + 计数缓存
  files/<encoded-path>.json   文件级：哈希/行数/语义/模块/import/模块边
  tasks/<T-id>.json           任务级：语义变更计划（planned | implemented）
```

**路径编码**：`files/` 的文件名把仓库相对 POSIX 路径按 `/` 分段，每段 `encodeURIComponent`，
再用 `%2F` 连接；段内 `*` 额外转 `%2A`（Windows 保留字符，且让 `*` 不参与后续通配）。
编码必须**可逆**，因为解码要还原真实路径；但**记录里的 `path` 才是真值**，文件名只是键——
两者不一致视为坏记录（`unreadable`），不按文件名猜路径。路径输入先规范化（`\` → `/`、去
`./`），拒绝绝对路径、`..` 与 `.agents/flow` 自身；扫描**不跟随符号链接**、只收普通文件。

**项目级 `project.json`**：

```jsonc
{
  "schema": 1,
  "name": "project-flow",              // 项目名（默认 contract.name）
  "semantics": "项目一句话语义",        // 必填，去空白后 ≥ minSemanticsChars（默认 10）
  "revision": "sha256:…",              // 整族摘要，由写路径重算
  "generated_at": "...",               // build 时刻
  "updated_at": "...",
  "counts": { "files": 25, "modules": 130, "described": 25, "missingSemantics": 0 }
}
```

- `counts` 只是**展示缓存**，不是校验依据：check 现算，缓存旧了不算错。把它当真相，等于
  「没跑 build 就看不见漂移」。
- `semantics` 空或去空白后短于 `minSemanticsChars` → `missing-semantics` fail。10 字符是**下限
  防呆**而不是质量线：写「占位」「待补」照样能过，质量由审查者看。
- `revision` 是**整族内容的摘要指纹**（覆盖各记录的 `hash` 与 `semantics`），由写路径（build / apply /
  set）重算；它供展示与外部比对。**check 不信摘要**：逐条现算，摘要旧了不算错（同 `counts`）——
  只信摘要的话，单条记录写坏也会被整体指纹掩盖。

**文件级 `files/<encoded-path>.json`**：

```jsonc
{
  "schema": 1,
  "path": "packages/core/lib/core.mjs",              // 真值（仓库相对 POSIX）
  "language": "js",                    // js | python | unknown
  "hash": "sha256:…",                  // 文件内容哈希；≠ 当前文件 → stale-hash
  "bytes": 169430,
  "lines": 3993,
  "semantics": "…",                    // 必填（≥ minSemanticsChars）
  "modules": [                         // 语义分区；无声明时允许为空
    { "id": "contract", "title": "契约与路径", "semantics": "…", "members": ["loadContract"] }
  ],
  "imports": [ { "specifier": "./util.mjs", "kind": "static", "target": "packages/core/lib/util.mjs" } ],
  "moduleEdges": [ { "from": "contract", "to": "util", "count": 7, "why": ["loadContract → FlowError"] } ],
  "created_at": "...", "updated_at": "..."
}
```

- `imports[].kind`：`static`（`import x from` / `import {a} from`）、`reexport`（`export … from`）、
  `dynamic`（`import(`）、`side-effect`（`import "x"`）。`target` 是仓库相对路径；解析不出（外部包、
  别名、动态拼接）时为 `null`——**`null` 不算 `ghost-import`**，否则每个 npm 依赖都会假红。
- `modules[].id`：`^[a-z0-9][a-z0-9-]{0,40}$`，文件内唯一。用 slug 而不是中文名，是因为 id 要进
  `moduleEdges` 与 JSON 键位置；显示名放 `title`。
- `members` 是**声明名**（函数/类/顶层变量），不是任意标识符：文件内**每个扫描到的顶层声明必须
  恰好属于一个模块**（`unassigned-member` 抓漏、`duplicate-member` 抓重）；已登记的成员必须仍在
  当前声明里（`unknown-member` 抓改名/删除——这正是「该更新语义了」的信号）。成员跨模块重复同样
  fail：两个模块都声称拥有 `loadContract`，读者无法判断该看哪个。
  **build 自动兜底归属（2026-11-09）**：`flow desc build` 对账时，把「已经落在某个段里、却不在
  任何模块成员表」的顶层声明自动补进该段对应的模块——有段锚点按锚点区间（第一个锚点之前归
  `top`），单模块文件（无论有没有装饰性锚点）归唯一模块，模块表为空时按文件名 stem 建一个（与 `createRecord`
  播种同形）。只追加、不删人工成员、不重排；手工拆成多模块的无锚点文件不动（归属不可推断）；
  目标模块不存在时不复活被删模块（留给 `unassigned-member` 报）。所以「新增声明」不再要求先
  手工 `flow desc set`——语义（文件/模块的 `semantics`）仍然要人写，归属不必。
- `moduleEdges` **由 build 推导，不手写**：模块 A 的任一成员在代码里引用模块 B 的成员 ⇒ `A→B`；
  `count` 是引用对数，`why` 取前 3 对 `"a → b"`；按 `(from,to)` 排序。手写边 100% 会过期，所以
  记录里的边必须等于现算（`stale-module-edges`）；指向未知模块或自环是 `invalid-edge`。

**任务级 `tasks/<T-id>.json`（语义变更计划）**：

```jsonc
{
  "schema": 1,
  "task": "T-20261108113206",
  "status": "planned",                 // planned → implemented（apply 写；幂等）
  "base": { "commit": "<sha>", "clean": true, "recorded_at": "..." },  // git 不可用 → commit: null
  "noSemanticChange": false,
  "reason": "",
  "files": [
    { "path": "packages/core/lib/desc.mjs", "op": "add", "semantics": "…",
      "modules": [{ "id": "scan", "title": "扫描", "op": "add", "semantics": "…", "members": ["scanFile"] }] },
    { "path": "packages/core/lib/core.mjs", "op": "change",
      "modules": [{ "id": "task-store", "op": "change", "semantics": "…" }] },
    { "path": "packages/core/lib/old.mjs", "op": "remove" }
  ],
  "created_at": "...", "updated_at": "...",
  "implemented_at": null,              // apply 写；测试证据的起点之一
  "history": [ { "at": "...", "stage": "analyzing", "note": "…" } ]
}
```

- **`files` 非空 xor `noSemanticChange: true` + 非空 `reason`**：两者都空 = 计划没写；两者都有 =
  自相矛盾。允许「没计划」等于允许「不解释」，所以用异或而不是「至少一个」。
- 文件 `op` 三态：`add` **必须**给 `semantics` 与至少一个模块（新文件没人知道它干什么，只能由
  计划交代）；`change` 的 `semantics` / `members` **可省**（省 = 不变，免得为改一行模块说明复制
  全文）；`remove` 只给 `path`（删除的语义就是「没了」）。模块 `op`：`add`（必须 `semantics` +
  `members`）/ `change`（可选 `semantics`/`title`/`members`）/ `remove`（只给 `id`）；模块粒度让
  「只改一个函数」不必重写整个文件的语义。
- **写窗口**：计划可在 `stage ∈ {queued-analysis, analyzing, queued-implementation, implementing,
  queued-review}` 写；每次修订追加 `history`；`apply` 后**冻结**（语义的唯一真源回到文件记录，
  否则「计划」与「落盘语义」各说一套）。
  冻结之后只有三个受控出口，都会追加一条 `history`（`--amend` 与 `--accept-current` 必须带非空
  `--reason`；审查阶段 `--rebase` 也必须带）：
  `--rebase` 只刷新 `base`（与 `updated_at`），语义、`status`、`implemented_at`、`files` 一律不变——
  用于「计划已 implemented、之后又补了提交」，让 `unplanned-change` 的比较基准跟上来；它不提供任何
  改语义的通道；
  `--amend` 是**文件集整集替换**——`--files` 给什么就只剩什么，不是「只改指定文件」（当成增量用过
  一次，丢了两个文件），只换文件集、不动语义与 `implemented_at`；
  `--accept-current` 以**当前文件记录**为准同步计划里的 `files[].semantics` 与 `modules`（存在性/
  标题/语义/成员），消掉后写记录造成的 `plan-unrealized`，不改文件集、`status`、`implemented_at`
  与 `base`——它只把计划拉回记录，改记录仍走 `flow desc set`。
  计划与 apply 的写窗口由 `DESCRIPTION_STAGE_POLICY` 单表决定（§3.7）：审查阶段不在计划窗口内，
  要改语义就按阶段机的后退边回到 `queued-implementation`（§3.2.1，那里同时是 plan/apply 窗口）；
  审查阶段只能走上述受控出口（`--accept-current` 不扩大语义，只把计划拉回记录），审查者不就地改语义。
- `base` 是 `unplanned-change` 的**比较基准**：建计划时若 `gitCheck` 且 git 可用，工作树必须干净并
  记 `base.commit`；检查时取 `git diff --name-only <base>` ∪ `git status --porcelain` 的未跟踪项，
  `include` 命中的文件必须出现在计划 `files` 里（新增 = `add`、删除 = `remove`、其余 = `change`）。
  git 不可用或 base 失效 → **warning 而非 fail**：门禁不能因为「没装 git」把整条流水线停掉。
- `implemented_at` 只由 `apply` 写；**测试证据起点 = `max(implemented_at, 计划内文件记录
  updated_at)`**——只认 `implemented_at` 会漏掉「apply 之后又改语义但没跑测试」的情况。

**build：回填结构、保留语义、剪枝**：

- 记录**不存在** → 建记录（结构齐全、`semantics: ""`）。JS 有声明时按 `// ---- 段名` 注释**种子
  模块**（段名 slug 化；无段名则一个 `<文件名>` 模块）；Python 按 `class` 种子，模块外的顶层函数
  归 `top-level`。种子只是**骨架**，build 不猜语义——否则台账会变成「看起来有人解释过」。
- 记录**已存在** → 只同步结构字段（`hash`/`bytes`/`lines`/`language`/`imports`/`moduleEdges`），
  **保留 `semantics` 与 `modules`（含已失效成员）**。失效成员留给 `unknown-member` 报，而不是被
  build 静默清掉——清掉等于把「有人删了函数没更新语义」这条信息也一起删了。
- 源文件已删 → 删记录（计 `pruned`）；重算 `project.json` 的 `revision` / `counts` / `generated_at`。
- **无变化不写盘**：build 是高频命令（每次实现收尾都跑），无变化还写会让 mtime 抖动、污染 git 状态、
  让「记录到底变没变」不可读。`--dry-run` 零写盘，只报将建/将改/将删。

**扫描局限（已知漏扫，漏 ≠ 假红）**：`packages/core/lib/source-scan.mjs` 是**词法近似**扫描器（剥注释 → 跳字符串
→ 记括号深度），不是完整语言前端，下列写法可能**漏扫**：解构声明（`const {a,b} = …`）与匿名默认导出
（`export default () => {}`）没有单一名字，不产生声明；正则字面量里的 `{}`（如 `/a{2}/`）会干扰括号
深度，含正则的模块可能少收后续顶层声明；模板串插值里的标识符被整体掩码（不进 `identifiers`，插值里
的 `import()` 也不计边）；生成代码（压缩/模板产物）同理；Python 只收列首 import（函数内延迟导入、
`if TYPE_CHECKING:` 块内导入不计边），顶层链式赋值只认第一个名字。因此：**漏扫的声明不要求归属**
（`unassigned-member` 只对扫描到的声明生效），**也不因漏扫而假红**；反过来，已归属的成员必须真实
存在（`unknown-member`），这条不因扫描器能力打折。其它语言 → `language: 'unknown'`、
`imports`/`declarations` 为空，只做**文件级**描述（不要求模块）。这份清单与
`packages/core/lib/source-scan.mjs` 文件尾的「已知局限」是**同一份**：改一处必须同步另一处，否则读者会按过期的
能力预期写计划。

**强制语义：enforce 与阶段门**。`updateTask` 是描述阶段门的**唯一实现点**（`assertDescriptionGate`，
见 §7），`flow check description` 只是同一规则的可复跑证据通道。**阶段门与写窗口只有一张表**：
`packages/core/lib/description/records.mjs` 的 `DESCRIPTION_STAGE_POLICY`（`gate × plan × apply × requireTests`），
`DESCRIPTION_GATE_STAGES` / `descriptionPlanStages()` / `descriptionApplyStages()` 全部由它派生；
本文件与实现都**不另列阶段名单**（另列即分叉）。

四列的含义：

| 列 | 含义 |
|---|---|
| `gate` | 从别的阶段**推进到**该阶段时跑哪档门：`null` 不设门；`plan` 只看计划形状；`full` 跑完整 `checkDescription`（计划落地 / 未计划改动 / 测试证据） |
| `plan` | 该阶段能否建/改语义变更计划（`flow desc plan … --input`） |
| `apply` | 该阶段能否把计划落进文件记录（`flow desc apply`） |
| `requireTests` | `gate === 'full'` 时是否额外要求测试证据（只有 `done` 要） |

行序取 `STAGE_IDS`，必须覆盖全部阶段（测试钉住「不多不少」）：

| stage | gate | plan | apply | requireTests |
|---|---|---|---|---|
| `created` | — | ✗ | ✗ | ✗ |
| `queued-analysis` | — | ✓ | ✗ | ✗ |
| `analyzing` | — | ✓ | ✗ | ✗ |
| `queued-implementation` | `plan` | ✓ | ✗ | ✗ |
| `implementing` | — | ✓ | ✓ | ✗ |
| `queued-review` | `full` | ✓ | ✓ | ✗ |
| `reviewing` | — | ✗ | ✗ | ✗ |
| `done` | `full` | ✗ | ✗ | ✓ |
| `archived` | — | ✗ | ✗ | ✗ |
| `cancelled` | — | ✗ | ✗ | ✗ |

`archived` / `cancelled` 都是**无出边终态**，区别是「完成退役」与「撤销（不表示完成）」：
归档只从 `done` 进，`cancelled` 永不进入归档 sweep（详见 §3.2.1「撤销 = cancelled」与「只从 done 归档」）。

**不变式**：`gate !== null` 的阶段，其门给出的修复命令（`flow desc plan` / `flow desc apply`）必须能在
**同一阶段**执行，否则就是「永远过不去的门」——`queued-review` 因此同时是 full 门与 plan/apply 窗口
（旧实现只在门名单里列了它、写窗口却没列，卡一进去就补不了计划也 apply 不了）。
`done` 的测试证据用 `flow gate run <testGate>`（默认 `tests`）产生；没跑过就是 `tests-missing`，
不能拿别的门禁的运行记录顶替。

- **开启后的推进路径（最短链路）**：`description.enabled: true` 时，卡进入实现前用 `flow desc plan <T> --input <json>` 建合法计划；进入审查前 `flow desc build` + `flow desc apply <T>`；收口 `done` 前跑 `flow gate run <testGate>`（默认 `tests`）拿到绿记录。缺哪一步，门的错误消息会直接给对应修复命令（§7）。
- `enforce`：`auto`（默认，store 里已有 ≥1 条文件记录才生效）| `on`（恒生效）| `off`（阶段门关闭，
  `flow check description` 仍可手动跑）。默认 `auto` 而不是 `on`：新项目第一次建任务时一条文件记录
  都没有，若恒拦，会把「先建任务后补描述」这条最自然的顺序堵死。
- 豁免：`parent` 非空的子任务；`options.source === 'internal'` 的内部写（`packages/core/lib/veto.mjs`、
  `tools/subtasks.mjs` 的 remove）；只写 `status` 不写 `stage` 的写入。豁免不是后门：它对应
  「子任务的语义由父任务计划统一交代」「内部写不改变语义」「不推进阶段就不需要语义证据」。
- 失败抛 `FlowError('invalid')`，消息带**可复制的修复命令**：
  `description gate: <to>: <kind> <path>[:<module>] … — <修复命令>`。只说「不对」是浪费一次往返。

**渲染**：`description.render` 非空时，`flow desc render` 从记录生成**确定性** Markdown（不读墙钟；
两次运行逐字相同，否则 diff 永远在抖）。骨架：标题 + 文件/模块计数 + 项目语义 + 文件关系图
（Mermaid `graph LR`）+ 每个文件的模块表（模块 / 语义 / 成员），排序统一（文件按 `path`、模块按
记录顺序、边按 `(from,to)`）。手改生成物会被 `render-stale` 抓出来：生成物是投影，不是第二个真源。

### 3.8 工作树隔离与单一合流点（T-20261113153750，D-20261114-02）

从下一批派工起默认「每线一 worktree」：

- **布局**：工作树在 `<repo>/.worktrees/<name>`，分支 `line/<name>`；`.worktrees/` 与 `.agents/` 都必须 gitignore。
- **台账仍在主工作区**：`git worktree` 里没有 `.agents` 副本；`resolveProjectRoot` 把 linked worktree 的台账根重定向回主树。树内只做代码编辑、git 提交、本地构建/测试。
- **manifest**：`.agents/flow/worktrees.json` 记录 `{name, branch, path, card, cards?, base, status: active|merged|removed, created_at, merged_at?, merge_commit?, removed_at?}`（`cards` 是作用域线跨卡复用的卡列表，旧记录只有 `card` 时按单卡判定）；CLI 的 `list` 另附实时字段 `present/ahead/dirty/unmerged/cardDone`。
- **CLI**：`flow worktree new <name> [--card T-id] [--base rev]` · `adopt <branch> --card T-id [--base rev]` · `list [--stale]` · `merge <name> [--skip-gates] [--message]` · `remove <name> [--force] [--delete-branch]` · `gc [--dry-run]`。建树要求主树干净；合流/删除只允许在主工作区执行。
- **登记入口（T-20261128085512）**：`flow worktree adopt <branch> --card T-id` 把**已存在**的分支补登记进
  manifest（不建分支、不建工作树，`path` 取该分支当前挂着的树，否则给确定性默认路径），并给卡补
  `source.line = {branch, base}`。**幂等**：同 branch 已有记录时只更新 `base`，不追加第二条记录。
- **回收（T-20261115195135-02）**：`flow worktree gc [--dry-run]` 只收 `active` 且卡已全 `done/archived` 的线；**跳过** removed/absent、`ahead>0`（有未合流提交）、dirty、卡仍在 open、无卡归属；`--dry-run` 只输出待清理清单、零写入；**只删工作树、分支保留**（删分支仍走 `remove --delete-branch`）。`list --stale` 只列「卡已 done 但树还活」的线并标 `cardDone`。
- **线名（T-20261115195135-02）**：默认一卡一树（`line = 任务 id 小写`）；`dispatch.scoped` 开启且派工带 scope 时线名取 `(role, scope)` 归一后的 `scopeLineName`，`mergeAnalysisImplementation` 开启时 role 记 `builder`；默认行为不变。
- **合流（唯一闸门）**：Lead 在主工作区 `worktree merge`；合前依次跑 `flow check description` 与 `flow gate run --phase commit --json`（门禁失败以 `data.ok=false` 表达，必须读 JSON，不能只看退出码），随后 `git merge --no-ff`。冲突时自动 `merge --abort` 并列出冲突文件，主线 HEAD 不动。
- **回滚**：失败线用 `flow worktree remove <name> --force --delete-branch` 独立丢弃，主线不受影响；已合流线也可 remove 清目录，分支保留（除非显式 `--delete-branch`）。
- **命名开关**：manifest `.agents/flow/worktrees.json` 的 `config.naming`（`flow worktree config --naming task|scope`）。默认 `task`＝一卡一树（任务 id 小写）；`scope`＝按 `(role, scope)` 共线（`line/<role>-<scope-slug>`，与 dispatch.scoped/merge builder 复用键对齐；缺 scope 回退一卡一树）。
- **回收**：`flow worktree gc [--dry-run]` 清理「卡已 done/archived/cancelled 且分支 ahead=0」的活跃线，以及 status=merged 的线；跳过 dirty 与 ahead>0；幂等。`flow worktree list --stale` 只列「卡已 done 但线仍 active」的线（dirty 不影响可见性，回收才会跳过）。
- **派工**：`dispatchTask` 会 best-effort 为任务创建/复用它自己的线（`ensureLineWorktree`，线名 = 任务 id 小写），子代理 cwd 指向工作树；非 git 或主树脏时只记 warning、不阻断派工。
- `scripts/worktree-new.mjs` / `scripts/worktree-merge.mjs` 是旧入口（`../wt-<name>` 布局），保留兼容；新流程以 `flow worktree` 为准。
## 4 写入语义

**原子写**：`mkdir -p` → `open(<name>.tmp-<pid>-<seq>, 'wx')` → 写 → `fsyncSync(fd)`
→ close → `rename` → 父目录 best-effort `fsync`。`fsync` 必须在 `rename` 之前：崩溃只会
留下旧的完整文件或新的完整文件，不会半截。父目录 `fsync` 失败一律吞掉（`/mnt/d` ntfs3
返回 `EINVAL`），不影响写入结果。`rename` 只对 `EPERM`/`EBUSY`/`EACCES` 退避重试
（10/50/150ms，最多 4 次），其他错误立即失败；任何失败都清理临时文件并抛
`FlowError('io')`，消息保持 `cannot write <path>:` 前缀。拿到锁后按 10 分钟节流清理 store
根与 experiments/tasks/gates/decisions/logs（含一级子目录）中名字匹配
`*.tmp-<pid>-<seq>` / `.lock.takeover-<pid>-<hex>` 且 mtime 超过 10 分钟的非目录文件
（绝不删 `.json`、`.lock` 与未知名字），删了 N 个记一条 `stale-temp-cleaned: N` warning。
读到的坏 JSON 文件只记 `unreadable:` warning，不影响列表。

**写锁**：每次写操作在 `<store>/.lock` 上用 `open(..., 'wx')` 加锁，内容
`{"schema":1,"pid":N,"host":"<hostname>|<platform>","at":"<ISO>","token":"<uuid>"}`，
结束即释放。`host` 带 platform 是为了区分 WSL 与 Windows 的 PID namespace；`token` 是本次
获取的所有权凭证：释放时只有 token + pid 都匹配才 `unlink`，不匹配只记
`lock-release-skipped:` warning 并原样保留（不误删第三方新锁）；释放本身**永不抛**
（它在 `finally` 里，抛会掩盖业务异常）。

锁存在且不足 30 秒（`FLOW_LOCK_STALE_MS` 可覆盖，非法值忽略）→ 直接
`FlowError('conflict')`（年龄优先，不判活）。超过 30 秒再判活：`process.kill(pid, 0)`
成功或 `EPERM` → 视为存活，仍 conflict 并给出 pid/host/path，用户核实后手动 `rm`；
`ESRCH` → 已死，可接管；`host` 不同的锁**不调用** `kill`，60 秒宽限期内只 conflict。
接管是 CAS：先赢下短命的 `.lock.takeover-claim`（串行化所有接管决策，避免两个接管者
依据同一份过期快照动作），在 claim 内重新读取并复判，再把锁 `rename` 到
`.lock.takeover-<pid>-<hex6>`；回读内容必须与快照逐字节一致，不一致或移到的锁其实还活着
→ 用 `link()`（原子 no-clobber）把它放回原处，**绝不用 `rename`**（会覆盖第三方新锁）。
确认可接管后先 `open('wx')` 创建自己的锁、再删移交文件：进入临界区的唯一入口始终是这把
新锁，任意时刻只有一个写者。

claim 自身也有恢复规则：owner 可判死（或无法判活且超过 60 秒）就按同一 CAS 恢复——先
`rename` 到 `…takeover-claim.tmp-<pid>-<seq>`（落在陈旧 tmp 清扫命名内），回读内容与快照
一致才 unlink，否则用 `link()` 放回并记 `lock-claim-restore-skipped:`。claim 写着存活 pid
但年龄超过 10 分钟（临界区本该是微秒级：SIGSTOP 或 pid 复用）按僵死 claim 恢复，并记
`lock-claim-stale: recovered <path> after Ns`；等不到 claim 的写者拿到 conflict，消息给出
pid/host/age 与「确认没有接管在跑后删除 <claim 路径>」的处置建议。

claim 的**释放**同样校验归属（与锁一致）：token + pid 都匹配才 `unlink`，不匹配只记
`lock-claim-release-skipped: <path> is held by pid N (this process is M); left in place`
并保留，且永不抛（在 `finally` 里）。这堵住「被恢复的僵死接管者恢复运行后删掉接管者新
claim、出现两个 claim 持有者」的窗口。接管者在破坏性 `rename` 前还会再回读一次 claim 并
自证 token，不匹配立刻放弃（随后 `finally` 会记 `lock-claim-release-skipped:` 暴露这次
让位）。

**有意接受的残余风险**：被恢复的僵死接管者恢复运行后，仍可能正好卡在「回读自证」与
`rename` 之间的**一次 syscall 窗口**内，按旧快照 move 一次活锁；紧随其后的 compare-mismatch
兜底会用 `link()` 放回并记 `lock-cas-raced:`，与没有 claim 的协议同伤害面（临时缺口而非
删除）。10 分钟阈值是「SIGSTOP 与 pid 复用不可区分」的取舍：不设自愈会回到 pid 复用导致
的无界阻塞，设得更短则会误伤正常的长暂停接管者。

锁只防**同一 PID namespace 的同机并发**写；store 放在共享网络盘上跨机器写不受保护。
升级注意：旧版 core 的释放逻辑会无条件删锁，新旧进程同时写同一个 store 时可能误删新锁——
升级窗口内确保没有旧进程在写同一个 store。

**id 生成**：`PREFIX-YYYYMMDD-NN`；遍历现有记录取当天最大序号 +1（跳过已占用），
当天用尽 → `FlowError('conflict')`。

**不覆盖守卫**：写新记录前（`exp/task/gate/decision add` 与心跳自动建任务）先检查
`<dir>/<id>.json` 是否已存在——存在且不是目录就抛
`FlowError('conflict', 'record id <id> is already occupied by <绝对路径> (possibly unreadable); fix or remove that file, then retry')`，
**绝不覆盖**无法解析的记录（目录目标不算，交给原子写报 `io`/`cannot write`）。显式
`--id` 与自动 id 走同一守卫。已知代价（有意接受）：当天某个 id 的坏文件会让该前缀当天的
自动 id 全部 conflict，直到坏文件被修好或删除；冲突消息带绝对路径与处置建议。

**坏记录计数**：不可读的 `<id>.json` 不出现在列表里，但也不从计数里消失——
`flow status --json` 与 `readStoreState()` 的 `counts` 各带并列 `unreadable`
（`total` 语义不变，仍是可读记录数），人类 `flow status` 追加 ` · +N 无法读取`。

## 5 CLI 参考（`packages/cli/bin/flow.mjs`）

> **机器契约（--json）已单独冻结**：命令行的 `--json` 输出是前后端唯一接口，
> 信封、schemaVersion、每条命令的 data 形状、退出码与兼容性纪律见
> [`docs/cli-contract.md`](docs/cli-contract.md)（机器可读单一真源 `packages/cli/lib/cli/contract.mjs`，
> 契约测试 `test/cli-json-contract.test.mjs`）。本节与下文描述的是**人类输出与命令语义**；
> `--json` 的形状以那份契约为准，不得为了好看而改。

全局：

```
flow <command> [options]
flow --root <dir> <command> [--json]
```

| 全局参数 | 说明 |
|---|---|
| `--root <dir>` | 项目根目录，默认当前目录 |
| `--json` | 机器可读输出：成功 `{ok:true,data,warnings}`；失败 `{ok:false,error,warnings}`（顶层 `warnings` 恒为数组，可空） |
| `-h`, `--help` | 显示帮助并退出 0 |

**警告流**：每次调用收集两个来源——`loadContract().warnings`（契约修复诊断）与
`core.drainWarnings()`（锁接管、不可读记录、containment、`gate-expect-unknown` /
`gate-expect-invalid` 等）——并
去重。`--json` 模式下只出现在信封顶层 `warnings`，**不写 stderr**；人类模式下在命令输出
之后、错误行之前逐条打印 `警告: <text>` 到 stderr（成功与失败路径都打印）。
`gate run` 步骤子进程的 stderr 只进 `data.steps[].tail`，**不**转发到父进程 warnings。

### 5.1 命令

```
flow init [--name X] [--force] [--no-gates]
flow status

flow exp list | show <id> | tree
flow exp add    --title T --hypothesis H --direction TEXT --expected E
                --primary-metric M --guardrail G [--guardrail G]...
                --falsify F --window-days N --stop-loss S
                [--factor F] [--parent ID] [--scale S] [--notes N]
flow exp update <id> [--title T] [--status open|confirmed|refuted|abandoned|inconclusive|pivoted]
                [--direction TEXT] [--expected E] [--primary-metric M]
                [--guardrail G]... [--falsify F] [--window-days N] [--stop-loss S]
                [--learned L] [--hypothesis H] [--factor F] [--parent ID]
                [--scale S] [--measured M] [--metrics JSON]
                [--commits a,b] [--notes N]
flow exp review <id>
flow exp productize <id> [--gate release]
flow exp cleanup <id> [--flag F]... [--code C]... [--data D]...
flow exp rm <id> [--yes]

flow task list | show <id>
flow task add    --title T --type <t> [--status draft|active|done|archived|cancelled]
                 [--stage <s>] [--owner <会话|none>] [--notes N] [--experiment E-id] [--parent T-id]
                 [--mount-kind module|aspect --mount <id>] [--branch [--base <rev>]]
                 # --branch：建卡即开线（分支 line/<id 小写> + 工作树 .worktrees/<id 小写>，默认关；
                 #          失败补偿回滚并打印已回滚项）
flow task update <id> [--title T] [--type <t>] [--status draft|active|done|archived|cancelled]
                 [--stage <s>] [--owner <会话|none>] [--notes N] [--experiment E-id] [--parent T-id]
                 [--mount-kind module|aspect --mount <id>]
                 # <t>: feat|fix|docs|style|refactor|perf|test|chore|build|ci（add 必填）
                 # <s>: 十阶段之一（见 §3.2.1）；写 --stage 时 status 由阶段派生并同批落盘；
                 #      给 --stage done 会同时写 done_at（stampTaskTimes），两者同给且矛盾 → invalid；
                 #      --stage cancelled 必须同时给 --reason（撤销不是完成，台账保留）
                 # title 承载标题与目标：--goal 已删除（旧记录由 normalizeTaskFormat 迁移）；
                 # update 的 --title/--type 可解析但恒 exit 2（invalid: task <key> cannot be changed）
flow task done <id> [--pr <n>] [--reason R] [--no-dispatch] [--no-artifact R]
                # 收口这张卡（M2-lite）：无 remote 等价于 `task update <id> --stage done`；
                # 有 remote 先校验远端——issue 还开着就 REST 关闭，--pr 要求 merged=true，
                # 否则 exit 4；离线/凭据失败同样 exit 4（校验失败不放行，见 §6.1.6）
flow task rm <id> --reason R [--purge] [--yes]
flow task dispatch-queue <id> --agent A --role analyzer|implementer|reviewer [--ttl 秒]
flow task dispatch-ack <id> --agent A [--session <id>] [--requester <name>]
flow task dispatch-close <id> --outcome ok|failed|expired [--reason R] [--force]
flow task dispatch-list [--stale] [--orphan] [--session <id>] [--agent <name|role>]
flow task link <TASK-ID> --team <BOARD-ID>   # 挂载团队板 id（只写本地台账）
flow task unlink <TASK-ID>                   # 解除挂载（team=null）
flow task archive [--older-than N] [--dry-run]
flow task sweep [--older-than-hours N] [--dry-run]
                 # 消息卡归档（见 §3.2）：把过期且从没被领取的捕获卡直接归入 archived；
                 # 默认 24 小时，--dry-run 只报告不写盘
flow task next <id> [--json]   # 查表给唯一下一步：目标阶段/actor/动作/验证命令；终态 exit 3
flow task verify <id>          # 按 acceptance 顺序执行 cmd:/gate:，回填 verification；失败 exit 1
 flow task claim <id> --agent <name> --role analyzer|implementer|reviewer [--session <id>] [--reason <文本>]
 flow task release <id> --agent <name> --outcome ok|aborted [--reason <文本>] [--file <报告>] [--summary <摘要>]
 flow task art put <id> --role analyzer|implementer|reviewer --summary <摘要> --file <报告> [--agent <name>]
 flow task art list <id> [--role <角色>]
 flow task art show <id> --role <角色>
flow task normalize [--type-map <file.json>] [--dry-run]
                 # 归一旧记录：goal 并入 title、按 map 补 type；--dry-run 只报告不改盘，
                 # 恒 exit 0（报告不是门禁）。写盘成功 → exit 0，残留见 data.ok:false。

flow gate list | show <id>
flow gate add    --id SLUG --title T --phase commit|release|manual
                 [--step 'id=run>>expect' ...] [--allow-unknown-expect]
flow gate update <id> [--title T] [--phase commit|release|manual]
                 [--enabled true|false] [--step 'id=run>>expect' ...]
                 [--allow-unknown-expect] [--force]
                 # --step 整体替换：删步/换 id 默认拒绝；--force 放行且仍打印差异
flow gate enable <id>
flow gate disable <id>
flow gate rm <id> [--yes]
flow gate run  <id> [--timeout SECONDS] [--force]
flow gate run  --phase commit|release|manual [--timeout SECONDS] [--force]
flow gate logs <id> [--limit N]
flow gate install-hook [--force] [--uninstall] [--phase commit]
                 # 把 commit 阶段门禁绑到 git pre-commit；默认不自动安装

flow heartbeat start  [--goal G] [--task ID] [--claim PATH]... [--agent A]
                      [--session S] [--note T]
flow heartbeat update [--status working|idle|waiting] [--note T] [--goal G]
                      [--task ID] [--claim PATH]... [--session S]
flow heartbeat end    [--note T] [--status done|missed] [--session S]
flow heartbeat list [--all]
flow heartbeat status [--require-active] [--session S]
flow heartbeat rm <session>
flow heartbeat gc [--dry-run] [--older-than-hours N]

flow decision ask    --question Q --kind choice|approval|input
                     [--option 'id=label>>impact']... [--default ID]
                     [--recommendation ID] [--rationale R]
                     [--blocks T-id]... [--affects PATH]... [--supersedes D-id]
flow decision list   [--open] [--all]
flow decision show   <id>
flow decision answer <id> --choice C [--note N] [--by user|agent]
flow decision withdraw <id> --reason R [--by user|agent]
flow decision gc     [--days N] [--dry-run]

flow instruction list [--unread]           # 未归档（未读）指令，at 倒序
flow instruction ack  --id <I-id> | --all  # 读走即归档；--id 未命中 exit 3；审计 actor=cli

flow desc status [--json]
flow desc build  [--dry-run] [--force] [--reset-semantics]  # 主工作树专用；破坏性剪枝前自动 backup
flow desc show   [--path <src>] [--graph tree|mermaid] [--json]
flow desc set    --input <json>          # 单文件补丁或数组：补/改语义与模块
flow desc plan   <T-id> --template <src> # stdout 打印计划骨架（当前记录形状）
flow desc plan   <T-id> --input <json>   # 建/改语义变更计划（--rebase 只刷新 base）
flow desc plan   <T-id> --accept-current --reason <text>  # 受控出口：以记录为准同步已 implemented 计划的语义/模块
flow desc plan   <T-id> --show
flow desc plan   <T-id> --no-semantic-change --reason <text>
flow desc apply  <T-id> [--dry-run]
flow desc render [--out <path>] [--check]

flow check list
flow check staged --allow <path> [--allow <path> ...]
flow check release-baseline --marker <text> [--threshold <N>]
flow check state [--file <path>]
flow check doc --file <path> --type task|design|incident|release
flow check decisions
flow check experiments
flow check tasks [--type-map <file.json>]
flow check description [--task <T-id>] [--strict] [--json]
flow check issue-drift [--json]
```

- `task update --owner <会话|none|null>`：写任务的**会话归属**（§3.2）；`none`/`null`/`''` 释放为
  未指定。活跃会话的任务不能被其他会话改写或释放（CLI 以心跳活性为证据，拒绝文案含
  `owned by active session`）；`--owner` 不参与阶段机。
- `show|update|rm|run|logs|enable|disable` 的 id 可作位置参数，也可用 `--id`；两者都写且不一致 → 用法错误。
- `gate run --phase X` 不接 id（同时给 `--phase` 和 id → 用法错误）；批量结果在
  `data` 里是 `{phase, runs, skipped}`，人类输出显示「运行 N 条 · 通过 · 失败 · 跳过」
  以及失败门禁清单。任一门禁失败**不改变退出码**（同单条 `gate run`，用 `data.runs[].ok` 表达）。
- `--force` 只对单条 `gate run` 有意义（跑 disabled 门禁）；批量运行永远跳过 disabled。
- `gate enable|disable <id>` 等价 `gate update <id> --enabled true|false`。
- `heartbeat start/update/end` 的 session 缺省取 `DSH_SESSION_ID`（`--session` 覆盖）。
  `--claim` 可重复，是「本会话独占写入的文件域」，缺省取所属任务的 `scope.allow`。
  `start` 省略 `--task` 时按优先级认领任务：① `owner === session`；② `owner === --agent`
  （或上次心跳的 agent）；③ **最老的**无主（`owner` 为空）`active`；④ **最老的**无主 `draft`
  （③④ 按 `created_at` **升序**取最老，即 FIFO 队列；`updated_at` 不再参与认领排序；
  `created_at` 缺失或不可解析的记录排在最后）。**他人名下的任务不会被抢**——owner 即任务的会话归属
  （§3.2），并行主会话各建各的卡，`claims` 才不会串味；会话结束后其卡由插件自动释放为未指定。都不命中才新建一条 `draft` 任务（标题取 `--goal`，缺省
  「未命名任务」，owner 为 session）并回填 `task`。显式 `--task` 始终优先，不存在则 `not-found`。
  重复 `start` 保留首次 `started_at`，`turn` +1（core 的 `startHeartbeat` 也接受显式 `turn`），
  `stats.turns` 递增，
  清空 `ended_at`，`status` 回 `working`。
- `heartbeat update` 只接受 `status`/`last_action`/`goal`/`task`/`claims`/`turn`/`title`，其它键
  → 校验失败；CLI 的 `--status` 允许 `working|idle|waiting`（结束时用 `heartbeat end`）。
- `heartbeat end` 默认 `status: done`，写 `ended_at`，`--note` 并入 `last_action`；文件保留。
- `heartbeat rm <session>` 直接删除记录（归档自动移除之外的人的逃生口）；删除幂等，
  没有文件时退出 0 并报告「没有心跳记录可移除」。
- `heartbeat status` 无 `--require-active` 时永远退出 0（只打印状态）；带
  `--require-active` 且没有 active 心跳（无文件，或 status 不是 working/idle/waiting）→ 退出 **1**，
  供 `session-open` 这类门禁直接使用。`heartbeat status` 只打印**单会话摘要**
  （active/liveness/reason/ageSeconds），不做可见性过滤。
- `heartbeat list` 默认只列**可见行**（`visibility:'active'`，口径见 §3.5）：`live`，或
  `unknown`/`foreign` 且 `ageSeconds ≤ 6h`；被隐藏的 `dead`/`stale` 折叠为末行
  「已隐藏 N 条（已结束/可能已停，`--all` 查看）」。`--all` 用 `visibility:'all'` 列出全量，
  并恢复「已结束（dead）/可能已停」清单；两种模式的头部计数始终是全量 `counts`。
- `decision list` 默认只列 `open`；`--open` 是显式同义写法，`--all` 列全部（closed 按
  `updated_at` 倒序，排在 open 之后）。排序全局唯一：升级优先，其次 `asked_at` 旧的在前。
- `decision ask` 的 `--option` 格式 `id=label>>impact`，可重复；`choice` 至少两个。
  `--recommendation` 在 `choice` 必填；approval 省略 `--recommendation` 时 core 写
  `approve`（想推荐拒绝必须显式传 `reject`）；`--rationale` 必填；`--blocks`/`--affects`
  可重复；`--supersedes` 用于同题重开（见 §3.6）。
- `decision answer` 的 `--choice` 必填（`input` 为自由文本）；`--by` 默认 `user`，
  `--note` 可省略（落盘为空串）。`decision withdraw` 的 `--reason` 必填。
- `decision gc` 默认保留 90 天内与全部 open；`--days N` 覆盖保留天数，`--dry-run` 只报告
  不删除；只删 `answered`/`withdrawn`/`superseded` 且关闭超过保留期的记录。
- `flow check decisions` 是内置检查（bin 特判路由 core，见 §6.1.1），语义与退出码按检查
  词汇归一；`flow check experiments` 是第二个内置检查（见 §6.1.2）：`experiments.enabled`
  为 `false` 时 **exit 0 跳过**并打印原因，失败 exit 1（`failed[]`），warnings 不阻断。
- `flow check tasks` 是第三个内置检查（见 §6.1.3）：只读地报告旧任务记录的结构问题
  （残留 `goal` 键 / 缺 `type`），有 issue 即 exit 1。**它不写盘、也不提供 `--fix`**；
  `--type-map <file.json>` 只用于校验与预演 type，真正补 type 要跑 `flow task normalize`。
- `flow desc …` 是**项目描述台账**的命令面（记录格式见 §3.7）：`build` 建/同步结构（哈希/import/
  模块边，无变化不写盘），`set` 只写语义与模块（结构字段永远由 build 维护，手写会被下一次 build
  覆盖或由 check 报漂移），`plan` / `apply` 走「分析写计划 → 实现落语义」的两段式，`render` 只读记录
  生成文档。所有子命令吃全局 `--root` / `--json`，退出码按 §5.2 的通用词汇（未初始化 → 1、
  校验失败 → 2、`<T-id>` 不存在 → 3、IO → 4）。
- `flow desc build` 有**三守卫**（T-20261128131947，三次「worktree 里 build 洗掉主台账语义」事故之后）：
  ① **非主工作树拒绝**：当前根必须就是台账根（`resolveProjectRoot`，即 `git worktree list`
  第一项）；linked worktree 里直接 exit 1 并给出 `flow --root <主工作树> desc build` /
  `flow --root <主工作树> backup` 两条修法，因为台账是项目级共享数据、那棵树没有自己的 `.agents`；
  ② **剪枝前强制备份**：本次要删记录或清空语义时先自动 `flow backup`（沿用快照与轮转，打印备份目录），
  `--force` 可跳过备份但输出显著提示「跳过备份」；③ **语义只填不改**：空值不覆盖非空
  （文件级 + 按模块 id 对齐的模块级），要重置必须 `--reset-semantics`（该参数强制先备份，
  与 `--force` 互斥）。precommit 的 `description` 步因此会在 worktree 里**明确变红**（可读的拒绝），
  与 `tasks-archive` 在 worktree 报未初始化同口径。
- `flow desc plan` 只在 `stage ∈ {queued-analysis, analyzing, queued-implementation, implementing,
  queued-review}` 可写；每次 `--input` 是一次修订，追加 `history`。`--template` 只打印骨架、**不写盘**
  （骨架由当前记录与扫描结果生成，所以先 `build` 再取模板，否则拿到的是空壳）。`--rebase` 不重写
  `files`，只刷新 `base`——改了计划内容却只 rebase，`unplanned-change` 会在检查时把这笔账算出来。
  计划 `implemented` 后仍可用三个受控出口（见 §3.7）：`--rebase`（只刷新 `base` 与 `updated_at`）、
  `--amend`（**文件集整集替换**，不是只改指定文件）、`--accept-current --reason <text>`（以当前记录
  为准同步语义/模块，消掉后写记录造成的 `plan-unrealized`）；三者都写 `history`、都不改
  `implemented_at`。
- `flow desc apply` 把计划里的文件/模块语义落进文件记录，并把计划置 `implemented` + 写
  `implemented_at`；重复调用**幂等**（`applied:false`）。`--dry-run` 只报将改哪些记录、零写盘。
- `flow desc render` 不带 `--out` 时打印到 stdout；`--check` **只比对不写**（与 `check description`
  的 `render-stale` 同源），配置了 `description.render` 才有比对目标。生成物是投影：手改它不会改
  记录，只会让下一次检查红。
- `flow check description` 是第四个内置检查（见 §6.1.4）：只读、不取锁；`--task <T-id>` 追加四个
  计划对齐的 kind（`plan-missing` / `plan-unrealized` / `unplanned-change` / `tests-missing`），
  `--strict` 把 `undescribed-file` 从 warning 提升为 fail。store 里没有描述记录且
  `description.enforce` 为 `auto` 时 **exit 0 跳过**并打印「未建立描述，跳过」——跳过是显式的，
  不是静默假绿。
- `flow init --no-gates` 跳过默认门禁种子（见 §3.3.1）。
- `exp add` **不支持** `--id`（id 由 core 自动生成）；显式 id 只能直接调 `addExperiment`。
- `exp add` 的七个规范字段（`--direction`/`--expected`/`--primary-metric`/`--guardrail`/
  `--falsify`/`--window-days`/`--stop-loss`）对新记录**必填**，缺一个即 `invalid`（见 §3.1）；
  `--guardrail` 可重复、至少一次；`--window-days` 必须是正整数。
- `exp update` 对 `schema: 1` 旧记录抛 `invalid`（legacy 只读，见 §3.1）。`--status refuted`
  在缺 `learned`/`cleanupAt` 时只记 warning（清理是异步动作），由 `flow exp cleanup` 收口、
  `check experiments` 硬拦。
- `exp review <id>`：**只读**自查，输出 `{id, verdict, branch, missing[]}`（`verdict` 取
  `complete|incomplete`，`branch` 取 `success|uncertain|failure|pivot`），**恒退出 0**；不改
  任何记录，门槛由 `productize`/`check experiments` 拦。
- `exp productize <id> [--gate release]`：仅对 `status === 'confirmed'` 生效；要求 `release`
  门禁最近一次 `ok:true` 运行的 `finished_at` **≥** 该实验的 `updated_at`（进入 `confirmed`
  的时刻），早于则 `invalid`（退出 2）。通过后原子写 `productizedAt` 与
  `productizeGate: {id, runAt, log}`；已产品化再次调用**幂等**（`already:true`，退出 0）。
- `exp cleanup <id> [--flag F]... [--code C]... [--data D]...`：写 `cleanup` 的三类数组
  （开关/代码/数据，各 ≤20 项；类内可空=无）并写 `cleanupAt`（ISO）；对 `schema: 1` 记录 →
  `invalid`。
- `task add|update --experiment E-id`：宽松引用格式（字母开头、2..61、允许 `_.-`），空/超长/
  非法字符 → `invalid`（退出 2）；格式合法但实验不存在 → `task-experiment-missing` warning，
  仍写入（见 §3.2）。
- `exp update` 的 `--metrics` 必须是 JSON 对象，如 `'{"tie":0.4}'`；`--commits` 逗号分隔。
- `flow task list` 保持 `updated_at` **倒序**（CLI 的历史视角，最近更新在前），与面板
  `active`/`draft` 的 FIFO 顺序（`created_at` 升序，见 §5.3）**不同**；两者各自稳定，不要
  互相推断（`task list` 不因 FIFO 改造而改变）。
- `--step` 格式 `id=命令>>expect`，可重复；`expect` 可为 `exit 0`、`exit 2`、
  `contains:文本`；未写 `>>expect` 时为 `exit 0`。**未知写法（如 `exit:1`、`exit=1`）在
  定义期直接 `invalid` 拒绝（退出 2，不落盘）**，只有显式 `--allow-unknown-expect`
  才接受并在记录上落 `allowUnknownExpect: true`（见 §3.3）；`flow_gate` 工具用同名布尔
  参数 `allowUnknownExpect`（缺省 `false`，仅 add/update 接受）。
- `gate run --timeout SECONDS` 覆盖该次运行所有步骤的超时（默认按步骤的 600 秒）。
  步骤超时后 core 终止**整个进程树**：POSIX 杀以 detached 启动的进程组；win32 先
  `taskkill /PID <pid> /T /F`（`/T` 含子进程、`/F` 强制），再直接杀子进程兜底。win32 上
  `taskkill` 之后仍可能收不到 `close`（孙进程占着 stdio），因此再等 2 秒 grace 就 resolve
  并把该步骤记为失败（`exit: null`），不再挂死；非 win32 行为不变（仍只等 `close`）。
- `gate logs --limit N` 默认 5，按 `started_at` 新→旧。
- `rm` 不带 `--yes`：TTY 下交互确认；非 TTY 或 `--json` 模式下直接用法错误（不会误删）。
- `task archive` 把 `status === 'done'` 且**已满** `tasks.archiveAfterDays` 天（默认 **7**；
  `now - updated_at >= N×86400e3`，恰 N 天即归档，边界含端点）的任务改成 `archived`（纯状态
  位，可逆、幂等；语义见 §3.2）；`--older-than N` 覆盖天数（正整数，`0` 不合法），`--dry-run`
  只报告不写。人类输出形如 `已归档 N 个任务（阈值 7 天，早于 <date>）：<ids>`——`<date>` 是
  **含端点**阈值（`updated_at ≤ <date>` 即归档，「早于 <date>」只是输出用语，等价「已满 N
  天」）。`archiveAfterDays` 为 `0` 时提示「任务归档已关闭」并退出 0（`--json` 带
  `closed:true`），但显式 `--older-than N` 仍按 N 归档——`--older-than` **优先于**关闭态；
  0 个候选退出 0；写锁被占用时跳过 + `archive-locked` warning + 退出 0（`--json` 带
  `locked:true`）；未初始化退出 1（同 `task add`）。
- `flow check` 是只读的机械检查入口（不写 store，细节见 §6）；`--timeout <seconds>`
  控制单次检查超时（默认 120），`--allow` 可重复。

### 5.2 退出码

| 退出码 | 含义 |
|---|---|
| 0 | 成功（`gate run` 门禁失败也算命令成功，用 `data.ok=false` 表达） |
| 1 | 用法错误（未知命令/参数、缺必填参数、未 `flow init`、`rm` 缺 `--yes`） |
| 2 | 校验失败（`invalid`、`conflict`） |
| 3 | 未找到（`not-found`） |
| 4 | IO/环境错误 |

`flow check` 复用同一组数字但语义按检查归一：0 通过 · 1 检查失败 · 2 用法/配置错误 ·
3 脚本或解释器缺失 · 4 启动/IO 失败（含超时），见 §6.2。

`flow task next` 对终态（`done`/`archived`）与未知 id 都退 **3**（`error.code` 分别是
`terminal` / `not-found`）；`flow task verify` 验收失败退 **1**（`error.code = check-failed`，
与 `check` 家族一致）。

补充：`gate run`（单条或 `--phase` 批量）的门禁失败仍是退出 0（用 `data.ok` /
`data.runs[].ok` 表达）；`heartbeat status --require-active` 在没有 active 心跳时退出 1
（用法语义，专门给 `session-open` 门禁当开关）；`runGate` 遇到 disabled 门禁且无
`--force` 时抛 `usage`（退出 1）；`task archive` 的锁冲突是**例外**——跳过本次 + 记
`archive-locked` warning + 退出 **0**（`--json` 带 `locked:true`），不按 `conflict` → 2
处理（见 §3.2/§5.1）。`exp review` **恒退出 0**（只读报告，结论在 `--json` 的
`ok`/`verdict`）；`exp productize` 未过硬门禁 → 2（`invalid`），`exp cleanup` 对 legacy →
2；`check experiments` 判定失败 → 1（与 `check` 家族一致，见 §6.2），`enabled=false` 时
跳过并退出 0。

### 5.3 `flow status`

人类输出：项目名、根目录、契约源 + schema、存储目录、实验/任务/门禁计数与
`待决策 N（阻塞 M）`，随后是心跳汇总（`N（可能已停 M）`）与前 5 条心跳明细（文件名 /
相对时间 / 状态行，超过 5 条提示总数），再往后是最多 3 条 open 决策明细（id / kind /
question / 挂起时长或轮数，升级项带 `⚠`）与最近 3 条实验、最近 3 条任务、最近 3 次门禁运行。
描述台账有一行摘要：`描述  <N> 文件 · <M> 模块 · 缺语义 <K> · 计划 <P>`（`description.enabled`
为 `false` 时整行省略；一条记录都没有时也省略——零记录时喊「缺语义 0」是噪音）。
未初始化时提示 `flow init`，退出码仍为 0。`--json` 的 `data` 增加
`decisions: {items, counts:{open,blocking,escalated,answered,withdrawn,superseded,total}}`
（`items` 只放前 3 条 open，与提醒/面板同一排序）。`data.counts` 另增
`description: {files, modules, missingSemantics, described, plans}`：**现算**（与
`descriptionStatus()` 同源），不读 `project.json` 的 `counts` 缓存——缓存只是展示缓存（§3.7），
`flow status` 读它就会把「build 之后手改记录」藏起来。

存在不可读记录时，人类输出的实验/任务/门禁计数追加 ` · +N 无法读取`；
`--json` 的 `counts.{experiments,tasks,gates}` 各带并列 `unreadable`（`total` 不变）。
坏记录本身的 `unreadable:` 诊断走统一的 warnings 通道（见 §5.1）。
实验计数按**六态**报：`open / confirmed / refuted / abandoned / inconclusive / pivoted`
（`experiments.enabled=false` 时计数照常，数据仍在，只是面板不展示实验区）。

归档只改计数分布、不改总数：一个 `done` 任务归档后 `done` 减 1、`archived` 加 1，`total`
不变；`counts.tasks` 一直是全量（含 `archived`）。`recent.tasks` 取全量按 `updated_at`
倒序的前 3 条，因此仍可能列出 `archived` 任务；面板的行数组（active / 最近完成 / draft）
默认不渲染 archived 行。行顺序：`active` 与 `draft` 按 `created_at` **升序**（最老在前，即
FIFO 队列；patch 刷新 `updated_at` 不会改变队列位次），最近完成按 `updated_at` **倒序**
（回顾性质）。

心跳读自**项目主工作区**的 `contract.heartbeats.dir`（默认 `.agents/heartbeat`，worktree
会话也读主工作区；解析/降级规则见 §3.5）下的 `*.json`（只有 `source: 'none'` 关闭）：
拼 `status · last_action`，按 mtime 倒序并按 `heartbeats.max`（默认 20）截断；存活按 §3.5 的
`liveness` 判定（`ageSeconds > 6h` → `stale`「可能已停」；宿主重启或 pid 消失 → `dead`「可
证明已死」；跨机 → `foreign`「只在别处活跃」）。
目录不存在按空集处理，不报错。`agent: "subagent"` 的旧记录不展示
（只提示隐藏条数，`flow heartbeat gc` 可清理）。心跳目录下的 `.md` 不再读取。
**默认可见性（T-13）**：明细只含可见行（`visibility:'active'`，见 §3.5）；`flow status` 的
人类摘要仍按**全量** `counts` 报
`N（可能已停 S · 已结束 D · 旧子会话隐藏 H）`，隐藏行数另见 `hiddenByVisibility`。

`--json` 的 `data` 含 `root/name/initialized/contractSource/schema/store/counts/heartbeats/recent`，
其中 `heartbeats` 为
`{ root, dir, items: [{ file, session, agent, goal, task, claims, status, last_action, started_at, updated_at, ended_at, ageSeconds, stale, turn, stats, mtime, liveness, reason }], counts: { total, active, stale, dead, hidden }, hiddenByVisibility }`
（富形状来自 `readHeartbeatSection`；`readHeartbeats` 仍返回旧的
`{file,title,statusLine,ageSeconds,mtime}` 以免破坏既有调用，同样只读 json）。
`counts` 是**五键**：`active` 只算 live 或「fresh 且非 dead/foreign/stale」；`stale` =
`ageSeconds > 6h`，可与 `dead` 重叠；`dead` 计 `liveness === 'dead'`；**没有 `foreign` 键**
（跨机记录计入 `total`/`stale`，不计 `active`/`dead`）。`hiddenByVisibility` 是**默认可见性**
隐藏掉的行数（`visibility:'active'` 时；`--all`/`visibility:'all'` 为 0，见 §3.5）。

`flow heartbeat list` 用同一份富形状输出表格（session 短名 / agent / status / **存活** / 年龄 /
task / claims / goal；「存活」列是 `live|dead|stale|foreign|unknown` 加 reason）：默认只列
**可见行**，并在末尾打印「已隐藏 N 条（已结束/可能已停，`--all` 查看）」；`--all` 列出全量并
恢复「已结束（dead）/可能已停」清单。`flow status` 的心跳明细同样只含可见行，摘要按全量
`counts` 报（见 §5.3 上文）。


**入口注入（2026-11-09）：** 插件入口不再声明静态 `inject`。所有宿主服务（`webServer` /
`tools` / `skills` / `systemPrompt` / `agents`）都经 `provide` → `ctx.inject([...])` 可选装配：
服务在就装（HTTP 路由随后出现也照样挂上），不在就静默跳过。这样同一个 `packages/dsh-plugin/index.js` 在
**没有 `webServer` 的宿主**（dsh-tui / headless）里也会注册工具、技能、提醒、捕获与全部守卫，
而不是整条 apply 被 Cordis 判为缺依赖而跳过。唯一的静态 inject 是 `tui-host.js` 的
`tuiPanels`（那是 TUI 面板行的真实依赖）。
### 5.4 会话工具面（P2 权限面，`config.enforce` 控制）

默认开启；`config.enforce === false` 是回滚开关——`restrict` 与全部 guard 都不注册，行为回到 P1。
开启时还可配置 `config.enforce = { actorMode: 'single' | 'team' }`（默认 `single`；非法值按
`single` 处理并记一条 mount warning，不崩）。权限面只作用于**工具派发**，不改任何 CLI（CLI 仍是
人/脚本的入口）。

**两种 actorMode（角色与结构分开管）**：

| 模式 | 规则 4（actor 判定） | 规则 1/2/3/5 | 适用 |
|---|---|---|---|
| `single`（默认） | **不生效** | 全部生效 | 今天只有一个角色：会话同时是分析者/实现者/审查者 |
| `team` | 生效 | 全部生效 | P3 落地、插件真的会派工之后 |

**为什么今天默认 `single`**：`packages/core/lib/stage.mjs` 的 `actor` 描述的是**目标设计**（分析者/实现者/审查者
三角色），但角色分离要到 P3 才存在。若现在就按 actor 强制，`queued-implementation → implementing`
（actor=plugin）没有任何东西会推进——任务进入该阶段后**永远出不去**（P2 落地时台账里已有这类任务）。
`single` 不是放宽结构：**规则 3 在任何模式下都生效**，跳级（如 `analyzing → implementing`）照样拒绝；
唯一放行的是"这条边该由谁走"。P3 落地时只需把默认值翻成 `team`（配置就绪，不必改代码）。

**两种 boardMode（2026-11-07 真机回归 1 的修复）**：`config.enforce.boardMode`
（`lead` 默认 | `plugin`；非法值按 `lead` + 一条 mount warning）。

| 模式 | 主会话拦什么 | 适用 |
|---|---|---|
| `lead`（默认） | **只拦调度**：`spawn_teammate` / `subagent` / `subagent_fork`；`team_task_*` **放行** | 今天：插件还没接管任务板，主会话要能建卡/标记完成/改派 |
| `plugin` | 全部团队工具（8 个） | P3b 落地、插件真的维护团队板之后翻默认值 |

**语义**：用户说"严禁直接调度团队"——**"调度"是派工/派生代理；维护任务板是记账，不是调度**。
把记账也拦掉，团队板就会冻住（真实宿主里已发生：没人能建卡或标记完成）。
`spawn_teammate` 在任何模式都拦，这条不松。

**claims 写域门（2026-11-08，默认开启，`config.claims` / `PROJECT_FLOW_CLAIMS_GATE` 控制）**：
`edit` / `write` 的目标（`file_path`，或 `write` 的 `path`）相对项目根解析后必须落在本会话心跳的
claims 内（§3.5）；空 claims = 拒绝全部编辑，无心跳记录同样拒绝。子代理豁免（它们不做心跳，由父
会话文件域负责）；目标逃出项目根直接拒绝。拒绝文案给出「先 `flow_heartbeat update --claim <path>`」。
该门与 `config.enforce`、`config.heartbeatGate` 相互独立：三者任一开启就会注册 guard。

**子会话双证据（2026-11-13，T-20261113211131）**：子会话心跳**只在宿主内存注册表**，不写盘；
重启即清空，不产生幽灵行。`heartbeatGuardReason` 不再无条件豁免显式子会话：沿 `header.parentSession`
上溯（限深 8 防环），父会话磁盘心跳 `working` **或** 父会话仍在宿主 `agents` 注册表 / 内存子会话注册表存活
（解决「父在等子干活、心跳暂时 stale」的误杀）即放行；双证据都失败才拦。注册表经
`payload.heartbeatSupply.subagents`（`session/parent/role/startedAt/state`，最多 20 条）只读展示，不落盘；
子代理结束后从注册表删除。事后审计用 `flow task art put` 的 artifact，而不是心跳行。

**根会话无心跳的可观测（T-20261114121106）**：`collectHealth` 的 `heartbeats` 检查在「心跳条数为 0 且
`DSH_SESSION_ID` 存在（宿主有活跃会话身份）」时产出 `warn`，点名会话并提示 `flow heartbeat start`；
不再只报目录类型/权限问题。根会话漏登记的两个真实断点：插件挂载晚于会话创建（`agent/created` 已错过）
且 `agents.roots()` 为空/服务缺失时，`bootstrapHeartbeatSupply` 按设计不铸行，只能等下一次 `agent/created`
或 `agent/pre-step` 补登记——这段不可观测性由上述 health finding 兜底。

**心跳门禁覆盖矩阵（2026-11-13，T-20261113164820）**：`heartbeatGuardReason` 的会话身份原先只认
`agent.id`，导致「有 `DSH_SESSION_ID`、agent 记录没有可用 id」的主会话**完全没有被门禁覆盖**（表现为
无心跳也不拦写）。修复后身份顺序与供给一致：`agent.id` → `DSH_SESSION_ID`；只有**可证明的子会话**
（`rootSessionVerdict === false`）豁免，判定不出来（`null`）不再等于放行。

| 会话类型 | guard 是否拦 | 依据 |
|---|---|---|
| 主会话，`agent.id` 可用，且有 working 心跳 | 放行 | agent id + `livenessOf` |
| 主会话，`agent.id` 可用，无心跳 / 非 working | **拦** | agent id |
| 主会话，`agent.id` 不可用但 `DSH_SESSION_ID` 可用（含 `execution.agent` 缺失的 PTC 调用） | **拦**（本次修复） | env id |
| 主会话，既无 `agent.id` 也无 `DSH_SESSION_ID` | 放行（**无门禁**），但 supply 会写 `cli-<host>-<pid>` 心跳行 | 无法判定身份，宁可不误伤；这是「**有心跳行、无门禁**」的组合 |
| 显式子会话（header `origin:"subagent"` / `delegationDepth>0`） | **双证据**：父会话心跳 working **或** 父会话在宿主注册表/内存注册表存活 → 放行；否则**拦** | 解析 `header.parentSession` 上溯（限深 8） |
| synthetic 前缀（`mnemon-task-`/`bg-task-`/`task-subagent-`） | 放行 | 不登记心跳 |
| 非写工具（`read` / `bash` / `terminal_send` / 只读 ops） | 放行 | 不在 `HEARTBEAT_GATE_TOOLS` |
| 有会话身份但**无法解析项目根** | **拦**（T-20261114121106 起；原先放行是静默 fail-open） | 无法证明心跳已登记，返回可读「心跳根未解析」；恢复：从项目工作区重试或 `flow heartbeat start --session <id>` |
| 无会话身份（`agent.id` 与 `DSH_SESSION_ID` 都空） | 放行 | 无法判定身份，降级不误伤 |

guard 的注册本身不变：`packages/dsh-plugin/index.js` 用 `heartbeatGateEnabled(config)`（默认 **true**）决定
`registerTools` 是否挂 guard；只有 mount config `heartbeatGate:false` / `enforceHeartbeat:false` 或
`PROJECT_FLOW_HEARTBEAT_GATE=off` 才不挂。claims 门仍只认心跳 claims（子代理/无 identity 时放行），
与心跳门是两条独立判据。判活证据次序只用 §3.5.1 A（claims 只认心跳 `claims`）；aspect 锁的租约优先与 `expired` 规则见 §3.5.1 B——本节不复述，避免两套口径分叉。

**隐藏（`tools.restrict`）**：主会话（`rootSessionVerdict === true`）在 `agent/created` 时对该
agent 的 scope 调用 `tools.restrict({deny})`，移除 `spawn_teammate`、`team_task_create|update|
list|get|delete`、`subagent`、`subagent_fork`（宿主没有的名字先过滤，`restrict` 对未知名字会抛；
子代理 scope 不加限制）。`capture:false` 时该钩子上的**捕获/权限职责**不执行（钩子本身仍注册，
留给心跳生命周期，见 §9.2），restrict 改由 `agent/pre-step` 对同一会话做一次 per-agent
restrict——这样插件挂载前就已存在的会话、以及关闭 capture 的项目也被覆盖。

**拦截（`tools.guard`）**：`restrict` 只隐藏、不拦截；绕过可见面的 PTC / 子调度仍会走到 guard。
规则（拒绝文案必须让下一步可执行）：

| # | 条件 | 拒绝文案要点 |
|---|---|---|
| 1 | 主会话调用团队工具 | `主会话不得直接调度团队。用 flow_task_update（即 flow_task 的 update 动作）推进阶段，插件会派工。` |
| 2 | 主会话 `flow_task add` 且带 `parent`（直接建子任务） | `主会话只建主任务；子任务由分析者拆分创建（flow_subtask add），实现/审查自动流转。`（主会话建**主任务**放行） |
| 3 | `flow_task update` 带 `stage` 且该边不存在 | `<from> 只能到 <nextStages(from)>，你给了 <to>。` |
| 4 | `team` 模式下，边存在但 `edge.actor !== 'session'` | `<from> → <to> 由 <actor> 推进，不是你。你只能推进：<该阶段 actor=session 的边>。` |
| 5 | `flow_subtask add/remove` 而父任务不在 `analyzing`/`queued-implementation`/`implementing` | `只有分析/实现阶段可以改子任务（当前 <阶段中文>）。` |

规则 3/4 的唯一真源是 `packages/core/lib/stage.mjs` 的 `edgeOf(from,to)` / `actorForEdge(from,to)` /
`nextStages(from)`——`packages/dsh-plugin/index.js` 不重写任何阶段判断。规则 4 是 `team` 模式的实现，**不删除**；
`single` 只是不启用它。规则 1/2 只作用于主会话；3/4/5 对任何会话一致；子代理不受 1/2 限制
（它负责派工与建任务）。同阶段重写（`from === to`）按幂等放行。
`flow_task update` 因此新增 `stage` 通道（`TASK_UPDATE_FIELDS` + 工具 schema 的九值枚举）；
写 `stage` 会派生 `status`（见 §5.1）。

**规则 5 已可达（P4）**：`flow_subtask` 工具已注册（见 §5.5），P2 就位的规则 5 现在会真正触发；
`single` 模式下父任务在 non-implementation 阶段调 `flow_subtask` 会被 guard 拒绝，文案带当前
阶段中文。

### 5.4.1 捕获诊断（回归 2：`capture` 状态）

`flow_status` / `flow_heartbeat update` 的状态块新增 `capture` 字段（capture 关闭时为 `null`）：

```jsonc
capture: {
  lastAt: "ISO" | null,     // 最后一次 turn-stopping 的时刻
  created: 0,               // 本次落盘条数
  pending: 0,               // 队列里剩余条数
  messages: 0,              // 最近一次 pre-step 收到的 messages 条数
  skipped: "ok",            // 五道门 + pre-step 原因之一（见下）
  excludedBy: null,         // 最近一条被排除消息的原因：sentinel|prefix|peer|stale|dup|null
  error: null               // 最近一次被吞掉的失败（含函数名），没有则为 null
}
```

`skipped` 的取值：turn-stopping 的 `no-target` / `no-core` / `no-contract` /
`nothing-pending` / `flush-failed` / `ok`；pre-step 的 `no-messages`（payload 空）/
`filtered-out`（有消息但全被排除规则滤掉）/ `queued-n`（入队成功）/ `pre-step-failed`。
`excludedBy` 的取值：`sentinel|prefix|peer|stale|dup|command|null`（`command` 见下方 `/` 命令契约）。

**聊天=任务，`/命令`=非任务（D-20261108-02 = command；取代 D-01 的 degrade）**：

- **判据是结构信号**：`text.trimStart().startsWith('/')`（`trimStart()` 之后判，前导空格也算）。命中 →
  **完全不捕获**（不入队、不落盘），`excludedBy = 'command'`（第六类）。
- **命令本身不进台账、不占面板任何位置**——不要在面板里找"命令去哪了"，答案是"哪都没有"。
- **命令识别层**（`packages/core/lib/commands.mjs`）只解析、**绝不执行**：已知命令 `建议/继续/暂停/开始/决策/状态`
  → `{name, rest}`；每步 reminder 注入一行 `【project-flow】收到命令 /建议：…` 让模型看见；
  未知 `/foo` → 不注入、每次 mount warn 一次。`/继续` 让谁继续、`/暂停` 暂停哪一层**尚未定义**，
  实现"执行"属于发明语义，本版不做。
- **`control` 是遗留值**：`source.kind` 仍接受 `'control'`（旧记录要过校验），但**不再写入**；
  `isUnfinished` 仍排除它、阶段桶仍跳过它、面板折叠行改为「历史控制词 N 条（遗留，不再新增）」，
  `tasks.control = {count, ids}` 只读兼容。任务行 15 键：第 15 键 `branch`（2026-11-09）是捕获分支来源，
  与 `stage`/`type` 一样是投影值，`null` 表示不可知。
- 纯聊天（含「继续」「好」这类词）**一律是任务**（`source.kind='utterance'`）——词表方案已删除，
  因为"猜词"会漏词或过宽，而 `/` 是用户显式声明的意图。

**四条排除规则**（`excludedBy` 记录最近一条的原因）：

| # | 规则 | 判据 | `excludedBy` |
|---|---|---|---|
| ① | 插件注入 context | content 以 `<flow-context>` 开头 | `sentinel` |
| ② | 系统前缀 | `【project-flow】` / `<system-reminder>` / `[WIP]` | `prefix` |
| ③ | 集合差重放 | 与上一 step 的 key 集合相同（或本批已见） | `dup` |
| ④ | **同伴/子代理消息** | `source.kind ∈ {agent-message, team-message, subagent-settled}`（结构信号）为主；无 `source` 时退回文本：content 以 **`Team message from `**（含末尾空格）或 **`Agent <id> sent a message:`** 开头 | `peer` |
| — | 恢复会话的旧历史 | 时间戳早于挂载宽限窗口 `CAPTURE_GRACE_MS` | `stale` |

规则 ④ 的主判据是**结构信号（宿主 `source` 契约）**，不是文本约定：宿主 `UserMessage` 的
真实形状是 `{id, role, content, source}`，`source` 是 `MessageBase` 的必填字段（见
`@deepseek-ai/dsh-llm` 的 `packages/core/lib/types/message.d.ts`），`source.kind` 直接标明来源：

| `source.kind` | 其余字段 | 出处 |
|---|---|---|
| `agent-message` | `form:'relay'`、`senderSessionId` | `@deepseek-ai/dsh-subagent` 的 `continuation-messages.js`（`agentMessageSource` / `createAgentMessage`） |
| `team-message` | `teamId`、`messageId`、`senderId`、`senderName` | `TeamMessageSource` |
| `subagent-settled` | `form:'notice'`、`summary`、`senderSessionId` | `continuation-messages.js` 的 `createSettlementMessage` |

人类消息的 `source.kind` 恒为 `'user'`（user-rpc 的 source 带 `rpcId`，kind 仍是 `'user'`），
因此结构判据不会误杀用户原话。除 `kind` 之外还有一层**字段兜底**：`kind` 不在上表但
`source` 带 `senderSessionId` / `senderId` / `senderName`（旧宿主/兼容来源）时同样按结构
判据排除；人类消息的 `source` 不含这些字段，字段兜底同样不会误杀用户原话。
**文本只作兜底**：没有 `source` 的旧夹具/旧记录才按
`Team message from `（含末尾空格）和 `Agent <id> sent a message:` 开头匹配；后者正是宿主
`createAgentMessage` 的 content 首块，边界只认「Agent + 单个 id + sent a message:」——用户自己
写的「Agent 设计说明」不命中。宿主将来改文案时结构判据仍然生效（这正是该判据存在的理由）。

**消息身份与时间**：真实 `UserMessage` **没有 `timestamp`**（旧文档写的 `{role, content, timestamp}`
是方案草图的错误假设）。去重键因此以稳定 `id` 为主料（见 §3.2「去重身份」）；`source.at` 在无
timestamp 时取 pre-step 捕获时刻。**残留**：`stale` 规则依赖消息时间戳，真实宿主下该规则不触发
——它当前只在带 `timestamp` 的夹具/兼容路径生效；修复需要宿主暴露消息时间或把消息 id 与会话日志
时间关联，属后续卡。

**附件**：带 image/file 块的消息仍按同一套规则捕获；附件引用写入 `source.attachments`（形状见
§3.2）。**只有附件、没有文字**的消息也建卡，title 用 `[附件] 图片 ×N` 一类的兜底，`source.text`
保持 `''`——截图本身就是用户请求，不能因为它没有文字而静默丢弃。

**会话归属**：捕获创建的任务自动写 `owner = 捕获会话 id`（§3.2 的会话归属），因此其他活跃会话
不能抢；会话结束后由 `agent/created` 的扫描把 owner 释放为未指定。
**方向性要求**：前缀必须**窄**（`Team message from ` 带空格；`Team message fromX` 不排除）——
**宁可多捕获队友消息（界面可见、可软关闭），也不能漏捕获用户的真话（静默丢失、界面一切正常）**。
**`nothing-pending` 是最弱原因**：pre-step 已给出 `no-messages`/`filtered-out`/`no-target` 时，
它不得覆盖——"没东西可写"的原因必须保留到状态块。

两条捕获路径的 `catch` 一律 `warnMount`，文案带函数名（`recordPreStep:` / `captureTurnStop:`），
使两条路径的警告可区分。捕获 `N > 0` 时心跳 `last_action` 写「本轮捕获 N 条」；`N = 0` 不写。

### 5.5 子任务与否决工具（P4）

两个工具都由主插件注册（`packages/dsh-plugin/index.js` 的 `buildToolDefinitions`）；`flow_task` 仍在 `tasks.js`
子插件里，因此**不需要改 profile**。

**`flow_subtask`**（父任务必须在 `queued-implementation` / `implementing`，否则 P2 规则 5 拒绝）：

| 动作 | 语义 |
|---|---|
| `add` | `parent` 必填、`type`/`title` 必填；子任务**直接落 `queued-analysis`**（父在实现、子的分析从现在开始）；父存在性与成环由 core `addTask` 校验 |
| `update` | **只允许** `notes` / `stage`；`stage` 走 `packages/core/lib/stage.mjs` 的 `assertTransition`（与 `flow_task` 同一套边，非法跳级报合法后继） |
| `remove` | **软关闭**：`stage='done'`（core 自动 `done_at`）+ `notes` 追加 `[removed] <reason>`；`reason` 必填 |

**`remove` 为什么不做物理删除**（`packages/core/lib/core.mjs` 的 `removeTask` 确实存在，但它不是这个语义）：

1. **台账是审计记录**：物理删除之后，P3a 的 `orphaned`/`missing` 对账会把"被删掉的历史"看成
   "板上多出来的幽灵"；
2. **否决原因必须留痕**：`[removed] <reason>` 是 P4 否决链路的输入，删掉就没了；
3. **`removeTask` 的正当用途是"误建的记录"**，不是"用户说不做的任务"——后者是**业务结果**，
   不是**数据错误**。

**`flow_veto`**（纯本地台账，**不调用任何 `agentTeams` 方法**）：

| 动作 | 行为 |
|---|---|
| `veto` + `target:'task'`（默认） | 任务必须停在 `analyzing`；建一条 `kind:'choice'` 的 `flow_decision`（**选项固定 `modify` / `delete`**，推荐 `modify`），任务写 `veto` 与 `decision=<D-id>`，**stage 不变** |
| `veto` + `target:'subtask'` | 会话自决、**不建决策**：子任务软关闭（`done` + `[removed]` + `veto`），父任务 `notes` 追加一行 `[veto] 子任务 … 已否决：…` |
| `answer` + `choice:'modify'` | 关闭决策；清 `decision`；`stage='queued-analysis'` 重新入栈；**`veto` 历史保留** |
| `answer` + `choice:'delete'` | 关闭决策；清 `decision`；`stage='done'`（`done_at` 落盘），交给既有 7 天归档规则；**不直接 archived**；`veto` 保留 |

决策复用既有 `flow_decision`（唯一接口面）；任务侧只有 `veto`/`decision` 两个字段（见 §3.2）。

**用户答完自动生效（task-75）**：`flow_decision answer` 与 CLI `flow decision answer` 在**写入答案之后**
都调 `packages/core/lib/veto.mjs` 的 `answerDecisionAndApply`：

- **判据只有一个**：反向查找 `task.decision === decisionId` 的任务（**不是**选项 id 恰好叫
  `modify`/`delete`——普通决策用同样的 id 也必须无副作用）。
- **顺序是硬要求**：先 `answerDecision` 落盘，再尽力应用。应用失败**不回滚答案**，结果带
  `vetoApplied:false` + `vetoWarning`，决策保持 answered，任务不动；用户可用 `flow_veto answer` 补。
- **幂等**：`task.decision` 已为 `null` 时自动路径返回 `null` 跳过；`flow_veto answer` 对已应用的任务
  返回 `applied:false`，不二次推进阶段。
- **两个入口共用同一实现**（工具与 CLI 各一行调用），CLI 的 `--json` 在失败时附带 `vetoWarning`。
- `flow_veto` 仍保留 `answer` 动作，作为自动应用失败后的手动重试通道。

### 5.6 `flow_*` 工具输出渲染（2026-11-12）

**问题**：八个 `toolOutput()` 调用点原本把 `render` 写成 `JSON.stringify(value, null, 2)`，
于是**人**在对话里看到的结果是一坨 JSON——清单里每行的 id/标题/阶段要靠肉眼在缩进里找。

**结论**：只改 `render`，**不动 schema、不动规范值**。宿主契约（`dsh-tools` 的 Register a tool）
规定 `output = { schema, render(args, value) => ContentBlock[] }`，且
**「Canonical values belong to execution」**——`render` 只产给人看的文本，结构化值仍以
`render` 之前的规范对象交给程序调用方。所以：

| 项 | 变化 | 说明 |
|---|---|---|
| `output.render` 的返回值 | **变了** | 从整段 JSON 变成中文报告文本 |
| `output.schema` | **不变** | 固定 `{type:'object'}`，一个字段都不动 |
| 程序调用方拿到的值 | **不变** | 仍是 `execute` 返回的规范对象（含 `ok`/`code`/`nextAction` 等） |
| 台账格式 | **不变** | 渲染发生在结果出工具之后，不碰任何读写 |

**实现**（真源 `packages/dsh-plugin/plugin/shared.mjs`）：

- `renderToolText(name, value, action)`：**纯函数**，不读宿主服务、不修改传入的 `value`；
- `toolOutput(name)`：返回
  `{ schema: {type:'object'}, render: (args, value) => [{type:'text', text: renderToolText(name, value, toolAction(args))}] }`；
- **八条 `toolOutput()` 调用点 = 八条工具线**（一一对应）——各调用点传自己的
  `definition.name`：`flow_status` / `flow_heartbeat` / `flow_decision` / `flow_veto`
  （`packages/dsh-plugin/host/tools.mjs` 四条）、`flow_task` / `flow_subtask` / `flow_gate` / `flow_exp`
  （`packages/dsh-plugin/tools/*.mjs` 四条）。`flow_task` 只注册一次（`packages/dsh-plugin/tools/tasks.mjs`），别处没有第二处。
- **不在本节范围**：MCP 服务端自己注册的工具（`packages/cli/lib/cli/mcp-server.mjs`）走 CLI 文本输出，
  不经 `toolOutput`；其中 `flow_desc` / `flow_check` / `flow_doctor` / `flow_backup` /
  `flow_init` / `flow_orchestrate` 只在 MCP 侧存在。数「几个工具」时先把这两个集合分开，
  否则口径会在 8 与 13 之间反复漂。
- **口径自证**：`test/t-20261112-tool-output-e2e.test.mjs` 断言「注册面里 `/^flow_/` 且
  非 MCP 包装器的集合」恰好等于上面八条；新增第九条工具却没登记渲染时，该用例会红。

**四条渲染规则（可测）**：

1. **首行一行式摘要**：`<name> [<action>] — <摘要>`（如 `flow_task list — 3 个任务（合计 3 · 活跃 2）`）。
   首行**必须含中文**，不得以 `{` / `[` 开头。
2. **列表**：每项一行 `- <id>  <标题>  <阶段或状态中文名>`，尾部附计数。
3. **单条**：按固定字段顺序输出 `id` / `title` / `status` / `stage`…，多行字段（`notes` /
   `acceptance` / `scope`）每条一行缩进。
4. **失败态**：`ok:false` 时输出
   `<name> [<action>] 失败：` + `  ✖ <code>：<message>` + `  下一步：<nextAction>`
   （`code` 缺省为 `error`，`message` 缺省为「（没有给出原因）」）。`code` 与 `nextAction`
   必须原样可见——它们就是调用方要照着做的下一步。

**空态文案**：无结果时给**中文空态**而不是 `[]` / `{"items":[]}`——如清单为空写
「没有可见的心跳记录。」；`flow_status` 在没初始化时写明「缺失（先 `node packages/cli/bin/flow.mjs init`）」；
没有台账时的提示沿用 `EMPTY_STORE_NOTE`（`no flow store in this workspace; run: node packages/cli/bin/flow.mjs init`）。

**截断规则**：列表最多渲染 `MAX_TOOL_ITEMS = 200` 条（`execute` 已先截过一遍，这里只兜底）。
超出时末尾追加一行 `…还有 N 条，用 <name> <action> 缩小范围`；结果值带 `truncated:true`
但条数不足上限时，同样给「…还有更多 条」的提示。

**兜底（永不丢信息）**：以下任一情况一律回落 `JSON.stringify(value, null, 2)`：

- 工具线名未登记（`toolOutput()` 无参 = 旧的调用方式，保持兼容）；
- 传入的形状没被该工具的渲染分支覆盖（新增 action 时最常出现）；
- 渲染器**抛错**（`renderToolText` 内部 `try/catch` 兜住）。

**渲染失败绝不拖垮工具调用**——这是硬约束：一次成功的 `execute` 不能因为渲染而变成失败，
所以兜底必须是「能 JSON 就 JSON、连 JSON 都序列化不了就 `String(value)`」。

**注意区分「未登记形状」与「登记了但为空」**：前者走兜底 JSON，后者走中文空态。
例如 `flow_subtask` 的真实返回只有 `{root, task}` 与 `{root, task, dispatch}` 两种形状，
它们的渲染是登记过的（`Returns null` 只代表形状未登记，不代表团为空）。

**本卡不做 GUI 自定义 toolview**：Web Client 按 `tool.client.toolview` 槽位
（key = 工具线名）派生视图，**没有注册就落通用行**——用户看到的一直是「结果文本 + 通用卡片」。
所以改 `render` 之后结果文本本身已是中文报告，**不需要**自定义视图就能去掉「JSON 感」。
做富视图需要新增 keyed 槽位注册 + locale 文案 + **重新构建客户端产物**，与本次收口无关，
**留作后续卡**。

## 6 机械检查（`flow check`）

`flow check` 把 `packages/core/lib/gates/checks/` 下的机械检查脚本包成
CLI 入口（SKILL.md 里声明的首选检查入口）。它是**只读**的：不读写 `.agents/flow`、不碰写锁、
不产生任何 store 写入；`packages/core/lib/checks.mjs` 也不导入 `packages/core/lib/core.mjs`。因此可以安全地放进
`flow gate` 步骤或 CI。

脚本路径相对于**包根**解析（`packages/core/lib/checks.mjs` 在 `<pkg>/lib/`，脚本在
`<pkg>/lib/gates/checks/`），与 `--root` 指向的项目无关；
解释器固定为 `bash`（`.sh`）与 `python3`（`doc_check.py`）。

**内置例外（六个）**：`flow check decisions` / `flow check experiments` / `flow check tasks` /
`flow check description` / `flow check git-sync` / `flow check issue-drift` 不来自脚本目录，而由 `packages/cli/bin/flow.mjs` 特判路由到
`core.checkDecisions()` / `core.checkExperiments()` / `core.normalizeTaskFormat({fix:false})` /
`core.checkDescription()` / `core.checkGitSync()` / `core.checkIssueDrift()`（只读，复用 `loadContract`/containment/路径归一）。`packages/core/lib/checks.mjs`
保持**不 import core、不读写 `.agents/flow`** 的纪律：内置项由 bin 侧追加，不进
`checks.CHECKS`/`listChecks()`。所以 **`check list` 共十项** = 四项脚本检查
（`staged`/`release-baseline`/`state`/`doc`）+ 六个内置项 `decisions` / `experiments` / `tasks` / `description` / `git-sync` / `issue-drift`：

```json
{"name":"decisions","interpreter":"core","script":"packages/core/lib/core.mjs#checkDecisions",
 "description":"阻塞决策的 affects 命中暂存文件时失败（内置检查：bin 特判路由 core，只读）",
 "args":"（无额外参数）"}
{"name":"experiments","interpreter":"core","script":"packages/core/lib/core.mjs#checkExperiments",
 "description":"实验分流未闭环（schema2 缺字段/confirmed 未产品化/refuted·pivoted 缺 learned·cleanup）时失败（内置检查，只读）",
 "args":"（无额外参数；experiments.enabled=false 时跳过）"}
{"name":"tasks","interpreter":"core","script":"packages/core/lib/core.mjs#normalizeTaskFormat",
 "description":"旧任务记录未归一（残留 goal 键 / 缺 type）时失败（内置检查：bin 特判路由 core，只读）",
 "args":"[--type-map <file.json>]"}
{"name":"description","interpreter":"core","script":"packages/core/lib/core.mjs#checkDescription",
 "description":"描述台账漂移（缺记录/陈旧 hash/未归属声明/模块图不一致/缺语义）时失败（内置检查：bin 特判路由 core，只读）",
 "args":"[--task <T-id>] [--strict]"}
{"name":"git-sync","interpreter":"core","script":"packages/core/lib/core.mjs#checkGitSync",
 "description":"任务卡与 git 分支/工作树记录不一致时逐条报告（内置检查：只读，恒 exit 0，只报不红）",
 "args":"[--strict]"}
{"name":"issue-drift","interpreter":"core","script":"packages/core/lib/core.mjs#checkIssueDrift",
 "description":"未完成卡的远程 issue 与本地卡漂移（远程 CLOSED 而本地未 done / 标题不同）时失败（内置检查：只读，只报告不改卡）",
 "args":"（无额外参数）"}
```

`interpreter: "core"` 是唯一非 `bash`/`python3` 的合法值，`script` 是包根相对的 POSIX 路径
（`packages/core/lib/core.mjs#checkDecisions`，不是 `skills/…/scripts/` 下的脚本），`args` 非空；内置项
**永远不会 spawn、不经 `scripts/`**，由 `packages/cli/bin/flow.mjs` 路由到 core（`packages/core/lib/checks.mjs` 既不加项
也不改 `runCheck`）。

### 6.1 子命令与参数映射

| 子命令 | CLI 用法 | 实际调用 |
|---|---|---|
| `list` | `flow check list [--json]` | 不 spawn，直接打印目录 |
| `staged` | `flow check staged --allow <path> [--allow <path> ...]` | `bash check_staged_files.sh <allow...>` |
| `release-baseline` | `flow check release-baseline --marker <text> [--threshold <N>]` | `bash release_baseline.sh '<marker>' [N]` |
| `state` | `flow check state [--file <path>]` | `bash check_state.sh <file>` |
| `doc` | `flow check doc --file <path> --type task\|design\|incident\|release` | `python3 doc_check.py <file> --type <type> --root <项目根>` |
| `decisions` | `flow check decisions [--json]` | **不 spawn**：bin 特判路由 `core.checkDecisions()`（只读内置项，见 §6.1.1） |
| `experiments` | `flow check experiments [--json]` | **不 spawn**：bin 特判路由 `core.checkExperiments()`（只读内置项，见 §6.1.2） |
| `tasks` | `flow check tasks [--type-map <file.json>] [--json]` | **不 spawn**：bin 特判路由 `core.normalizeTaskFormat({fix:false})`（只读内置项，见 §6.1.3） |
| `description` | `flow check description [--task <T-id>] [--strict] [--json]` | **不 spawn**：bin 特判路由 `core.checkDescription()`（只读内置项，见 §6.1.4；`packages/core/lib/checks.mjs` 仍不 import core） |
| `git-sync` | `flow check git-sync [--strict] [--json]` | **不 spawn**：bin 特判路由 `core.checkGitSync()`（只读内置项，见 §6.1.5；恒 exit 0，只报不红） |
| `issue-drift` | `flow check issue-drift [--json]` | **不 spawn**：bin 特判路由 `core.checkIssueDrift()`（只读内置项，见 §6.1.6；有漂移 exit 1、远程读不到 exit 4） |

- 所有子命令都吃全局 `--root <dir>`（默认 cwd）与 `--json`。脚本以 `--root` 为 cwd 执行，
  所以脚本里的 `git diff --cached` / `git log` / `git rev-list` 落在项目根。
- `staged` 至少需要一个 `--allow`（可重复）。每个 `--allow` 是一个**相对 git 仓库根**
  的路径前缀，脚本按「等于前缀」或「前缀/…」匹配暂存文件名。包装器会先去掉开头的
  `./` 与结尾的 `/`（脚本只认裸前缀，`--allow src/` 直接透传会匹配不到；这属于等价的
  路径写法，不改语义）。绝对路径不会被规范化：`git diff --cached` 输出的是仓库相对
  路径，`--allow /abs/...` 匹配不到任何文件。
- `release-baseline` 的 `--threshold` 不给时**省略**该位置参数，由脚本用自己的默认阈值（10）。
- `state` 的 `--file` 默认 `COLLAB_STATE.md`（相对 `--root` 的惯例路径）。脚本要求状态文件
  所在的**当前目录在 git 工作树内**（双源校验），否则脚本自身退 1。
- `doc` 的 `--file` 与 `--type` 都必填，`--type` 是 `doc_check.py` 的四个 choices。
  包装器**不**向 `doc_check.py` 传它自己的 `--json`：脚本输出保持原样，JSON 信封由
  `flow --json` 统一给出。`doc_check.py` 的 `--root` 用项目根，供它读取
  `<root>/.agents/gate-config.json` 的 `doc_standard`（默认 `.agents/doc-standard.json`，
  内含 required_sections / max_lines / vague_words）与任务目录配置；注意
  `precision_common.repo_root` 优先读环境变量 `TASK_ROOT`，若设置了它会覆盖 `--root`。
- 每项检查默认超时 **120 秒**，`--timeout <seconds>` 覆盖（正整数）。超时同样终止
  **进程树**：win32 先 `taskkill /PID <pid> /T /F`，再给 2 秒 grace 兜底 resolve 并报
  `check-io`（不会因为孙进程占着管道而挂死）；非 win32 沿用 detached 进程组 SIGKILL。
  `packages/core/lib/checks.mjs` 的 `killProcessTree` / `superviseCheckChild` 与 core 的同名实现是同一套
  语义的导出测试位（非契约 API，用 `{platform, killImpl, taskkillImpl, graceMs}` 注入）。

### 6.1.1 `check decisions`（决策门禁）

- 语义（唯一规则）：**`status=open` 且 `blocks` 非空（blocking）且 `affects` 命中本次暂存
  改动 → 失败（exit 1）**；其余情况通过（exit 0）。暂存区为空 → 通过。
- 本次改动 = `git diff --cached --name-only --diff-filter=ACMR`（相对仓库根、POSIX 路径）。
  未暂存不拦截是设计行为：门禁只在提交动作上生效。
- 匹配：暂存文件 `f` 命中 `affects` 项 `a` 当 `f === a` 或 `f` 以 `a + "/"` 开头；大小写敏感。
- 退出码沿用 §6.2：0 通过 · 1 阻塞决策命中 · 2 未初始化/用法 · 4 `git` 失败。
- JSON 成功：`{ok:true,data:{check:"decisions",exitCode:0,stdout,stderr,durationMs,open,blocking,failed:[]}}`；
  失败错误对象：`{code:"check-failed",message,check:"decisions",exitCode:1,stdout,stderr,
  open,blocking,failed:[{id,question,blocks,affects,matched}]}`。
- 人类输出：通过 `✓ decisions：open 2 · blocking 0 · 暂存 3 个文件`；失败逐行
  `✗ <id> 阻塞 <T-id>：affects 命中 <path>`，末行提示可复制的 `flow decision answer` 命令。
- 警告：决策目录里的坏记录同样产生 `unreadable:`，走 §5.1 的 warnings 通道（`--json`
  时放在信封顶层，`data`/`error` 形状不变）。

### 6.1.2 `check experiments`（实验门禁）

只读、不写 store、不取锁。`experiments.enabled` 为 `false` 时**直接退出 0 跳过**（不阻断、
CI 保持绿；人类输出「实验功能未开启…跳过」），**不读实验目录**；缺 `enabled` 且目录里已有
实验记录的老项目同样按关闭处理——但该检查不读目录，所以**不**发引导 warning；一次性
`experiments-disabled-legacy` 由**面板读路径**发出（见 §2/§9.1.4，`state-snapshot.mjs`）。
开启时逐条检查 `schema: 2` 记录（`schema: 1` 历史记录跳过、只计入 `legacy` 计数）。

失败（退出 1，`--json` 给 `failed[]`，每项 `{id, rule, message}`）：
1. 七个规范字段任一缺失/为空（`direction`/`expected`/`primaryMetric`/`guardrails`/
   `falsify`/`windowDays`/`stopLoss`）；
2. `status === 'refuted'` 且（`learned` 为空 或 `cleanupAt` 为空）；
3. `status === 'pivoted'` 且（`learned` 为空 或 没有任何实验的 `parent` 指向它）；
4. `status === 'confirmed'` 且 `productizedAt` 为空（release 阶段不允许「已确认未产品化」）。

warning（不影响退出码，`--json` 给 `warnings[]`）：`status === 'open'` 且
`now > created_at + windowDays×86400e3` → `experiment-window-elapsed`（**不自动判失败**，
结果由人判定）；`inconclusive`/`abandoned` 缺 `learned`；`task.experiment` 指向不存在实验
（`task-experiment-missing`）。退出码沿用 §6.2：0 通过 · 1 检查失败 · 2 用法/配置错误 ·
4 IO。

### 6.1.3 `check tasks`（任务格式门禁）

只读、不写 store、不取锁（`normalizeTaskFormat({fix:false})`）。检查的是**旧任务记录的
结构**，不是业务规则；旧的两种形态各成一类 issue（形状见 §3.2「旧格式迁移」）：

1. `legacy-goal`：记录仍带 `goal` 键（`goal` 已并入 `title`）；suggestion 给出合并后的
   title 或「只删键」。
2. `missing-type`：记录缺 `type`（键不存在或 `null`/`''`）。**门禁永不替你猜 type**：
   没给 `--type-map` 时 suggestion 是「supply type…」；给了合法 map 时变成
   `type = "<mapped>"`，但**该 issue 仍然计数**——`check` 只读，盘上缺 `type` 只能由
   `flow task normalize`（§5.1）写盘消除。因此本检查带 map 时也可能红，这是设计而不是缺陷。

- `--type-map <file.json>`：`{ "<T-id>": "<type>" }`，值是 §3.2 的十个枚举之一。文件在
  `--root` 下解析（相对路径以项目根为基准）。**任何坏形态都是用法错误（exit 2 / `usage`）**：
  路径不存在、非法 JSON、顶层不是对象/是数组、值为非字符串或不属十个枚举、空串路径。
  把配置错误报成 `check-failed` 会让「台账脏」和「map 写错」混在一起，故分开。
- `--type-map` 的两条 **advisory warning**（不影响退出码，走 §5.1 的 warnings 通道）：
  `type-map-unknown-id: <id>`（map 里的 id 台账里没有）与
  `type-map-unused: <id> 已有 type "<当前>"`（该记录已有 type 且与 map 不同——迁移永远不
  改写已有 type，见 §3.2 规则 3）。之所以只 warn 不报错：AI 产出的候选清单允许宽于实际需要。
- 退出码：无 issue → 0；有 issue → 1（`error.code = "check-failed"`）；map 坏 / 未初始化 → 2；
  沿用 §6.2。`--json` 成功：
  `{ok:true,data:{check:"tasks",exitCode:0,stdout,stderr,durationMs,ok:true,counts:{...},issues:[],typeMap}}`；
  失败错误对象同形但 `ok:false`、`issues[]` 非空，每项
  `{id,kind,title,goal,suggestion}`；`counts` 是 `{"legacy-goal":N,"missing-type":M}`；
  `typeMap` 是 map 路径或 `null`。
- 人类输出：通过 `✓ tasks：legacy-goal 0 · missing-type 0`；失败逐行 `✗ <id> [<kind>] <suggestion>`，
  末行 `合计 N 条：legacy-goal X · missing-type Y` 加一条可复制提示（缺 type 时指向
  `flow task normalize --type-map <file.json>`；只差 goal 时指向 `flow task normalize`）。
  带 map 但盘上仍缺 type 时额外提示「map 已校验但不写盘」。
- 本检查**不提供 `--fix`**：`check` 家族只读（§6 开头、§6.1 开头）；写盘归 `flow task normalize`。
  不留「基线计数」之类的豁免参数——豁免等于把欠账变成长期合法状态。

### 6.1.4 `check description`（项目描述门禁）

只读、不写 store、不取锁（`core.checkDescription()`），与既有的三个内置项（`decisions` /
`experiments` / `tasks`）同一路由方式：`packages/core/lib/checks.mjs` 仍不 import core，由 bin 侧特判追加。记录格式与 build/apply 语义见 §3.7。

**跳过条件（两条，均 exit 0，人类输出说明原因——不是静默绿）**：

- `description.enabled === false`：描述功能关闭（记录保留、不删除，只是不再作为检查与阶段门的依据；
  `flow status` 也不显示描述行）。
- store 里没有任何文件记录且 `description.enforce` 为 `auto`：新项目的描述是**逐步建立**的，在
  第一条记录出现前没有可比对的基准，硬拦只会逼项目把 precommit 整步注释掉。`enforce: 'on'` 下
  不跳过（此时 `undescribed-file` 按 warning / `--strict` 的规则生效）。

| kind | 触发条件 | 级别 |
|---|---|---|
| `undescribed-file` | `include` 命中、但没有任何文件记录（覆盖面欠账） | warn；`--strict` → fail |
| `missing-record` | 计划 `files` 里的文件没有记录（计划写了却没 build） | fail |
| `stale-hash` | 记录 `hash` ≠ 当前文件内容（改了代码没 build，或记录被手改） | fail |
| `ghost-import` | 相对 import 的 `target` 在项目内但文件不存在（坏 import / 改名没同步） | fail |
| `modules-missing` | 文件有扫描到的声明，但 `modules` 为空（语义没分区） | fail |
| `unassigned-member` | 某个扫描到的顶层声明不属于任何模块（带行号） | fail |
| `unknown-member` | 模块 `members` 里有当前声明中不存在的名字（改名/删除没更新语义） | fail |
| `duplicate-member` | 同一成员被两个以上模块声明（读者不知道该看哪个） | fail |
| `empty-module` | 模块 `members` 为空（空分区只是噪音） | fail |
| `missing-semantics` | 项目/文件/模块语义为空或短于 `minSemanticsChars` | fail |
| `invalid-edge` | `moduleEdges` 指向未知模块或自环 | fail |
| `stale-module-edges` | 现算模块边 ≠ 记录（build 之后有人手改边，或扫描覆盖发生变化） | fail |
| `render-stale` | 配置了 `description.render` 且该文件内容 ≠ 现算渲染（手改生成物） | fail |
| `plan-missing` | 仅 `--task`：该任务没有计划记录，或计划非法（`files` 空且未声明 `noSemanticChange`） | fail |
| `plan-unrealized` | 仅 `--task`：计划 `status` 仍是 `planned`（没跑 `flow desc apply`） | fail |
| `unplanned-change` | 仅 `--task` 且 `gitCheck`：`base` 之后 `include` 命中的改动不在计划 `files` 里 | fail（git 不可用 / base 失效 → warn） |
| `tests-missing` | 仅 `--task`：`testGate` 没有晚于 `max(implemented_at, 计划内记录 updated_at)` 的 `ok:true` 运行 | fail |

- **为什么只有 `undescribed-file` 是 warning**：其余每一项都表示**已登记的内容与代码不一致**，
  读者拿到的就是错语义，比「没写」更坏；而覆盖面欠账（新文件还没人写）如果一出现就打红，等于
  逼项目把这一步从门禁里删掉——收紧留给 `--strict`（release / CI 用）。
- `--task <T-id>` 只针对该任务的计划与计划内文件检查，并追加四个计划对齐 kind。`--strict` 与
  `--task` **正交**：前者提升 warning 级别，后者扩充 kind 集合。`--task` 指向不存在的任务 →
  用法错误（exit 2）而不是检查失败：拼错 id 与台账脏不是同一类事，混在一起就没人能修。
- 输出形状：`{ok, mode, counts, failed:[{kind, path, module?, detail, hint}], warnings[]}`；
  有 `failed` → exit 1（`error.code = "check-failed"`）。`mode` 回显生效的 `enforce`
  （`auto` / `on` / `off`）：跳过与否要看 `mode` + `counts`，**不要只看 `ok:true`**——否则
  「没检查」会被当成「检查通过」。
- 人类输出：通过 `✓ description：文件 25 · 模块 130 · 缺语义 0 · 计划 1`；失败逐行
  `✗ <kind> <path>[:<module>] — <detail>`，末行给一条**可复制**的修复命令（`flow desc build` /
  `flow desc set --input …` / `flow desc apply <T>`），与 §7 阶段门 `invalid` 消息的 `<修复命令>`
  同源——两边各写一套文案，很快就会出现「门禁说 A、check 说 B」。
- 退出码沿用 §6.2：0 通过（含跳过）· 1 有 `failed` · 2 未初始化 / 用法（未知任务）· 4 读取失败。
  **不出现 3**——本检查不 spawn 脚本，没有「解释器缺失」这一档。
- 与门禁的关系：`precommit` 种子步骤跑 `check description`，`release` 跑
  `check description --strict`（§3.3.1）；已有项目**不自动补步**，要手动 `gate update` 且带上
  全部原步骤。阶段门（`updateTask`）用的是同一份 kind 与判定（`assertDescriptionGate`），CLI
  只是人/门禁的复跑入口，**没有第二套规则**——两条规则分叉的那天，就会出现「门禁绿了但阶段
  过不去」。

### 6.1.5 `check git-sync`（卡 ↔ 分支一致性，只报不红）

只读、不写 store、不取锁、**恒 exit 0**：本检查的输出单位是**级别（红/黄）而不是退出码**，
用来把「任务卡 ↔ git 分支 ↔ worktree 记录」的不一致一次性摊开（T-20261128083341）。
`--strict` 只保留参数位（默认不启用收紧语义），本轮不接入任何门禁——「先看见存量，再把
它变成门禁」是刻意的两步。

数据源全部只读：`git for-each-ref refs/heads`、`git merge-base --is-ancestor`、
`git cherry`、`git worktree list --porcelain`、`.agents/flow/worktrees.json`、
`.agents/tasks/*.json`、`.agents/cards/*.md`（simple 卡在这里）。台账根取
`git worktree list` 的第一项（主工作区）：linked worktree 里的会话看不到 `.agents`，
但检查仍读同一份台账，否则在 worktree 里跑出来的永远是「零记录」。

11 条规则（级别只是报告级别，不代表退出码）：

| 规则 | 条件 | 级别 |
|---|---|---|
| R1 | 孤儿分支：非 `main` 分支在 `worktrees.json` 里没有任何记录（`dsh-*`/`backup/*`/`merge/*` 豁免并单列） | 黄 |
| R2 | 幽灵记录：记录 `status != removed`，但分支已不存在 | 红 |
| R3 | 记录指向不存在的卡：`tasks/<id>.json` 与 `cards/<id>.md` 都没有 | 红 |
| R4 | 在途无分支：卡 stage 属 `queued-review`/`reviewing`/`implementing`，却没有非 removed 记录 | 黄 |
| R5 | 记录 `active` 但卡已终态（`done`/`archived`/`cancelled`） | 黄 |
| R6 | 卡 `done` 但分支未合流（三路择一全不成立，且记录未标 `merged`） | 红 |
| R7 | `merge_commit` 不成立：既非 `main` 祖先也非分支 tip 祖先 | 黄 |
| R8 | 空分支：分支 tip == 记录 `base`（零提交） | 黄 |
| R9 | 一卡多分支：同一张卡有多条非 removed 记录 | 黄 |
| R10 | 已 `merged` 但工作树未回收（目录存在且仍在 `git worktree list` 里） | 黄 |
| R11 | 记录 `removed` 但分支仍在（`removed` 语义待定：回收工作树 ≠ 删分支） | 黄 |

**合流判定三路择一**（不许只用 `is-ancestor`）：① `main` 是分支祖先；②
`git cherry main <branch>` 全部为负（patch-id 等价，覆盖 cherry-pick 过的补丁）；③ 记录
`status=merged` 且 `merge_commit` 是 `main` 祖先。

- 人类输出：一行一条 `级别 规则码 对象：一句话 证据 <路径|sha>`，白名单以 `白 R1 …` 单列；
  末行 `git-sync: 红 N / 黄 M / 白名单 K`（白名单不计入黄）。
- `--json` 的 `data` 就是 `[{level, rule, subject, detail, evidence}]` 数组（不是对象）：
  这是全仓唯一一个「data 为数组」的检查，因为它本身是清单而不是判定。
- 退出码：恒 0。不在 git 仓里、缺 `.agents/flow/worktrees.json` 时同样 0，并在首行用
  `! <原因>` 说明「这次没得比」——不把「没检查」伪装成「很干净」。

### 6.1.6 `check issue-drift`（issue ↔ 卡漂移，只报告不改卡）

M2-lite（T-20261129212045）：把「本地卡说没完、远程 issue 已经关了」这类漂移摊开。范围是
`status` 不是 `done`/`cancelled` 且卡上带 `remote{provider,owner,repo,number}` 的任务；
**只读**——不关 issue、不改卡、不写 `.agents/**`。

| 字段 | 漂移条件 |
|---|---|
| `state` | 远程 `state` 是 `closed` 而本地 `status` 不是 `done` |
| `title` | 远程标题与本地标题不同（远程标题为空时跳过：不拿空串当差异） |

- 人类输出逐行 `drift <T-id> #<n>: <字段> local=… remote=…`，末行
  `issue-drift: 扫描 N 张 · drift M 条 · 错误 K 条`；`--json` 的 data 是
  `{check, exitCode, stdout, stderr, durationMs, scanned, drift, errors}`。
- 退出码：0 无漂移 · 1 有漂移（`check-failed`）· 4 远程读不到（`check-io`，
  `errors[]` 带 `RemoteError.kind`）· 2 未初始化。**「读不到」不判通过**——断网不能伪装成
  「台账很干净」。
- 关闭与读取统一走 `gh api` REST：`gh issue close` 走 GraphQL，真机实测连续
  `HTTP 504 Gateway Timeout`，REST `PATCH … -f state=closed` 一次成功。
- 不改卡是刻意的：漂移的收敛动作是 `flow task done <id>`（写入口，见 §5.1），检查只负责
  让人看见。

### 6.2 退出码

| 退出码 | 含义 | JSON `error.code` |
|---|---|---|
| 0 | 检查通过（脚本退 0） | —（`ok:true`） |
| 1 | 检查报告失败（脚本退 1；其他非 0/2 退出码也按失败处理，原样记在 `exitCode`） | `check-failed` |
| 2 | 用法/配置错误：CLI 解析器（缺 `--allow`/`--marker`/`--type`、非法值）或脚本自身退 2 | `usage` |
| 3 | 找不到脚本或解释器（脚本文件缺失、`bash`/`python3` 不在 PATH） | `check-missing` |
| 4 | 启动/IO 失败：spawn 报错、被信号终止、超过 `--timeout` | `check-io` |

数字与 §5.2 的全局词汇一致，但 `check` 的 1 表示「检查未通过」而不是「用法错误」。
纯文本模式把子进程 stdout/stderr **原样转发**（脚本诊断已给出时不再补一条错误行），
然后按映射后的退出码退出；`check-missing` / `check-io` 这类脚本没来得及输出原因的
情况会补一行 `错误（…）`。

### 6.3 JSON 形状

成功：

```json
{"schemaVersion":1,"ok":true,"data":{"check":"staged","exitCode":0,"stdout":"…","stderr":"","durationMs":9},"warnings":[]}
```

失败：

```json
{"schemaVersion":1,"ok":false,"error":{"code":"check-failed","message":"检查未通过：staged（exit 1）",
 "check":"staged","exitCode":1,"stdout":"","stderr":"[FAIL] 暂存区包含归属外文件：…"},"warnings":[]}
```

`check <script>` 走 `packages/core/lib/checks.mjs` 的 spawn、不碰 core → `warnings` 自然为空；
`check decisions` 走 core → 契约/不可读记录诊断会出现在顶层 `warnings`。

`check list --json` 返回 `{"ok":true,"data":{"checks":[{name,interpreter,script,description,args}]}}`，
`script` 是相对包根的 POSIX 路径；内置项 `decisions` 例外——它的 `script` 是
`packages/core/lib/core.mjs#checkDecisions`（`#` 后是函数名，不是独立脚本文件），`interpreter` 为
`core`，`args` 为「（无额外参数）」。

**输出上限**：`stdout` 与 `stderr` 各自只保留最后 **8 KiB**（`packages/core/lib/checks.mjs` 的
`MAX_CAPTURE_BYTES`）；超长输出截头保尾，并按 UTF-8 字符边界去掉开头残缺字符。
纯文本模式不受这个限制（边收边转发），8 KiB 只约束 JSON 捕获与失败诊断。

### 6.4 与门禁的关系

`check` 只读，可以直接作为 `flow gate` 的步骤（`expect` 按 `flow check` 的退出码写）：

```bash
flow gate add --id precommit --title 提交前检查 --phase commit \
  --step 'staged=node packages/cli/bin/flow.mjs check staged --allow src>>exit 0'
```

`gate run` 只记录步骤退出码与输出尾部；`flow check` 自身不写任何 store，门禁失败不会
污染台账。

### 6.5 规则文件防篡改（`flow gate rules`，rule-guard）

**背景**：有人提议把规则文件（写域真源、契约锚点区段、流程契约开关）挪到 `~/.project-flow` 藏起来
防 agent 篡改。**用户已否决**：藏路径 ≠ 权限，还会让台账与项目脱钩。替代方案是**可审计**——
给规则文件记校验和基线；没有留痕的改动让门禁红；要改规则必须显式留一条带理由的记录才能推进基线。
**规则文件不离开项目根**，这一条是硬约束，不是实现细节。

#### 监视对象（顺序即输出顺序）

| # | 路径 | scope | 校验范围 | 缺失时 |
|---|---|---|---|---|
| 1 | `docs/module-domain.json` | `file` | 全文 sha256（写域单一真源） | issue `rule-file-missing` |
| 2 | `CONTRACT.md` | `sections` | 只算锚点区段（定义读 `docs/module-domain.json` 的 `sections['CONTRACT.md']`，每个 `from..to` 闭区间一段 sha256，含首尾行） | issue `rule-file-missing`；区段定义缺失 → `section-source-missing` |
| 3 | `.agents/flow/flow.json` | `file` | 全文 sha256（流程契约开关） | **跳过**（`optional`：干净克隆里 `.agents/` 被 gitignore） |

锚点语义与 `scripts/module-domain.mjs verify` 同一套：行 trim 后全等；`from` 必须全局唯一；
`to` 必须全局唯一且位于 `from` 之后；`to: null` 表示到文件末尾。**定位失败不是跳过而是 issue**
（`anchor-missing` / `anchor-invalid` / `anchor-order`）——锚点找不到就静默跳过等于给篡改开后门。
区段**外**的正常编辑（例如在 §7 后面加一节）不需要留痕。

#### 基线与 trail：`<store>/rule-guard.json`

默认 `.agents/flow/rule-guard.json`（跟着 `store.root` 走），在 `.agents/` 里、**不进 git**：
和决策台账同一处境，审计口径是「台账内可查」而不是「git 历史可查」。真正进 git 的是受保护的
规则文件本身——改它们必然出现在 `git diff` 里。

```jsonc
{
  "schema": 1,
  "created_at": "...",
  "updated_at": "...",
  "initialized_by": "agent",             // --by，默认 agent
  "initialized_reason": "初始化规则文件校验和基线",
  "baseline": { "at": "...", "files": { "docs/module-domain.json": {"scope":"file","sha256":"..."}, "CONTRACT.md": {"scope":"sections","sections":{"c3.3":"..."},"anchors":12} } },
  "trail": [                             // 最多保留 200 条（RULE_TRAIL_LIMIT），老的滚出
    { "at": "...", "by": "agent|user", "reason": "至少 4 个字，要能独立看懂",
      "changes": [ {"path":"CONTRACT.md","scope":"sections","section":"c3.3","from":"<旧 sha256>","to":"<新 sha256>"},
                   {"path":"docs/module-domain.json","scope":"file","from":"<旧>","to":"<新>"} ] }
  ]
}
```

#### 命令面（`flow gate rules`）

```bash
flow gate rules --json                          # 默认：校验，未留痕的改动 → check-failed（exit 1）
flow gate rules --init [--reason R] [--by agent|user]   # 建基线；已有基线 → conflict（exit 2）
flow gate rules --record --reason R [--by agent|user]   # 留痕并推进基线（改规则的唯一正路）
```

- **已挂进 precommit 第 10 步**（步骤 id `rules`）：precommit 跑的就是不带参数的 `flow gate rules`（默认校验）。
  所以改 `docs/module-domain.json`、`CONTRACT.md`、`.agents/flow/flow.json` 任一个而没 `--record`，提交前就会红——
  这不是额外手续，是「不许悄悄改规则」的唯一闸门（**例外**：配置面写入的 `dispatch.auto` 自动留痕，见下节）。

- `--init` 与 `--record` 互斥（用法错误）；规则文件当前状态不干净（锚点坏/文件缺）时两者都 `invalid`（退出 2）。
- `--record`：**理由必填且 ≥4 字**（`MIN_REASON_CHARS`），不足 `usage`；
  没有实际变化时返回 `changed:false` 且**不写盘**（不算一次留痕）；基线不存在时 `usage`（先 `init`）。
- `--by` 只接受 `user|agent`（缺省 `agent`）；写进 trail 的每条记录。
- 校验结果码（`error.guardCode` / 人类输出）：

| code | 含义 | 修复 |
|---|---|---|
| `unchanged` | 与基线一致（`ok:true`） | — |
| `guard-missing` | 还没建基线 | `flow gate rules --init` |
| `unrecorded-change` | 规则文件被改但没留痕 | 确认改动后 `flow gate rules --record --reason ...` |
| `rule-anchor` | 锚点定位失败（先修 `module-domain.json` 的 sections 或 `CONTRACT.md` 锚点行） | 修锚点，不是留痕 |

- 失败一律走检查词汇：退出码 **1**（`check-failed`），`--json` 的 `error` 额外带 `check:'rules'`、
  `exitCode`、被监视清单 `watched`、改动清单 `changed`（或锚点问题 `issues`）与 `hint`。
  它**不跑子进程**，所以失败载荷没有 `stdout/stderr/durationMs`（与脚本检查不同）。
- 可以把`flow gate rules` 挂进 `precommit`（`expect exit 0`）：这样「改规则没留痕」会直接拦提交。
  注意它本身会读到 `flow.json`（可选监视对象），所以门禁的 cwd 必须是项目根。

#### 配置面写入的自动留痕（T-20261114121711）

`writeContractConfig`（`flow config set` 与面板 `POST config` 共用）在成功写入
`<root>/.agents/flow/flow.json` 后，**自动**为 rule-guard 追加一条 trail 并推进该文件的基线：

- 前提：基线已建立，且基线中 `.agents/flow/flow.json` 的 sha256 恰好等于本次写入前的哈希。
  若此前已有未留痕改动（哈希对不上），本次**不**留痕、保持红——仍须人工 `--record`，防止一次
  配置切换顺手洗白结构性改动。
- 记录内容：`by` = 写入 actor（`--actor` → `DSH_SESSION_ID` → `cli`）；`reason` = 用户填写，未给或
  不足 4 字时用固定说明「配置写入 dispatch.auto（config-audit 已记录）」。
- 范围：只推进 `.agents/flow/flow.json` 这一条；`docs/module-domain.json` / `CONTRACT.md` 仍需手工留痕。
- 该写入同时照旧追加 `config-audit.jsonl`，两条审计并存（配置审计 + 规则留痕）。
- **结构性字段仍要手工留痕**：`tasks/gates/description/heartbeats/…` 经 `saveContract` 或手工编辑改动时
  没有自动留痕，precommit 的 `rules` 步仍会红，必须 `flow gate rules --record --reason "..."`。


#### 与其它约束的关系

- 监视清单是**代码里的常量**（`packages/core/lib/gates/rules.mjs` 的 `RULE_WATCH`），不读项目配置：
  否则「改配置就可放宽监视」等于没有监视。要改清单先改代码 + 契约（本节的表）。
- `docs/module-domain.json` 与 `CONTRACT.md` 的锚点区段同时被 `scripts/module-domain.mjs verify` 与
  rule-guard 使用；两边锚点语义必须一致（`test/t-20261112-rule-guard.test.mjs` 守着）。
- 契约测试（`test/cli-json-contract.test.mjs`）把 `gate.rules` 的三种载荷登记为开放对象；
  失败载荷的形状（`check/exitCode`）在上面这条里已写明。


#### 6.4.1 门禁的覆盖层次（哪层测什么，别把层次当缺陷）

仓库有**三层**验证，覆盖的对象不同；**任何一层单独绿都不代表整体绿**：

| 层 | 命令 | 测什么 | 不测什么 |
|---|---|---|---|
| 单元/契约 | `node --test test/` | 记录格式、CLI 退出码、core API、文本契约（CONTRACT/README 的数字与清单）、模块边界不变量 | 宿主事件派发、子进程 worker 的跨进程行为 |
| 宿主自测 | `.selftest/host2-tools.mjs` 等 6 个 | 插件在**模拟宿主**上的挂载、工具 schema、技能注册、面板端点、心跳门禁 | 纯函数级细节（如 `isPlainObject` 对数组的判定） |
| 客户端自测 | `.selftest/client-render.mjs` 等 | 浏览器 bundle 的渲染、注册、轮询、对比度 | 宿主侧逻辑 |

两个**实测事实**，写下来避免后来者误判：

- 有些纯函数只被 `node --test` 覆盖、**六个 selftest 全都不红**（例：把
  `packages/core/lib/util.mjs` 的 `isPlainObject` 去掉 `!Array.isArray(value)`，`node --test` 有 2 条红，
  selftest 全部仍 exit 0）。**这是层次事实，不是缺陷**——selftest 测的是宿主集成面，
  不该为纯函数补覆盖。反过来说：**只跑 selftest 就说"门禁绿了"是错的**。
- `precommit` 门禁的 `tests` 步跑的是 `node --test test/`，**不跑 selftest**（selftest 需要
  模拟宿主，耗时且不属于"提交前必须过"的范畴）。所以提交前的绿只代表第一层绿。

## 7 core API（Host 工具与 CLI 共用）

`packages/core/lib/core.mjs` 导出：

```js
SCHEMA_VERSION                       // 2
HEARTBEAT_SCHEMA                     // 1（心跳文件 schema，独立于 store）
HEARTBEAT_STALE_SECONDS              // 6 * 60 * 60
class FlowError extends Error        // code: invalid|not-found|conflict|io|usage

loadContract(root)                   // {contract, source, warnings}
saveContract(root, contract)         // 原子写，schema 强制 2
initProject(root, {name?, force?, noGates?})
                                     // {root, created[], warnings[], seededGates[]}
storePaths(root, contract)           // {store, experiments, tasks, gates, logs}（绝对路径，恒在根内）
containedPath(root, value, label, {allowAbsolute?})
                                     // manifest 路径 containment：根内绝对路径，
                                     // 不安全时记 warning 并返回 undefined（仅 store.root 可 allowAbsolute）
drainWarnings()                      // 取走并清空全局诊断 warning（非契约 API）
withLock(root, contract, fn)         // 在 store 写锁内同步执行 fn(paths)（非契约 API，测试用；
                                     // fn 必须同步，锁不是可重入互斥量）
releaseTakeoverClaim(claimPath, token)
                                     // 只释放自己的 takeover claim（token+pid 匹配），
                                     // 不匹配记 warning 并保留（非契约 API，测试用）
renameWithRetrySync(from, to, {renameImpl?, sleepImpl?, delays?})
                                     // rename 退避重试（EPERM/EBUSY/EACCES，10/50/150ms，
                                     // 共 4 次），最终抛 FlowError('io')（非契约 API，仅供测试注入）
writeJsonAtomic(file, data, {renameImpl?, sleepImpl?, delays?})
                                     // 原子写；retryOptions 只透传给 renameWithRetrySync，
                                     // 供测试在真实目录上制造瞬时/耗尽失败（非契约 API）
killProcessTree(child, {platform?, killImpl?, taskkillImpl?})
                                     // 杀子进程树：POSIX 进程组 SIGKILL，win32 taskkill /T /F
                                     // （非契约 API，仅供测试注入）
runStep(root, step, timeoutMs, tailLines, {platform?, spawnImpl?, killImpl?, taskkillImpl?, graceMs?})
                                     // 执行一个门禁步骤；注入位为覆盖 win32 分支（非契约 API）

listExperiments / getExperiment / addExperiment / updateExperiment / removeExperiment
                                     // add/update 只写 schema2；legacy（schema!==2）读写规则见 §3.1
experimentTree(records)              // 由记录数组组装 parent 谱系（未知 parent/成环按根）
reviewExperimentRecord(record,{hasSuccessor})  // core 单一导出：bin/index 只调用，规则与 checkExperiments 同源
                                     // {verdict,branch,missing[]}，恒 exit 0（见 §5.1）
productizeExperiment(root, contract, id, {gateId?='release', now?})
                                     // 要求 confirmed + release 最近 ok 的 finished_at
                                     // ≥ 实验 updated_at；幂等（already:true）
                                     // {id, productizedAt, productizeGate, already}
cleanupExperiment(root, contract, id, {flags?, code?, data?, now?})
                                     // 写 cleanup{flags,code,data}（各 ≤20）+ cleanupAt
                                     // {id, cleanup, cleanupAt, changed}；legacy → invalid
checkExperiments(root, contract, {now?})
                                     // {ok, checked, legacy, failed[], warnings[]}
                                     // enabled=false → {ok:true, checked:0}（不读目录）
listTasks       / getTask       / addTask       / updateTask       / removeTask
normalizeTaskFormat(root, contract, {fix?=false, typeById?={}})
                                     // 旧格式迁移的唯一通道（非契约 API：不进 CLI flag、
                                     // 不进 flow_task 参数表）：{ok, issues[], fixed[]}
                                     // fix:false 只读零写盘（不取锁）；fix:true 锁内迁移：
                                     // goal 非空且 title 非空 → title = "<title> — <goal>"，
                                     // 否则只删 goal 键；type 仅在缺失时按 typeById 补齐
                                     // （10 枚举之一）。幂等；不刷新 updated_at。见 §3.2
listGates       / getGate       / addGate       / updateGate       / removeGate
                                     // list* 第三个可选参数 {unreadable?: string[]}
                                     // 收走不可读文件的绝对路径，供调用方计数
archiveTasks(root, contract, {days?, now?, dryRun?})
                                     // {archived:[id], candidates, days, cutoff, dryRun, locked}
                                     // 只把已 done 且已满 days 天
                                     // （now - updated_at >= days*86400e3，边界含端点）的
                                     // 任务改成 archived；days 缺省取
                                     // contract.tasks.archiveAfterDays（默认 7）；
                                     // 幂等，0 候选/归档关闭直接返回（见 §3.2）

runGate(root, contract, id, {timeoutMs?, tailLines?, force?})
                                     // async；disabled 且无 force → usage
runGatesByPhase(root, contract, phase, {timeoutMs?, tailLines?, force?})
                                     // async；{phase, runs[], skipped[{id,reason}]}
listGateRuns(root, contract, gateId, limit = 5)        // 新→旧

// 心跳（写入口；读写都在 core，CLI 只解析参数）
startHeartbeat(root, contract, {session?, agent?, goal?, task?, claims?,
                                turn?, last_action?, createTask?})
                                     // 心跳记录 + createdTask（新建任务 id 或 null）
updateHeartbeat(root, contract, session, patch)
                                     // 只允许 status/last_action/goal/task/claims/turn
endHeartbeat(root, contract, {session?, status?='done', note?})
heartbeatStatus(root, contract, session, {live?})
                                     // {active, liveness, reason, ageSeconds, record|null}
                                     // live:true = 宿主的正向证据（agents 命中该会话）→ live/agent-live
readHeartbeats(root, contract)             // 旧形状 [{file,title,statusLine,ageSeconds,mtime}]，只读 json
readHeartbeatSection(root, contract, {pathMemo?})
                                     // 富形状 {root, dir, items[], counts{total,active,stale,dead,hidden}}；
                                     // item 带 liveness/reason；无 foreign 计数键（见 §3.5）
resolveHeartbeatWorkspace(root)            // {root, degraded, reason}：心跳根=项目主工作区
gcLegacyHeartbeats(root, contract, {dryRun?})  // {root, dir, removed[], kept, dryRun}

// 决策（记录族；同锁/原子写；指纹去重与终态规则见 §3.6）
listDecisions(root, contract, {all?, session?, turn?, now?})   // 数组；默认只 open
getDecision(root, contract, id)
addDecision(root, contract, input)          // {decision, created}（created:false = 复用 open）
answerDecision(root, contract, id, {choice, note?, by?})
withdrawDecision(root, contract, id, {reason, by?})
gcDecisions(root, contract, {days?, dryRun?, now?})            // {removed[], kept, dryRun}
summarizeDecisions(root, contract, {limit?, session?, turn?, now?})
                                            // {items, counts:{open,blocking,escalated,
                                            //  answered,withdrawn,superseded,total}}
checkDecisions(root, contract, {staged?})   // {open, blocking, staged[], failed[]}
DECISION_SCHEMA / DECISION_STATUS / DECISION_KINDS
DECISION_ESCALATE_TURNS / DECISION_ESCALATE_HOURS
DECISION_GC_DAYS / DECISION_REMIND_MAX

// 项目描述（`description/` 三族记录；schema/编码/build/check 规则见 §3.7/§6.1.4）
DESCRIPTION_SCHEMA                   // 1
DESCRIPTION_ENFORCE_MODES            // ['auto','on','off']
DESCRIPTION_STAGE_POLICY             // 阶段 × {gate, plan, apply, requireTests} 单表（§3.7）
descriptionStagePolicy(stage)        // 取一行；未知阶段 → null
descriptionPlanStages()              // 派生：可写计划的阶段（STAGE_IDS 顺序）
descriptionApplyStages()             // 派生：可 apply 的阶段（STAGE_IDS 顺序）
readDescriptionProject(root, contract)              // project.json 或 null
listDescriptionFiles(root, contract, {unreadable?}) // 文件记录数组，按 path 排序
getDescriptionFile(root, contract, path)            // 无 → not-found
getDescriptionPlan(root, contract, taskId)          // 无 → null（不是 not-found：计划可缺）
descriptionStatus(root, contract)                   // {files, modules, missingSemantics, plans, described}
checkDescription(root, contract, {taskId?, strict?, requireTests?, stage?})
                                     // §6.1.4 的 kind 与退出语义；{ok, mode, counts, failed[], warnings[]}
renderDescription(root, contract)                   // 确定性 Markdown 字符串（不写盘）
buildDescription(root, contract, {dryRun?, now?})
                                     // 锁内编排 + 纯函数回填：{created, updated, unchanged, pruned, warnings}
setDescriptionFile(root, contract, patchOrPatches)
                                     // 单对象或数组；{records, changed}（只写 semantics/modules）
setDescriptionPlan(root, contract, taskId, input)   // {plan, amended}（修订追加 history）
applyDescriptionPlan(root, contract, taskId, {dryRun?})
                                     // {plan, applied, warnings}；planned → implemented，幂等
assertDescriptionGate(root, contract, nextTask, {source})
                                     // updateTask 内部用（非契约 API）：通过返回 undefined，
                                     // 否则抛 FlowError('invalid')，消息带 `<修复命令>`

experimentTree(records)              // [{...record, children:[...]}]，环安全
readStoreState(root, contract)       // 面板聚合：experiments{items,counts,source}
                                     // tasks{items,counts,current,source}
                                     // gates{items(含 lastRun),counts}
                                     // heartbeats（= readHeartbeatSection）
                                     // decisions{items,counts}
                                     // counts.{experiments,tasks,gates}.unreadable：不可读文件数
```

描述 API 的分层（为什么这些函数长在 core 而不在 `packages/core/lib/desc.mjs`）：`desc.mjs` 只提供**纯函数**
（扫描结果打包、图推导、检查规则、渲染字符串），**不取锁、不写盘、不 import core**；锁内编排与
原子写在 core（`buildDescription` / `setDescriptionFile` / `setDescriptionPlan` /
`applyDescriptionPlan`）。这样 `checkDescription` 与 `renderDescription` 能复用同一套纯函数做
「记录 vs 代码」比对，而不被写路径的副作用污染——**检查与写入共用一份规则，漂移检查才可信**。
`applyDescriptionPlan` 幂等：重复调用返回 `applied:false`（已 `implemented` 时不再改记录）。

`readStoreState().decisions` **逐字等于** `summarizeDecisions(root, contract,
{limit: DECISION_REMIND_MAX})`（两条读路径必须同形）：`items` 只含 `open`，按「升级优先 →
`asked_at` 旧的在前 → id」排序后截断到 `DECISION_REMIND_MAX`（3）条；`counts` 恰好 7 键
`{open,blocking,escalated,answered,withdrawn,superseded,total}`。该投影不带 session/turn，
所以 item 上的 `turnAge` 恒为 `null`，`escalated` 只由 `asked_at` 的 **24 小时**规则命中。
无决策记录（含 `decisions/` 目录不存在）→ `items: []`、`counts` 全 0（键必须在）。

`created` 是根相对 POSIX 路径数组；`seededGates` 是本次种入的默认门禁 id 数组
（空数组表示已有门禁或 `noGates`），种子不写入 `created`。`get*` 未找到抛 `not-found`；
`add*`/`update*`/`remove*` 与三个心跳写入口在未初始化时抛 `usage`
（`initProject` 与心跳读操作除外）。

心跳写入口与读入口都先把 root 解析到**项目主工作区**（`resolveHeartbeatWorkspace`），因此
linked worktree 里的会话读写同一份心跳；解析降级时记 `heartbeat-root-degraded` warning。
心跳写入口的 session 缺省取 `DSH_SESSION_ID`；`startHeartbeat` 在无任务且
`createTask !== false` 时新建 draft 任务（`title` 取 goal，缺省「未命名任务」，
`scope.allow` 取 claims），并把新 id 写回心跳的 `task`。返回值比落盘记录多一个
`createdTask`（新任务 id 或 `null`），不写入文件。

## 8 与 git 的关系

- `.agents/` 下的全部内容（契约、任务/决策/门禁/实验/描述台账、心跳、临时目录、会话工作树）是
  **本地真相源，不入 git、不同步远程**（2026-11-08 核心约定）：台账随会话与机器变化，入库只会
  把噪音和私有上下文带进仓库。`.gitignore` 用一条 `.agents/` 覆盖整目录。
- 生成文档 `docs/project-description.md` 仍可入库：它由 `flow desc render` 生成、**不要手改**。
- git 仍是历史与发布单位：实验记录的 `commits` 字段回填短 sha。
- 写锁 `.lock` 与原子写/接管的中间产物（`*.tmp-*`、`.lock.takeover-*`）都是临时文件；整目录忽略
  已覆盖它们，`.gitignore` 仍保留 `*.tmp-*` 兜底。
- **本地快照是唯一恢复源**：`flow backup` 把 `.agents/` 复制到 `<root>/.agents-backups/<stamp>/`
  （跳过 `worktrees/` 与 `tmp/`，按 `--keep` 剪枝，默认 5 份，同样不入库）；`flow doctor` 检查
  契约可读、记录目录齐全、`.agents` 是否仍被 git 跟踪/忽略、最近快照是否超过 24h，宿主在
  `agent/created` 时对过期快照提示一次（`packages/core/lib/backup.mjs`，不 import core）。
- 面板只读 store，不跑 git、不写文件（唯一例外：「初始化」按钮 POST `/api/project-flow/init`，
  由 core 校验并原子写，门禁开关 POST `/api/project-flow/gate`，配置开关 POST `/api/project-flow/config`）；不要用脚本直接编辑
  JSON 绕过 core 的校验与锁。

## 9 面板 HTTP 表面

### 9.1 三个端点

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/project-flow/state?root=<dir>` | 只读投影：实验树、任务、门禁、心跳、决策 |
| POST | `/api/project-flow/init` | 初始化台账（`{root}`），走 core |
| POST | `/api/project-flow/gate` | 门禁开关（`{root, id, enabled}`），走 core |
| POST | `/api/project-flow/instruction/ack` | 读走即归档（`{root,id?|all:true}`）：inbox 文件移到 `inbox/archive/`，返回 `{acked,unreadCount}`；命中才写审计 `delivery=ack`（未命中不写，仍 200 + `acked:[]`） |
| POST | `/api/project-flow/instruction` | 面板指令投递（`{root,text,cardId?,actor?}`）：优先注入宿主 sessions（delivery=session），不支持则写 `.agents/flow/inbox/<id>.json`（delivery=inbox）；同 text+cardId 未读去重；每条追加 `instruction-audit.jsonl(at,text,actor,delivery)`；**只投递不执行** |
| POST | `/api/project-flow/decision/answer` | 面板回答决策（`{root,id,choice,note?,expectedRevision?}`）；choice 必须命中 options（approval=approve/reject）；answered→409，不存在→404，缺 choice→400，stale expectedRevision→409；走 `answerDecision`（`answer.by=user`） |
| POST | `/api/project-flow/config` | 配置写入（`{root,key,value,expectedRevision,actor?,reason?}`）；`expectedRevision` **必填**（缺→400 `missing-expected-revision`，先 GET state 取 revision）；与 `flow config set` 共用 `writeContractConfig`（写锁 + CAS + 审计）；响应 `{ok,data:{key,value,revision,writtenRoot}}`，linked worktree 的 `writtenRoot` 指主工作树；stale→409，非法键/值/无 store→400 |

`root` 缺省取宿主 cwd；它必须是已注册工作区、其子目录，或自带 `.agents/flow` store 的目录。
读取的**台账根是项目主工作区**（`git worktree list` 的第一条）：请求 `root` 指向一个 linked git
worktree 时，面板读主工作区的 `.agents/` 台账，payload 带 `root`（请求工作区）、`ledgerRoot`
（实际台账根）、`worktree`（是否 linked worktree）与 `currentHead`（请求工作区的 git 头），
头部据此同时显示「台账分支」与「当前分支」。**普通子目录不重定向**——只有真正的工作树根才归一到
主工作区，避免子目录静默继承父仓库的台账。

归一的判据只看「请求 root 是不是 linked worktree 根」（root 下 `.git` 是文件，且
`git worktree list --porcelain` 的第一条与它不同），**与 root 自己有没有 store 无关**：台账
（`.agents/`）自 2026-11-08 起**不入 git**，新检出不再带 store 副本；但存量 linked worktree 里
可能残留迁移前的副本。把「有副本」当成不归一的短路会让会话读自己的分支私账（实测同一面板
tasks 96 vs 主台账 93），而心跳来自主工作区——一个面板混两个台账。归一只在**主工作区确实有 store** 时发生；主工作区没有
store（或 git 答不出来）时保持请求 root 自己的作用域，与心跳根的降级规则同向。

没有 store 的工作区返回 `not-initialized` 空态（`ok:false`），不读取其它项目，也不再有
旧布局读法、运行输出扫描或 Agent Teams 投影。读路径的设施失败（期限、读子进程崩溃/不可用）
同样是 **HTTP 200 + `ok:false` + 稳定错误码**，不返回半成品或旧数据（见 §9.1.1）。
面板的**写**端点同样以台账根为准：门禁开关 POST 的 body 是
`{root: <payload.ledgerRoot>, id, enabled}`（旧宿主 payload 没有 `ledgerRoot` 时回退请求 root）；
否则 worktree 会话的开关会改写该工作树里残留的私有副本，主台账不变、下一次轮询又「弹回」。
`init` 仍用请求 root——未初始化时不存在可归一的台账根。

心跳行在记录带可选 `branch`/`worktree`（§3.5）时**原样透传**这两个字段；旧记录不产生该键，
旧读端忽略多余键。Web 面板据此渲染分支徽标（悬停带 worktree 相对路径），TUI 面板在行尾附
分支名。TUI 头部与 Web 同口径：linked worktree 会话的 meta 行为
「<台账分支> · <sha7> · <干净/改动> · 当前 <工作区分支>」。

`heartbeats` 节由读子进程取**全量行**（`packages/core/lib/state-snapshot.mjs` 调
`readHeartbeatSection(…, {visibility:'all'})`），再由**宿主侧**做最终可见性过滤；payload 里
`heartbeats` 是**行数组**（item = CLI section item + `title`/`statusLine`，**没有**
`counts`/`root`/`dir`），另带 `heartbeatsHidden`（被隐藏行数）。顺序固定为「全量行 →
agents 正向证据 → 宿主过滤」：`applyAgentLiveness` 先按宿主 `agents` 服务把 live 会话标成
`liveness:'live'`/`reason:'agent-live'`（`dead` 行不被覆盖），`applyHeartbeatVisibility` 再只留
`live`，或 `unknown`/`foreign` 且 `ageSeconds ≤ 6h` 的行——**agents 点亮 stale 行的能力只在
宿主侧保留**，读子进程不做最终过滤（否则 stale 行在标注前就消失）。因此面板/TUI 默认不渲染
`dead`/`stale`/超龄行。**TUI 同时用宿主给的行与 `heartbeatsHidden`**：对旧 payload（含
`liveness` 但未过滤）自行按同一判据隐藏，并与 `heartbeatsHidden` **合并计数**（宿主已过滤
时可见行里无隐藏行，计数即宿主值）；头部「活跃 N · 已结束 D / 共 M」的 **M 含隐藏行**，区段
末「+N 条已隐藏（--all 见 CLI）」。没有 `liveness` 字段的旧 payload 按旧行为展示全部行。
`counts` 由面板读端从可见行自派生
（`total`/`active`/`stale`/`dead`，**无 hidden**）；只有 CLI 的 `readHeartbeatSection` 才返回带
`counts` 与 `hiddenByVisibility` 的富形状（见 §5.3/§3.5）。两者是不同实例：面板行不读 CLI
进程的 warning 缓冲，也不写心跳文件。

#### 9.1.1 state 的根解析与文件系统纪律

- **只规范化请求的 root**：`GET state` 每次请求只对 `?root=`（缺省为宿主 cwd）做
  `realpath`/`stat`。注册表里的其它工作区行**不得**触发任何 `stat`/`realpath`/`readFile`——
  它们可能位于失联挂载（例如 Steam 盘没插时的 `/mnt/g/...`），同步 `realpath` 一次可阻塞
  3 秒以上，而面板每 2.5s 轮询一次，会直接让整个宿主事件循环卡死。
- **包含关系用纯路径比较**：工作区行只做 `resolve`（折叠 `..`、`.`、尾斜杠）后按路径
  分隔符做前缀比较，判断「root 是否在该注册工作区内」，不落地文件系统。因此注册行
  即使指向不存在/不可访问的目录也不影响本请求的耗时；代价是**不解析符号链接**——注册行
  若是 symlink，请求端 `realpath` 后的 root 可能不再与它前缀匹配（调用方应注册真实路径）。
- **请求路径上的 fs 必须异步**：`packages/dsh-plugin/index.js` 在 HTTP/TUI 读路径的**主线程**侧只使用
  `node:fs/promises`（根解析、`stat`；工作区行连这些都不调用），`sendJson`/`sendError`、
  方法/Origin 校验与错误码（`bad-root`/`unknown-root`/`no-project`/`not-initialized`）
  保持不变。原因同上：同步 `realpath` 会阻塞宿主事件循环；异步版本最坏只让**本请求**变慢。
  快照组装里的同步 store 读取不在主线程执行（见「读隔离」）。
- **一次请求只枚举一次注册表**：`handleState()` 只枚举一次 `workspaceRegistry.list()`，行集
  **只留在主线程**用于「root 是否被接受」与展示名——IPC 请求只带
  `{root, realRoot, entry, hostWarnings, now}`，**不传行集**；读子进程不持有 registry、也不会
  二次枚举。`panelStateReader(ctx)`（TUI 读路径）同样只取一次。`packages/core/lib/core.mjs` 的 store 读取
  仍是同步实现（CLI/工具共用），因此请求的 root 必须先通过异步 `stat` 判定为存在目录，才会
  把快照请求发进子进程。
- **同步 fs 只留在读子进程与被请求 root 内部**：主线程请求路径上不再出现针对注册表行或
  root 发现的 `realpathSync`/`statSync`/`readFileSync`；同步调用只在两处——读子进程内的
  快照组装（`containedPath()` 的 containment 校验 + core 的 store 读取），以及写路径对被
  异步 `stat` 确认存在的那个 root 的校验。新增读路径代码默认只准用 `node:fs/promises`，
  引入同步 fs 必须在评审里给出理由。
  同一请求内同一路径的同步 `realpath` 至多 1 次：读子进程为本次请求**自建** memo
  （`pathMemo`），主线程只把 `canonicalRoot()` 已算出的 `realRoot` 随 IPC 请求传进去——
  memo 与 fs `Error.code` 都无法结构化克隆，所以绝不跨进程传递；memo 随请求与子进程回收，
  禁止进程级缓存（挂载状态会变）；CLI/工具与写路径不传 memo，保持逐次 realpath 的旧行为。
- **验收值（失联挂载、假死 root、假死回收）**：注册表里存在一个不可访问的工作区行（例如
  未挂载的 `/mnt/g/...` automount）时，单次 `GET state` 的响应**< 100 ms**；正常 root 预热
  后仍**< 100 ms**；假死 root（真实存在但 `realpath`/`stat` 或 store 读被永久阻塞——tasks
  下的 FIFO、root 挂死等）**≤ 2 s**
  返回 `state-timeout`，期间事件循环 `max` 延迟**< 50 ms**（其它端点不被拖慢），超时后读
  子进程**≤ 300 ms** 消失且无悬挂 Promise；假死与正常 root 并发时，正常请求**≤ 500 ms**、
  两者 `payload.root` 各自正确。注册表投影本身取不到行时按空列表处理（随后只接受自带
  store 的 root），不因此报错。这些上限由 `test/t-20261104-01-state.test.mjs`（<100 ms /
  并发 <50 ms）与 `test/t-20261104-05-state-worker.test.mjs`（期限、回收、事件循环、
  并发）守着。
- **请求期限与返回形状**：读路径有硬期限 **1800 ms**（`STATE_DEADLINE_MS`）：到点返回 HTTP
  **200** + `{ok:false, error:{code:'state-timeout', message}}`，**不返回半成品、不返回旧
  payload**。另两个设施错误码：`state-worker-crashed`（读子进程异常退出或 IPC 发送失败；
  下一次请求自动重建子进程）与 `state-worker-unavailable`（无法 fork、启动期未 ready、池已
  dispose，或读子进程已达 `STATE_MAX_CHILDREN=8`——**突发饱和拒绝不排队**：冷池同一 tick 的并发
  请求各自 fork 并持有一个子进程（`acquire()` 直接建，不受 keep-warm 的 1 个空闲备用限制），
  超过 8 的那一路返回本错误码并提示 `retry`；下一次请求重试即自愈；
  `init`/`gate` 等写端点不受影响）。三者都是 `ok:false`，与
  `bad-root`/`unknown-root`/`no-project`/`not-initialized` 并列，HTTP 状态码语义不变
  （读路径仍是 200；`bad-root`/`unknown-root` 仍是 400）。
- **读隔离：fork + SIGKILL**：只读快照在 `child_process.fork` 出的读子进程里组装（**不用**
  `worker_threads`：`terminate()` 对阻塞在 fs syscall 的线程无效，FIFO 场景实测 >3 s 仍未
  回收；fork + `SIGKILL` 约 3 ms 回收）。主线程只做异步根解析、注册表枚举、IPC 与期限；
  子进程只读：只调用 core 的只读聚合与投影辅助，不调用写 API、不 import 宿主 `packages/dsh-plugin/index.js`；
  stdio 全 `ignore`（只剩 IPC 通道），请求与回复都是 JSON；`cwd` 固定为**包根**，
  `execArgv: []`（不继承宿主的 node 参数），env 走 `stateWorkerEnv()` **白名单**（只透传
  `PATH`/`HOME`/`TMPDIR`/`LANG`/`TZ` 等运行必需项 + `PF_STATE_WORKER=1`，不继承其它环境
  变量与凭据）；两个 test-only 接缝都要配 `_ALLOW=1` 才生效：`PF_STATE_WORKER_SCRIPT` 须设
  `PF_STATE_WORKER_SCRIPT_ALLOW=1`（生产不设即不可指向别的脚本），`PF_STATE_MAX_CHILDREN`
  （池上限覆盖）须设 `PF_STATE_MAX_CHILDREN_ALLOW=1`。写路径（`init`/`gate`）仍在
  主线程、仍在 `withLock` 内完成，读路径不取锁。
- **stale 呈现归读端**：宿主不缓存、不重放上一份 payload——`ok:false` 就是「这次没读到」。
  是否降级为陈旧展示由读端决定：web 面板保留最后一份 good payload、只更新
  `errorInfo{code,message,at}` 并渲染 `stale.text` 陈旧条（附错误码 chip）；TUI 面板保留
  上一份 payload、在元信息后插一行 `数据过期：<message>（上次成功 <time>）`。两边都**只在
  没有 good payload（首读失败）时**才显示错误卡；`not-initialized`/`no-project` 的**首读**
  按空态处理（web 给初始化入口、TUI 显示未初始化提示），不算读失败。
- **已知边界（无 worker 池的宿主）**：没有读子进程池的入口——裸测试替身，或 TUI 那一行
  （`tui-host.js` 是独立的 apply 行，拿不到 host 侧的池）——快照在主线程 in-process 组装、
  **没有 1800 ms 期限**；这与搬迁前一致，不是回退。web 端点（host 的 `apply` 里创建池）
  始终有期限。

#### 9.1.2 面板轮询：单飞，按 settle 排期

web 面板对 `GET state` 的轮询是一条**单飞链**：任一时刻至多一个在途请求，下一次的计时从
上次**落定**（settle：成功或失败）开始，不是固定墙钟间隔。

- **首拉立即**：面板挂载、工作区切换、手动刷新都立刻发一次请求，不等 2500 ms；工作区尚未
  确定时完全不起链（也就没有空请求）。
- **每次 settle 后 2500 ms 再排**：下一次抓取排在上一次的 settle 时刻之后 2500 ms。因此
  慢于 2500 ms 的响应**不会被后继请求取消**——不存在「固定 tick 追上新请求、abort 旧请求」
  的路径。
- **abort 只属于 teardown**：只有卸载、工作区切换、手动刷新重启才 abort 在途请求；慢响应、
  超时、标签页切到后台都不 abort。teardown 后这条链不再排期、不再写状态。
- **`document.hidden` 不发请求但保链**：隐藏时跳过一次抓取、照常重排下一次，链不中断；
  回到可见时立即补拉一次，若此刻已有在途请求则记下意愿、在它 settle 后立刻补拉（仍不并发）。
- **失败保留最后 good snapshot**：抓取失败（网络错误，或宿主返回 `ok:false`——含
  `state-timeout`/`state-worker-crashed`/`state-worker-unavailable`）只记
  `errorInfo{code, message, at}` 并显示陈旧标记；`data` 仍是上一次成功的 payload，不清空、
  不退回空态。连续失败不堆叠提示；恢复成功后陈旧标记消失。
- **TUI 与 web 同一契约**：同一份 payload 形状、同一 stale 语义、同一错误码透出；差异只在
  传输——web 走 `GET state`（上述单飞链 + 2500 ms 排期），TUI 由 `refreshMs` tick 驱动、
  进程内调用 `panelStateReader(ctx)`（TUI 是独立的 `tui-host.js` apply 行，没有宿主那侧的
  读子进程池，所以快照 in-process 组装、同样没有 1800 ms 期限，见 §9.1.1「已知边界」）。
  TUI 不 abort 在途读：每次 tick 起的读由 effect 清理标记 `cancelled`，只有最新一次的结果
  会落到面板，旧结果丢弃、不并发写状态。
- **`cwd` 变化清空 last-good**：TUI 的工作目录（`host.snapshot().cwd`）一变，上一份 payload、
  stale 状态与「已有 good」标记立即清空、回到 loading 再读——禁止把 A 项目的陈旧数据标注
  后挂在 B 项目下。web 侧等价于工作区切换即重启整条链（abort + 清空 + 立即首拉）。
- 整条链只发 `GET state`，不发写请求；写操作只有用户点击触发的 init/gate 两个 POST。

#### 9.1.3 payload 的 `description` 节（面板框架视图，2026-11-11）

```jsonc
"description": {
  "available": true,                      // 台账不可用/未建时 false（同键位，counts:null）
  "counts": { "files": 56, "modules": 120, "missingSemantics": 0, "plans": 5 },
  "recentPlans": [ { "task": "T-…", "title": "…", "at": "…" } ]   // implemented 计划，倒序前 5
}
```

- 只读：`core.storePaths()` 解析契约里的 `description.dir`（自定义目录同样生效）+
  `descriptionStatus()` 现算计数；`recentPlans` 读 `description/tasks/*.json`，只收
  `status: 'implemented'`，标题取同 id 任务卡的 `title`（回落到 `reason`，再回落到文件列表）。
- 降级：无台账 → `available:false`；坏计划逐个跳过；超过 200 个计划只读最新 200 并记
  `description-plans-truncated` warning；任何读失败转 warning，绝不抛错（面板侧整卡隐藏）。
- 面板：这是「框架视图」卡片的数据面，只读，不新增写路径。

#### 9.1.4 实验节（`GET state` 的 `experiments`）

- **关闭（默认，`experiments.enabled: false`）**：`data.experiments` 只保留
  `{ enabled: false, total, counts }`——`counts` 是 **8 键**：`total` + 六态
  （`open`/`confirmed`/`refuted`/`abandoned`/`inconclusive`/`pivoted`）另带 `unreadable`
  （坏记录诊断计数），都是真实计数；`total` 是记录条数；**没有** `source`/`items`/`tree`/
  `groups`。web 面板不渲染实验区、
  任务区**单列**占满；TUI 面板同样不显示「实验 N」与实验区段。宿主仍照常读实验目录以给出
  真实计数（不改写、不隐藏数据），旧项目缺 `enabled` 时另有一次性
  `experiments-disabled-legacy` warning（见 §2）。
- **开启（`enabled: true`）**：`data.experiments` 恢复完整节——
  `{ enabled: true, source: 'store', total, counts, items, tree, groups: [] }`；web 面板恢复
  两列、实验卡在左列首位，**实验树默认折叠**（展开状态只留在浏览器会话，不回写 store）；
  TUI 恢复实验区计数。
- `counts` 两种模式都是**同一 8 键**（`total` + 六态 + `unreadable`），面板对多余/缺失键
  容忍、按空节兜底（与 §9.4 决策节同一纪律）；`items` 截断与 `tree` 组装沿用 §9.1.1 的
  一次枚举/投影纪律。面板仍**只读**：开关只改 `flow.json`，没有开关 POST，实验写操作只走
  CLI / `flow_exp`。

#### 9.1.5 面板任务区：行形状、视觉树与趋势

- **行形状**：`tasks.active` / `tasks.draft` / `tasks.recentDone` 的行是**固定键序**的 19 键
  `id, type, title, status, owner, notes, scope, acceptance, commits, created_at, updated_at,
  parent, depth, stage, branch, derivedStage, stageConflict, stageSource, stageEvidence`
  ——**顺序即契约**；唯一投影点是 `panelTaskRow`
  （`.selftest/host2-tools.mjs` 断言同一形状，该文件不在本节写域）。
  **有工单时追加第 20 键 `dispatch`**（T-20261113155234 阶段 3）：11 键固定顺序
  `id, round, attempt, agent, role, status, expiresAt, stale, orphan, outcome, closedAt`
  （`panelDispatchOf` 投影；`status` 是 `closed|acked|pending` 三态）。**没有工单时该键不出现**
  （不是 `null`），旧读者看到的行与 19 键时逐字一致。
  `recentDone` 的行在上面形状之后**最后**追加 `gate`——即「19 键 + 有工单时的 `dispatch` + `gate`」，
  **`gate` 在 `dispatch` 之后**（`recentDoneOf` 先展开 `panelTaskRow`，再补 `gate`）。
  第 15 键 `branch`（2026-11-09，审计项 11）
  是捕获建卡时的工作分支（`source.branch`）；手写/旧记录与分离 HEAD 一律 `null`，客户端不渲染
  徽标（不占位）。第 16–19 键（2026-11-18）是**派生状态真源**：`derivedStage`（ledger-records 的
  `reconcileTaskStages` 派生 stage；接口未落地时恒为 `null`）、`stageConflict`（派生值存在且与台账
  `stage` 不同 → 面板**红色双显两者**，不许静默取其一）、`stageSource`（`manual|derived|dispatch`）、
  `stageEvidence`（可核对证据，如 `git: <branch>@<sha>`）；最后更新时间沿用第 11 键 `updated_at`。
  空域显式标记：`tasks.empty === true`（行数为 0；面板渲染「无卡」而不是空白/旧值）。轮询信号：顶层
  `payload.ledgerMtime` 是 `.agents/{flow,tasks,aspect-locks}` 目录 mtime 的最大值（毫秒；降级为 `null`），
  比每 tick 跑 git status 便宜，客户端据此判断是否值得重读。`stages` 的九个桶里也是同一 19 键行（有工单时同样带 `dispatch`，但**不带 `gate`**）。第 14 键 `stage`（task-71）是**投影值**：
  记录带合法 `stage` 就用它，旧记录用 `packages/core/lib/stage.mjs` 的 `legacyStageFromStatus(status)` 推导
  （唯一真源；客户端与快照都不另写第二套 status→stage 映射），恒为九个 id 之一。行里
  **没有 `goal`**（§3.2：已合并进 `title`）。`type` 取记录字段的裁剪值：缺失或非字符串一律投影为
  `''`（行内字段全是字符串），客户端据此**降级为只显示 `title`**——不加 `': '` 前缀、
  不显示占位符；有 `type` 时首行渲染 `type: title`（`: ` 硬编码，不走 i18n），第二行是
  `notes`（为空则整行不渲染），弱化的右对齐署名是业务 `id`。`parent: string|null`（父任务 id；
  父失效/成环时读投影为 `null`）与 `depth: 0..3`（相对根的深度，超过 3 截断）是 T-13 A3 起的
  树字段；数组仍按各自既有顺序（active/draft FIFO、`recentDone` 按 `updated_at` 倒序）——树
  只由行上的 `parent`/`depth` 表达，**不改数组顺序、不新增 `children` 数组**，前端据此嵌套渲染。
- **`dispatch.orphan` 的证据源（面板 vs CLI）**：判定是同一份实现（tasks 域的 `dispatchStateOf`
  → `openClaimOf` + 注入的 `isSessionLive`），但**注入源不同**：面板用宿主 `agents` 注册表的
  活会话集合（`packages/dsh-plugin/host/state.mjs:964` 传 `liveSessions`，`packages/core/lib/state-snapshot.mjs:1946-1952`
  翻成探针），CLI 用**心跳判活**（`packages/cli/lib/cli/tasks.mjs:80-90` 的 `livenessProbe` →
  `heartbeatStatus`）。因此存在刻意差异：**注册表说会话活着、但没有心跳行**时，面板**不**标
  `orphan`，CLI 会标 `orphan`。两者都只影响展示/列出，不改台账。
- **九阶段视图（task-71）**：`tasks` 另带两个字段。`stageCounts` = 九个阶段 id 的计数
  （**由 `STAGE_IDS` 生成，不手写九个键**；全部任务按有效阶段计数，旧记录用
  `legacyStageFromStatus` 推导）。`stages` = 九键 → 行数组（同一 15 键行；管线阶段按
  `created_at` FIFO、`done`/`archived` 按 `updated_at` 倒序，每桶上限 50 行，真实总数看
  `stageCounts`）。四态 `counts` **保留不动**：`done`/`archived` 与阶段 id 同名，阶段计数
  因此必须单独成字段，不能并进 `counts`。面板任务卡按**六个阶段桶**分组：待办
  （created + queued-analysis）/ 分析中 / 待实现 / 实现中 / 待审查（queued-review + reviewing）/
  已完成（done + archived，默认折叠）；行首 `type: title` 之后渲染 `stage` 徽标（客户端按
  `tasks.stage.<id>` 取 i18n 文案），已完成/已归档用次要色。旧 payload 没有
  `stages`/`stageCounts` 时，客户端按行上的 `stage` 从 `active`/`draft`/`recentDone` 推导分组
  （行缺 `stage` 时仅按 `status` 把 `done`/`archived` 归入「已完成」，其余归「待办」）——
  该兜底的桶归属与 `legacyStageFromStatus` 一致，不维护第二套阶段映射。
- **视觉树（a11y 口径）**：任务树是**视觉树**，**没有**采用严格的 `role="tree"`/`role="treeitem"`
  ——行是 `<li>`，按 `aria-level` = `min(depth,3)+1`（1..4）标注层级，配 12px/级缩进
  （`calc(var(--d) * 12px)`）与左侧连接线；行头是 `role="button"`（`aria-expanded` 控制详情）。
  有子行的父行另有一个**独立** caret `<button>`（`aria-expanded`/`aria-controls` 指向
  `role="group"` 的子 `<ul>`），点击 caret 不冒泡开详情。严格 tree 语义属于后续增强，
  需要时另立卡。
- **趋势图**：`tasks.trend` = `{from,to,days,estimatedFrom,created[],done[],archived[]}`
  （`state-snapshot.mjs` 的 `deriveTrend` 按本地日分桶；默认 **14 天**、上限 **60 天**）。
  面板画**双折线**（`created` 用品牌色、`done` 用成功色，图例两个色点）：两条线**共享同一
  峰值刻度**（按单线峰值、不是当日合计），0 值落在基线；每天一根透明热区 `<rect>` 内嵌
  `<title>`，给出该日 `created`/`done`/`archived` 三项数字——`archived` **不画第三条线**，
  只在摘要与 tooltip 保留。`estimatedFrom` 当天起（含）的线段改为**虚线**
  （`stroke-dasharray`、opacity 0.6），分界点画标记点，摘要前缀 `≈`；`estimatedFrom` 为
  `null` 时全实线。空窗显示「暂无趋势」不画 svg；旧 payload 没有 `tasks.trend` 时整块隐藏。
  图是 `role="img"` + `aria-label`（「近 N 天任务趋势」）。
- **显示开关（A5）**：趋势块可被「显示设置」的**趋势开关**关闭（`display.showTrend`，按
  workspace 持久化在本地 UI 设置 `project-flow.display:<root>`，**不写 `flow.json`**）；
  同理心跳区段受 `display.showHeartbeats` 控制、实验卡受 `display.showExperiments` 控制——
  后者在项目级 `experiments.enabled=false` 时**禁用**（置灰并提示「项目未开启实验区」）。
  关闭某开关只是前端不渲染对应卡片/区段，payload 与数据不受影响。

### 9.2 心跳作用域：只面向主会话

心跳是**主会话之间**的协作面：同一项目的多个主会话（不同窗口、不同工作树）靠它登记
goal/task/claims 并互相避让。子会话（subagent / teammate 子代理）**没有心跳**。

- **环境无关供给（2026-11-13）**：心跳必须在**每个环境**下都真的存在，不再依赖某一个宿主事件。
  - `agent/created` 为主会话开记录（历史路径，`provenance: host-session`）；
  - 插件晚于会话创建挂载时，**挂载即扫描** `agents.roots()`，为没有记录的主会话补开
    （与 `agent/created` 共用 `startSessionHeartbeat`，不重置已有记录）；
  - agent 没有可用 id、但进程带 `DSH_SESSION_ID` 时，按 env 会话登记（`env-session`）；
  - 既无 agent id 又无 `DSH_SESSION_ID` 的 CLI 进程用 `cli-<host>-<pid>`（`cli-process`）；
    `flow heartbeat start/update/end` 不再因缺 session 报 usage，而是回落到 env/进程会话；
  - 判活仍只走 `packages/core/lib/heartbeats/records.mjs` 的 `livenessOf`（host/boot_id/pid/pid_start），
    **不另造第二套判据**。
  - **仍不覆盖**：子会话与 synthetic 前缀（`mnemon-task-`/`bg-task-`/`task-subagent-`）按设计
    不登记；没有 store 的工作区、拿不到 workspace/`agents` 服务的宿主不写（宁缺不造幽灵行）。
  - **可观测**：`flow heartbeat status` 在无人为 session 时按「显式 `--session` → `DSH_SESSION_ID`
    → 项目唯一活跃心跳 → `cli-<host>-<pid>`」解析，并回显 `sessionSource`/`supply`；没有记录时打印
    「原因」（缺哪种环境下文 / 多条候选无法判定）；面板 state 载荷新增 `heartbeatSupply`
    （`hostSessions` / `envSession` / `processSession` / `active` / `total` / `reason`，以及只读的
    `subagents` / `subagentCount`：内存注册表里的活子会话，不写盘）。
- **生命周期由插件持有**：`agent/created` 自动开（栈顶任务作 goal/task/claims），
  `agent/disposed` 自动关（`status: done` + `ended_at` + 「会话结束（插件自动关闭）」）。
  **开与关都与 `capture` 开关无关**（对称）：那个开关只停「捕获话」，不停台账维护。
  **空栈也开**：goal 写占位 `（台账暂无未完成任务）`、`task: null`、**不凭空造任务**
  （`createTask: false`）；第一条任务被捕获后由 `agent/turn-stopping` 把心跳改指向它。
  判据：会话面的 `start` 收回之后，**跳过一次创建就没有恢复路径**——写门禁拒绝编辑，
  而 `update` 对缺失记录抛 `not-found`，提醒给出的出路等于不存在；所以创建必须无条件。
  关闭是**幂等且全静默**的：心跳不存在 / 已关闭 / 根解析不出来 / 记录损坏 → 直接返回，
  **不抛、不 warn**（dispose 走在宿主退出路径上，异常和噪音都会污染关闭流程）。
- **CLI `flow heartbeat start/end` 是人的逃生口**：历史会话没被自动开过、或自动关掉后要补一条，
  由人显式执行；插件只在它持有的事件上开合，不做定时恢复，所以人需要这条手动通道。
  这条通道**不是会话能力**——判据是：创建/关闭是**生命周期事实**（只有插件知道它何时发生），
  修改是**工作内容**（只有会话知道）。让会话能开，就能伪造一条不存在的心跳；让它能关，
  就能关掉一条还活着的。
- **不再为子代理运行建心跳**：已移除 registerSubagentHooks 里「每次子代理运行开一条心跳」
  的逻辑；`subagent/start|end` 现在只作为**父会话状态**的信号（下一条），子代理运行本身
  不再产生心跳文件。
- **标题与状态跟随会话（2026-11-08）**：每条主会话心跳就是该会话的登记，不另造记录。
  - `title` 取宿主 `ctx.sessionTitle` 的最新标题快照（display-only，上限 160；没有标题时
    字段缺省，面板回退 goal/session），`session/title` 事件到达时刷新；会话标题变了，
    心跳标题同帧更新。
  - `status` 自动维护：turn 未关 = `working`；turn 已关且名下仍有运行中的子会话 =
    `waiting`（等待子会话）；否则 `idle`。由 `agent/status`、`subagent/start|end` 推动；
    宿主无法判定（没有 `sessions` 服务）时保持原值，绝不猜测。
  - **归档即移除**：`workspace` 域的归档集合新增会话（`domain/changed`，table 为全局
    singleton）或 `workspace/session-stop` 点名会话时，删除其心跳记录
    （`removeHeartbeat`，幂等）；归档后的会话不再出现在心跳面，也就不存在「归档态」记录。
  - **恢复刷新**：`agent/pre-step` 对**存活证据已失效**的即存心跳（例如宿主重启后记录里
    仍是上一个进程的 pid）做一次空 patch 刷新，避免写门禁把活会话误判为「未登记」。
- **提醒与门禁只对根会话生效**：`agent/pre-step` 的首步提醒与 `edit`/`write` 硬门禁先用
  宿主 `agents` 服务判定——`roots()` 里包含该活代理（或 id 一致）才是主会话；活代理
  `get(id)` 存在但不在 `roots()` 里即子会话。宿主不可用时回退会话 header
  （`origin === "subagent"` / `delegationDepth > 0` 判为子会话）。判定为子会话时
  **不提醒、不拒绝写入**；判定不出来时也不阻断（宿主旧版本降级）。
- **工具/CLI 明确拒绝**：`flow_heartbeat` 的 update 在子会话里抛错并给可行动
  提示（不要静默写一个面板会隐藏的文件）；CLI `flow heartbeat start/update/end` 由
  `DSH_SESSION_ID` 对应会话日志 header 判定，子会话里退出码 1 并提示向主会话汇报。
  `list`/`status` 是只读，任何会话可调用。
- **心跳根 = 项目主工作区**：worktree 会话也写主工作区的 `.agents/heartbeat`，
  见 §3.5 的解析与降级规则。这样「面板默认看主工作区」与「worktree 会话的心跳」不再分裂。
- **旧数据**：`agent: "subagent"` 的历史心跳读侧隐藏（`counts.hidden`），
  `flow heartbeat gc [--dry-run] [--older-than-hours N]` 清理。
- 子代理的进度通过**最终报告**回到主会话，由主会话统一登记/收尾心跳；这与 Agent Teams
  的任务板 + 最终报告模型一致。

#### 9.2.1 `agent/pre-step` 钩子的宿主契约（只读遵守，本插件不改）

下面的形状是**宿主声明的事件契约**，不是本项目定义的语义；本插件的 `agent/pre-step`
监听器（`packages/dsh-plugin/index.js` 的 `registerTurnReminder`）只能**按它遵守**，无权扩展或兜底。

- **`agent/pre-step` 的 mode 是 `waterfall`**：监听器是链上的一环，**必须返回一个
  `PreStepDecision`** 才能让链继续推进，不存在"不返回也能通过"的形态。
- **签名返回 `Promise<PreStepDecision>`**，且**宿主会 await 它**：
  `(this: Scoped<Agent>, payload: { agent; messages: UserMessage[]; turn; step; signal;
  modelSelection }, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>`。
- **`next()` 的语义是「保留当前消息」**（宿主原文：*calling `next()` preserves the current
  messages*）。即：调用 `next()` ＝ 同意按 `payload.messages` 进入本 step。
- **`PreStepDecision` 是封闭联合**，只有两种形态、**没有 `null`**：
  `{ kind: 'reject' }` 或 `{ kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true }`。
- **宿主契约未定义「监听器自身抛错」的语义**：契约只规定监听器返回什么样的 decision，
  没有规定它抛错时宿主如何呈现。

**因此本插件的处置（§9.2 的执行口径）**：`await next()` 故意**位于插件自己的 `try`
之外**，`next()` 的 rejection **原样传播给宿主**，插件不兜底。

理由不是"传播更优雅"，而是**兜底在契约层面做不到无损**：`next()` 抛错时插件拿不到任何
可合法返回的 decision——返回 `null` 违反封闭联合；返回 `{ kind: 'enter', messages: [] }`
会**静默丢弃 `payload.messages`**（用户本轮的输入从该 step 消失），比报错更难排查；
而"返回原 decision"恰好需要 `next()` 的返回值，正是拿不到的那个。**同一块里方向相反是刻意的**：
handler（插件自身逻辑）抛错必须被 `catch` 吞掉并返回原 decision（最多少一条提醒），
而 `next()`（宿主链）抛错必须传播。

> **诚实边界**：本节描述的契约来自宿主运行时导出的 Event 接口声明；**宿主的 agent 实现
> 源码本项目读不到**，因此"`next()` 抛错后在宿主内部如何呈现（step 被拒 / turn 中断 /
> 会话 error / 进程级失败）"**未经实测**，本节不对其作任何断言。该边界不影响上面的
> 处置结论——无论宿主如何呈现，兜底都比传播更差。

#### 9.2.2 `agent/turn-stopping` 钩子的宿主契约（只读遵守，本插件不改）

下面的形状是**宿主声明的事件契约**，不是本项目定义的语义；本插件的 `agent/turn-stopping`
监听器（`packages/dsh-plugin/index.js` 的 `registerHeartbeatKeepalive`）只能**按它遵守**，无权扩展或兜底。
本节内容取自宿主运行时导出的 Event 接口声明（Inspect Provider `Event.listEvents`），
**不是**从插件注释转抄。

- **mode 是 `serial`**：宿主在 turn 边界提交前**会 await** 每个监听器，监听器抛错会传到
  host。与 §9.2.1 的 `waterfall` 不同，这里**不需要、也没有**返回 decision 的义务。
- **签名**（逐字）：
  `'agent/turn-stopping'(this: Scoped<Agent>, payload: { agent: Agent; turn: number;
  signal: AbortSignal }): Promise<void> | void`。
  `Agent` 只有 `readonly id: SessionId` 一个字段；`SessionId` 是 `string` 的品牌类型。
- **`this` 带 `Scoped<Agent>` 作用域**：agent-scoped 监听器**只收到该 agent** 的派发
  （宿主原文：*Scope-filtered dispatch: agent-scoped listeners receive only that agent*），
  插件因此不需要自己再按 agent 过滤。
- **`payload.signal` = 当前 turn 的显式中止信号**（宿主原文：*the current turn's explicit
  abort signal*）。已 `aborted` 的 turn 上做保活没有意义，插件据此提前返回。
- **语义**：turn 即将关闭——模型不再欠响应（没有在途工具调用、没有新 steering）。宿主
  **在边界提交前 await**；监听器完成后**无 steering 就关闭 turn**。

**⚠️ 在这个事件上写盘的硬约束**：监听器**可以调用 `agent.steer(...)` 让 turn 不结束**
（宿主原文：*a listener that objects steers (`agent.steer(...)`) and the machine re-reads
its inbox: fresh steering runs another step, none closes the turn*）。因此：

1. **绝不调用 `agent.steer()`**——那会把本该关闭的 turn 重新打开，制造无法收敛的循环；
2. **不在慢 IO 上久留**——宿主 await 本监听器，长耗时会**直接推迟 turn 边界提交**
   （不是后台延迟，是前台阻塞）；
3. **绝不抛错**——serial 链上抛错会传到 host，一个可丢的保活不值得冒这个险。

宿主还声明了两条对本事件同等重要的性质，插件不依赖它们但**不得违反**：*listener order
cannot change the outcome*（数据决定结果，监听器顺序不影响）；结论**不会短路已提交的
下一步工作**（同 step 的 `additionalContexts` 或竞态 steering 仍会跑，turn 只在 inbox
排空后关闭）。

**因此本插件的处置**：`heartbeatKeepalive` 只刷**本会话既有 working 心跳**的 `updated_at`
（`updateHeartbeat(root, contract, session, {})` 空 patch），**不建心跳、不写任何语义字段**
（`status`/`goal`/`task`/`claims`/`turn` 原样）；不 steer；全程包在 `try/catch` 里，
任何失败只留一条 mount warning。存在性与归属复用 `heartbeatWorking`——**与写门禁同一个
判定**，所以别的会话的心跳文件结构上够不着。

目的很具体：长 turn 会让 `updated_at` 老化超过 `HEARTBEAT_STALE_SECONDS`（6 小时）的
新鲜度窗口，`heartbeatStatus` 会报 stale/dead，`heartbeatGuardReason` 就会**错误地
拒绝 `edit`/`write`**。保活解决的是这个误判，不改变"是否该拒绝写入"的任何语义。

> **诚实边界**：本节契约来自宿主运行时导出的 Event 接口声明；**宿主的 agent 实现源码本
> 项目读不到**，因此(a) turn 边界提交之后宿主内部如何记账、(b) `signal` 在何种时序下被
> abort、(c) 同一 turn 上多个 serial 监听器的相对顺序**均未经实测**，本节不作断言。
> 该边界不影响上面的处置：无论宿主内部如何实现，"不 steer、不久留、不抛错"都是唯一
> 安全的写法。

#### 9.2.3 每轮提醒的内容与预算（task-82）

`registerTurnReminder` 在**主会话**每轮第一步（`step` 为 0 或 1）追加**一条** user 消息、
一个 text block。内容回答两个每轮都必须答对的问题：**我在做什么**、**有什么在等用户**。

- **段序固定**：命令行（仅当本 step 有 `/` 命令时；只识别、不执行、不写台账）→ A 当前任务
  → B 待决策 / C 无待决策的提交指引。无未完成任务时 A 段换成 D（`当前无未完成任务 ｜
  由你分析用户诉求后 flow_task add 建主任务（插件负责派工）`）。
- **A 段**取状态块栈顶：`当前任务：<T-id> [<中文阶段>] <标题 clip 48>` +
  `未完成 N 条 ｜ 栈顶 1 条`；`N>1` 时追加 `（另有 N-1 条待处理）`。阶段中文**只**
  来自 `buildStatusBlock().stack[].stageZh`（`packages/core/lib/capture.mjs` → `packages/core/lib/stage.mjs` 的
  `STAGE_ZH`），提醒里不得出现第二份阶段映射。
- **B 段**只列**本会话**的决策（`asked_session` 隔离，见 §3.6），别的会话的决策不显示、
  不计数；沿用决策台账的明细行/排序/升级规则与首轮全量清单（`decisionRemindMax()`）；
  末尾**每次**都有「回答后当轮调用 `flow_decision answer <id> --choice <选项 id>；
  不要按推荐自行决定。」首轮再加「新会话第一步：运行 `flow decision list --open`」。
- **C 段**（无 open 决策时**必须**出现，用户明确要求）：
  `无待决策。需要用户裁决时：先 flow_decision ask（kind=choice|approval|input，问题里带
  [D-xxx] 编号），用户答后再 flow_decision answer <id> --choice <选项>；不要在对话里直接问。`
- **心跳提示段已删除**：task-81 把生命周期收归插件（`agent/created` 自动开、
  `agent/disposed` 自动关），会话不再需要被催 `flow_heartbeat start`。
- **预算 = 800 字符/整条消息**，**预留再分配、绝不整体尾巴截断**：先预留不可牺牲部分
  （命令回显，其中正文 `clip` 到 200；「怎么答」句；无决策时的整个 C 段；以及可能需要的
  「另有 N 条决策」指针），剩余预算按 A 标题 → A 的「另有」→ B 明细的顺序花。压力下
  **整行丢弃** B 明细并从末尾开始，被丢弃的条数并入指针；再依次舍弃 A 的「另有」、
  首轮提示、整个 A 段。任何情况下「怎么答」句与 C 段逐字完整。
- **整条只出现一次 `【project-flow】` 前缀**；命令行在最前时复用它，A 段不再重复前缀。
- 提醒以 `【project-flow】` 开头，capture 的 `SYSTEM_MESSAGE_PREFIXES` 结构排除
  （`excludedBy='prefix'`），**不会**落成任务。
- 失败方向：台账读不出来（无 store / core 不可用）时**不注入**提醒——静默比编一个
  「当前无未完成任务」安全。

回归：`test/t-20261108-reminder.test.mjs`（10 条）+ `.selftest/host2-tools.mjs` 的
H7/H8/H10/H11 新口径。

### 9.3 与工具的关系

**模型侧工具面 = 14 个**（决策 D-20261130-01 取 `hybrid` 口径：13 个结构化工具 + 1 个透传工具）。
结构化工具承载核心写动作，长尾命令走 `flow_cli` 透传；「CLI 命令 → 工具 action」的覆盖关系由
`packages/dsh-plugin/host/parity.mjs` 机械守卫——全量 CLI 命令（`commandKeys()`，当前 104 条）
每一条都必须命中某个结构化 action，否则必须显式登记进 `flow_cli` 的透传白名单；缺一条即红，
新增 CLI 命令不配套工具就过不了这步。工具面清单（工具及 action 集合，括号里是 action 数）：

| 工具 | action 集合 |
|---|---|
| `flow_task`（14） | `list`/`show`/`add`/`update`/`remove`/`dispatch`/`done`/`next`/`verify`/`claim`/`release`/`art`/`analysis`/`review` |
| `flow_gate`（10） | `list`/`show`/`add`/`update`/`remove`/`run`/`enable`/`disable`/`logs`/`rules` |
| `flow_exp`（9） | `list`/`show`/`tree`/`add`/`update`/`review`/`productize`/`cleanup`/`remove` |
| `flow_decision`（7） | `ask`/`list`/`show`/`answer`/`withdraw`/`update`/`gc` |
| `flow_heartbeat`（5） | `update`/`list`/`status`/`gc`/`rm` |
| `flow_subtask`（3） | `add`/`update`/`remove` |
| `flow_veto`（2） | `veto`/`answer` |
| `flow_new`/`flow_done`/`flow_list` | 单用途、无 action 参数：simple 模式的建卡/收卡/列卡（`flow_done` 必须 `confirm:true`） |
| `flow_status` | 单用途只读：台账总览（契约源、各类计数、门禁定义与最近结果） |
| `flow_memory_recall`/`flow_memory_remember` | 单用途：mnemon 记忆桥（召回结论 / 写结论）；无 mnemon 空间时明确报不可用 |
| `flow_cli` | 透传：`flow <cmd> … --json` 的长尾命令，受**flag 级判权**（见下） |

**`flow_gate rules`（第 10 个动作）**：它是「记账留痕」——`mode:'record'` 给改过的受控规则文件
（`CONTRACT.md` 锚点区段、`docs/module-domain.json`、`.agents/flow/flow.json`）留一条理由并推进基线，
必填 `reason`（≥4 字符，要能独立看懂）、可选 `paths` 只推进指定受控文件；`mode:'verify'` 只核对
基线。**只允许主会话调用**，子会话被拒并给出路（把需要的改动写进回执，由主会话执行
`flow_gate rules record`）；`verify` 红时**不抛错**，返回结构化 `ok:false` 与差异项，让调用方自己判。

**原则（强化）：CLI 是人的逃生口，不是会话能力。** 会话不该靠拼命令行参数、解析退出码、
搬运引号来操作台账：结构化工具提供字段白名单（`assertOnlyFields`）、CAS（`expectedRevision`）、
会话/角色判定与 `code`/`details` 结构化错误，这些在字符串透传里都会丢。hybrid 口径把这条
原则落成三条边界：

1. **核心写动作必须走结构化工具**：建卡与推进阶段（`flow_task`）、门禁生命周期与运行
   （`flow_gate`）、实验状态机（`flow_exp`）、决策 ask/answer（`flow_decision`）、
   心跳修改与清理（`flow_heartbeat`）、子任务（`flow_subtask`）、否决（`flow_veto`）。
   这些入口的字段校验与写门不能被绕开。
2. **长尾走 `flow_cli` 透传，受 flag 级判权**：只读白名单的形状是**「命令键 → 允许的 flag 列表」**，
   不是命令键集合——空列表表示只允许「无 flag」调用；未列出的 flag 一律 DENY，并在拒绝理由里
   **点名是哪个 flag**。例：`desc.plan` 只放行 `--show`，`--accept-current`/`--input`/`--rebuild`/
   `--amend`/`--rebase`/`--template` 全被拒（同一命令键下 `--show` 是纯读，其余会经
   `setDescriptionPlan` 写计划文件——只按命令键放行等于给透传开后门）。写类命令要求实现者角色
   且不得是主会话；未登记命令、结构化命令、`absent` 命令在**执行前**就拒，连 spawn 都不发生。
   **`heartbeat start|end` 仍在 `absent` 名单里**——生命周期归插件（`agent/created` 自动开、
   `agent/disposed` 自动关），人要手动补时才用 CLI：这是逃生口，不是会话能力。
3. **同一套实现**：结构化工具、`flow_cli` 与 CLI 最终都进 `packages/core/lib/core.mjs`
   与 `core/entry/**`；收回的是入口，不是能力。

`flow_heartbeat` 的 `action` 为 **`update|list|status|gc|rm`**（5 个）——生命周期（开与关）归插件，
会话侧只剩"修改"、"读"与"清理"（`gc` 回收遗留/已结束的记录、`rm` 删指定会话的心跳）。
`update` 只在主会话可用；`gc`（回收遗留/已结束记录）任意会话可调用；`rm` 子会话只能删**自己**
的心跳，显式删他人仅主会话允许；心跳根解析到项目主工作区；`root` 参数
仍可覆盖工作区，但不会绕开主工作区解析与会话判定。
`start`/`end` 被拒并给出路：文案说明生命周期归插件（`agent/created` 自动开、
`agent/disposed` 自动关），并指出人要手动补时用 CLI `flow heartbeat start|end`——
**CLI 是人的逃生口，不是会话能力**（CLI 与插件内部仍调 `core.startHeartbeat`/`endHeartbeat`，
同一 `packages/core/lib/core.mjs`；收回的是入口，不是能力）。
`flow_decision` 的 `action` 为 `ask|list|show|answer|withdraw|update|gc`（7 个），与 CLI
`flow decision` 的 7 条命令一一对应（同一 `packages/core/lib/core.mjs`）；`update` 只用于把 global 决策改绑到另一个 global gate（必填 `gate`），不关闭决策。**`ask` 允许子会话作为 proposal**（T-20261114161037）：
子会话创建的 `D-` 记录 `asked_session` 为该子会话，面板/主会话可见，但关闭仍由主会话/用户完成；
`answer`/`withdraw`/`gc` 是主会话专属写动作，子会话调用抛错并给出可执行下一步——
「可继续 ask 提议；若自认主会话则修 header.origin/delegationDepth 或让 agents.roots() 包含本 agent」。
`list`/`show` 只读，**任意会话可调用**。`ask` 的 `asked_session`/`asked_turn` 缺省取当前心跳；approval 省略
`recommendation` 等同推荐 `approve`（想推荐拒绝必须显式传 `reject`），`rationale` 仍必填。

**`[needs-user]` 卡的收口门（T-20261114211710，门 A）**：任务 `notes` 含 `[needs-user]` 时，
`reviewing→done` 必须能引用一条 `status:'answered'` 且 `blocks` 含本卡（或 `answer.note`/`note` 文本
引用本卡 id）的决策；`open`/`withdrawn` 都不算。不满足 → `invalid`，文案点名缺哪条决策、给
`flow decision ask … --blocks <task>` + 主会话 `answer` 的可执行路径；错误 JSON 额外带
`details: {taskId, missing:'decision-answered'}`。无 `[needs-user]` 标记的卡行为不变。

#### 什么时候用 `flow_cli` 而不是结构化工具

**判据**：命令是一次性/人机边界/尚无结构化封装，且不需要模型反复调用与字段级校验时，才走
透传；一旦某命令会被模型反复调用、需要 CAS 或字段白名单，就升级成结构化 action，并保留
parity 映射。典型透传面（反例清单——不要为它们再造结构化工具；标「写类」的只有实现者子会话
能透传，主会话与只读角色会被判权拒绝）：

- worktree：`flow worktree list` 只读；`new|merge|remove|gc|config|adopt` 写类（合流带门禁，是实现者的动作）；
- 片段编辑：`flow unit list|show` 只读；`add|verify` 写类；
- 生成物：`flow desc show|status` 只读、`flow desc plan` 只放行 `--show`；`apply|build|render|set` 写类；
- 机械检查：`flow check …` 全只读（含 `check doc`/`check issue-drift`）；`flow doctor` 只读（`--stale-hours`）；
- 配置与观测：`flow config get|explain`、`flow trace summary`、`flow state` 只读；`config set`、`mode`、`aspect`、`backup` 写类；
- 指令收件箱：`flow instruction list` 只读（`--unread`）；`instruction ack` 写类；
- 团队板与派工：`flow task dispatch-list` 只读；`task link|unlink|archive|normalize|sweep` 与
  `task dispatch-queue|dispatch-ack|dispatch-close` 写类（插件/CLI 侧编排）；
- 门禁维护：`flow gate rm|seed-migrate|card-format|docs-sync|install-hook` 写类（`rules` 有结构化动作
  `flow_gate rules`，不要走透传）；
- **明确 `absent`（连透传也不给）**：`flow init`（会在任意 cwd 造出 `.agents/flow`，属越界写）、
  `flow heartbeat start|end`（生命周期归插件）。

**渲染是专用契约（有意为之）**：`flow_cli` 的成功首行固定为 `flow_cli <cmd> → ok（exit 0）`，
失败为 `flow_cli <cmd> 失败：<code>`（有 message 时追加 ` — <message>`），**不走**其它工具的通用
`<tool> — 摘要` 形状。原因是透传的判据就是「哪条命令 + 退出码/错误码」：flag 级拒绝、
`use-structured-tool`、`unknown-command`、`absent-command` 这些出口必须原样露在首行，
套通用摘要会把判据埋进正文，模型就看不出该改走哪个工具。

### 9.4 面板决策节（`GET state` 的 `decisions`）

- 面板指令：`POST /api/project-flow/instruction` 只投递到 Lead 会话（或 inbox），不执行特权动作；
  payload 增加 `inbox = {pending:[{id,at,text,cardId?}], unreadCount, suggestedCommand}`：`pending`
  按 `at` 倒序（前 3 条即最近未读摘要，最多 20 条），`suggestedCommand` 是可直接执行的
  `flow instruction ack --id '<首条 id>'`（id 走 POSIX 单引号转义，无未读时 `null`）；无 store/
  读取失败降级为空。`flow instruction list --unread` 与默认列表同集合（inbox 本身只含未归档项），
  该 flag 是脚本显式口径。
  Lead 每轮先 `flow instruction list --unread`，处理完用 `flow instruction ack --id/--all`
  归档（与 HTTP ack 共用 `packages/core/lib/instructions.mjs`，审计 actor 分别为 `cli` / `panel`）。
  **未命中不写审计**：`--id` 指定的指令不存在或已归档时，不移动任何文件、**不追加 ack 审计**；
  `flow instruction ack` 退 3（`not-found`），`POST instruction/ack` 仍返回 200 + `acked:[]`
  （HTTP 侧只读语义，不把「没这条」当成服务错误）。

- 面板可写：`POST /api/project-flow/decision/answer`（HTTP 即用户动作，不受子会话写门限制）；
- `decisions.open`（T-20261114162553）：open 决策按 `asked_at` 倒序、上限 10，行含
  `{id,kind,question,rationale,options[{id,label,impact}],askedAt,askedSession,recommendation}`；
  `answeredRecently` 暂为 `[]`；读取失败/无 store 降级为 `{open:[],answeredRecently:[]}`。

- payload 形状（`data.decisions`）：`{items, counts}`。`counts` 与
  `readStoreState().decisions.counts`、`summarizeDecisions(root, contract,
  {limit: DECISION_REMIND_MAX}).counts` **逐字相同**，恰好 7 键
  `{open,blocking,escalated,answered,withdrawn,superseded,total}`。
- `items` **同源、不重排**：取 `readStoreState().decisions.items`（= `summarizeDecisions` 的
  `items`）——只含 `open`，最多 3 条，顺序为「升级优先 → `asked_at` 旧的在前 → id」；payload
  再把它投影成固定 11 键 `{id,kind,status,question,blocks,options,recommendation,default,
  escalated,ageSeconds,asked_at}`（`options[].label`/`impact` 按长度上限裁剪）。core 侧的
  item 是「完整记录 + `escalated`/`turnAge`/`ageSeconds`」标注，还含 `schema`/`rationale`/
  `affects`/`fingerprint`/`asked_session` 等字段，**不**直接进 payload。
- **升级判定只有 24 小时规则**：这条读路径没有会话上下文，core 投影里的 `turnAge` 恒为
  `null`（payload 也不含该键），所以 `escalated` 只可能由 `asked_at` 超过 **24 小时**触发；
  「同会话挂起 ≥3 轮」的升级只出现在 `agent/pre-step` 提醒里（主会话面，§9.2），面板**不是**
  漏了轮数升级。
- 空态分三种，规则唯一：
  1. 工作区无 store → `ok:false` + `error.code: "not-initialized"`，**不带任何节**；
  2. store 存在但不可读（`emptyStoreState`）→ `decisions` 节在、`items: []`、`counts` 全 0；
  3. store 可读但无决策记录（含 `decisions/` 目录不存在）→ 同上，`items: []`、`counts` 全 0。
  **键必须存在、数组为空**，不是缺键；面板侧对缺键要按空节兜底（不抛）。
- 面板**只读**：不新增 HTTP 写端点、不调工具、不写 store；「复制回答串」在浏览器端拼接
  `flow decision answer <id> --choice <推荐值>`（取值顺序 `recommendation` → `default` →
  首个 option id；`input` 类型用引号包裹自由文本），回答由用户粘回会话或直接在 CLI 执行。

## 10 团队同步（P3a：只读对账）

**宿主契约以 typings 为准，不是方案草图。** `ctx.agentTeams` 的读方法是
`listTasks(caller: Agent)` 与 `listMembers(agent: Agent)`——`caller` 是**授权凭据**
（宿主 JSDoc 原文 "exact live Agent used as the authority credential"），不是可选参数。
缺失时 `readTeamBoard` 返回 `{ok:false, reason:'no-caller'}`，**不猜一个 agent 硬读**。

- **`team` 字段（台账）**：`{ taskId: string, revision: number, owner: string|null, syncedAt: string }`，
  解除挂载时为 `null`（键保留 = "显式解除"，与"从没挂过"可区分）。进 `TASK_CREATE_KEYS`；
  **P3b（task-83）起进 `TASK_UPDATABLE_KEYS`**，但只由**专用入口**写：`packages/core/lib/team-sync.mjs` 的
  `linkTask` / `unlinkTask`（CLI `flow task link|unlink`）。工具面白名单**不含** `team`、
  CLI 的 `task update` 也没有 `--team`，所以会话无法通过 patch 改写链接。形状非法一律
  `invalid: team.…`（revision 非负整数、taskId 非空串、owner 字符串或 null、syncedAt 非空时间戳）。
  存量记录无此字段，读写行为不变。
- **`packages/core/lib/team-sync.mjs`**：
  - `readTeamBoard(ctx, agent)` → `{ok:true, members, tasks}`（行归一化：id/revision/subject/status/
    owner/blockedBy/writeScopes；Promise 视为契约不匹配）或 `{ok:false, reason}`，reason ∈
    `no-team-service` / `no-caller` / `bad-team-board` / `async-team-service` / `team-service-error`，
    **从不抛**。
  - `reconcile(root, contract, board)` → `{matched, missing, orphaned}`：`matched`/`missing` 是**台账
    任务 id**（"我的哪些任务对上了/丢了"），`orphaned` 是**板上 id**（哪些板任务没人认领）。板上
    不可用时三类都为空——**"未知"不是"全丢"**。**只读**：不写台账、不写团队板、不删记录；证明
    方式是跑完前后台账文件的 mtime 与 sha256 **不变**。
  - **不映射** `TeamTaskView.status`（`pending|in_progress|completed|deleted`）与九阶段：两套枚举
    的对应是 P3b 的语义决定，现在映射就是猜。
  - `linkTask(root, contract, taskId, boardTaskId, {revision?, owner?, syncedAt?})` /
    `unlinkTask(root, contract, taskId)`（P3b task-83）→ 更新后的台账记录。
    **只写本地台账**（走 `updateTask`，单写者不变），patch 里只有 `team` 一个字段，
    **绝不改 `stage`/`status`**（挂载不是状态推进）；**零个 `agentTeams` 调用**——
    把团队板对齐是另一个显式步骤，派工触发点尚未落地。
- **状态块 `team`**：`{available, members, tasks, linked, missing, orphaned}`；无团队服务时
  `available:false` 且 `members/tasks` 保留 0——**"读不到"与"没有"必须能区分**。CLI 进程没有
  `ctx.agentTeams`，因此 CLI 的 `--json` 恒 `available:false`（诚实降级，不假装 0）。
- **面板**：任务卡底行 `团队 N 成员 · M 张共享任务 · K 条未关联`（`linked/missing/orphaned` 来自
  `reconcile`）；`available:false` 时**整行不渲染**（不是显示 0）。不新增任务行键（14 键契约不动）。


### 10.1 P3b 派工（2026-11-09）

用户裁决 `D-20261109-01 = implement-p3b`：**主会话继续不得直接调度**（§5.4 规则 1 不放松），
改为让插件派工。第一批做「显式请求 → 插件起角色子代理」，第二批加「阶段入口自动派工」。

- **入口**：`flow_task` 的 `dispatch` 动作（`{action:'dispatch', id}`），工具白名单
  `TASK_ACTION_FIELDS.dispatch = ['id']`。普通任务 CRUD 不触发派工。
- **阶段 → 角色**（真源 `packages/core/lib/dispatch.mjs`，不抄阶段规则）：
  `queued-analysis → analyzer`、`queued-implementation → implementer`、`queued-review → reviewer`；
  其它阶段拒绝，文案点名「只有待分析/待实现/待审查可以派工」。子任务跟随父任务，不单独派。
- **执行顺序**：先 `ctx.get('subagents').startActivation({provider, label, request, delivery:'parent'})`
  拿 `childId`，再 `updateTask` 写回执并走 plugin 边到 working 阶段
  （`analyzing`/`implementing`/`reviewing`，三条边都不在描述门阶段表里）。
  `request = { cwd: 项目根, prompt: [{type:'text', text: 角色提示词}], parent: exec.agent }`。
- **preset 传参（T-20261115195451）**：角色 preset 走宿主契约字段 **`agentPreset`**
  （`SubagentStartRequest.agentPreset`），**不是** `preset`——旧实现传 `preset`，宿主静默忽略，
  于是消费端看到的仍是父组合（真机：settle 派出的实现者仍有 bash/write/run_code）。
  派工前用 `supportsAgentPreset(service)` 探测 `capabilities.agentPreset`：显式 `false`
  （或继承父上下文的后端）→ `usage` 错误「拒绝在没有工具隔离的情况下起子代理」；
  宿主没声明 capabilities（测试替身）→ 不预先拦截，交给宿主判定；宿主以
  `agentPreset`/`PRESET_UNAVAILABLE` 拒绝时转成点名 preset 的可读 `usage` 错误。
- **回执**：任务 `checkpoints` 追加
  `{kind:'dispatch', role, childId, provider, from, to, at}`（`checkpoints` 是 core 系统键，
  面板/CLI 直接可读，不另设登记处）。阶段门在实现/审查收口时会把对应角色的 open 派工回执
  自动补成 `closedAt + outcome:'ok'`（§3.2 claim/release），使正常流水线不需要人工 release。
  **preset 工具面取证（T-20261115195451）**：配置了 preset 时回执另带
  `preset`、`tools`（该 preset **已注册定义的组合模块清单摘要**）、
  `surfaceSource`（`registry` / `unknown` / `broken`）；
  `runCodeDeclared` / `sdkHasWriteShellDeclared` 由 `tools` 推导（分别看是否含
  `dsh-tool-executor-ptc`、`dsh-tool-bash`/`dsh-tool-executor-ptc`），是**声明值**，
  不是运行时实测；复用既有代理时再带 `reused:true`。**读不到 preset registry（或定义 broken）时
  不写这两个布尔值**——旧实现按 `preset === 'pf-worker'` 硬编码，任意其它 preset 都会谎报 true，
  注册失败还会谎报 false/false。派生自组合清单的 `sdkHasWriteShellDeclared` 只覆盖 bash/PTC 两包，
  `dsh-tool-fs` 的 write/edit 配置不在 inventory 里（实现者的 fs 写入口关闭见「pf-worker 组合」一节）。
- **配置**：`config.dispatch.enabled`（默认 `true`；`false` 时 `dispatch` 动作报错并提示人工处理）、
  `config.dispatch.provider`（默认 `spawn`，`subagent-spawn-in-process` 注册的名字）。
- **失败语义**：宿主没有 `subagents` 服务 → `usage` 错误并要求人工处理；`startActivation` 抛错 →
  `conflict` 错误 `派工失败（provider=…）`，**台账不动**（阶段/回执都不写）；子代理已起、台账写失败 →
  错误文案带 `childId` 与补救步骤（`update` 补 stage）。
- **提示词**：零上下文交接书——仓库根、任务 id/标题/类型/阶段、验收、写域/禁区、notes 摘要、
  角色职责（分析出任务书/实现按任务书+跑门禁/审查五条清单）、纪律（`flow_task update` 推阶段、
  不 push、阻塞写 notes 并 `send_message` 报告）。
- **第二批：阶段入口自动派工**（2026-11-09 起；2026-11-11 扩展成完整流水线）：
  `flow_task add` / `update` 让任务进入 `queued-*` 时，插件直接起该阶段的角色子代理，
  并立刻走 plugin 边到 working 阶段（结果里 `dispatch.auto: true`）。
  **完整流水线（用户 2026-11-11 定）**：主会话（lead）只负责分析诉求、建主任务、调度主任务；
  主任务进 `queued-analysis` → 插件派**分析者**；分析者拆作用域、用 `flow_subtask add`
  建子任务（默认 `queued-implementation`）→ 插件自动派**实现者**；实现完成推进
  `queued-review` → 插件派**审查者**；审查通过子任务 `done`。同一父任务的子任务全部终态时，
  插件把父任务退回 `queued-analysis` 并重新派分析者做**汇总轮**：分析者核对证据、写汇总、
  把父任务推进 `done` 并 `send_message` 回报 lead。子任务流转全程不经过主会话。
  自动派工失败不拖垮写入（台账已写成功）：结果带 `dispatch: {auto:true, ok:false, error}`，
  阶段停在 queued，调用方可用显式 `dispatch` 重试。
- **配置（完整）**：`config.dispatch.enabled`（默认 `true`；`false` 连显式 dispatch 都关）、
  `config.dispatch.auto`（**默认 `false`**，T-20261113160505：要开阶段入口自动派工必须显式写
  `true`；`false` 只保留显式 dispatch）、
  `config.dispatch.provider`（默认 `spawn`）；
  模型三兄弟 `config.dispatch.model` / `models` / `requireModel` 见 §10.1.1。
- **配置真值（2026-11-13 审计结论，T-20261113160505）**：派工配置的**唯一真源是插件的
  mount config**（宿主 settings / `apply(ctx, config)` 的 config 参数）。`.agents/flow/flow.json`
  的 `dispatch` 段（如 `{"auto": false}`）**对插件无效**——插件不读那个文件，`packages/core/lib/store/contract.mjs`
  也不处理该段，它是死配置。因此：**两边语义不同时以 mount config 为准**；修改 flow.json 的
  `dispatch` 段不会改变插件行为，反之亦然。默认值以本节为准（`enabled: true`、`auto: false`、
  `provider: 'spawn'`、`requireModel: false`）；子任务工具（`flow_subtask` add 即派）跟随同一个
  `autoDispatch` settings 值，同样默认关。
- **团队板自动挂载（第二批，默认 off，`config.team.mount === true` 才开）**：计划 §16 的
  「默认 off、dispatch 模式、建一次 + 终态一次」。
  - 派工成功、插件走完 queued→working 后，`mountTaskOnBoard` 调 `agentTeams.createTask`
    建一次板卡（`subject` = 任务标题 ≤200、`description` = notes 摘要 ≤16384、
    `writeScopes` = `scope.allow`），再 `updateTask action:'claim'` 领取一次
    （板卡 `pending → in_progress`，派工即开工），最后 `linkTask` 把
    `{taskId, revision, syncedAt}` 写回台账 `team`。已有链接的任务不重复建卡。
  - 台账任务到 `stage: done` 时 `completeBoardTask` 把板卡 `in_progress → completed` 一次；
    已 completed 幂等返回 `already:true`，其它状态（pending/completed 之外的）不动。
  - 状态映射是显式的、不做启发式：`queued-*`/working → `in_progress`，`done` → `completed`；
    回退/重开不会自动 reopen 板卡（那要人判断）。
  - 全程旁路：无 `agentTeams` 服务、调用方不是 Team 成员、建板/领取/完成失败都只回报
    `{mounted:false|completed:false, reason}`，**绝不拖垮派工或阶段推进**；结果里
    `dispatch.team` / `team` 给出结果。
- **仍未做**：`actorMode`/`boardMode` 默认值翻到 `team`/`plugin`——翻 `boardMode` 之前必须
  先开 `team.mount`，否则主会话的 `team_task_*` 记账面被藏起来而插件又没接管，团队板会冻住。
  在那之前 `single`/`lead` 默认值保持不变。

### 10.1.1 派工模型（`config.dispatch.model` / `models` / `requireModel`，2026-11-12）

背景：此前 `dispatchTask` 从不传 `agentOptions`，子代理**合并父会话的模型选项**——派出去的
分析者/实现者/审查者吃的是父会话（lead）的模型。这一节把「按配置给子代理指定模型」写成契约。
真源 `packages/core/lib/dispatch.mjs`：`dispatchModel` / `dispatchRoleModel` / `dispatchModelExplicit` /
`dispatchModelRequired` 是纯函数，`dispatchTask` 与 `dispatchTaskRecord` 是执行层。

**三个字段的语义**：

| 字段 | 类型 | 默认 | 语义 |
|---|---|---|---|
| `config.dispatch.model` | string | 见下「生效条件」 | 派工子代理的模型。接受 `model` 或 `provider/model`（**取末段**：provider 仍走顶层 `config.dispatch.provider`，不塞进 `agentOptions`，避免两处真源） |
| `config.dispatch.models` | object | `{}` | 按角色覆盖：`{analyzer?, implementer?, reviewer?}`，只认这三个键。取值优先级 **`models[role]` → `model` → `DEFAULT_DISPATCH_MODEL`** |
| `config.dispatch.requireModel` | boolean | `false` | 模型能力缺失时是**失败**（`true`）还是**降级**（`false`，默认） |

**生效条件（零回归，最重要的一条）**：`DEFAULT_DISPATCH_MODEL = 'iceman-contributor-free'`
**不是**无条件生效的默认值，而是「已经显式声明了 `model`/`models` 之后的缺省值」。

- `config.dispatch` 里**没写** `model` 也没写 `models` → `dispatchModelExplicit` 返回 `false`
  → 派工请求里**一个 `agentOptions` 键都不出现**，子代理按父会话模型跑，请求与改动前逐字节一致。
- 写了其中任一个键（哪怕值写错成空串、或只写 `models: {}`）→ 视为「用户确实想指定模型」，
  按上面的优先级解析，非法值回落 `DEFAULT_DISPATCH_MODEL`，**不静默忽略**。

因此「默认模型 `iceman-contributor-free`」的准确说法是：**你一旦开始配置派工模型，缺省就是它**；
完全不配置时本项目根本不介入模型选择。默认值取它是因为 `contributor` 的语义与实现者/审查者职责
最贴（本机 `opencode-go` provider 的另一个免费模型是 `longcat-2.5-free`）。

**能力不支持时的降级**：宿主子代理服务只有声明了 `capabilities.agentOptions === true` 才认
`request.agentOptions`（`dsh-subagent` 契约；没声明的服务会**静默忽略**该字段）。所以：

1. 派工前用 `supportsAgentOptions(service)` 探测，不支持时**不带** `agentOptions` 起子代理
   （按父会话模型），返回的 `degraded` 说明原因；
2. 若探测通过但运行时以「不认识 agentOptions」为由拒绝（错误信息含 `agentOptions`），
   **删掉该字段降级重试一次**；
3. 两者都只在 `requireModel === true` 时报错——默认 `false` 时**降级不失败**：
   免费模型在长上下文/工具调用上可能不稳，宁可让子代理按父模型跑，也不要让整条派工失败。

**回执新增 `model` 字段**：派工回执 `checkpoints` 条目从
`{kind:'dispatch', role, childId, provider, from, to, at}` 扩展为**可能含 `model`**：

```jsonc
{
  "kind": "dispatch",
  "role": "implementer",
  "childId": "…",
  "provider": "spawn",
  "model": "iceman-contributor-free",  // 子代理**实际**用的模型；没配模型或降级时**该键不出现**
  "from": "queued-implementation",
  "to": "implementing",
  "at": "ISO"
}
```

`model` 走 `dispatchCheckpoint` 的同一套「空则不写」规则（与既有的 `model` 入参一致）；
另有 T-20261115195451 的 `preset/tools/surfaceSource/runCodeDeclared/sdkHasWriteShellDeclared/reused`，见 §10.1 回执条目，
所以**没配置派工模型的老台账回执形状完全不变**，不需要迁移。`dispatch` 结果对象同样带
`model`（空串表示按父模型）与可选的 `degraded`。

**写域提醒**：本节只描述行为，**不改 schema**——`checkpoints` 本就是 core 系统键、允许任意
对象短字段，面板/CLI 直接可读，不另设登记处。

**本卡不做 GUI 自定义 toolview**：`flow_*` 工具的呈现只改 `output.render`（见 §5.6）。
Web Client 按 `tool.client.toolview` 槽位（key = 工具线名）派生视图，**没有注册就落通用行**——
所以「用户看到的不再是 JSON」不需要自定义视图，改 `render` 后结果文本本身就是中文报告。
做富视图要新增 keyed 槽位注册 + locale 文案 + **重新构建客户端产物**，与本次收口无关，
**留作后续卡**（见 §5.6 末尾）。

## 单元模型（T-20261114212257）

单元是**写权限粒度**（卡仍挂模块/切片）：`{id, file, anchor, range:{from,to}, module, aspects[]}`。

- **id 用语义锚点**：`<file>#<section>`（如 `packages/core/lib/dispatch.mjs#settle-branch`）；重构后锚点不变则 id 不变，
  `range` 只是派生结果（重跑 `flow unit verify` 重算）。
- **数据源**：`docs/module-domain.json` 的 `sections`（from/to 注释锚点）；`from`/`to` 可为 `null`
  表示文件边界（entry 段）；`module` 从 `modules[].owns` 反查，`aspects` 从 `aspects[].files` 文件级继承。
- **校验（`flow unit verify`）**：锚点必须唯一可定位（丢失/重复报可读错误）、区间不越界、同文件单元**不许
  部分重叠**（完全包含视为嵌套段，允许）；失败时**保留旧 `docs/units.json` 不覆盖**。通过时生成/更新
  `docs/units.json`（确定性内容，无时间戳）。
- **命令（只读查看 + 生成）**：`flow unit list [--file F] [--module M]`、`flow unit show <id>`、
  `flow unit verify [--check]`（`--check` 只校验不写盘）。写单元（edit_unit）留给后续卡。
### 新单元注册与切片判定（T-20261114213659）

- **登记位置选定 `docs/module-domain.json` 的 `sections`**（不另立 units 覆盖表）：单元本来就是 sections 的派生视图，
  两处各写一份会漂移。`flow unit add <file> --anchor <名> --module <id> --from <锚点行> [--to <锚点行>]` 写一条
  `{from,to}`（`--to` 缺省到文件尾）；`[--aspect <id>]` 显式声明切片，`[--semantics <文字>]` 把一句话语义挂在该段上。
- **写入前校验（任一失败不落盘）**：文件存在且是普通文件；`module.owns` 必须覆盖该文件（否则提示当前归属模块）；
  `from`/`to` 锚点唯一命中；不与既有单元**部分重叠**（完全包含=嵌套允许）；注册后整份 domain 能派生通过。
- **切片影响判定**（注册输出 `aspects:{covered,inherited,verdict,note}`）：
  - 文件已被 aspect 覆盖 → 默认继承（`verdict:'inherited'`），也可显式 `--aspect` 只声明其中一个（`declared`）；
    显式 aspect 必须本身覆盖该文件，否则 `invalid`。
  - 文件未被任何 aspect 覆盖 → 允许注册但 `verdict:'unassigned'`，提示「无法判定切片，需人工指定」（补 aspect 或显式声明）。
- **framework-owner 角色**：`docs/module-domain.json` 的 `roles.framework-owner`（modules: `framework`）负责单元/切片/层的
  结构判断与审核；`aspects.framework.ownerRole` 指向它，结构文件（module-domain / units / units CLI）都在该 aspect 下。
  **派工提示词片段**（派给 framework-owner 的卡应带上）：
  > 你负责结构判断：新增/调整单元、切片或层的归属时，必须写清「为什么这样归类」（依据是写域、依赖方向还是复核人），
  > 在任务 notes 或产物里留痕；不许只改 `docs/module-domain.json` 而不解释。结构变更的 reviewer 必须是 framework-owner。
- **门禁建议（本卡不强行改门禁）**：改动 `docs/module-domain.json`（或 `docs/units.json` 结构）的卡，
  `reviewing→done` 前应有一个 `role=reviewer` 的 `framework-owner` 回执；落地方式留待专门的门禁卡，
  当前先作为评审约定写在派工提示词里。


## 每线一 worktree（A1 rollout，T-20261114142114）

并行写域重叠时，**每条线一个 `git worktree`**（`../wt-<name>` + 分支 `line/<name>`），但**台账只有一份**，
留在主工作区：`.agents/flow` 被 gitignore，linked worktree 里看到的不是台账，不要在那里跑
`flow task/decision/heartbeat` 这类跨树写操作。

- 建树：`node scripts/worktree-new.mjs <name> [--card T-xxx]`。拒绝非 git、主树脏、分支/目录已存在；
  输出 worktree 路径、分支、base commit，并提示「台账仍在主工作区」。
- 合流：**只在主工作区**运行 `node scripts/worktree-merge.mjs <name>`。固定 `--no-ff`；合前跑
  `flow check description` 与 `precommit` 门禁（`--skip-gates` 仅临时仓库用，会显式警告），
  门禁红则不合流；冲突中止并打印冲突文件、清理 MERGE_HEAD；合流后再跑一次 `check description`。
- 三条铁律：① 台账在主树；② 合流只走主树脚本；③ 树内不跑跨树 flow 台账操作。
- 文档与排查表：`docs/worktree.md`。
