# CLI --json 契约（v1）

> 单一真源：`packages/cli/lib/cli/contract.mjs`（机器可读，含校验器）。
> 本文是同一份契约的**人类可读**版本；两边必须同步，契约测试 `test/cli-json-contract.test.mjs` 会抓漂移。
> 任务卡：T-20261112161101（重构⑤）。父卡：T-20261112154348（后端收敛为单可执行）。

## 0 这条契约管什么

用户定的边界是：**后端（唯一真源）通过 CLI 暴露 API，前端只通过 CLI 子进程 + `--json` 交互**，
不 import 后端代码、不读 `.agents/`。因此 `flow <command> --json` 的输出就是前后端之间唯一的接口，
它必须像协议一样冻结：形状稳定、版本可见、改动可审计。

本文只管**机器可读面**。人类输出（表格、中文摘要）不在契约内，可以随时美化 —— 见 §8。

## 1 信封

所有命令在 `--json` 下都往 stdout 写**恰好一行** JSON（无缩进、无附加文案），
stderr 只在极少数非契约场景出现（见 §8）。

成功：

```json
{ "schemaVersion": 1, "ok": true, "data": <命令各自的 data>, "warnings": [] }
```

失败：

```json
{ "schemaVersion": 1, "ok": false, "error": { "code": "usage", "message": "..." }, "warnings": [] }
```

| 字段 | 类型 | 语义 |
|---|---|---|
| `schemaVersion` | integer | 契约版本。**破坏性变更才 +1**；前端据此判断兼容性 |
| `ok` | boolean | 命令是否成功；普通命令与退出码 0 等价。**例外（本次契约变更）**：`gate run` 门禁失败时信封 `ok:true`（命令执行完成）、`data.ok=false`，但**进程退出码为 1**（不再用 exit 0 表达门禁失败） |
| `data` | 见 §4 | 仅成功信封；形状按命令登记，命令失败时**不出现** |
| `error` | object | 仅失败信封；`code` 是机器判据（见 §2），`message` 是人类文案 |
| `warnings` | array<string> | 恒为数组（可为空）；诊断只走这里，不写 stderr |

`error` 是**开放对象**：`check` 族在失败时额外带 `check` / `exitCode` / `stdout` /
`stderr` / `durationMs`（与成功 data 的同名字段一致），前端不该假设它只有 code/message。

## 2 退出码

成功/失败与退出码分开表达：`data.ok` 说业务结果，退出码说进程结果。**`gate run` 的失败语义（T-20261118 契约变更）**：`data.ok=false` + exit 1；`--step`/`--scope`/`--phase` 同规则；`--json` 仍为 `{ok:true,data,warnings}`，便于脚本读取步骤明细。

| 退出码 | 含义 | error.code |
|---|---|---|
| 0 | 成功。**`gate run` 门禁失败不用 0**：信封 `ok:true` + `data.ok=false`，进程退出码 1（T-20261118 契约变更） | — |
| 1 | 用法错误；`gate run` 门禁失败（`data.ok=false`） | `usage` / `check-failed` |
| 2 | 校验失败 | `invalid` / `conflict` |
| 3 | 未找到 | `not-found` / `terminal` |
| 4 | IO 或环境错误 | `io` |

`flow check ...` 复用同一组数字但语义按检查归一：
0 通过 · 1 检查失败 · 2 用法/配置错误 · 3 脚本或解释器缺失 · 4 启动/IO 失败（含超时）。

前端判据：**只看 `ok` 与 `error.code`，不要从 `message` 里解析语义**；
退出码用于进程级分支（比如 `flow task next` 的终态是 3，不是错误）。

## 3 契约版本与兼容性

- 当前版本：**`1`**（`CLI_CONTRACT_VERSION`）。
- **增字段**（含新增命令）= 向后兼容：旧前端忽略未知字段即可，但**必须**同步 `packages/cli/lib/cli/contract.mjs` 与本文，
  否则 `test/cli-json-contract.test.mjs` 立刻变红（未登记字段即失败）。
- **删字段 / 改名 / 改类型 / 去掉命令** = 破坏性变更：必须把 `CLI_CONTRACT_VERSION` +1，并重跑全部前端。
- 记录的 `schema` 字段（experiment=2、task=1、gate=1、heartbeat=1、decision=1）是**记录格式**版本，
  与 `schemaVersion`（契约版本）是两件事，不要混用。
- `schema:1` 的历史 experiment / task 记录只读，形状与本文登记的不完全一致；
  前端必须先看记录自己的 `schema` 再用对应解读（见 CONTRACT §3.1 / §3.2）。

## 4 逐命令 data 形状

形状是**纯数据**（JSON 可序列化），完整定义见 `packages/cli/lib/cli/contract.mjs` 的 `DATA_SHAPES` 与 `RECORD_SHAPES`，
也可用 `contractDocument()` 一次取全量。下面这张表由注册表生成，是命令面的索引。

「开放对象」= 允许未登记字段（只用于 core 自有载荷，已在契约里显式标注）；
其它对象都是**封闭**的：多一个字段就是违约。

### A 命令索引

| 命令 | data 顶层形状 |
|---|---|
| flow init | 对象（必填 root·created·warnings） |
| flow status | 对象（必填 root·name·initialized·contractSource·schema·store·counts·heartbeats·decisions·recent；可选 intents·status·health·remote —— health={level, findings[≤20], truncated}，--no-health 时省略；remote={bound, provider?, owner?, repo?, labels?, boundAt?, origin?, matchesOrigin?, tasks{linked,local,excluded}, error?}，未初始化时省略） |
| flow state | 开放对象（必填 ok·generatedAt·root·roots；面板状态快照载荷） |
| flow contract | 开放对象（必填 schemaVersion·surface·exitCodes·checkExitCodes·errorCodeToExit·checkErrorCodeToExit·envelope·records·commands·toolShapes·stageIds·stages·roles·dispatchRoles·workingStages·terminalStages·aggregateRound；stages 行=id·zh·actor·terminal·next[]（to·actor·key·back），roles 行=id·zh·stages[]） |
| flow aspect | 联合（list：aspects/locks/counts + 可选 source·swept ；acquire：{acquired,lock} 或 {acquired,holder,waitedMs}；renew：{renewed,lock} 或 {renewed,reason}，只给 `--session` 时 {session,renewed[]}（会话级，对齐 core 的 `renewAspectLocksForSession`）；release：{released,aspect,owner,forced?,reason?} 或 {released:false,reason}，只给 `--session` 时 {session,released[]}（会话级，只碰本会话的锁，不接受 --force/--reason/--by）；sweep：{root,dir,dryRun,released,kept}） |
| flow backup | 对象（必填 name·path·files·bytes·pruned） |
| flow doctor | 对象（必填 ok·root·findings；可选 consistency —— 规则互斥只读检测：scannedAt·conflicts[互斥对 id/pair/level/objectKey/subject/strength/source/rules/why/suggestion/observed]·undetermined[前提求不出]·sequenceSensitivity[C 类顺序敏感性，非互斥]·checked{pairs,rules,sourcesResolved}；warn 语义，不影响 ok/退出码，未初始化时省略） |
| flow exp list | 数组<记录 experiment> |
| flow exp show | 记录 experiment |
| flow exp tree | 数组<对象（必填 experiment 全字段·children）> |
| flow exp add | 记录 experiment |
| flow exp update | 记录 experiment |
| flow exp review | 对象（必填 id·verdict·branch·missing） |
| flow exp productize | 开放对象（必填 id·already） |
| flow exp cleanup | 对象（必填 id·cleanup·cleanupAt·changed） |
| flow exp rm | 对象（必填 id·removed） |
| flow task veto | 联合（主任务否决 `--reason`：{task,decision,created}——停在 analyzing 并另建 modify/delete 决策；子任务否决 `--target subtask`：{task,parent}——stage=done、notes 记 [removed]、不建决策；`--action answer --choice modify|delete`：{task,decision,applied}——applied=false 表示已无待办决策（幂等，不重复推进阶段）） |
| flow task list | 数组<记录 task> |
| flow task show | 记录 task + 可选 revision（16 位十六进制并发签名，用于 `task update --expected-revision`；薄卡额外带 derived={derived,stage,reviewPending,reviewMode}：阶段由 GitHub 事实派生） |
| flow task sync | 对象（必填 cards[]{id,before,after,reviewPending,url}·offline·changed；`flow task sync <id> [--pr <n>]` 或 `flow task sync --all`：薄卡拉 issue/PR/checks 事实写 lastKnown，逐卡 old → new，离线卡片不写盘计入 offline） |
| flow task note | 对象（必填 id·url·stage；评论发到 issue 评论区，本地不留副本） |
| flow task add | 记录 task（有项目绑定时写**薄卡**：id/remote/syncState/projectedFrom=remote/scope/acceptance/source/stage/owner + 系统时间戳；notes/analysis/review 不落本地，内容归 issue。--local 显式降级为厚卡并标 syncState=local-only；--review remote|manual|both 声明审查方式（缺省 remote）；--branch 用 line/<id> 开线且不写 source.line；--source-json 把捕获来源原样交给 core（`{kind,key,at,...}` 与 `{line:{branch,base}}` 可同时给，至少给一组；与 --branch 互斥，因为那条路径自己写 source.line）） |
| flow task update | 记录 task + 可选 revision（写入后的新签名；CAS 冲突时 exit 2 / `conflict`，磁盘不动） |
| flow task done | 记录 task + remoteCheck（必填记录；可选 issue{number,state,closed}、pr{number,state,merged}——无 remote 时两个键都省略） |
| flow task claim | 记录 task（追加一条 open claim 回执） |
| flow task release | 记录 task（关闭匹配 agent 的 claim 回执，可携带产物指针） |
| flow task dispatch | 记录 task + dispatch{role,owner,from,to,artifact} |
| flow task art | 联合（put：记录 task；list：数组<记录 artifact>；show：对象（必填 task·role·artifact·content）） |
| flow task dispatch-queue | 记录 task（写入一条未关闭工单） |
| flow task dispatch-ack | 记录 task（工单 ackedAt + 同批 open claim；可选 session/requester） |
| flow task dispatch-close | 记录 task（closedAt·outcome·reason?；任意 outcome 同批释放匹配 claim，--force 需 --reason 并写 claim note） |
| flow task analysis | 记录 task（追加 analysis[]；CLI 形态 `flow task analysis set`） |
| flow task review | 联合（追加本地 review[]：记录 task，CLI 形态 `flow task review set`；人工验证 `--manual-pass\|--manual-fail --evidence`：{id,url,verdict,stage,reviewPending}——记录落在 PR 评论，最后一条为准） |
| flow task dispatch-list | 数组<记录 dispatchOrder>（含 taskId·claim·round/attempt；可选 --stale/--orphan/--session） |
| flow config get | 对象（key·value（未设置 null）·revision）；key 支持 dispatch.auto / dispatch.presets / dispatch.presets.<role> |
| flow config set | 对象（key·before·after·revision·audit{at,actor,key,from,to,reason?}）；dispatch.presets 值为 JSON 对象，单角色值为 1–40 位字母数字连字符或空串 |
| flow config explain | 对象（key·value·source=project|legacy-config|settings|default）；presets 无值时 value=null·source=default |
| flow remote bind | 对象（必填 bound·binding{schema,provider=github|local,owner,repo,labels,boundAt}·path·verified；可选 warning —— verified=false 表示 --no-verify 强制绑定，warning 说明未验证） |
| flow remote unbind | 对象（必填 bound·removed·path；没有绑定 removed=false，不算错误） |
| flow remote status | 对象（必填 bound·path·binding·origin·matchesOrigin·tasks{linked,local,excluded}；可选 error。未绑定时 binding/origin/matchesOrigin 为 null，matchesOrigin=null 表示判不出） |
| flow trace summary | 对象（必填 total·tools·agents；每行 key·count·failed·failureRate） |
| flow trace record | 对象（必填 recorded·path·at·tool·status·session·agent·durationMs；可选 errorCode。行落 `.agents/flow/tool-trace.jsonl`，形状与宿主埋点同源；recorded=false 仅当 FLOW_TOOL_TRACE=0，并带 warning；`--error-code` 只允许配 `--status error`） |
| flow mode | 对象（mode）或 simple 跳过回执（skipped·mode·message） |
| flow new | 开放对象（simple 卡：id·title·created·goal·acceptance·evidence·sha·merged_at·branch·worktree·file） |
| flow done | 开放对象（simple 卡 + before·sha·state=done） |
| flow list | 数组（simple 卡 + state=active|pending-merge|done） |
| flow unit add | 对象（unit·aspects{covered,inherited,verdict,note}·semantics） |
| flow worktree new | 对象（name·branch·path·status·base·created_at；可选 card/cards/reused） |
| flow worktree adopt | 对象（worktree 对象 + adopted·alreadyRegistered·updated；把已存在但未登记的线登记进 worktrees.json，并给卡补 source.line；幂等——已登记只更新 base、不追加记录） |
| flow worktree list | 数组（worktree 对象 + present·ahead·dirty·cards·unmerged；可选 reason 只在被回收的登记上出现（如 directory-missing）；--stale 只列 `active` 且卡已 done 的活线并带 cardDone，merged/removed 不列） |
| flow worktree merge | 对象（worktree 对象 + merged_at·merge_commit·ahead·gates[]；合前门禁失败 exit 1） |
| flow worktree remove | 对象（worktree 对象 + removed·removed_at·branchDeleted） |
| flow worktree gc | 对象（必填 dryRun·candidates[]·cleaned[]·skipped[]；candidates 为 name·status·reason=merged|card-done|directory-missing·branch·path·ahead·dirty·cards，cleaned 行含可选 reason，skipped 为 name·reason·detail?；--dry-run 只列待清理清单，零写入。目录缺失且无未合流提交的登记只收成 removed+removed_at+reason=directory-missing，有未合流提交的只提示不动；cancelled 卡不算完成、不自动回收） |
| flow worktree config | 对象（naming=task|scope · manifest 路径） |
| flow unit list | 数组<记录 unit>（可选 --file/--module） |
| flow unit show | 记录 unit |
| flow unit verify | 对象（ok·units·files·written） |
| flow task link | 记录 task（--issue <n> 手动挂已有 issue：先读 issue，读不到不改卡；--team 挂团队板 id） |
| flow task unlink | 记录 task |
| flow task archive | 对象（必填 archived·candidates·days·cutoff·dryRun·locked；可选 closed —— archiveAfterDays=0 时 closed:true 且 cutoff 为 null） |
| flow task sweep | 对象（必填 olderThanHours·scanned·closed·skipped·dryRun·locked）；`closed` 是历史字段名，内容为本次直接归档（`archived`）的卡 |
| flow task prune | 对象（必填 dryRun·status[]·days·counts{matched,removed,kept}·removed[]·kept[]；可选 cutoff·audit·backup。removed 项为 id·status·created_at；kept 项多 reason=referenced|created-at-unreadable 与 refs[]（worktree 引用只认未 removed 且目录仍在的登记）。dryRun 缺省 true 时 removed 是「将被删除」清单且 counts.removed=0；apply 前强制 backup、审计写 .agents/flow/task-prune-audit.jsonl） |
| flow task normalize | 对象（必填 fix·dryRun·ok·issues·fixed·counts·remaining·longTitles·typeMap） |
| flow task next | 对象（必填 id·title·stage·stageZh·owner·terminal·actor·next·alternatives·acceptance） |
| flow task verify | 对象（必填 id·ok·executed·passed·failed·steps·verification；可选 skipped·repair） |
| flow task rm | 对象（必填 id·removed·cancelled；可选 purged·stage。默认撤销=cancelled，--purge 才 removed:true 并写审计） |
| flow gate list | 数组<记录 gate> |
| flow gate show | 记录 gate |
| flow gate add | 记录 gate |
| flow gate update | 记录 gate |
| flow gate enable | 记录 gate |
| flow gate disable | 记录 gate |
| flow gate rm | 对象（必填 id·removed） |
| flow gate run | 联合（记录 gateRun / 对象（必填 phase·runs·skipped·segments；可选 scope·docsOnly·skippedSteps·slowestSteps））；支持 --fast / --scope changed|full / --step <id> |
| flow gate logs | 数组<记录 gateRun> |
| flow gate install-hook | 对象（必填 hook·gitRoot·phase·installed·removed·changed·hooksPath —— hooksPath=core.hooksPath，null 表示 .git/hooks） |
| flow gate card-format | 对象（必填 ok·cards·issues；可选 warnOnly —— issues 每项含 id/code/message/fix；--warn-only 下发现问题也 exit 0） |
| flow gate docs-sync | 对象（必填 ok·issues·numericReport·checked —— issues 每项 code/file/line/name/fix；checked={files,commands,tools}；--warn-only 下发现问题也 exit 0） |
| flow gate seed-migrate | 对象（必填 changed·refreshed·inserted·gate·steps —— steps 为 precommit 的步骤 id 序列；--refresh-step <id> 必须配 --force） |
| flow heartbeat start | 对象（必填 heartbeat 全字段·stack·counts·team·capture·unfinished·recentCaptured） |
| flow heartbeat update | 对象（必填 heartbeat 全字段·stack·counts·team·capture·unfinished·recentCaptured） |
| flow heartbeat end | 记录 heartbeat |
| flow heartbeat list | 对象（必填 root·dir·items·counts·hiddenByVisibility·livenessEvidence·leaseSeconds） |
| flow heartbeat status | 对象（必填 active·liveness·reason·ageSeconds·livenessEvidence·leaseExpiresAt·record·taskStage·taskStageZh·session·sessionSource·supply；可选 provenance） |
| flow heartbeat rm | 对象（必填 session·removed） |
| flow heartbeat gc | 对象（必填 root·dir·removed·kept·dryRun·olderThanHours） |
| flow decision ask | 对象（必填 decision·created） |
| flow decision list | 对象（必填 items·counts） |
| flow decision show | 记录 decision |
| flow decision update | 记录 decision（补绑定全局门禁，写 gateHistory 留痕） |
| flow decision answer | 对象（必填 decision 全字段；否决自动应用**失败**时追加 vetoApplied:false·vetoWarning，成功时不追加） |
| flow decision withdraw | 记录 decision |
| flow decision gc | 对象（必填 removed·kept·dryRun） |
| flow instruction list | 对象（必填 items·unreadCount；items 每项 id·at·text·cardId?，按 at 倒序，前 3 条即最近未读摘要） |
| flow instruction ack | 对象（必填 acked·unreadCount；--id 未命中 exit 3，--all 归档全部） |
| flow instruction add | 对象（必填 id·at·text·actor·delivery·deduplicated·unreadCount；可选 cardId。delivery=inbox|deduplicated：同正文+同卡仍在未读队列即判重、返回既有 id 并记一条 deduplicated 审计；投递到活会话是宿主能力，CLI 不声称） |
| flow desc status | 对象（必填 established·name·semantics·files·modules·missingSemantics·plans·described·enabled·enforce） |
| flow desc build | 对象（必填 created·updated·unchanged·pruned·warnings；可选 backup·backupSkipped·semanticsPreserved·semanticsReset） |
| flow desc show | 联合（对象（必填 counts·files） / 描述文件记录（--path 命中，直接返回记录本身） / 对象（必填 path·record） / 对象（必填 graph）） |
| flow desc set | 联合（对象（必填 schema·name·semantics·revision·generated_at·updated_at·counts） / 开放对象（必填 records·changed）） |
| flow desc plan | 联合（开放对象（必填 plan·amended；--rebase 追加 rebased·note） / 开放对象（必填 files） / 对象（必填 plan·amended·ok·accepted·synced·warnings，--accept-current 回执）） |
| flow desc apply | 对象（必填 plan·applied·warnings） |
| flow desc render | 联合（对象（必填 checked·markdown） / 对象（必填 checked·path·bytes）） |
| flow check list | 对象（必填 checks） |
| flow check staged | 对象（必填 check·exitCode·stdout·stderr·durationMs） |
| flow check release-baseline | 对象（必填 check·exitCode·stdout·stderr·durationMs） |
| flow check state | 对象（必填 check·exitCode·stdout·stderr·durationMs） |
| flow check doc | 对象（必填 check·exitCode·stdout·stderr·durationMs） |
| flow check decisions | 对象（必填 check·exitCode·stdout·stderr·durationMs·open·blocking·failed） |
| flow check experiments | 对象（必填 check·exitCode·stdout·stderr·durationMs·enabled·checked·legacy·failed·warnings） |
| flow check tasks | 对象（必填 check·exitCode·stdout·stderr·durationMs·ok·counts·issues·typeMap） |
| flow check description | 对象（必填 check·exitCode·stdout·stderr·durationMs·mode·counts·failed·warnings） |
| flow check issue-drift | 对象（必填 check·exitCode·stdout·stderr·durationMs·scanned·drift·errors；drift 元素为 id·number·field=state|title·local·remote，errors 元素为 id·number·kind·message） |

**`flow task update --commits a,b`**：逗号分隔的短 sha 列表，写回任务记录的 `commits` 数组
（与 `flow exp update --commits` 同义；`--commits ""` 清空为 `[]`）。这是参数说明，不改任何 data 形状。

**`flow task update --expected-revision <16hex>`**：任务记录的并发保护（CAS），与
`flow config set --expected-revision` 同语义。取值来自 `flow task show <id> --json` 的
`data.revision`（整条磁盘记录的 sha256 前 16 位，读时投影、不落盘）；记录在读取后已被并发
修改时不写入，exit 2 且 `error.code='conflict'`，按提示重新 show 后用新 revision 重试。
传了但为空/非法同样 exit 2（`invalid`）；不传则行为与旧版一致（无条件写）。

**`flow contract --json`（G6，T-20261202161503）**：只读导出面，插件只经 CLI 取内部常量。
在 `contractDocument()`（`schemaVersion`/`surface`/退出码表/`envelope`/`records`/`commands`/`toolShapes`）
之上追加两张真源投影表：

- `stages[]`：`{id, zh, actor, terminal, next[]}`，`next[]` 每条边是 `{to, actor, key, back}`
  （`key` 无关键字边时为 null；`back=true` 是唯一的回退边 `reviewing → queued-implementation`）；
  `stageIds[]` 是工作流顺序的阶段 id 列表，`terminalStages[]` 是终态集合。
- `roles[]`：`{id, zh, stages[]}`，另有 `dispatchRoles`（阶段 → 派工角色）、`workingStages`
  （派工入口 → 插件写的工作阶段）与 `aggregateRound`（汇总轮标记）。

阶段表与角色表的真源分别是 `packages/core/lib/stage.mjs` 与 `packages/core/lib/dispatch.mjs`，
本命令只做投影、不复制常量；`contractDocument()` 保持纯数据（不 import core）。

**`task.claim` / `task.release` 的 data 形状**（`--json`）：都是写入后的记录 task。
claim 追加一条 open 回执 `{kind:'claim', role, agent, session?, from, to, at}`，有 `--session` 时同时把
`owner` 写成该会话；release 关闭同一 agent 的最后一条 open claim，补 `closedAt` 与 `outcome`
（`ok|aborted`），可选 `--reason` 写 `note`。退出码：成功 0；参数/互斥/阶段门非法 2（`invalid`）；
任务不存在 3（`not-found`）。

**`task.art` 的三种形状**（`--json`）：`put` 返回写入后的记录 task（`artifacts[]` 追加一条指针）；
`list` 返回该卡产物指针数组（可按 `--role` 过滤）；`show` 返回 `{task, role, artifact, content}`
（content 是报告正文，文件缺失时为 `''`）。每卡每角色只保留最近 3 条指针（正文文件不删）。

**`task.verify` 的两种形状**（`--json`）：

- 有可执行验收项（`cmd:<shell>` / `gate:<id>`）：`{id, ok, executed, passed, failed[], steps[], verification, repair}`，
  `failed` 是 `"<kind>:<target>"` 字符串数组，`steps[]` 每项带 `repair`（重跑命令），
  `gate` 步骤跑不起来时额外带 `error{code,message}`；全通过时 `repair` 为 null。
  验收失败 = 命令失败：退出码 1、`error.code='check-failed'`，明细挂在 `error.verification`（与成功 data 同形）。
- 没有可执行验收项：返回 `{id, ok:true, executed:0, passed:0, failed:[], steps:[], skipped:'no-executable-acceptance', verification:null}`，
  不跑命令、不写回执 —— 静默成功比失败更危险，所以显式给 `skipped`。

**`status.intents`（未完成 saga intent，T-20261112183138-02）**：仅当 `data.initialized===true` 时出现，
是可选项（可缺席，**从不为 null**）。读不到时整键缺席并在顶层 `warnings` 里给 `intents-unavailable: ...`
（「读不到」与「很干净」必须可区分）。形状：
`{ open: number, items: [{ id, kind, target, steps[], done[], missing[], updated_at: string|null }] }`；
`open` 是在途（state=open）intent 总数，`items` 最多 10 条、按 `updated_at` 倒序，
`missing = steps - done`。派工这类多步写（spawn → 写回执）崩溃后，这是唯一线索，所以必须可读。

`flow desc ...` 的载荷里有 core 自有的记录/骨架（`plan`、`record`、`records`、`files`），
它们被登记为**开放对象**：契约保证外层字段，内层按 CONTRACT §3.7 的记录格式演进。
描述模块当前 `description.enabled=true`；`desc ...` 的 `plan`/`record`/`records`/`files` 是 core 自有载荷，不阻塞其它工作。卡推进到 `queued-implementation` / `queued-review` / `done` 必须按 `CONTRACT.md` §3.7 的 `DESCRIPTION_STAGE_POLICY` 单表走 `flow desc plan` / `flow desc apply`，`done` 另需 `flow gate run tests` 的绿记录，否则阶段门以 `invalid` 拒绝。

simple 三命令另有同构插件工具 `flow_new` / `flow_done` / `flow_list`，返回 data 与 CLI `--json` 完全一致（同一个 `packages/core/lib/simple/cards.mjs`），供无 bash 的会话使用。

## 5 记录形状

### B 记录形状（必填 / 可选）

**experiment** — 必填：schema、id、title、hypothesis、direction、expected、primaryMetric、falsify、stopLoss、guardrails、windowDays、factor、parent、scale、status、measured、metrics、commits、notes、learned、cleanup、cleanupAt、productizedAt、productizeGate、created_at、updated_at

**task** — 必填：schema、id、title、status、parent、owner、scope、acceptance、checkpoints、commits、notes、created_at、updated_at；可选：type、stage、done_at、archived_at、experiment、team、source、veto、decision、verification、remote、syncState、projectedFrom、reviewMode、lastKnown、revision（读时投影的并发签名，不落盘）

**task.remote** — 必填：provider、owner、repo、number；可选：issue（issue 编号）、pr{number,state,checksConclusion,mergedAt}（关联 PR 投影：**merged 只由 mergedAt 判定**，不看 state）

**task.lastKnown** — 可选字段（未同步时缺省）：issueState、prState、mergedAt、syncedAt、hasAnalysisComment、checksConclusion、manualReview{verdict=pass|fail,at}；是派生阶段的唯一输入

**gate** — 必填：schema、id、title、phase、scope、enabled、steps、created_at、updated_at；可选：allowUnknownExpect、kind、mount、failFast、description、lastRun（`scope=global` 是插件内置模板，项目只能新增 `project` 门禁）

**gateStep** — 必填：id、run、expect、timeoutSeconds；可选：kind

**gateRun** — 必填：gate、title、started_at、finished_at、durationMs、ok、steps；可选：kind、mount、failFast、segments、skippedSteps、slowestSteps、scope、docsOnly（步骤被跳过时 step 带 skipped/reason；超时失败带 timeoutHint；tests 步骤另带 status/exitCode/logPath/failedCases，完整输出落 .agents/flow/gate-logs/<gate>-<step>-<ts>.log）

**heartbeat** — 必填：schema、session、agent、goal、task、claims、status、turn、last_action、started_at、updated_at、ended_at、host、stats；可选：title、boot_id、pid、pid_start、branch、worktree、provenance（判活证据、分支来源与供给来源，有值时才出现）

**heartbeatItem** — 必填：file、session、agent、legacy、hidden、goal、title、task、claims、status、last_action、started_at、updated_at、ended_at、ageSeconds、stale、turn、stats、mtime、liveness、reason、livenessEvidence、leaseExpiresAt、taskStage、taskStageZh；可选：branch、worktree、provenance、pid（branch/worktree/provenance 只在有值时出现，pid 旧记录为 null；started_at/updated_at/ended_at/turn/stats 可为 null）

**decision** — 必填：schema、id、question、kind、rationale、options、recommendation、default、status、blocks、affects、supersedes、answer、answered_at、withdraw、superseded_by、fingerprint、asked_at、created_at、updated_at、asked_session、asked_turn

**statusBlock** — 必填：stack、counts、team、capture、unfinished、recentCaptured

补充约定（形状之外的类型语义）：

- `cleanup` 的三个数组各 ≤20 项，空数组 = 该类无清理项；`cleanupAt` 为 ISO 时间戳或 null。
- `metrics` 是自由指标表（对象，键名由实验决定，值为数字/字符串）。
- `task.stage` 与 `task.type` 可为 null/缺省（legacy 记录、刚建的 draft）；状态机见 CONTRACT §3.2.1。
- **薄卡阶段派生（M4 / T-20261202131547）**：`projectedFrom=remote` 的卡**不自维护 stage**，阶段由
  `remote.pr`+`lastKnown` 派生（纯函数 `packages/core/lib/tasks/stage-derive.mjs`），取值只有
  `created|analyzing|implementing|reviewing|done|cancelled`。规则：PR merged → done（最高优先，
  issue 仍 open 也是 done）；issue closed 且无关联 PR → cancelled；PR 未合并时 checks 未结束 →
  implementing，checks 已结束/失败/有 review 请求 → reviewing；无 PR 时 issue open + 有分析评论 →
  analyzing，否则 created。`reviewing` 下另派生 `reviewPending: [remote|manual]`：remote = checks
  未绿/有待 review；manual = `reviewMode` 含 manual 且 PR 评论最后一条 `flow:manual-review=pass` 才清空。
  薄卡的 `stage` 由 core 拒写（`task update --stage` 会拒绝）；收口事实记在 `syncState=closed`。
- `gate.scope` 取 `global|project`（缺省 project）：`global` 由插件模板提供，未初始化项目也能列出并运行；
  项目只能把全局门禁在契约 `gates.disabled.<id>` 里禁用（必须写 reason ≥ 4 字），不能删除或改 scope。
- `gate.kind` 取 `structure|behavior`；`gate.mount.level` 取 `layer|module|feature|aspect`，
  且 `behavior` 只准 `mount.level=feature`；`mount.target` 在 module/aspect 层必填。
- `gateRun.segments` 是结构/行为两段各自的计数（`{kind,total,passed,failed,ok,steps}`）；
  `gate run --phase` 的批量载荷另带顶层 `segments`（结构/行为各 `{gates,failed,ok}`）。
- `heartbeat.livenessEvidence` 是判活依据（`pid` / `ttl` / ...），`leaseExpiresAt` 是租约到期时刻。

## 6 契约测试与「自证有效」

`test/cli-json-contract.test.mjs` 做五件事：

1. 在一次性项目里**真实执行** SPEC 里的每一条命令（`packages/cli/bin/flow.mjs` 的 SPEC 是参数真源），
   校验信封 + data 形状；
2. 断言 SPEC ↔ `DATA_SHAPES` ↔ 文档三方**一一对应**（漏登记、幽灵形状都红）；
3. **自证**：对真实的 status/task 输出做改名、加字段、改类型、改枚举、改版本号，
   校验器必须报错 —— 证明这套测试真的会因为字段变动变红；
4. `--json` 只吐单行 JSON、stderr 为空；
5. 文档与 `contractDocument()` 与注册表一致。

新增/修改命令时的操作顺序（别反）：

1. 改实现（`packages/cli/lib/cli/*.mjs` 或 core 的返回值）；
2. 同步 `packages/cli/lib/cli/contract.mjs` 的形状表；
3. 同步本文 §4 / §5；
4. 跑 `node --test test/cli-json-contract.test.mjs`，红了就按报错路径改；
5. 全量 `node --test test/` 与 `node packages/cli/bin/flow.mjs gate run precommit`。

## 7 前端接入建议（dsh-web / dsh-tui / 其他平台）

1. 只用 `spawn(flow, ['--root', root, ...args, '--json'])`，不要 import 后端、不要读 `.agents/`；
2. 解析 stdout 的**第一行** JSON，校验 `schemaVersion===1`（不认识就降级到只读/提示升级后端）；
3. 业务分支看 `ok`，错误分支看 `error.code`；
4. 退出码只用于进程级判断（尤其是 `task next` 的 `terminal` → 3）；
5. `warnings` 展示在「诊断」区域，不要当错误。

## 8 `--json` 与人类输出的分工（硬规则）

- `--json` 只服务机器：**永不**为了好看改形状、加装饰、分多行、掺中文提示；
- 默认输出（无 `--json`）可以随便美化：表格列宽、中文摘要、颜色都行；
- 两套输出必须来自同一份数据（命令的返回值），不允许各算一遍；
- 因此「把工具输出改成中文可读文本」这类美化（T-20261112151914 的 `renderToolText`）**只能改默认输出**，
  不许动 `--json` 的 data 形状。契约测试会在形状变动时红。

## 9 工具面形状（**不进** `--json` 信封）

用户边界把契约面定为 CLI，所以下面这些字段**不在**上面的命令表里；但它们同样被前端/日志消费，
统一登记在此，避免「某一侧的字段没人管」。消费方必须知道：它们来自宿主插件工具（`flow_*`），
不是 `flow <cmd> --json` 的 data。

### 9.1 `flow_task dispatch` / 自动派工的结果

`dispatch` 是工具结果里的兄弟字段（`{root, task, dispatch}`），不是任务记录字段，也不出现在任何 CLI data 里。
成功派工：

```text
{ childId, role, provider, model, degraded?, from, to, aspect?, auto? }
```

自动派工失败（台账已写成功，调用方决定重试）：`{ auto:true, ok:false, code, error }`。

**`dispatch.aspect`（T-20261112183138，additive）**：只有该次派工经过 aspect 占用逻辑时出现，
是可选键、**从不为 null**：

```text
{ aspects: string[], acquired: string[],
  pending: Array<{ aspect: string, holder: string|null, waitedMs: number|null }>,
  skipped?: 'no-session' | 'no-aspect-overlap' }
```

- `aspects`：任务 `scope.allow` 命中的全部 aspect（按 id 字典序）；`acquired`：本次真的拿到的；
- `pending`：没拿到（被别的**活**会话占着）的 aspect + 占用方 + 等待毫秒；**非空不阻断派工**（裁定 6），
  warnings 里会给 `aspect-pending: <aspect>（占用方 <session>）等不到锁，按裁定 6 放行派工`；
- `skipped`：`no-session`（派工没有会话 id）/`no-aspect-overlap`（scope.allow 为空或不命中，no-op）。

### 9.2 aspect 锁投影（`flow aspect list` 的 `locks[]` 行同源）

`{aspect, title?, files[], owner{session,pid,host,acquired_at,renewed_at,ttl_seconds}, waiters[], state, releasable, reason, evidence, leaseExpiresAt, ttlSeconds, updated_at}`；

`title` 是可选键：定义投影带了 title 的版本会下发它，当前 `projectLock` 不下发（面板用 `aspects[]` 按 id 关联），两种投影都必须能读。
`state` 取 `held|dead|foreign|expired`，`releasable` 是「可以被清扫」的唯一判据。

## 9.9 人类输出与 --json 的分工（T-20261115194843）

- **人类输出（默认）**：列表每项一行摘要 + `共 N 条`；超过 `--limit`（默认 40）只显示前 N 条并提示 `… 仅显示 x/N 条；--json 查看全量`；`--verbose` 展开全量。sha256 只显示前 12 位 + `…`。
- **`--json`（机器契约）**：字段与内容完全不变，不受 `--limit/--verbose` 影响；同一对象内不重复投影（记录只出现一次，摘要字段由视图投影，不嵌 full 记录）。
- 单条详情超过 20 行时人类输出折叠为摘要；要看完整记录用 `--json`。
- 统一开关走全局 flag：`--limit N`、`--verbose`；各命令不再自造分页参数。

## 10 变更记录

| 契约版本 | 日期 | 变更 |
|---|---|---|
| 1 | 2026-12-02 | G2+G3+G4+G5+G7（T-20261202171525 / feat）：补齐插件只经 CLI 连接还缺的五个面。**G2** `flow task add --source-json`（形状与 core 的 `task.source` 同形：`{kind,key,at,…}` 与 `{line:{branch,base}}` 可同时给、至少一组，与 `--branch` 互斥；薄卡同样投影 source）；**G4** 新增 `flow task veto`（`--target task|subtask`、`--action veto|answer`，对齐 core `vetoTask`/`vetoSubtask`/`applyVetoAnswer`）；**G3** 新增 `flow trace record`（工具留痕写入面，行形状与宿主埋点同源，复用 core 的 appendToolTrace）；**G5** 新增 `flow instruction add`（投递收件箱 + 审计，幂等判据与 HTTP 路由同一条）；**G7** `flow aspect renew|release` 支持只给 `--session` 的会话级语义（对齐 `*ForSession`）。纯增命令与可选字段，schemaVersion 不变；当前 113 条 |
| 1 | 2026-12-02 | 线 line/plugin-cli-p0 再次合入 main（B5 T-20261202162544 删 `gate rules` ∪ T-20261202161503 G1+G6 ∪ T-20261202131547 M4）：`gate.rules` 已随 B5 删除，命令面并集 = `contract` + `task.sync` + `task.note`，parity 表与本文计数对齐实测值；当前 110 条 |
| 1 | 2026-12-02 | B5 删 rules 受控文件留痕（T-20261202162544 / refactor）：移除 `flow gate rules` 命令与 `flow_gate.rules` 动作、`rule-guard.json` 基线读写、precommit 的 `rules` 步与 doctor 的 `rule-guard` 检查项。纯删命令，schemaVersion 不变；当前 109 条 |
| 1 | 2026-12-02 | M4 薄卡阶段派生（T-20261202131547 / feat）：薄卡（`projectedFrom:remote`）不再自维护九段状态机，阶段由 GitHub 事实派生（`remote.pr`+`lastKnown`+`reviewMode`，纯函数 `packages/core/lib/tasks/stage-derive.mjs`），取值 `created\|analyzing\|implementing\|reviewing\|done\|cancelled`；新增 `flow task sync <id> [--pr <n>] \| --all`（拉 issue/PR/checks 事实写 lastKnown，逐卡 old → new，离线一字不写）、`flow task note <id> --text`（评论落 issue，本地不留副本）、`flow task review <id> --manual-pass\|--manual-fail --evidence`（人工验证落 PR 评论 `flow:manual-review=pass\|fail`，同 PR 以最后一条为准）；`task add --review remote\|manual\|both` 显式声明审查方式（缺省 remote，不按关键词猜）；`task done` 对薄卡要求在线核对 + PR merged + 含 manual 的卡人工验证 pass（否则 exit 4，卡一字不动）；`task show` 追加 `derived{stage,reviewPending,reviewMode}`；`worktree new --card` 省略 `<name>` 时按卡号派生命名，薄卡 `task add --branch` 用 `line/<id>` 开线且不写 `source.line`。纯增命令与可选字段，schemaVersion 不变；当时 110 条 |
| 1 | 2026-12-02 | G1+G6（T-20261202161503 / feat）：`flow task update` 增 `--expected-revision <16hex>`（CAS，冲突 exit 2 / `conflict`；`task show`/`task update` 的 data 追加可选 `revision`，`task show` 是唯一读入口）；新增 `flow contract --json` 导出契约表 + 阶段表（`stageIds`/`stages`/`terminalStages`）+ 角色表（`roles`/`dispatchRoles`/`workingStages`/`aggregateRound`），供插件只经 CLI 读取。纯增命令与可选字段，schemaVersion 不变；当前 109 条 |
| 1 | 2026-12-02 | `flow worktree gc` 回收目录缺失的幽灵登记（T-20261202120340-02 / fix）：目录缺失且无未合流提交 → 登记改 `removed` + `removed_at` + `reason=directory-missing`，有未合流提交仍只提示；`task prune` 引用索引不再把 `removed` 或目录缺失的登记当活引用；worktree 形状与 gc cleaned 增可选 `reason`，gc candidates reason 增 `directory-missing`。纯增可选字段，schemaVersion 不变；当前 108 条 |
| 1 | 2026-12-01 | M3 远程绑定（T-20261201233719 / feat）：新增 `flow remote bind|unbind|status`（写 `.agents/flow/remote.json`，gitignore 内；默认从 origin 推导 owner/repo，`--repo` 覆盖，`--adapter local` 支持无远程仓；绑定前跑可达性探针，`--no-verify` 强制绑定但带 warning）；`flow status` 追加可选 `remote`（绑定投影 + 已链接/本地计数，排除 archived/cancelled）；`flow doctor` 追加 `remote-binding` 一项（绑定与 origin 不一致 warn）；`task add` 在有绑定时默认走远程并写**薄卡**（`projectedFrom:'remote'`，字段白名单见 CONTRACT；notes/analysis/review 不落本地），`--local` 显式降级为厚卡（`syncState:'local-only'`，TASK.syncState 增该值）；`task link <id> --issue <n>` 手动挂载；`gate card-format` 对 remote 卡跳过 analysis/review 内容检查并在输出标注 `skipped(node=remote)`（data 追加可选 `skipped`）。纯增命令与可选字段，schemaVersion 不变；当前 108 条 |
| 1 | 2026-12-01 | 新增 `flow task prune [--status draft,cancelled,archived] [--older-than DAYS] [--dry-run|--apply] [--force]`（T-20261201233926 / feat）：物理清理过期任务卡（默认 dry-run、apply 前强制 backup、非终态一律拒绝、被引用默认跳过、审计 jsonl、doctor 只读提示）；插件工具面登记为 `absent`（破坏性，不经 flow_cli）。纯增命令与可选字段，schemaVersion 不变；当前 105 条 |
| 1 | 2026-11-29 | M2-lite（T-20261129212045 / feat）：新增 `flow task done <id> [--pr <n>]`（无 remote 等价于 `task update --stage done`；有 remote 先校验远端——issue 未关就 REST 关闭、`--pr` 要求 `merged=true`，离线/凭据/未合并一律 exit 4，校验失败不放行），data 为记录 task + 可选 `remoteCheck{issue,pr}`；新增内置检查 `flow check issue-drift`（只读，报 `drift <T-id> #<n>: <字段> local=… remote=…`，有漂移 exit 1、远程读不到 exit 4，不改卡）。纯增命令与可选字段，schemaVersion 不变；当前 104 条 |
| 1 | 2026-11-29 | 删除 M1 的离线缓冲（T-20261129202339 / refactor）：移除离线同步命令与其 pending outbox、幂等重放、失败分桶（任务推进必须在线，本地不缓存）。`task add --remote` 改为**直接建 issue**：建成后把 `remote{provider,owner,repo,number}`+`syncState:'linked'` 写进卡；离线/凭据失败 exit 4 并回滚本卡（不写 pending）；issue 建成但写卡失败 → 关闭该 issue 并评论说明，绝不留下孤儿 issue。纯删命令，schemaVersion 不变；当前 102 条 |
| 1 | 2026-11-29 | 任务真源搬到远程 issue 的传输层（T-20261129191458 / M1）：`task add/list/show` 增可选 `--remote/--adapter/--repo`（opt-in，默认行为不变）；记录 task 追加可选 `remote`/`syncState`。纯增可选字段，schemaVersion 不变（**其中离线同步命令与 pending 缓冲已由 T-20261129202339 删除**） |
| 1 | 2026-11-28 | `flow desc build` 三守卫（T-20261128131947）：非主工作树拒绝、剪枝/清空语义前自动 backup（`--force` 跳过并显著提示）、语义只填不改（`--reset-semantics` 才重置且强制先备份）。纯增可选字段 backup/backupSkipped/semanticsPreserved/semanticsReset，schemaVersion 不变 |
| 1 | 2026-11-28 | `flow worktree adopt`（T-20261128085512）：登记既有分支、幂等（重复登记只更新 base，不追加记录），形状为 worktree 对象 + adopted/alreadyRegistered/updated；`TASK.source` 形状拆成 union（捕获来源 / 建卡 git 绑定 `line={branch,base}`）。纯增命令与可选字段，schemaVersion 不变；当前 102 条 |
| 1 | 2026-11-21 | `flow doctor` 追加可选 `consistency` 段（T-20261121181318 规则互斥只读检测：A/B 在 conflicts、C 在 sequenceSensitivity，undetermined 表示前提求不出；warn 语义，不改变 ok/退出码）。纯增字段，schemaVersion 不变 |
| 1 | 2026-11-18 | 三模落地（`packages/core/lib/modes/index.mjs`，a826709）与 `flow gate docs-sync`：文档里的命令/工具名以真源为准、模式名必须落在 `MODES`、precommit 步数声明须与种子一致；当前 101 条（以 `commandKeys()` 输出为准） |
| 1 | 2026-11-16 | 登记 `flow gate card-format`（卡结构 warn 模式）与 `flow gate seed-migrate`（card-format 步骤增量迁移，--refresh-step 收敛错误 run）；条数以 `node -e "import('./packages/cli/lib/cli/contract.mjs').then(m=>console.log(m.commandKeys().length))"` 输出为准 |
| 1 | 2026-11-15 | 两线合并：T-20261115195135-02 新增 `flow worktree gc`（回收已合流/卡全 done 的树，`--dry-run` 只列清单）与 `flow worktree list --stale`，worktree 形状追加 cards/unmerged/cardDone；T-20261115110334 新增 `flow instruction list/ack`（与 HTTP ack 共用 `packages/core/lib/instructions.mjs`，审计 actor=cli/panel）。纯增命令与字段，schemaVersion 不变；当前 95 条 |
| 1 | 2026-11-12 | 首次冻结：信封 + schemaVersion + 全部命令（当前 101 条）的 data 形状 + 记录形状 + 退出码表 + 契约测试（T-20261112161101）；同日并入 `state`（前端快照）与 `gate rules`（规则防篡改） |
