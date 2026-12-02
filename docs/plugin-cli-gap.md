# 插件只经 CLI 之后，CLI 缺什么

> 卡：T-20261202151304（主树只读盘点）。基线提交 `6786f64`。
> 口径：**D-20261202-01 = strict** —— `packages/dsh-plugin` 与 `packages/core` 之间只允许经 CLI 连接，
> 连 `core/entry/` 也不许 import；插件只剩三类可用物：**spawn CLI**、**宿主服务（agent / team / registry）**、
> **自带的纯函数**。
> 本轮只读：不改 `packages/` 下任何文件、不改门禁脚本、不读写 `.agents/flow`。本文只回答一个问题：
> 把 `packages/dsh-plugin` 全部改成只经 CLI 之后，**CLI 缺什么**。

## 0 结论速览

**缺口 10 条**（G1–G10，逐条给到命令键与依据行号，见 §3）：

| 编号 | CLI 需新增 | 卡住谁 | 现状依据 |
|---|---|---|---|
| G1 | `flow task update --expected-revision` | `flow_task` 的 CAS 更新 | `tools/tasks.mjs:66`；SPEC 无此 flag（`bin/flow.mjs:189`） |
| G2 | `flow task add --source-json`（或 `flow capture flush`） | 捕获落卡 | `core/lib/capture.mjs:679-692`；SPEC `task.add`（`bin/flow.mjs:187`）无 source |
| G3 | `flow trace record`（写工具留痕） | 工具调用埋点 | `core/lib/tool-trace.mjs:18`；SPEC 只有 `trace.summary`（`bin/flow.mjs:269-271`） |
| G4 | `flow task veto --id --reason`（含 subtask 分支） | `flow_veto` 建档 | `core/lib/veto.mjs`（经 `entry/state.mjs:66-71`）；CLI 只有 apply 半边（`lib/cli/decisions.mjs:161`） |
| G5 | `flow instruction add`（面板投递指令） | 面板指令入站 | `host/routes.mjs:339,356` 直接调 `appendInstructionAudit`/`inboxDir`；SPEC 只有 list/ack（`bin/flow.mjs:307-310`） |
| G6 | `flow contract --json`（导出阶段表/角色表/命令键） | `state.mjs` 那 33 处 import 里的常量与投影 | `contract.mjs:1866 contractDocument()` 已有 records/commands，缺 stage/role 表；SPEC 无该命令 |
| G7 | `flow aspect renew --session` / `release --session`（整会话） | 会话收尾/续租锁 | CLI 的 renew/release 强制 `--aspect`（`lib/cli/aspect.mjs:157,183-208`）；插件调 `releaseAspectLocksForSession`/`renewAspectLocksForSession`（`host/session.mjs:48`） |
| G8 | 不需要（宿主能力） | 团队板读写 | `core/lib/team-sync.mjs:116,219,273,322` 需要 `ctx`/`agent` 服务 |
| G9 | 不需要（宿主能力） | 子代理派工与结算 | `core/lib/dispatch.mjs:1095,754,918` 需要 `ctx/agent/provider/model` |
| G10 | 不需要（宿主能力） | 心跳判活、preset、state 富化 | `host/session.mjs:236`；`host/state.mjs:986-996`；`state-snapshot.mjs:2306` |

**8 个 domain 的三态**见 §5；**迁移顺序**也见 §5。

## 1 可复算分母

`packages/dsh-plugin` 内 `core/` 命中 **83 行**，拆开是：

| 类别 | 条数 | 说明 |
|---|---|---|
| import / re-export 语句 | **76** | 债务本体，21 个文件 |
| `fork` 目标路径 | **1** | `host/state.mjs:160`，静态 import 扫描看不见的第二类绕开 |
| 注释提及 | 6 | `host/parity.mjs:11`、`host/routes.mjs:35`、`host/session.mjs:1054,1139`、`tools/cli.mjs:14`、`tools/tasks.mjs:141`，不计债务 |

76 条语句按被 import 的入口文件分：**state 33 / dispatch 14 / backend 11 / fs 10 / records 8**。
21 个文件的分布（降序）：

| 文件 | 语句 | 入口分布 | 主要能力 |
|---|---|---|---|
| `host/session.mjs` | 12 | state 5 / dispatch 3 / records 2 / fs 1 / backend 1 | 会话生命周期、捕获、派工结算、心跳 |
| `index.js` | 9 | state 5 / dispatch 3 / records 1 | 插件装配、面板读路径、工具留痕 |
| `host/tools.mjs` | 8 | state 5 / dispatch 1 / backend 1 / records 1 | 工具面公共段、状态块 |
| `host/routes.mjs` | 6 | state 2 / records 2 / fs 1 / backend 1 | 面板 HTTP 路由 |
| `host/state.mjs` | 6 | state 5 / dispatch 1（+1 处 fork） | 面板状态快照与 worker 池 |
| `tools/tasks.mjs` | 5 | state 1 / backend 1 / dispatch 1 / records 1 / fs 1 | `flow_task` 全动作 |
| `host/resume.mjs` | 4 | fs 2 / backend 1 / dispatch 1 | 启动恢复中断派工 |
| `host/enforce.mjs` | 3 | state 2 / backend 1 | 工具前置守卫 |
| `host/team.mjs` | 3 | state 2 / backend 1 | 团队板读与对账 |
| `tools/gates.mjs` | 3 | state 1 / backend 1 / records 1 | `flow_gate` |
| `tools/subtasks.mjs` | 3 | state 1 / backend 1 / dispatch 1 | `flow_subtask` |
| `plugin/mount.mjs` | 2 | state 1 / dispatch 1 | 挂载与模式判定 |
| `plugin/shared.mjs` | 2 | state 1 / fs 1 | 工具公共段 |
| `tools/edit_unit.mjs` | 2 | backend 1 / fs 1 | `edit_unit` |
| `tools/simple.mjs` | 2 | dispatch 1 / fs 1 | simple 模式三命令 |
| `host/mode-runtime.mjs` | 1 | dispatch 1 | 模式投影 |
| `host/presets.mjs` | 1 | fs 1 | preset 元数据 |
| `host/shared.mjs` | 1 | state 1 | root / store 路径 |
| `host/skills.mjs` | 1 | state 1 | 技能面 |
| `tools/experiments.mjs` | 1 | backend 1 | `flow_exp` |
| `tools/memory.mjs` | 1 | fs 1 | `flow_memory_*` |

合法通道的样板已经存在：`tools/cli.mjs:41-44` 的 `cliEntry()` 解析 CLI 入口、`tools/cli.mjs:56 flagArgv()`
把 flags 编成 argv 数组（不拼 shell），命令分类在 `host/parity.mjs`（`commandKey` / `mappingOf`，见 `tools/cli.mjs:24`）。
**76 条债务里没有任何一条是「CLI 拿不到、只能 import core」的**——差别只在 CLI 现有命令面的颗粒度，见 §3。

## 2 按能力归类（九类）

| # | 能力类 | 代表符号（入口） | 代表行 | 台账 | CLI 对应面 | 判定 |
|---|---|---|---|---|---|---|
| 1 | 台账读 | `tasks`/`decisions`/`gates`/`heartbeats`/`experiments`/`intents`/`remote`/`runner`（backend）、`listArtifacts`/`readArtifact`/`listIntents`（records）、`stackTop`/`buildStatusBlock`（state） | `tools/tasks.mjs:22,38`、`host/tools.mjs:29,126`、`host/session.mjs:28`、`tools/experiments.mjs:9` | 只读 | `task.list/show`、`decision.list/show`、`gate.list/show/logs`、`heartbeat.list/status`、`exp.list/show/tree`、`unit.list/show`、`instruction.list`、`remote.status`、`config.get/explain`、`aspect`、`state`、`status`、`trace.summary` | **可直迁**（108 个命令键全部登记 data 形状） |
| 2 | 台账写 | `tasks.*`/`decisions.*`/`gates.*`/`heartbeats.*`/`experiments.*`（backend 写成员）、`claimTask`/`releaseTask`/`putArtifact`/`checkRules`/`recordRuleChange`/`addUnit`（records）、`createCard`/`doneCard`/`adoptLine`/`dropLineRecord`（dispatch）、`flushCapture`（capture）、`vetoTask`/`applyVetoAnswer`/`answerDecisionAndApply`（state）、`registerToolTrace`（records） | `tools/tasks.mjs:22,38`、`tools/gates.mjs:12`、`tools/simple.mjs:5`、`host/session.mjs:50`、`index.js:164` | 写 | `task.add/update/done/claim/release/art/analysis/review/rm/verify`、`decision.ask/answer/withdraw/update/gc`、`gate.*`、`heartbeat.*`、`exp.*`、`config.set`、`instruction.ack`、`unit.add`、`worktree.*`、`remote.*`、`new/done/mode set` | **CLI 需补** G1–G5、G7 |
| 3 | 纯常量/枚举 | `STAGE_ZH`、`actorForEdge`、`edgeOf`、`nextStages`、`assertTransition`、`NEXT_TERMINAL_STAGES`、`stageNextStep`、`aggregateGateReason`、`ROLE_ZH`、`DISPATCH_ROLES`、`AGGREGATE_ROUND`、`MODES`、`SYNTHETIC_SESSION_PREFIXES`、`teamMountEnabled` | `host/enforce.mjs:9`、`host/session.mjs:44`、`host/state.mjs:45`、`tools/tasks.mjs:14-21,27`、`host/resume.mjs:30`、`index.js:82`、`plugin/mount.mjs:15` | 不读 | **无导出面**（`contract.mjs:136-155` 有 STAGES/TASK_TYPES，但只是内部常量） | **CLI 需补** G6（或插件内 vendored，见 §5 取舍） |
| 4 | 派工 dispatch | `dispatchPlan`、`dispatchProvider`、`dispatchTaskRecord`、`resolveAutoDispatch`、`autoDispatchTask`、`autoDispatchEnabled`、`dispatchEnabled`、`dispatchModelExplicit`、`dispatchModelRequired`、`dispatchRoleModel`、`hasSubagentService`、`closeDispatchedChild`、`settleDiagnostic`、`settleDispatchAfterClose` | `host/session.mjs:5,48`、`host/resume.mjs:30`、`tools/tasks.mjs:23-37`、`tools/subtasks.mjs:13`、`index.js:83` | 读写混合 | `task.dispatch`、`task.dispatch-queue/ack/close/list`（SPEC `bin/flow.mjs:213-217`）；`aspect`（324-326） | **属宿主能力**（G9）+ 台账半边 **可直迁** |
| 5 | 心跳生命周期 | `heartbeats`（backend）、`applyRegistryLiveness`、`processHeartbeatSession`、`isSyntheticSession`、`activeHeartbeatSessions`、`heartbeatRowVisible` | `host/session.mjs:28,236,998,1000`、`host/state.mjs:21` | 读写 | `heartbeat.start/update/end/list/status/rm/gc`（SPEC 284-292） | **可直迁**；判活标注 **属宿主能力**（G10） |
| 6 | preset / 角色判定 | `resolvePluginMode`（dispatch）、`presetMeta`（插件自有）、`modeOf`/`writeMode`（simple） | `host/mode-runtime.mjs:7,146`、`plugin/mount.mjs:15`、`index.js:167`、`host/presets.mjs:9` | 只读 | `flow mode --json`（无子命令时只读，`lib/cli/mode.mjs:6-17`） | **可直迁** |
| 7 | root / 工作区解析 | `resolveProjectRoot`、`storeContractPath`、`readManifestName` | `host/routes.mjs:16`、`host/shared.mjs:12`、`plugin/shared.mjs:21`、`host/state.mjs:25-26` | 只读 | `flow state --json` 的 `ledgerRoot`/`contract`（实测载荷含 `ledgerRoot`）；全局 `--root` | **可直迁** |
| 8 | state 快照 | `buildSnapshot`（state）、`fork(core/lib/state-snapshot.mjs)` | `index.js:48`、`host/session.mjs:13`、`host/tools.mjs:13`、`host/state.mjs:13,679,160` | 只读 | `flow state --json`（SPEC `bin/flow.mjs:160`；`lib/cli/state.mjs:33-63`） | **可直迁**，差异见 §4 |
| 9 | 工具注册/渲染 | `brief`、`clip`、`isoLocal`、`toPosix`、`timeValue`、`pickInteger`、`pickFields`、`requireId`、`isPlainObject`、`FlowError`、`ensureDir`、`writeJsonAtomic`、`nowIso`、`formatIso`、`takeCoreWarnings`、`coreAvailable`、`coreUnavailableMessage`、`decisionCountsOf`、`decisionRemindMax`、`emptyDecisionCounts`、`taskCountsOf` | `plugin/shared.mjs:22`、`host/resume.mjs:28,33`、`host/routes.mjs:12`、`tools/gates.mjs:9`、`tools/memory.mjs:2`、`index.js:47-63` | 不读 | 无（渲染与工具面是宿主职责） | **属宿主能力**（纯函数，可 vendored 到插件） |

## 3 缺口明细（CLI 需新增什么）

### G1 `flow task update --expected-revision`

- 插件侧：`flow_task` 的 update 白名单显式放行 `expectedRevision`（`tools/tasks.mjs:59-66`），用于「先 show 拿 revision，再带 revision 更新」的并发保护。
- core 与 MCP 面都已支持：`lib/cli/mcp-server.mjs:513,569` 把 `expectedRevision` 写进 `writeOptions`。
- CLI argv 面缺失：SPEC `task.update` 的 flags 里没有 `expected-revision`（`bin/flow.mjs:189`），`expected-revision` 只出现在 `config.set`（`bin/flow.mjs:266`）。
- **需新增**：`flow task update --id <T> --expected-revision <16hex>`，与 `config.set` 同语义（不一致 → `conflict`，exit 2）。

### G2 捕获落卡（`task add` 的 `source`）

- 插件侧走 `flushCapture`：`core.addTask(root, contract, {type, title, stage:'created', owner, source})` 然后 `core.updateTask(..., {stage:'queued-analysis'})`（`core/lib/capture.mjs:679-692`），`source` 里带 `{kind:'utterance', key, at, text, attachments?, branch?}`（同文件 667-678）。
- CLI 的 `task.add` 只有 `id/title/type/status/owner/notes/experiment/parent/stage/reason/merged-into/mount/mount-kind/branch/base/remote/adapter/repo/local`（`bin/flow.mjs:187`），**没有 source**，也没有「先 created 再 queued-analysis」的两步语义。
- **需新增**：`flow task add --source-json '<json>'`（或独立 `flow capture flush --json`，一次提交 utterances 并返回 `{created:[...], skipped}`）。若不做，插件只能写一张没有 `source` 的卡——`buildStatusBlock` 的 `recentCaptured` 与面板「自动建」计数会永久为 0（`core/lib/capture.mjs:788-798`）。

### G3 工具留痕写（`trace record`）

- `registerToolTrace` 写 `.agents/flow/tool-trace.jsonl`（`core/lib/tool-trace.mjs:18 TRACE_REL`，5MB 上限在 20 行），由插件在会话事件里调用（`index.js:164`）。
- CLI 只有读：SPEC `trace.summary`（`bin/flow.mjs:269-271`）、`lib/cli/trace.mjs` 只 import `summarizeToolTrace`。
- **需新增**：`flow trace record --json`（接受事件行，落 jsonl 并按 5MB 截断）。否则插件要么直接写台账路径（strict 下也不允许），要么永久丢留痕。

### G4 veto 建档（`task veto`）

- 插件侧 `flow_veto` 用 `vetoTask`/`vetoSubtask`/`applyVetoAnswer`（`entry/state.mjs:66-71`，实现 `core/lib/veto.mjs`）：一次写「决策项 + 卡上的 decision 指针」。
- CLI 只有 apply 半边：`lib/cli/decisions.mjs:161` 调 `answerDecisionAndApply`；没有 `veto` 命令，`decision.ask` 也不会写卡的 decision 指针。
- **需新增**：`flow task veto --id <T> --reason <text>`（两选项 modify/delete）与 `flow task veto --subtask <id>`（自决，完成子任务并给父卡记一行）。

### G5 指令入站（`instruction add`）

- 面板投递指令时，宿主直接写 inbox 与审计：`host/routes.mjs:339` `appendInstructionAudit(root, {at, text, actor, delivery:'deduplicated'})`、`:351-356` `inboxDir(root)` + `appendInstructionAudit(..., delivery)`。
- CLI 只有 `instruction.list` / `instruction.ack`（SPEC `bin/flow.mjs:307-310`，实现 `lib/cli/instructions.mjs:29-62`）。
- **需新增**：`flow instruction add --text <t> [--card <T>] [--delivery session|inbox]`，返回 `{id, delivery, deduplicated}`。

### G6 常量/表导出（`flow contract --json`）

- 33 条 `state.mjs` import 里，最大一块是**纯常量与投影**（阶段中文名、边、下一步、角色表、聚合轮、终态集合），插件用它们做守卫与渲染（`host/enforce.mjs:9`、`host/session.mjs:44`、`host/state.mjs:45`、`tools/tasks.mjs:14-21,27`、`host/resume.mjs:30`、`index.js:82`）。
- CLI 没有导出面：`contract.mjs:1866 contractDocument()` 已能给 `records/commands/envelope/exitCodes`，但没有 `flow contract` 命令（SPEC 无此键），也没有把 `STAGES`/`STAGE_ZH`/边表/`ROLE_ZH` 放进 `contractDocument()`。
- **需新增**：`flow contract --json`，至少 `{schemaVersion, commands, records, stages:[{id,zh,next,actor}], roles, aggregateRound}`。
- 取舍：也可以把这批常量 vendored 进插件（它们不读台账），代价是两份真源会漂移；若走 vendored，必须在插件里加一条「与 `flow contract --json` 对拍」的自检，否则 strict 只是把 import 换成了复制。

### G7 aspect 的整会话 renew / release

- 插件在会话生命周期里调 `releaseAspectLocksForSession`/`renewAspectLocksForSession`/`sweepAspectLocks`（`host/session.mjs:48`）。
- CLI 的 `aspect` 五个子命令是 `list|acquire|renew|release|sweep`（`lib/cli/aspect.mjs:23`），但 `renew`/`release` 在 `aspectOf(ctx, true)` 之后执行（同文件 157 行），**强制要 `--aspect`**；整会话批量语义只在 core 里。
- **需新增**：`flow aspect renew --session <id> [--ttl n]`、`flow aspect release --session <id> [--reason t]`（不带 `--aspect` = 该会话全部锁）。`sweep` 已有（`:144-155`）。

### G8 / G9 / G10 明确**不该**由 CLI 提供

- **团队板**（`host/team.mjs`、`tools/tasks.mjs` 的 `completeBoardTask`/`mountTaskOnBoard`）：`readTeamBoard(ctx, agent)` 走 `service.listTasks/listMembers`（`core/lib/team-sync.mjs:116-155`），`teamStatusOf(ctx, agent, root, contract)`（`:219`）、`mountTaskOnBoard`（`:273`）、`completeBoardTask`（`:322`）同样要 `ctx`/`agent`。CLI 进程没有这些服务。
- **子代理派工**：`dispatchTaskRecord({c, ctx, agent, root, contract, task, provider, model, requireModel, signal, config})`（`core/lib/dispatch.mjs:1095`）、`settleDispatchAfterClose`（`:754`）、`closeDispatchedChild(ctx, session, ...)`（`:918`）都要活 agent。CLI 的 `task.dispatch`（SPEC 217）是**工单**（`lib/cli/tasks.mjs:934 queueDispatch`），不是 spawn。
- **心跳判活 / preset / state 富化**：注册表存活（`host/session.mjs:236 applyRegistryLiveness`）、preset 元数据（`host/state.mjs:986-987`）、`heartbeatSupply`（`:994-996`）、挂载配置覆盖（`state-snapshot.mjs:1499`）。CLI 已显式承认这一档：`livenessEvidence:'ttl-only'` 的说明在 `lib/cli/heartbeat.mjs:212-216`，快照里在 `core/lib/state-snapshot.mjs:2306`。
- **纯函数**（`brief/clip/isoLocal/pickFields/isPlainObject/FlowError/ensureDir/writeJsonAtomic/...`）：不是台账面，vendored 即可；但 `takeCoreWarnings`/`coreAvailable`/`coreUnavailableMessage` 是「进程内 core 实例」的告警通道，删掉 core import 后这条通道**自然消失**，插件侧的 `coreUnavailableMessage` 分支要一并删。

## 4 state worker：用 `flow state --json` 替代 fork 是否等价

### 4.1 现状（两条路径并存）

- **CLI 优先**：`index.js:437 readStateViaCliEnriched` → `runCliState`（`index.js:237`，`execFile` + `CLI_STATE_TIMEOUT_MS=5000`，`index.js:208`）→ `enrichHostState`（`index.js:412-434`）。HTTP 路由与 TUI 都走这条（`index.js:465 cliPanelStateReader`、`:505 cliStateSnapshotReader`）。
- **直连兜底**：CLI 失败 → `panelStateReader`/`stateSnapshot` → `StateWorkerPool` `fork` 的 worker（`host/state.mjs:160` 脚本路径、`:238` 池类、`STATE_DEADLINE_MS=1800` 在 `:137`）；没有池时**进程内直接** `buildSnapshot`（`:675-683`）。fork 的理由写在 `core/lib/state-snapshot.mjs:8-10`：`worker.terminate()` 对阻塞在 fs syscall 的线程无效，fork+SIGKILL 3ms 回收，宿主永不阻塞。
- strict 之后：`host/state.mjs:160` 的 fork 与 `:13` 的 `buildSnapshot` import 必须删，只剩 CLI 子进程一条路——**这正是 skill/卡里说的「保留超时与错误码、CLI 失败走降级」**。

### 4.2 字段覆盖

同一份 `buildSnapshot` 被两边调用（CLI 侧 `lib/cli/state.mjs:35`），所以台账投影部分**天然同源**。实测 `flow state --json` 的 `data` 顶层 22 键：
`ok, generatedAt, ledgerMtime, contract, roots, root, head, experiments, configRevision, tasks, gates, heartbeats, heartbeatsHidden, decisions, inbox, description, framework, settings, warnings, ledgerRoot, worktree, livenessEvidence`。
其中 `tasks.teamLinks` 也在（`core/lib/state-snapshot.mjs:1415`），所以团队对账（`reconcileLinks`）可以在插件侧纯函数完成。

差异只在「宿主 request 多传了什么」这一层：

| 字段 | fork 路径（host request） | `flow state --json` | 性质 |
|---|---|---|---|
| `livenessEvidence` | `registry`（传 `liveSessions`+`hostPid`，`state-snapshot.mjs:2289-2306`） | `ttl-only`（实测） | 宿主注册表，CLI 不可得 |
| `settings.autoDispatch` | 可用 `mountSettings` 覆盖（`:1499`） | 只按项目配置解析（实测 `source:'project', degraded:false`） | 宿主挂载配置，CLI 不可得 |
| `warnings` | 含 `hostWarnings`（`host/state.mjs:972`） | 只有 CLI 自己 core 的告警 | 宿主告警，CLI 不可得 |
| `presetSource` / `presetFile` | 宿主追加（`host/state.mjs:986-987`） | 无 | 宿主 preset 解析 |
| `heartbeatSupply` | 宿主追加（`:994-996`） | 无 | 宿主诊断 |
| `root` / `roots` | 宿主重钉（`:984-985`） | CLI 也重钉（`lib/cli/state.mjs:59-60`） | 等价 |
| `readPath` / `degraded` | 宿主标注（`index.js:445-455`） | 无（由宿主补） | 等价 |
| 其余 19 键 | — | 同源同值 | 等价 |

结论：**字段上等价**——22 个顶层键里只有 3 个取值会不同（`livenessEvidence` / `settings` / `warnings`），其余 19 键同源同值；`presetSource`、`presetFile`、`heartbeatSupply`、`readPath/degraded` 是宿主在快照之后追加的键（本来就不在 22 键里），由 `enrichHostState` 补，不属于「CLI 缺口」。唯一需要产品确认的是 `settings.autoDispatch` 的挂载覆盖会退化成项目配置值。

### 4.3 体量与延迟（本机实测，基线 `6786f64`）

| 指标 | 数值 | 方法 |
|---|---|---|
| `flow state --json` stdout | **43,566 B** | `wc -c`，一次完整载荷 |
| 同请求 `buildSnapshot` payload | **38,010 B** | 进程内 `JSON.stringify(payload).length`（差异 13%，含信封与 roots 重钉，未逐字段归因） |
| 载荷上限 | 900,000 B（`state-snapshot.mjs:36`） | 实测占 4.8% |
| CLI 冷启动耗时 | **204 / 224 / 236 ms**（3 次） | `date +%s%N` 包 `node .../flow.mjs state --json` |
| 进程内 `buildSnapshot` | **52 / 65 / 66 ms**（warm，3 次） | 同进程预热后循环 |
| 进程内首跑（含 node 启动） | 473 ms | 与 CLI 冷跑同口径的一次测量 |
| 超时预算 | `STATE_DEADLINE_MS=1800`（`host/state.mjs:137`）；CLI 预算 = deadline 的 45%、上限 900ms（`index.js:498-500` 注释）；`execFile` timeout 5000ms（`index.js:208`） | 读代码 |

判定：**等价可替代**。代价是每次读多付 ~150–180 ms 的 node 启动（204–236 vs 52–66）；fork 池的收益（8 子进程、idle 1、SIGKILL 回收、并发不排队）在 CLI 方案里要靠 `execFile` 的 timeout + 宿主侧 in-flight 合并来补。删掉 fork 之后**没有进程内兜底**，面板在 CLI 失败时只能显示降级（`markDegraded`，`index.js:450-456`），这是 strict 的必然后果，不是 CLI 缺口。

## 5 结论表与迁移顺序

### 5.1 三态

| domain | 三态 | 依据 / 例外 |
|---|---|---|
| `tools/`（13 个 `flow_*`） | **可直迁** | 1:1 命令已齐；例外 4 条：G1（`task.update` CAS）、G2（capture 来源，仅 `flow_task` 的 add 链）、G3（trace 写）、G4（veto）；团队板写（G8）保留宿主 |
| `host/routes` | **CLI 需补** | 决策/门禁/配置/指令 ack 都有命令（`decision.*`/`gate.*`/`config.set`/`instruction.ack`）；只缺 G5（`instruction add`） |
| `host/session` | **CLI 需补** | 12 条语句里：捕获 G2、veto G4、派工结算 G9（宿主）、心跳判活 G10（宿主）、aspect 整会话 G7 |
| `host/enforce` | **CLI 需补** | 读台账可直迁（`task.show`）；阶段/边/角色表要 G6，否则这条守卫只能 vendored |
| `host/team` | **属宿主能力不读台账** | `readTeamBoard`/`teamStatusOf`/`mountTaskOnBoard`/`completeBoardTask` 都要 `ctx`/`agent`；`reconcileLinks` 可从 `state.tasks.teamLinks` 走纯函数 |
| `host/resume` | **属宿主能力不读台账** | 恢复中断派工要活 agent（G9）；台账半边（`task.list/show`）可直迁；`ensureDir/writeJsonAtomic/formatIso` 纯函数 |
| `host/presets` | **属宿主能力不读台账** | preset 文件发现是宿主面；`resolvePluginMode` 有 `flow mode`（只读）可替 |
| `state`（`host/state` + `index.js` 读路径） | **可直迁** | `flow state --json` 已存在且已是首选路径；删 fork/直连后按 §4 的 5 项富化取舍 |

### 5.2 迁移顺序（按「先补 CLI、再删边、每步可验收」）

1. **P0 G1 + G6**（最小 CLI 增量，解锁后面全部）：`task.update --expected-revision`、`flow contract --json`。
   验收：`flow task update --id X --expected-revision <stale>` 退 2 且 `error.code=conflict`；`flow contract --json` 与 `contract.mjs` 的 `STAGES` 对拍一致。
2. **P1 state 收口**（`host/state.mjs` 6 条 + `index.js` 5 条）：删 `host/state.mjs:160` fork 与 `:13` `buildSnapshot`，只留 `execFile` 路径；把 `enrichHostState` 保留为唯一富化点。
   验收：`fork|execFile|spawn` 指向 `core/lib`/`core/entry` 的命中为 0；面板 `readPath` 只有 `cli`；§4.3 的 22 键回归。
3. **P2 常量与纯函数**（33 条 state 里的非投影部分）：常量改从 `flow contract --json` 取（进程内缓存一次），纯函数 vendored 到插件。
   验收：`host/enforce.mjs`、`host/session.mjs:44`、`host/state.mjs:45`、`tools/tasks.mjs:14-21,27`、`host/resume.mjs:30`、`index.js:82` 的 import 全部消失，守卫用例不变红。
4. **P3 台账读写工具**（`tools/*` 共 14 条 + `host/tools.mjs` 8 条）：走 `flow_cli` 同款 spawn（`tools/cli.mjs:41-56`）。
   验收：13 个 `flow_*` 工具逐个 `--json` 对拍（同一输入 → 同一台账写入），G2/G3/G4 在 P3 之前必须先在 CLI 落地。
5. **P4 host-routes + host-session**（G5、G7）：面板指令投递与 aspect 整会话操作。
   验收：面板投递指令后 `flow instruction list --json` 可见；会话结束后 `flow aspect list --json` 无残留锁。
6. **P5 enforce / resume / presets**：只剩「宿主能力 + CLI 调用」两类；G9/G10 的服务调用保留在插件侧（它们不读台账）。
7. **P6 team**：只删 `readTeamBoard` 之外的 core 依赖（`teamStatusOf` 是纯投影，可 vendored；`reconcileLinks` 用 `state.tasks.teamLinks`）。

> 门禁口径（另一张卡负责翻矩阵）：本文的 76 条语句 = 债务基线，翻向后判「未登记即红、基线只许缩小」；本文每条缺口都给了可执行的验收命令，便于逐条销账。

## 6 附录：核对手法

| 断言 | 复算命令 | 本机结果 |
|---|---|---|
| 分母 76 处 / 21 文件 | `ops_grep({path:'packages/dsh-plugin', pattern:'core/'})` 后按「注释 / fork / import」分类 | 83 行 = 76 + 1 + 6；21 个文件有 import |
| 第二类绕开 | 同上，`pattern:'fork\(|execFile|spawn|import\('` 过滤指向 `core/lib`/`core/entry` | 仅 `host/state.mjs:160` |
| CLI 命令面 | `node --input-type=module -e "import('./packages/cli/lib/cli/contract.mjs').then(m=>console.log(m.commandKeys()))"` | 108 个命令键；SPEC 与之一一对应（契约测试 `test/cli-json-contract.test.mjs:214-233` 守「无漏登记 / 无幽灵形状」） |
| 形状稳定性 | `contract.mjs:1195 DATA_SHAPES`；`state` 顶层 `open:true`（`:1224-1227`） | 大多数命令是闭合形状，字段增删会被契约测试抓；但 `state`、`gate.rules` 三个分支（`:1456-1458`）、`exp.productize`（`:1336`）、`check.*` 的 `observed`（`:1288,1307`）都标了 `open:true`，**这些面的字段漂移不会被抓**，迁移后要补字段回归 |
| state 体量/延迟 | `node .../flow.mjs state --json --root . > /tmp/s.json` 后 `wc -c /tmp/s.json`；`date +%s%N` 包裹计时 | 43,566 B；204–236 ms |
| 进程内基线 | `node --input-type=module -e "import {buildSnapshot} from './packages/core/lib/state-snapshot.mjs'; ..."` | warm 52–66 ms；首跑 473 ms |

未纳入本文（留给其它卡）：门禁矩阵翻向与债务棘轮（T-20261202151302）、`host/state.mjs` 的 fork 迁移实现（T-20261202151307）。本文不改任何代码，也不动 `.agents/flow`。
