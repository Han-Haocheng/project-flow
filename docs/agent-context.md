# 代理共享上下文：跨任务不变量

> 面向：在本仓库并行工作的所有会话——中心（maintainer）、分析者、实现者、审查者、只读审计。
> 本文只写**跨任务共享的不变量**：领域与写域、门禁与基线、交接协议、纪律。任务目标与进度属于 `.agents/flow` 台账与任务书，不在本文复制；任何单卡状态都不应写进这里。
>
> 真源优先级：用户当次指令 > 全局/项目 `AGENTS.md` > `docs/module-domain.json`（写域）> `CONTRACT.md`（行为契约）> 本文件（协议索引）> `skills/` 操作手册。本文与更高优先级的真源冲突时，以更高优先级为准，并回头修本文。

## 1 领域与写域

### 1.1 写域的唯一真源

- `docs/module-domain.json` 是**机器真源**；`docs/module-boundaries.md` 是人的读法，不抄全量数据。
- 判定一个改动「属于某模块」只看三条：文件在该模块的 `owns`（精确路径或 `dir/` 前缀）；文件在 `shared` 且改动落在登记给该模块的 `sections` 内；测试文件列在该模块的 `tests` 里。其余一律 `FOREIGN`，`check` 退出 1。
- 日常核对命令：

  ```bash
  node scripts/module-domain.mjs matrix                      # 各模块 owns/shared/tests 计数
  node scripts/module-domain.mjs owners --files a.mjs,b.mjs  # 这批文件属于谁
  node scripts/module-domain.mjs verify                      # 锚点/归属/幽灵检查（提交前必跑）
  ```

- `sections` 是**一字不差的行锚点**（`from`/`to`，`to: null` 表示到文件末尾），必须存在、唯一、顺序正确。追加内容放段尾，不移动锚点行；**新增区段先改 JSON、跑 verify，再动代码**。
- 共享文件（`shared`）没有登记区段 = 整文件可改，verify 判红；每个顶层区段也必须至少被一个模块引用（孤儿区段同样是红）。
- **依赖方向分层是另一条正交轴**：控制层 / 逻辑层 / 数据访问层 / 存储层的定义、依赖矩阵、钩子挂载点与违规判定口径见 `docs/module-boundaries.md` 的四层章节。它与本节写域不互相替代——写域答「改动归谁」，分层答「谁能 import 谁」；判定档位只有三档（静态可查 / 运行期可查 / 无法判定）。

### 1.2 aspect 不是写权

- `aspect` 是横切关注面：一句话不变量 + 复核角色 + 文件清单，用来回答「改它要通知谁」。
- aspect **不参与越界判定**，也**不是审批闸**；不得用 aspect 决定「这个文件我能不能改」，更不得把 `ownerRole` 当放行条件。
- aspect 锁（`flow aspect list|acquire|renew|release|sweep`，状态存 `.agents/aspect-locks/`）是**占用登记 + 租约**，不是第二套写权：它只防止同一个 aspect 被两个会话同时改。占用方的租约到期即视为放弃，即使进程还活着；长于默认租约的工作必须持续续租（宿主在 `turn-stopping` 会为本会话持有的锁续期），结束或放弃时释放（判活优先级与 claims 的差异见 `CONTRACT.md` §3.5.1）。

### 1.3 台账与派生数据

- `.agents/flow/` 是运行期台账（任务/实验/门禁/决策/心跳），**不入 git**，是这些领域的唯一权威值。Team 板/TUI 面板只是执行视图，状态与 commits 以台账为准，禁止双写。
- `.agents/description/` 是**派生数据**（文件图、模块图、语义、计划），只能经 `flow desc build` / `flow desc set` 写；**禁止手改目录内 JSON**。新增/删除顶层声明或改模块后先 `flow desc build`，语义（文件/模块）仍由人写。
- `.agents/reports/` 是交接产物目录（见 §3），与台账同属 `.agents/`，不进 git、不进 module-domain 扫描。

## 1.1 面板指令 inbox（Lead 每轮协议）

- 面板指令只投递、不执行：优先会话注入（delivery=session），否则写 `.agents/flow/inbox/`（delivery=inbox）。
- **Lead 每轮先执行 `flow instruction list --unread`（或看 `payload.inbox.suggestedCommand`），按对话协议逐条处理后执行 `flow instruction ack --id <I-id>`；多条待归档可用 `--all`**；归档后 `unreadCount` 递减。
- ack 会把文件移到 `inbox/archive/`，审计写入 `instruction-audit.jsonl`（delivery=ack，CLI 的 actor=cli、HTTP 的 actor=panel）；两条入口共用 `packages/core/lib/instructions.mjs` 的同一归档实现。
- 面板仍有 `POST /api/project-flow/instruction/ack`（id 或 all:true）作为宿主侧逃生口；CLI 是会话/脚本的消费面，不要求会话直连 HTTP。

## 1.2 运行模式（三模；旧 runtime.mode 已废弃）

模式由 `packages/core/lib/modes/index.mjs` 的 `resolvePluginMode({root})` 判定，三模：`uninitialized` / `simple` / `multi`（详见 `docs/modes.md`）。

旧 `flow.json` 的 `runtime.mode`（off/single/multi）**已废弃**，只作只读别名映射：`off → uninitialized`（只读）、`single → simple`、`multi → multi`；缺字段按 `multi`。

- 查看：`flow mode`（输出 mode / source / reason / capabilities）。
- 切换：`flow mode set simple|multi`（`uninitialized` 先 `flow init`）；不要再用 `flow config set runtime.mode`。
- 能力差异、失败提示与回退见 `docs/modes.md`。

## 1.3 四角色工作流（2026-11-18 冻结）

四种固定角色 = 四个预设；派工按阶段由 `flow task dispatch --role analyzer|implementer|reviewer` 自动选 preset，不手工挑。
`pf-worker` 保留为 `pf-implementer` 的**别名**一个版本周期（不删，避免现有派工断档）。

| 角色 | 预设 | 阶段 | 工具面 | 技能 | 交接 |
|---|---|---|---|---|---|
| Lead | `pf-lead` | 全部（只建卡/派工/裁决/收口） | flow_status flow_task flow_gate flow_exp flow_decision flow_heartbeat flow_new flow_list flow_done read glob grep todo_write send_message list_agents ask_user_question；禁 bash/run_code/write/edit | `skills/role-lead.md` | 派工给 analyzer/implementer/reviewer；收口后向用户汇报 |
| Analyzer | `pf-analyzer` | created / queued-analysis | read glob grep flow_status flow_task flow_subtask todo_write send_message list_agents；禁 write/edit/bash/run_code/gate | `skills/role-analyzer.md` | 写 `analysis` + 拆子卡，交回 Lead |
| Implementer | `pf-implementer`（别名 `pf-worker`） | queued-implementation | bash read write edit glob grep run_tests flow_status flow_task flow_gate todo_write send_message；禁 push、禁 flow_decision | `skills/role-implementer.md` | 提交 + 自查，交 Reviewer |
| Reviewer | `pf-reviewer` | queued-review | read glob grep flow_status flow_task todo_write send_message list_agents；禁 write/edit/bash/run_code/gate | `skills/role-reviewer.md` | accept → Lead 收口；reject/request-rebase → 同一 Implementer 修 |

- 预设到技能的挂载：预设的技能源指向仓库 `skills/`；技能文件是流程真源。
- 纪律不变：Lead 不亲自跑门禁/测试（派 gate-runner 或 Implementer），审查不改代码，实现不写决策。
## 1.4 检索纪律（先记忆、后定点读、最后才扫描）

固定顺序：① 结论/决策/已定事实 → `mnemon_recall`；② 原文/代码位置 → `ov find "<问题>" --uri viking://user/hanhaocheng/resources`（必须限定 `resources` 前缀，否则记忆条目会抢排名）；③ 都没命中才 grep/glob，且只读命中片段，不整文件扫。

**禁止**把全库 grep / 遍历目录当第一手段；扫描只在「记忆里确无此事实」时使用，回执里要写明为什么用了扫描。
成本依据：单次请求平均输入约 25 万 token，93% 的工具输出体积来自 run_code 的全量扫描——扫描最贵、记忆最便宜。

四份角色技能（`skills/role-*.md` §2）都重复了这条顺序，作为开工第一步的一部分。
## 1.5 分析结论与记忆

- **dedupe**：同一问题先 `mnemon_recall`；命中且未过期 → 复用（`analysis` 写「复用自记忆 <引用>」），只补当前代码与结论的差异，不重复分析。
- **收工必写**：每轮分析必须写一条长期记忆，固定模板：
  `【分析】<任务标题> | 结论：<一句话> | 依据：<文件:行 或 commit> | 时间：<YYYY-MM-DD> | 失效条件：<什么变了就该重分析>`
- **分层**：结论摘要进 mnemon；大段原文/长清单进 OV（`viking://user/hanhaocheng/resources/project-flow/project-flow` 前缀）；两边不重复灌。
- **失效条件必须可判定**（相关文件变更、接口签名变化、scope 改变等）；过期或与代码矛盾时重分析。
- **边界：记忆是引用，代码是权威**。引用记忆前复核其依据文件/commit 仍成立；代码与记忆冲突时更新记忆，不改代码迁就记忆。
- **lead 收口检查**：analyzer 回执没有 `mnemon_remember` 回执（id/ok）与失效条件 → 视为未完成，打回同一 analyzer 补写。
## 1.6 会话记忆流程（全会话通用，2026-11-18 批准）

所有角色共同规则；角色技能只引用本节 + 角色特有补充，不各写一份。

### 六步

1. 开工按任务关键词 `mnemon_recall` **一次**（不逐条翻记忆、不全量扫记忆库）。
2. 未命中 → 定点读文件片段（grep/glob 定位后只读命中片段），**不做全库扫描**。
3. 命中先比代码：冲突**以代码为准**，并把该记忆标记待修（补一条纠正或说明）。
4. 任务做完判定「值不值得写」。
5. 值得 → 写 + 拿回执 + 写**失效条件**（什么变了就该重分析）。
6. 写完**不立刻 recall 验证**（召回名额有限，下轮自然用到）。

### 三个闸门

- **读要有界**：只按任务关键词召回，防止旧结论锚定；记忆是引用，代码是权威。
- **只写三类**：决策与理由 / 踩过的坑 / 机制事实。不写：一次性现场状态、一条命令能查到的、未验证的推断。
- **写前必须查重**（`mnemon_recall` 一次）；每条必须带**失效条件**。

### 成本判定

需要复用历史结论的任务（**分析 / 审查 / 决策**）**必读**记忆；纯执行或小改动可跳过——一次 recall 几百 token 加 MCP 延迟，不划算。

### 写到哪

- 结论摘要 → mnemon（空间按记忆路由）；大段原文/长清单 → OV（`viking://user/hanhaocheng/resources/...` 前缀）；两边不重复灌。
- 分析者的固定模板与 lead 的收口校验见 §1.5。
## 1.7 决策门（analysis 收尾前）

- **判定标准**：只有「会堵塞整个处理流程、且分析者无权代替用户拍板」的才算需决策；其余分析者自行决定并在 `analysis` 写一句理由。
- **需要决策时**：建 `flow decision ask` 记录——task 级绑当前卡（`--blocks <卡>`）；涉及全仓库运行时/git/worktree 策略用 global 级，**必须带 `--gate global-runtime|global-git|global-worktree`**；正文含问题一句话、2 个以上互斥选项及各自影响、推荐项（推荐只是提议不是答案）；对话/回执带 `[D-<id>]`。
- **未答期间**：卡停在 `analyzing` 并写「等待 D-xxx」，**不得推进到 queued-implementation**。
- **退路**：`kind=choice` 的决策**自动带「作废此决策」出口（id=`withdraw`）**，关闭时可选它，等价 `withdraw` 并写 reason。
- **建决策前先想退路**：可能被新事实推翻的用 `kind=approval`（approve/reject 天然有出口），不要用 `choice` 硬编三个选项——choice 的选项一旦定死就没退路（D-20261118-02 就是这样卡住的）。
- **权限**：analyzer 只能 `ask`，不能 `answer`；关闭由 lead 或用户做，任何人不得代填答案。
- **lead 收口**：有 open 决策阻塞该卡 → 不放行、不代填；把它作为阻塞项写进回执。
## 1.8 Lead 状态巡检（纪律，非建议）

lead 会话必须按固定节奏巡检工程状态，不允许长期不看。

- **时机**：开场首次回复前 / 每次派工前 / 每次收口前 / 收到子代理回执后 / 中断 >2h 恢复后 / 本地提交明显增多时。
- **最小巡检集（只读四条）**：`git log -1`+`git status --porcelain`+`git rev-list --count origin/main..HEAD`；`node packages/cli/bin/flow.mjs status`；活动卡（status 非 done/archived/cancelled 的 id+stage+owner）；open 决策 id 与阻塞对象。
- **判读**：warn 项 >2、未推提交 >50、活动卡 owner 空 >3、存在 open 冲突决策 → 必须先处理再派新活。
- **输出**：只报结论与需要动作的项，不搬原始输出/长日志。
## 2 门禁与基线

### 2.1 门禁定义与命令

门禁定义在 `.agents/flow/gates/<slug>.json`（运行期数据，禁止手改），用 `flow gate list` / `flow gate show <id>` 读取。当前启用项：

| 门禁 | 阶段 | 用途 |
|---|---|---|
| `precommit` | commit | 提交前检查；步骤以 `flow gate show precommit --json` 为准（当前 12 步，含 `card-format (warn)` 与 `docs-sync (warn)`） |
| `tests` | commit | 单测：`node --test test/`（等价于 precommit 的 tests 步） |
| `verify` | manual | 全流程验证 5 步：tests / description / module-domain / doc-counts / e2e-pipeline |
| `session-open` | manual | 会话心跳检查 |

- 提交前：`node packages/cli/bin/flow.mjs gate run precommit` 必须全绿；中心在合并前后各复跑一次 `verify`。
- 任一删除/移动/覆盖前先核对绝对路径；门禁失败先保留现场（输出、退出码、路径），停止盲目重试，上报中心。
- 规则文件防篡改：`docs/module-domain.json`、`CONTRACT.md` 的登记区段、`.agents/flow/flow.json` 受 checksum 基线保护；改它们必须带理由走 `flow gate rules` 留痕流程，否则 `rules` 步直接红。

### 2.2 基线的定义与记录

- **基线 = 最近一次全绿的「命令 + 用例数/文件数 + commit + 时间」**，不是文档里钉死的数字；数字随代码漂移，文档只描述口径，数据看现场。
- 基线证据放 `.agents/reports/<task-id>/`（原始 stdout/stderr 与退出码），报告只引用指针与摘要，不转述、不美化。
- 当前必须保持绿的验收口径（顺序即 precommit/verify 里的顺序）：`node --test test/`、`node scripts/module-domain.mjs verify`、`node scripts/doc-counts.mjs`、`node packages/cli/bin/flow.mjs check description`、`node --test test/t-20261111-03-pipeline-e2e.test.mjs`。
- 新增/修改测试后必须同步 README 的用例数：`node scripts/doc-counts.mjs --fix` 只改那一行，不要手写数字。
- 门禁红时不得以「别人的在途改动」作为唯一解释；必须给出命中路径与对照证据（例如同一命令在基线上的表现）。

## 3 交接协议（artifact 指针 + 消息信封）

> 时间戳口径：项目内一律本地偏移 ISO（`nowIso()`/`isoAt()`，见 CONTRACT §3.6.1）；不要用裸
> `toISOString()` 的 `Z` 后缀。既有 `Z` 记录读侧兼容，不迁移。

### 3.1 原则：正文进文件，消息只发指针

- 代理之间的**大信息**（任务书、实现证据、审查结论、复跑输出）一律落成 **artifact 文件**；任务记录只存**指针与摘要**；会话消息只发**信封**。
- 目的：任务随状态在角色之间流转，接手的代理只读任务与 artifact 就能继续，不需要发送方的会话上下文。

### 3.2 存放与登记

- 正文路径：`.agents/reports/<task-id>/<role>-<ts>.md`（`role` ∈ `analyzer|implementer|reviewer`；`ts` 建议 ISO 紧凑格式）。
- 任务记录的可选 `artifacts[]` 存指针，每条：`{role, stage, summary, path, sha256, agent, at}`——只存指针与一句话摘要，不存正文。
- 容量：每卡每角色保留最近 3 条，超出剪掉最旧；**不得**把产物写到 `.agents/` 之外。
- 命令面以 `docs/cli-contract.md` 的 `task art` 段与 `CONTRACT` 为准；命令尚未落地时，仍按同一目录、同一字段登记，不另造格式。

### 3.3 阶段交接点

| 角色 | 交接时机 | 产物必含 |
|---|---|---|
| 分析者 | `analyzing → queued-implementation` 之前（**硬门**） | 任务书：目标、base、写域切分、验收命令、风险、依赖 |
| 实现者 | `→ queued-review` 之前（warning） | 分支 + commit、改动文件（在写域内）、命令原文 + 退出码、影响面、风险 |
| 审查者 | `→ done` 之前（**硬门**） | 结论（accept / reject / request-rebase）+ 五条清单逐条结论 + 自己复跑的命令与结果；reject/rebase 必须列**必须修改项** |

**骨架与长度（T-20261114161025）**：产物正文必须含四段 `## 结论` / `## 证据（文件:行）` /
`## 风险` / `## 建议动作`，全文 ≥200 字符；阶段门会读回文件校验，缺段/过短直接拒绝并给出固定路径
`.agents/reports/<task-id>/<role>-<ts>.md` 与写法。

**落地口径（T-20261114161025）**：CLI 路径按硬门执行；`flow_task`/插件等程序化调用暂仍 warning，
插件侧统一写产物后再切 hard。

**豁免**：确无产物时，推进阶段必须显式 `flow task update <id> --stage <目标> --no-artifact <理由>`；
这会在同一次写入追加 checkpoint `kind:'no-artifact'`（role/from/to/reason/at）并在 notes 留一行
`[no-artifact]` 记录。没有 reason 的豁免不算数；「已完成但没有 artifact」仍按未交接处理。

### 3.4 消息信封（唯一允许的字段）

一条交接消息只写这些字段，正文不展开：

```text
task: T-YYYYMMDDNNNNNN
role: analyzer | implementer | reviewer
status: working | blocked | done | failed
artifact: .agents/reports/<task-id>/<role>-<ts>.md
sha256: <artifact 内容的 64 位十六进制摘要；无产物写 n/a>
verdict: accept | reject | request-rebase | n/a
needs: <一句话：要对方做什么；没有写 n/a>
```

- 每个信封 = 一条消息；字段缺失或指针失效视为**未交接**。
- `sha256` 由发送方对 artifact 内容计算；接受方校验一致后再引用其中结论，不一致按未交接处理并回 `status: blocked`。
- `verdict` 只由审查者填写；`reject` / `request-rebase` 时 `needs` 必须指向 artifact 里逐条编号的必改项。
- `status: blocked` 时 `needs` 写清阻塞点与解除条件；不得只写「做不了」。

## 4 纪律（所有会话，含中心）

### 4.1 只读与写入的边界

- 标为**只读审计**的任务：不写任何文件（含 `.agents/` 台账）、不跑写命令；结论只回信封。只读任务允许的命令：`git show/log/cat-file`、读文件、`grep`、`flow ... --json` 的读子命令。
- 实现任务：只改任务书写域内的文件；越界先改 `module-domain.json` 的边界（走规则留痕）再动手，不得先写代码再补边界。

### 4.2 共享工作树的 git 纪律

- **禁止**在共享工作树上执行 `git reset --hard`、`git checkout -- .`、`git clean -fd`、`git stash`、`git restore .`。需要恢复单个文件时用 `git cat-file -p <blob> > <path>` 或单文件补丁。
- **每线一 worktree（默认，D-20261114-02）**：派工在 `line/<name>` + `.worktrees/<name>` 里做，台账（`.agents/**`）只在主树读写；树内不跑 `flow task/decision` 写操作。合流只由 Lead 在主工作区 `flow worktree merge`（--no-ff + 门禁）。冲突顺序：树内 `git rebase main` → 修 → 提交 → 回主树重新 merge；失败线 `flow worktree remove <name> --force --delete-branch` 独立回滚，共享主树仍禁用 reset/stash/checkout。
- 提交归属：禁止 `git add -A`；`git commit -m "..." -- <自己的文件>` 带 pathspec；只暂存自己写域内的文件，不裹他人改动。
- `push` 只在中心、且用户当次明确授权；贡献者不 push；发布分支只接收合并，不直接提交、不 cherry-pick、不 force。
- 不触碰他人未提交的在途文件；发现工作树异常先 `git status` 留证，再上报，不擅自「打扫干净」。
- **一笔提交只做一件事**：一个提交只承载一个可独立回滚的行为；不同缺陷/不同模块的修正必须分笔（反例：`549e8f5` 把心跳 guard 与 auto 派工真源优先级塞进同一笔，评审 `T-20261114142114-02` §1 判 request-rebase）。推送前工作树必须干净——脏树里未入库的修正不能代表 HEAD 推上去（同一评审 §0）。

### 4.3 证据与报告

- 每条结论给 `file:line` 或「命令 + 原文输出 + 退出码」；grep 结论用第二种方法复核（读实现 / 跑用例）。
- 不编造行号、输出或验收结果；不确定就写不确定，并给下一步验证命令。
- 部分完成要如实标注覆盖范围与未覆盖项；不得把「没查」写成「没问题」。
- 门禁红、构建竞争、跨会话冲突：保留现场、停止盲目重试、按信封上报中心，由中心决定顺序。
- **测试禁止写死历史日期**：窗口/趋势/归档断言用固定 `BASE_NOW` + 相对偏移（如 `done = now - 2d`），并把 `now` 显式传给被测函数；不要写死 `2026-10-31` 再依赖真实挂钟——时间一过窗口就红（T-20261114000336）。
- **测试禁止读真实台账**：一律用 `os.tmpdir()` 下的一次性项目 + 固定 fixture（如 20 done + 1 active）断言口径/比例；禁止读本仓库 `.agents/`（并行建卡/取消随时改动，读真实值必然假红）。环境耦合用例应改成 fixture，而不是加 skip 兜底（T-20261114121700）。
- **禁止整份快照深比较**：比较读路径一致性（如 memo/缓存是否改变结果）前先做稳定投影，排除 `ageSeconds`/`mtime`/`liveness`/`leaseExpiresAt`/`stale` 等读时按挂钟派生的字段；否则同一 HEAD 下也会时绿时红（T-20261114165828）。
- **策略文件提交必须带决策 trailer**：改 `CONTRACT.md`、`docs/agent-context.md`、`.agents/flow/flow.json`、`.agents/gates/**`、`packages/core/lib/stage.mjs` 或默认值注册表时，commit message 必须有 `Decision: D-…` 且该决策 `status=answered`；precommit 的 `decision-trailer` 步会拦下并列出 open 决策（merge/revert/chore(deps) 白名单，T-20261114211710-02）。
- **Lead 单轮协议（T-20261115111549，第 9 条）**：一次调用内完成查→判→做→报；判定写进代码/台账而不是反复征询；台账一次聚合写完；派工后不轮询、不 sleep 等待，直接收尾交给下一轮唤醒。原因：每多一轮往返都在消耗全局上下文，单轮闭环才能把预算留给实质工作。
- **信封瘦身（T-20261115110732，第 8 条）**：回执信封必填 `task/role/status/verdict/needs`；`sha256` 只写「N 个文件已改，hash 见卡」，不逐文件贴；单封 ≤40 行；不贴完整 diff/日志/测试清单；原始输出仅在 `status: blocked` 时贴且 ≤15 行，其余给结论与 `file:line`。原因：长信封挤占后续派工的上下文预算，换来的信息密度极低。
- **门禁分 scope**：`global` 门禁是插件模板（不依赖 store，未初始化也能跑），`project` 门禁才落 `.agents/gates/`；项目可增不可减——不能 `rm`/`update` 全局门禁，禁用只能改契约 `gates.disabled.<id>` 写明理由（≥4 字）并 `flow gate rules --record` 留痕（T-20261114161527-02）。

### 4.4 描述与契约同步

- 新增/删除/改名顶层声明或模块：`flow desc build`；语义（文件级/模块级，≥10 字符，写「是什么/负责什么」而不是复述文件名）用 `flow desc set --input <json>`。
- 提交前 `node packages/cli/bin/flow.mjs check description` 必须 0 问题；不通过就补语义或修正成员归属，禁止为绿整段删区段。
- 行为变化先改 `CONTRACT.md`（按登记区段），再让代码与测试跟上；`CONTRACT.md` 是共享文件，只改登记给本模块的区段。
- **测试分层**：新增门禁或 CLI 动词必须配**真实路径测试**（`test/t-<卡号>-e2e-real.test.mjs`：临时 git 仓库/临时 root + 真 `git commit -m`/`spawn node packages/cli/bin/flow.mjs`，断言退出码与 JSON 信封），不能只有单元测试；单文件控制在 60s 内（T-20261114212916）。

### 4.5 自动派工开关：agent 只提议

- `dispatch.auto` 的唯一写入面是 `flow config set dispatch.auto`（前端开关同源，见 `CONTRACT.md` 的配置写入面）。
  **agent 不得自行调用它**替用户打开/关闭开关。
- 提议写法：往目标卡 `notes` 追加一行 `[auto-dispatch-proposal] <原因 + 影响面>`；一行一条，可多条。
- 面板把**未终态**卡里的这些行投影成 `payload.settings.proposals[]`（只读，最多 20 条、`updated_at` 倒序）。
  提议不等于批准：只有用户在面板开关上二次确认（或用户执行 `flow config set`）后才生效。

### 4.6 纪律索引（按轮次追加）

> 索引只给「一句话 + 触发证据 + 详述位置」；正文以所指章节为准，本表不重复定义。

| # | 纪律（一句话） | 触发证据 | 详述位置 |
|---|---|---|---|
| 1 | 测试禁止写死历史日期：窗口/趋势/归档断言用固定 `BASE_NOW` + 相对偏移，`now` 显式传给被测函数，不依赖真实挂钟。 | `T-20261114000336` / `c48a477` | §4.3 |
| 2 | 测试禁止读真实台账：用 `os.tmpdir()` 一次性项目 + 固定 fixture，禁止读本仓库 `.agents/`，环境耦合改 fixture 而不是加 skip。 | `T-20261114121700` / `179ebd6` | §4.3 |
| 3 | 提交禁止混提交：一笔提交只做一件事、可独立回滚；推送前工作树必须干净，脏树不得当作 HEAD 推送。 | `T-20261114142114-02`（`549e8f5` 判 request-rebase、§0 脏树） | §4.2 |
| 4 | 面板指令只投递不执行：每轮先 `flow instruction list --unread` 消费 inbox（按对话协议逐条处理），再 `flow instruction ack --id <I-id>`（或 `--all`）归档；HTTP ack 与 CLI 共用同一实现，未读数递减。 | `T-20261114204511` / `T-20261114163047` / `T-20261115110334` | §1.1 |
| 5 | 时间戳一律本地偏移 ISO（`nowIso()`/`isoAt()`），禁止裸 `new Date().toISOString()` 的 `Z` 后缀；既有 `Z` 记录读侧兼容、不迁移。 | `T-20261114204654` | §3 时间戳口径；CONTRACT §3.6.1 |
| 6 | 面向调用方的错误文案必须带可执行补救路径：`code`/`nextAction` 原样可见，拒收给 `flow task verify <id>`，派工失败带 `childId`，不得只写「失败」。 | `T-20261112151914` / `T-20261114135626` / `T-20261114161037` | CONTRACT §5.6 规则 4 / §10.1 |
| 10 | **Lead 边界**：只做理解意图、建卡/拆卡、派工、读回执验收、向用户汇报；不读码追根因、不改文件、不跑诊断命令、不做 git 提交/合并、不直接修缺陷。异常一律派对应领域代理（附「请贴原始输出」）；连续两次派工无效 → 升级用户 + 建决策卡，不自行下场。**即使工具在手也按此执行。** | `T-20261115212257` / `T-20261115212101` | §4.7 |

> 新增纪律只追加行，不改既有 1–3 行；行号即索引号。
### 4.7 Lead 边界（纪律第 10 条，T-20261115212257）

> 用户 2026-11-15 纠正：『Lead 只做对话、建卡、派工、验收，不做诊断与实现』是既定约定，Lead 当天多次违反。
> 本节的边界**不因工具可用性而改变**：即使 Lead 会话里仍有 `bash` / `run_code` / `write`，也按此执行；
> pf-lead preset（`T-20261115212101`）移除这些工具是**机制保险**，不是边界的前提。

**只做**：理解用户意图、建卡/拆卡、派工（含写清写域/验收/证据要求）、读回执验收、向用户汇报。

**不做**：读码追根因、改任何文件、跑诊断命令（含测试/git 诊断）、`git commit`/`merge`/`add`、直接修缺陷。

**异常处理**：
1. 现象按层归属（宿主/runtime、CLI、台账/存储、渲染、门禁/测试、文档），派**对应领域代理**；
2. 派工单必须带复现命令、期望证据、写域，并要求回执「贴原始输出」；
3. Lead 只据回执判断下一步，不自己 grep/sed/python 追根因；
4. **连续两次派工无效**（同一问题两轮没有可验收进展）→ 升级给用户 + 建决策卡，不自行下场。

**违规清单（2026-11-15 当日实例，反例留证）**：

| # | 违规动作 | 后果 |
|---|---|---|
| 1 | 用 python 直接改 `index.js` 插入 `registerToolTrace` | 绕过写域与评审；改动不可追溯 |
| 2 | 在主树直接 `git merge` | 工作树进入冲突态，CLI 不可用 |
| 3 | 用 `git add -A` 提交 | 混入两个在途域半成品（`293e0ca`） |
| 4 | 只 add 测试、未 add 实现就提交 | HEAD 自相矛盾（`8546464`） |
| 5 | 亲自 grep/sed 追 settle 根因四轮 | 消耗主会话上下文，重复排查、无产出 |

**机制配合**：pf-lead preset（`T-20261115212101`）已移除 `bash` / `run_code` / `write`；本纪律是行为约束，
工具移除是最后一道保险。**可选门禁（后续卡）**：若实现「Lead 会话写操作审计」，检查主会话是否出现
`write` / `bash` / `run_code` 调用并告警——只告警、不阻断，用证据推动派工。

### 4.3 `[needs-user]` 卡的收口门（门 A，T-20261114211710）

- 任务 `notes` 含 `[needs-user]` 表示「这张卡必须由用户拍板」。`reviewing→done` 前必须有一条
  **status=answered** 且 `blocks` 含本卡（或 answer.note/note 文本引用本卡 id）的决策；
  open/withdrawn 都不算。
- 缺决策时 `flow task update --stage done` 会 `invalid`，并在错误里点名缺哪条、怎么建；
  `--json` 的 `error.details = {taskId, missing:'decision-answered'}` 可直接驱动面板/代理补救。
- 补救顺序：主会话 `flow decision ask --question … --kind approval|input --rationale … --blocks <task>
  --affects <文件>` → 用户回答 → `flow decision answer <D-id> --choice …` → 再推进 done。

## 5 会话接续（新会话 / 上下文压缩后）

1. `node packages/cli/bin/flow.mjs status` + `flow task list` 读台账，`flow heartbeat list` 看谁在跑；不凭对话记忆改文件。
2. 找到自己要接的任务：`flow task show <id>` 读任务书与最新 artifact 指针；指针失效就按 §3 重新交接。
3. 动手前核对写域与在途改动（`git status`、`module-domain.mjs owners`）；有冲突先上报，不抢文件。

## 6 复审与派工（可操作）

### 6.1 delta 复审：先钉住被审对象

- 派复审**必须**写明 `target: <commit>`，以及「工作树是否允许脏」。只写「审一下当前代码」会在 HEAD 漂移后审到别的东西。
- 复审在**被审对象**上跑，不在当前工作树跑：`git archive <sha> | tar -x -C /tmp/pf-review-<短sha>`，进入导出目录跑测试/命令，主仓库零改动；需要干净基线时这条是唯一安全做法。
- 结论首行写 `target: <sha>` 与使用的命令；对象不符、HEAD 已漂移时回 `status: blocked`，不在错误基线上给 `accept`。

### 6.2 派工前先查重

- 派工前对该卡写域跑 `git log --oneline -n 20 -- <写域路径...>`，并对照 `flow task show <id>` 的 notes/commits：待办创建后是否已有提交覆盖同一行为。
- 已被后来提交顺手修掉的待办**不派工**：在卡上记「已由 <sha> 覆盖」并按阶段机收口/归档，不重复实现、不白跑一轮。
- 判据是「同文件域 + 同行为」而不是「同标题」：拿不准就先只读复核一遍代码，再决定派不派。

### 6.3 写域声明到段落级

- 多域并行时写域不能只写文件名，要写到**段落/行为边界**：例如「只改 `CONTRACT.md` 的 dispatch-close 段」「只改 CAS 写入」「只改冲突重读重试」。
- 共享文件用 `docs/module-domain.json` 的 `sections` 名指代区段（如只改 `c3.5`），并同时列出**不许改**的相邻段落。
- 写域 = 文件 + 区段/锚点 + 允许改动的行为；三者缺一，同文件并发就可能互相覆盖。

### 6.4 提交作用域（同树多域禁并发提交，T-20261118225412-02）

- **硬约束（已实现）**：提交前跑 `flow gate staged-scope --card <id>`（precommit 里已有 `staged-scope (warn)` 步）。暂存区只要出现该卡 `scope.write` 之外的路径就 exit≠0 并逐条列出，修复文案给出「只 add 本卡路径 / 跨域另开卡」。
- **建议（B 方案，未强制）**：两个以上领域同时改码时各自 `flow_new` 开 worktree，提交只在自己的 worktree 完成、再合并回 main；这样根本不会出现共享索引。
- 没有 active 卡时该门禁跳过；要强制校验必须显式 `--card`。暂存区为空时同样跳过（本仓库流程是先 precommit 再 add，必要时对工作树另跑）。

