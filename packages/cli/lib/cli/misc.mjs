// 其余命令实现（自 packages/cli/bin/flow.mjs 原样搬出）
//
// `init` / `status` / `backup` / `doctor` 与 USAGE 帮助正文。

import path from 'node:path'
import { createBackup } from '../../../core/entry/fs.mjs'
import { collectHealth } from './health.mjs'
import { detectRuleConflicts } from '../../../core/entry/records.mjs'

import { decisionSuspended } from './decisions.mjs'
import { fmtAge, printStatusBlock, statusBlockOf } from './heartbeat.mjs'
import { CliError, clip, collectWarnings, fmtDuration, fmtTime, jsonMode, out, pad, readString, textWidth } from './shared.mjs'
import { api } from '../../../core/entry/backend.mjs'
// M3（T-20261201233719）：远程绑定投影 + 已链接/本地计数（与 `flow remote status` 同一口径）。
import { remoteCountsOf, remoteLabelOf } from './remote.mjs'

export const USAGE = `project-flow CLI（schema 2）

用法
  flow <command> [options]
  flow --root <dir> <command> [--json]

命令
  init      初始化 .agents/flow（--name X --force --no-gates；默认 simple，--multi 落 multi）
  mode      显示当前模式/来源/capabilities；mode set simple|multi
  config get|set|explain <key>   读写配置（runtime.mode 为旧别名，已废弃）
  remote bind [--repo <owner>/<repo>] [--adapter github|local] [--no-verify] [--labels a,b]
           把项目绑定到远程仓：写 .agents/flow/remote.json（gitignore 内，不进 git）。
           默认从 git remote get-url origin 推导 owner/repo；绑定前跑可达性探针，
           失败不落文件；--no-verify 强制绑定但打印警告；--adapter local 支持无远程仓。
           绑定后 task add 默认走远程（先建 issue 再写薄卡），--local 可显式降级。
  remote unbind                 删除绑定（没有绑定也不算错误）
  remote status                 打印绑定信息 + 已链接/本地任务计数（排除 archived/cancelled）
  new <title> | done <id> | list   simple 模式最简流程（卡 + worktree + 合流）
  status    项目名、契约源、远程绑定、实验/任务/门禁/决策计数与最近记录（--no-health 跳过健康聚合）
  contract                  导出 --json 契约（信封/退出码/记录形状/命令表）与阶段表/角色表（插件只经 CLI 读）
  backup [--keep N]          给 .agents 台账拍本地快照（默认保留 5 份，存到 .agents-backups/）
  doctor [--stale-hours N]   台账体检：契约/记录目录/git 忽略/快照新鲜度（error 时退出 1）

  exp list | show <id> | tree
  exp add [--id E-YYYYMMDD-NN] --title T --hypothesis H --direction TEXT --expected E
          --primary-metric M --guardrail G [--guardrail G]...
          --falsify F --window-days N --stop-loss S
          [--factor F] [--parent ID] [--scale S] [--notes N]
  exp update <id> [--title T] [--status open|confirmed|refuted|abandoned|inconclusive|pivoted]
          [--direction TEXT] [--expected E] [--primary-metric M] [--guardrail G]...
          [--falsify F] [--window-days N] [--stop-loss S] [--learned L]
          [--hypothesis H] [--factor F] [--parent ID] [--scale S]
          [--measured M] [--metrics JSON] [--commits a,b] [--notes N]
  exp review <id>               只读自查：verdict/branch/missing（恒退出 0）
  exp productize <id> [--gate release]
  exp cleanup <id> [--flag F]... [--code C]... [--data D]...
  exp rm <id> [--yes]

  task list | show <id> | next <id> | verify <id>
  task add --title T --type <t> [--id T-YYYYMMDDHHMMSS] [--status draft|active|done|archived|cancelled]
           [--stage <s>] [--owner O] [--notes N] [--experiment E-id] [--parent T-id] [--local]
           [--source-json '<json>']  捕获来源原样交给 core：{kind:'utterance'|'control',key,at,…}
           或 {line:{branch,base}}（可同时给）；与 --branch 互斥（那条路径自己写 source.line）
           有项目绑定时默认走远程：**先建 issue、再写薄卡**（本地只存 id/remote/scope/
           acceptance/stage/syncState，标题与类型是 issue 的投影）；--notes 只进 issue 正文，
           --parent/--experiment/--mount 在薄卡里无处安放，会显式拒绝（要厚卡请 --local）；
           --local 显式降级为纯本地厚卡（syncState=local-only），不建 issue。
           无绑定 = 纯本地厚卡（375 张存量卡的行为一字不变）。
  task veto <id> --reason R [--target task|subtask] [--session S]
           分析期否决：--target task（默认）停在 analyzing 并另建 modify/delete 决策（决策号回显）；
           --target subtask 是会话自决（stage=done + notes [removed]，不建决策）
  task veto <id> --action answer --choice modify|delete
           执行用户对否决的答复（modify 退回 queued-analysis / delete 收口到 done；重复答幂等）
  task update <id> [--title T] [--type <t>] [--status draft|active|done|archived|cancelled]
           [--stage <s>] [--owner O] [--notes N] [--experiment E-id] [--parent T-id]
           [--expected-revision 16HEX]  并发保护：先 show 取 revision，再带它写回；被别人改过就 conflict（exit 2）
  task done <id> [--pr <n>] [--reason R] [--no-dispatch] [--no-artifact R]
          收口这张卡：没有 remote 时等价于 task update <id> --stage done（行为一字不变）；
          有 remote 时先校验远端——issue 还开着就关闭（REST PATCH：gh issue close 走
          GraphQL，真机实测连续 504），--pr 要求该 PR 的 merged 为 true，否则 exit 4；
          离线/凭据失败同样 exit 4，**校验失败不放行**（卡一字不动）。
          type 必填（add）：feat|fix|docs|style|refactor|perf|test|chore|build|ci（commit 类型）
          stage（可选）：created|queued-analysis|analyzing|queued-implementation|implementing|
           queued-review|reviewing|done|archived|cancelled；写 stage 时 status 自动派生（见 CONTRACT §3.2.1）；
           任何非终态 → cancelled 必须给 --reason <原因>（撤销不是完成）
          标题即目标（goal 已并入 title）；title/type 不可改（update），旧记录由格式门禁迁移
          owner 是任务的会话归属：--owner <会话 id> 领取；--owner none|null 释放为未指定会话；
          活跃会话的任务不能被其他会话改写/释放（见 CONTRACT §3.2.1）
          父子：--parent 的父任务须存在、禁自指/禁环；--parent ''|none|null 清空为根
  task next <id> [--json]
          只读查表：打印这个任务的唯一下一步——目标阶段、该谁做（session/plugin/
          reviewer）、必做动作、验证命令、推进命令；有多条合法边时给主推荐 + 备选。
          终态（done/archived/cancelled）或未知 id 退出非 0（不推理，只读 lib/stage.mjs 的边表）。
  task verify <id> [--timeout SECONDS]
          按 acceptance 顺序执行 cmd:<shell 命令> / gate:<gateId>，把结论回填到任务的
          verification 字段；任一项失败退出 1 并给修复命令（默认每项超时 600 秒）。
          进入 reviewing/done 前必须先通过验收；任务没有可执行验收项时默认只警告
          （tasks.requireAcceptance=strict 可改为拒绝，见 lib/tasks/records.mjs）。
  task add|list|show --remote [--adapter github|local] [--repo owner/repo]
          opt-in：任务真源在远程 issue（按 origin 选 adapter）。add 直接建 issue，建成后把
          remote{provider,owner,repo,number}+syncState=linked 写进卡；离线/凭据失败 exit 4
          并回滚本卡（本地不缓存、没有 pending 缓冲，设计如此）；list/show 断网明确报「需要联网」
  task link <TASK-ID> --team <BOARD-ID>   # 挂载团队板 id（只写本地台账，零外部写入）
  task link <TASK-ID> --issue <N>         # 手动把这张本地卡挂到已有 issue（先读 issue，
                                          # 读不到就不改卡；存量卡不回填，按需挂载）
  task unlink <TASK-ID>                   # 解除挂载（team=null；同样零外部写入）
  task archive [--older-than N] [--dry-run]
          归档已完成的旧任务（阈值取 tasks.archiveAfterDays，默认 7，0=关闭；--dry-run 只预览不写盘）
  task prune [--status draft,cancelled,archived] [--older-than DAYS] [--dry-run|--apply] [--force]
          物理清理过期任务卡（**破坏性**）：默认只预览不写盘；--apply 先强制 backup（失败即中止）
          再删 .agents/tasks/*.json——docs/cards/*.md 一概不动；active/done 等非终态一律拒绝；
          --status 缺省 cancelled,archived（绝不默认含 draft）；--older-than 按 created_at 计天，缺省 0 = 不过滤；
          被决策/实验/心跳/在途 intent/worktree/保留卡的 parent 引用的卡默认跳过（--force 覆盖并告警）；
          审计写 .agents/flow/task-prune-audit.jsonl（一行一条 {id,status,created_at,removedAt}）
  task sweep [--older-than-hours N] [--dry-run]
          消息卡归档：把「从没被领取」的捕获卡（stage=待分析、无 notes/commits/回执、未指定会话）
          直接归入 archived（不经过 done，不进完成统计）；默认 24 小时，--dry-run 只报告不写盘
  task normalize [--type-map <file.json>] [--dry-run]
          归一旧记录：goal 并入 title、按 map 补 type（--dry-run 只报告不改盘；不会猜 type）
  task rm <id> --reason R [--purge] [--yes]
  task dispatch-queue <id> --agent A --role R [--ttl 秒]   # 写派工工单（不 spawn）
  task dispatch-ack <id> --agent A                        # 领单 + 同批写 open claim
  task dispatch-close <id> --outcome ok|failed|expired [--reason R]
  task dispatch-list [--stale]                            # 工单列表；--stale 只看过期/孤儿
          撤销 = stage/status cancelled + 原因（台账保留）；物理删除只允许显式 --purge 且写审计

  gate list | show <id>
  gate add --id SLUG --title T --phase commit|release|manual [--step 'id=run>>expect' ...]
           [--allow-unknown-expect]
  gate update <id> [--title T] [--phase commit|release|manual]
           [--enabled true|false] [--step 'id=run>>expect' ...] [--allow-unknown-expect] [--force]
          expect 未知写法（如 exit:1）定义期直接拒绝；仅 --allow-unknown-expect 才按 exit 0 容错
          --step 是整体替换：删步或换掉已有步骤 id 会被拒绝（打印「步骤 N → M；缺失: …」），
          确认整体替换才加 --force（仍打印差异）；成功一律打印「步骤 N → M」
  gate enable <id> | disable <id>
  gate rm <id> [--yes]
  gate run <id> [--timeout SECONDS] [--force]
  gate run --phase commit|release|manual [--timeout SECONDS] [--force]
  gate logs <id> [--limit N]
  gate install-hook [--force] [--uninstall] [--phase commit]
           把 commit 阶段门禁绑到 git pre-commit（--force 覆盖非本工具 hook；--uninstall 只删本工具 hook）

  heartbeat start [--goal G] [--task ID] [--claim PATH]... [--agent A]
                  [--session S] [--note T]
  heartbeat update [--status working|idle|waiting] [--note T] [--goal G] [--task ID]
                   [--claim PATH]... [--session S]
  heartbeat end [--note T] [--session S]
  heartbeat list
  heartbeat status [--require-active] [--session S]
  heartbeat rm <session>        移除一条心跳记录（归档自动移除，这里是人的逃生口）
  heartbeat gc [--dry-run] [--older-than-hours N]
          清理旧心跳：agent=subagent 的历史文件 + 已结束超过 N 小时（默认只清 subagent）

  aspect list                   列出 aspect 定义（docs/module-domain.json）与当前占用
  aspect acquire --aspect X [--file P] [--session S] [--ttl 秒] [--wait 毫秒]
         登记占用一个 aspect；被活着的占用方挡住时最多等 --wait（默认 1500ms），
         等不到**不阻断**：返回占用方与等待时长（裁定 6：登记与锁都放行，真重叠再升级）
  aspect renew --aspect X [--session S] [--ttl 秒]     续租（停止续期 = 放弃，TTL 到期自动释放）
  aspect renew --session S [--ttl 秒]                 会话级续租：一次续该会话持有的**全部**锁
  aspect release --aspect X [--session S] [--force --reason R [--by WHO]]
         释放（只有占用方能释放；force 越过占用方，必须给 reason 并写审计日志）
  aspect release --session S    会话级释放：一次释放该会话持有的全部锁（只碰自己的，
          不接受 --force/--reason/--by；强制释放请指定 --aspect 走单锁路径）
  aspect sweep [--dry-run]      回收占用方已死/租约到期的锁（活着的占用方保留）

  decision ask --question Q --kind choice|approval|input
               [--option 'id=label>>impact']... [--default ID] [--recommendation ID]
               [--rationale R] [--blocks T-id]... [--affects PATH]... [--supersedes D-id]
  decision list [--open] [--all]
  decision show <id>
  decision answer <id> --choice C [--note N] [--by user|agent]
  decision withdraw <id> --reason R [--by user|agent]
  decision gc [--days N] [--dry-run]

  instruction list [--unread]          列出面板指令 inbox（默认即未归档/未读）
  instruction add --text T [--card-id C] [--actor A]
           投递一条面板指令（写 inbox + instruction-audit.jsonl）；同正文+同卡未归档 = 判重，
           返回既有 id 并记 delivery=deduplicated；投递到活会话是宿主能力，CLI 只入队
  instruction ack --id <I-id> | --all  读走即归档到 inbox/archive（审计 actor=cli）

  trace summary [--since 24h]          工具留痕汇总（工具/agent 的次数与失败率）
  trace record --tool T [--status ok|error] [--session S] [--agent A]
            [--duration-ms N] [--error-code C] [--args-json '{"keys":[…],"lengths":{…}}']
           追加一行工具留痕（与宿主埋点同形的 tool-trace.jsonl；只记参数名与长度，不记内容）

  desc status [--json]          描述台账计数与 enforce/enabled（未建立时只提示）
  desc build [--dry-run] [--force] [--reset-semantics]
                                按源码同步结构（hash/import/模块边），语义只填不改；
                                非主工作树拒绝，剪枝/清空语义前自动 backup（--force 跳过）
  desc show [--path <src>] [--graph tree|mermaid] [--json]
                                无 --path：文件树；有 --path：该文件的模块表与模块边；
                                --graph mermaid：直接打印完整渲染文档
  desc set --input <json|file>  写文件/模块语义（对象=单文件补丁，数组=多文件补丁）
  desc set --project-semantics <text>   写项目语义（project.json 必须已由 build 建立）
  desc plan <T-id> --template <src>     打印计划骨架（当前记录；无记录则扫源码）
  desc plan <T-id> --input <json|file>  建/改变更计划（已存在 = 修订；文件路径相对项目根）
  desc plan <T-id> --show               打印当前计划（没有则提示「无计划」）
  desc plan <T-id> --no-semantic-change --reason <text>
  desc plan <T-id> --rebase             按当前 HEAD/工作树重算 base（implemented 计划只刷新 base）
  desc plan <T-id> --accept-current --reason <text>
                                        受控出口：implemented 计划以记录为准同步语义/模块
                                        （消掉 plan-unrealized；文件集与 implemented_at 不变）
  desc apply <T-id> [--dry-run]         把计划语义落进记录并冻结计划（幂等）
  desc render [--out <path>] [--check]  打印/写出确定性 Markdown；--check 与现算比对

  check list
  check staged --allow <path> [--allow <path> ...]
  check release-baseline --marker <text> [--threshold <N>]
  check decisions | check experiments
  check tasks [--type-map <file.json>]
  check description [--task <T-id>] [--strict]
  check issue-drift
  check state [--file <path>]
  check doc --file <path> --type task|design|incident|release
  check decisions                内置检查：阻塞决策命中暂存文件时失败（core 实现）
  check tasks                    内置检查：旧任务记录未归一（残留 goal 键 / 缺 type）时失败
  check description              内置检查：描述台账漂移（缺记录/陈旧 hash/成员/模块边/语义）时失败
  check issue-drift              内置检查：未完成卡的远程 issue 与本地卡漂移（远程 CLOSED 而本地
           未 done / 标题不同）时失败；只报告不改卡（改卡走 task done）

  心跳只面向主会话（同一项目的多个主会话互相避让）：子会话不登记心跳，
  在子会话里运行 heartbeat start/update/end 会被明确拒绝；list/status 只读，
  可随时调用。心跳根固定为项目主工作区（linked worktree 也写主工作区）。

  机械检查（只读，不写 .agents/flow）：运行包里 lib/gates/checks/
  scripts/ 下的检查脚本；超时用 --timeout <seconds>（默认 120）。
  check decisions / check experiments / check tasks / check description 是内置检查：
  bin 特判路由到 core.checkDecisions / core.checkExperiments / core.normalizeTaskFormat /
  core.checkDescription（只读），不跑 scripts/；lib/checks.mjs 仍不 import core、
  不读写 store。
  check tasks 的 --type-map <file.json> 是 { "<T-id>": "<type>" } 草稿文件，只用来
  判断 missing-type 是否可消；值必须是十个 type 之一，否则按用法错误退 2。
  check tasks 永远不会替你猜 type，也不能写盘；归一由 flow task normalize 执行。

  描述台账（desc）：台账在 .agents/description/（project.json + files/ + tasks/）。
  status/build/show/render 只读（--out 是唯一的文件写出），set 写语义，plan 写分析阶段
  的语义变更计划，apply 把计划落进记录并冻结；check description 失败 exit 1。
  desc render --check 与 description.render 现算比对，不一致 exit 1；--out 与
  description.render 都必须落在项目根内（越界按用法错误退 1）。

  决策只面向主会话：需要用户拍板的问题先 ask 建记录再提问，用户回答当轮 answer；
  open 同题复用、已关闭同题必须 --supersedes；阻塞决策（blocks 非空）影响暂存文件时
  check decisions 让 precommit 失败。

  工作树（每线一 worktree）：台账始终在主工作区，树内只做代码/提交/本地测试。
  worktree new <name> [--card T-id] [--base <rev>]   建 line/<name> + .worktrees/<name>
  worktree list                                     线名/分支/状态/是否落后（ahead）
  worktree merge <name> [--skip-gates] [--message M] 主线 --no-ff 合流（合前跑 check description + precommit）
  worktree remove <name> [--force] [--delete-branch] 删树（不自动合流；失败线可独立回滚）

全局
  --root <dir>   项目根目录（默认当前目录）
  --json         机器可读输出：{ok:true,data,warnings} 或 {ok:false,error,warnings}
                 （warnings 恒为数组，可为空；契约修复/不可读记录/锁接管等诊断都在里面）
  -h, --help     显示本帮助

退出码
  0 成功 · 1 用法错误 · 2 校验失败 · 3 未找到 · 4 IO/环境错误
  注意：gate run 的门禁失败以 data.ok=false 表达，命令本身成功时仍退出 0。
  check 复用同一组数字：0 通过 · 1 检查失败 · 2 用法/配置错误 ·
  3 脚本或解释器缺失 · 4 启动/IO 失败（含超时）。
  实验相关：exp review 恒 0（只读自查）；exp productize 未过门禁 → 2；
  check experiments 失败 → 1（warnings 不阻断）。`

// status 只逐条展示最近的心跳，其余用总数提示。
export const STATUS_HEARTBEAT_ROWS = 5

export async function cmdInit(ctx) {
  const { flags } = ctx
  const options = {}
  const name = readString(flags, 'name')
  if (name !== undefined) options.name = name
  if (flags.force === true) options.force = true
  if (flags['no-gates'] === true) options.noGates = true
  const result = await api.contract.initProject(ctx.root, options)
  /* T-20261118-modes：新初始化默认 simple，--multi 落 multi。 */
  const fresh = Array.isArray(result?.created) && result.created.includes('.agents/flow/flow.json')
  if (fresh) {
    const applied = api.contract.applyInitMode?.(ctx.root, { multi: flags.multi === true })
      ?? (await import('../../../core/entry/dispatch.mjs')).applyInitMode(ctx.root, { multi: flags.multi === true })
    if (applied && result) result.mode = applied.mode
  }

  if (!ctx.json) {
    const projectName = result?.name || ctx.contract?.name || path.basename(ctx.root)
    out(`已初始化 ${ctx.root}（${projectName}）`)
    if (Array.isArray(result?.created) && result.created.length > 0) {
      out(`新建 ${result.created.length} 个文件：`)
      for (const file of result.created) out(`  ${file}`)
    }
    if (Array.isArray(result?.seededGates) && result.seededGates.length > 0) {
      out(`种入默认门禁 ${result.seededGates.length} 条：${result.seededGates.join(', ')}`)
      out('  用 flow gate list 查看；不需要的用 flow gate disable <id>，已有一条门禁时不会再种。')
    }
  }
  collectWarnings(result?.warnings)
  return result
}

/** ` · +N 无法读取` suffix for human status lines (empty when every record parsed). */
export function unreadableTail(list) {
  const count = Array.isArray(list) ? list.length : 0
  return count > 0 ? ` · +${count} 无法读取` : ''
}

export function countsOf(items, keys) {
  const counts = Object.fromEntries(keys.map((key) => [key, 0]))
  for (const item of items) {
    const status = item?.status
    if (Object.prototype.hasOwnProperty.call(counts, status)) counts[status]++
  }
  return counts
}

export async function cmdStatus(ctx) {
  const loaded = api.contract.loadContract(ctx.root)
  collectWarnings(loaded.warnings)
  const contract = loaded.contract
  const initialized = loaded.source !== 'defaults'

  // Invalid records are skipped from the rows but never vanish from the counts:
  // each family reports how many files could not be parsed alongside its totals.
  const unreadable = { experiments: [], tasks: [], gates: [] }
  let experiments = []
  let tasks = []
  let gates = []
  let store = null
  if (initialized) {
    ctx.contract = contract
    ctx.contractRoot = ctx.root
    experiments = await api.experiments.listExperiments(ctx.root, contract, { unreadable: unreadable.experiments })
    tasks = await api.tasks.listTasks(ctx.root, contract, { unreadable: unreadable.tasks })
    gates = await api.gates.listGates(ctx.root, contract, { unreadable: unreadable.gates })
    try {
      store = api.contract.storePaths(ctx.root, contract).store
    } catch {
      store = null
    }
  }

  const recentRuns = []
  if (initialized) {
    for (const gate of gates) {
      try {
        const runs = await api.gates.listGateRuns(ctx.root, contract, gate.id, 1)
        if (Array.isArray(runs) && runs[0]) recentRuns.push({ gate: gate.id, ...runs[0] })
      } catch {
        // 运行日志缺失/损坏不影响 status
      }
    }
    recentRuns.sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')))
  }

  // 心跳独立于 store 聚合，未初始化也读取（与面板一致）。
  const heartbeats = api.heartbeats.readHeartbeatSection(ctx.root, contract)

  // 待决策段：与提醒/面板同一份读模型（open 排序：升级优先、asked_at 旧的在前）。
  let decisions = {
    items: [],
    counts: { open: 0, blocking: 0, escalated: 0, answered: 0, withdrawn: 0, superseded: 0, total: 0 },
  }
  if (initialized) {
    try {
      // 全局视图：不传 session（T-20261121181408）。会话过滤只属于 agent 侧读面，
      // 传进来会让 `flow status` 在无主会话时把真实决策数压成 0。
      const summary = api.decisions.summarizeDecisions(ctx.root, contract, { limit: 3 })
      decisions = { items: summary.items, counts: summary.counts }
    } catch {
      // 决策读取失败不影响 status 的其余部分
    }
  }

  // 描述计数是**展示层**的读（spec §9）：不进 `data.status`（面板数据模型不动），
  // 只在 store 已初始化时读；读不到给 null 而不是零值（"读不到"必须与"很干净"可分）。
  let description = null
  if (initialized) {
    try {
      const project = api.description.readDescriptionProject(ctx.root, contract)
      const counts = api.description.descriptionStatus(ctx.root, contract)
      description = {
        established: project !== null || counts.files > 0,
        files: counts.files,
        modules: counts.modules,
        missingSemantics: counts.missingSemantics,
        plans: counts.plans,
        described: counts.described,
      }
    } catch (error) {
      collectWarnings([`description-status-unavailable: ${error?.message ?? String(error)}`])
    }
  }

  // 未完成的 saga intent（T-20261112183138-02）：多步写崩溃后遗留的线索。读不到不影响
  // status 的其余部分；没有目录就是"没有在途动作"，与"读不到"区分开（后者进 warnings）。
  let intents = null
  if (initialized) {
    try {
      const section = api.intents.listIntents(ctx.root, contract, { state: 'open', limit: 10 })
      intents = {
        open: section.counts.open,
        items: section.items.map((item) => ({
          id: item.id,
          kind: item.kind,
          target: item.target,
          steps: item.steps,
          done: item.done,
          missing: item.missing,
          updated_at: item.updated_at,
        })),
      }
    } catch (error) {
      collectWarnings([`intents-unavailable: ${error?.message ?? String(error)}`])
    }
  }

  /* 远程绑定（M3 / T-20261201233719）：绑定信息 + 已链接/本地计数。读失败进 warnings，
     不让 status 整体失败；未初始化时整段省略（与 description/intents 同一条纪律）。 */
  let remoteInfo = null
  if (initialized) {
    try {
      const info = api.remote.remoteBindingStatus(ctx.root, contract)
      remoteInfo = {
        bound: info.bound,
        provider: info.binding?.provider ?? null,
        owner: info.binding?.owner ?? null,
        repo: info.binding?.repo ?? null,
        labels: info.binding?.labels ?? [],
        boundAt: info.binding?.boundAt ?? null,
        origin: info.origin,
        matchesOrigin: info.matchesOrigin,
        tasks: remoteCountsOf(tasks),
        ...(info.error === undefined ? {} : { error: info.error }),
      }
    } catch (error) {
      collectWarnings([`remote-status-unavailable: ${error?.message ?? String(error)}`])
    }
  }

  const expCounts = countsOf(experiments, ['open', 'confirmed', 'refuted', 'abandoned', 'inconclusive', 'pivoted'])
  const taskCounts = countsOf(tasks, ['draft', 'active', 'done', 'archived', 'cancelled'])
  const gateEnabled = gates.filter((gate) => gate.enabled !== false).length

  // §9 状态块：只在 store 存在时读。未初始化时**不给零值块**——"读不到"必须与
  // "很干净"可区分（本会话反复打的假绿就是这两者被混为一谈）。
  let statusBlock = null
  if (initialized) {
    try {
      statusBlock = await statusBlockOf(ctx, ctx.root, contract)
    } catch (error) {
      collectWarnings([`status-block-unavailable: ${error?.message ?? String(error)}`])
    }
  }

  // 健康聚合常驻（T-20261113153750-02）：默认跑 fast profile；--no-health 只关这一段。
  let health = null
  if (initialized && ctx.flags['no-health'] !== true) {
    try {
      const report = await collectHealth(ctx.root, contract, { profile: 'fast' })
      health = { level: report.level, findings: report.findings, truncated: report.truncated }
    } catch (error) {
      collectWarnings(['health-unavailable: ' + (error?.message ?? String(error))])
    }
  }

  const data = {
    root: ctx.root,
    name: contract.name || path.basename(ctx.root),
    initialized,
    contractSource: loaded.source,
    schema: contract.schema,
    store,
    counts: {
      experiments: { total: experiments.length, ...expCounts, unreadable: unreadable.experiments.length },
      tasks: { total: tasks.length, ...taskCounts, unreadable: unreadable.tasks.length },
      gates: { total: gates.length, enabled: gateEnabled, unreadable: unreadable.gates.length },
      // 只在 store 存在时给（未初始化时不给零值：与 data.status 同一条纪律）。
      ...(description === null
        ? {}
        : {
            description: {
              files: description.files,
              modules: description.modules,
              missingSemantics: description.missingSemantics,
              plans: description.plans,
              described: description.described,
            },
          }),
    },
    heartbeats,
    decisions,
    ...(intents === null ? {} : { intents }),
    ...(remoteInfo === null ? {} : { remote: remoteInfo }),
    ...(health === null ? {} : { health }),
    recent: {
      experiments: experiments.slice(0, 3),
      tasks: tasks.slice(0, 3),
      gateRuns: recentRuns.slice(0, 3),
    },
    // `status` 缺席 = store 未初始化/不可读；不是"零任务"。
    ...(statusBlock === null ? {} : { status: statusBlock }),
  }

  // 台账根可能与请求根不同（worktree 会话共享主工作区台账）：显式给出，避免误解。
  const ledgerRoot = api.contract.resolveProjectRoot(ctx.root)
  if (ledgerRoot !== path.resolve(ctx.root)) data.ledgerRoot = ledgerRoot
  if (!ctx.json) {
    const lines = [
      ['项目', data.name],
      ['根目录', ctx.root],
      ...(ledgerRoot === path.resolve(ctx.root) ? [] : [['台账根', ledgerRoot]]),
    ]
    if (!initialized) {
      lines.push(['契约', '未初始化（未找到 .agents/flow/flow.json）'])
      lines.push(['下一步', 'flow init'])
    } else {
      lines.push(['契约', `${loaded.source}（schema ${contract.schema ?? '?'}）`])
      // 「存储」只指契约目录会误导：五类记录在 .agents/ 的兄弟目录里（T-20261109095142 审计项）。
      const storeText = store || contract?.store?.root || '.agents/flow'
      const storeAbs = path.isAbsolute(storeText) ? storeText : path.resolve(ctx.root, storeText)
      const recordsRel = path.relative(ctx.root, path.dirname(storeAbs)) || '.'
      lines.push(['记录根', `${recordsRel}（tasks/ decisions/ gates/ experiments/ description/ 与 flow/ 平级）`])
      lines.push([
        '实验',
        `${experiments.length}（open ${expCounts.open} · confirmed ${expCounts.confirmed} · refuted ${expCounts.refuted} · abandoned ${expCounts.abandoned} · inconclusive ${expCounts.inconclusive} · pivoted ${expCounts.pivoted}${unreadableTail(unreadable.experiments)}）`,
      ])
      lines.push([
        '任务',
        `${tasks.length}（draft ${taskCounts.draft} · active ${taskCounts.active} · done ${taskCounts.done} · archived ${taskCounts.archived}${unreadableTail(unreadable.tasks)}）`,
      ])
      lines.push([
        '门禁',
        `${gates.length}（启用 ${gateEnabled}${unreadableTail(unreadable.gates)}）`,
      ])
      lines.push([
        '描述',
        description === null
          ? '读取失败（见警告）'
          : description.established
            ? `${description.files} 文件 · ${description.modules} 模块 · 缺语义 ${description.missingSemantics} · 计划 ${description.plans}`
            : '未建立（flow desc build）',
      ])
      if (remoteInfo !== null) {
        lines.push([
          '远程',
          remoteInfo.bound
            ? remoteLabelOf({ provider: remoteInfo.provider, owner: remoteInfo.owner, repo: remoteInfo.repo }) + '（已绑定）'
            : '未绑定（任务只存本地）',
        ])
        lines.push(['远程任务', '已链接 ' + remoteInfo.tasks.linked + ' / 本地 ' + remoteInfo.tasks.local])
      }
      lines.push(['待决策', `${decisions.counts.open}（阻塞 ${decisions.counts.blocking}）`])
      if (intents !== null && intents.open > 0) {
        // 未完成 intent 的可见面（T-20261112183138-02）：多步写崩在中间时，这条是
        // "有一个动作没走完"的唯一线索；列到状态里，别让它只留在 .agents/intents/。
        const labels = intents.items
          .slice(0, 3)
          .map((item) => `${item.id}(${item.kind} 缺 ${item.missing.join('/') || '-'})`)
          .join('、')
        lines.push(['未完成动作', `${intents.open} 条：${labels}${intents.open > 3 ? ' …' : ''}`])
      }
      const hiddenBeats = Number(heartbeats.counts.hidden) || 0
      const deadBeats = Number(heartbeats.counts.dead) || 0
      lines.push([
        '心跳',
        `${heartbeats.counts.total}（可能已停 ${heartbeats.counts.stale}${deadBeats > 0 ? ` · 已结束 ${deadBeats}` : ''}${hiddenBeats > 0 ? ` · 旧子会话隐藏 ${hiddenBeats}` : ''}）`,
      ])
    }
    const labelWidth = Math.max(...lines.map(([label]) => textWidth(label)))
    for (const [label, value] of lines) out(`${pad(label, labelWidth)}  ${value}`)

    if (health !== null) {
      const bad = health.findings.filter((item) => item.level !== 'ok')
      out('')
      out('健康  ' + (health.level === 'ok' ? 'ok' : health.level + '（' + bad.length + ' 项）'))
      for (const item of bad.slice(0, 3)) {
        out('  ' + (item.level === 'error' ? '✗' : '!') + ' ' + item.id + '：' + item.message + (item.hint === undefined ? '' : '（建议：' + item.hint + '）'))
      }
      if (health.truncated) out('  … 其余健康项已截断（--json 看 data.health）')
      else if (bad.length > 3) out('  … 其余 ' + (bad.length - 3) + ' 项（--json 看 data.health）')
    }

    if (initialized) {
      const beats = heartbeats.items
      if (beats.length > 0) {
        const shown = beats.slice(0, STATUS_HEARTBEAT_ROWS)
        const nameWidth = Math.max(...shown.map((beat) => textWidth(beat.file)))
        const ageWidth = Math.max(...shown.map((beat) => textWidth(fmtAge(beat.ageSeconds))))
        for (const beat of shown) {
          const label = beat.status
            ? `${beat.status}${beat.last_action ? ` · ${beat.last_action}` : ''}`
            : beat.last_action
          out(`  ${pad(beat.file, nameWidth)}  ${pad(fmtAge(beat.ageSeconds), ageWidth)}  ${clip(label || '-', 60)}`)
        }
        if (beats.length > STATUS_HEARTBEAT_ROWS) {
          out(`  … 其余 ${beats.length - STATUS_HEARTBEAT_ROWS} 条（共 ${beats.length} 条）`)
        }
      }
    }

    if (initialized) {
      if (decisions.items.length > 0) {
        out('')
        out(`待决策 ${decisions.counts.open}（阻塞 ${decisions.counts.blocking}）`)
        for (const item of decisions.items) {
          out(
            `  ${item.escalated === true ? '⚠ ' : ''}${item.id}  [${item.kind}]  ${clip(item.question, 48)}  ${decisionSuspended(item)}`,
          )
        }
      }
      if (data.recent.experiments.length > 0) {
        out('')
        out('最近实验')
        for (const record of data.recent.experiments) {
          out(`  ${record.id}  ${record.status || '-'}  ${clip(record.title, 48)}  ${fmtTime(record.updated_at)}`)
        }
      }
      if (data.recent.tasks.length > 0) {
        out('')
        out('最近任务')
        for (const record of data.recent.tasks) {
          out(`  ${record.id}  ${record.status || '-'}  ${clip(record.title, 48)}  ${fmtTime(record.updated_at)}`)
        }
      }
      const runs = data.recent.gateRuns
      if (runs.length > 0) {
        out('')
        out('最近门禁运行')
        for (const run of runs) {
          const steps = Array.isArray(run.steps) ? run.steps : []
          const passed = steps.filter((step) => step.ok).length
          out(
            `  ${run.gate || '-'}  ${run.ok ? '通过' : '失败'}  ${fmtTime(run.started_at)}  ${passed}/${steps.length} 步  ${fmtDuration(run.durationMs)}`,
          )
        }
      }
      if (statusBlock !== null) {
        out('')
        printStatusBlock(statusBlock)
      }
    }
  }
  return data
}

/** Human-readable byte size for the backup report. */
export function byteText(value) {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${unit === 0 ? String(size) : size.toFixed(1)} ${units[unit]}`
}

export async function cmdBackup(ctx) {
  const raw = ctx.flags['keep']
  let keep
  if (raw !== undefined) {
    keep = Number.parseInt(String(raw), 10)
    if (!Number.isInteger(keep) || keep < 1) throw new CliError('usage', '--keep 需要正整数')
  }
  let result
  try {
    result = createBackup(ctx.root, keep === undefined ? {} : { keep })
  } catch (error) {
    throw new CliError('io', error.message)
  }
  if (jsonMode === false) {
    out(`已创建快照 ${result.name}（${result.files} 个文件，${byteText(result.bytes)}）`)
    out(`位置 ${path.relative(ctx.root, result.path) || result.path}`)
    if (result.pruned.length > 0) out(`已剪枝 ${result.pruned.length} 份旧快照：${result.pruned.join('、')}`)
  }
  return { name: result.name, path: result.path, files: result.files, bytes: result.bytes, pruned: result.pruned }
}

export async function cmdDoctor(ctx) {
  const raw = ctx.flags['stale-hours']
  let staleHours
  if (raw !== undefined) {
    staleHours = Number.parseFloat(String(raw))
    if (!Number.isFinite(staleHours) || staleHours <= 0) throw new CliError('usage', '--stale-hours 需要正数')
  }
  const health = await collectHealth(ctx.root, null, {
    profile: 'full',
    maxFindings: 200,
    ...(staleHours === undefined ? {} : { staleHours }),
  })
  const report = { ok: health.ok, root: health.root, findings: health.findings }
  // 规则互斥子检查（T-20261121181318 / D-20261121-01）：只读、warn 语义、
  // 恒不影响 report.ok 与退出码；前提求不出的对进 undetermined，不判互斥。
  let consistency = null
  let initialized = false
  try {
    initialized = api.contract.initialized(ctx.root)
  } catch {
    initialized = false
  }
  if (initialized) {
    try {
      consistency = detectRuleConflicts({ root: ctx.root })
    } catch (error) {
      report.findings.push({
        id: 'rules-consistency',
        level: 'warn',
        message: 'unavailable：' + (error?.message ?? String(error)) + '（不代表健康）',
        hint: '检查 lib/gates/consistency.mjs 的规则源读取；重跑 flow doctor 观察',
      })
    }
  }
  if (consistency !== null) {
    report.consistency = consistency
    for (const conflict of consistency.conflicts) {
      report.findings.push({
        id: 'rules-consistency:' + conflict.id,
        level: 'warn',
        message:
          '规则互斥（' +
          conflict.level +
          '）：' +
          conflict.rules.map((rule) => rule.id + ' ' + rule.source.file + ':' + rule.source.line).join(' 与 '),
        hint: '只读检测，不改变退出码；互斥对明细见下方 rules-consistency 段',
      })
    }
    for (const item of consistency.undetermined) {
      report.findings.push({
        id: 'rules-consistency:' + item.id,
        level: 'warn',
        message: '规则互斥未判定：' + item.reason,
        hint: '前提求不出不判互斥（宁漏报不误报）',
      })
    }
    for (const item of consistency.sequenceSensitivity) {
      report.findings.push({
        id: 'rules-consistency:' + item.id,
        level: 'warn',
        message:
          '顺序敏感（非互斥）：done 的 tests 证据时间窗；重跑 gate run tests 可解开（floor 固定时），' +
          '风险是 floor 单调前移（再次 desc build/apply 后需再重跑一次）',
        hint: item.action,
      })
    }
  }
  /* 远程绑定体检（M3 / T-20261201233719）：绑定了但 origin 与绑定不一致 → warn。
     只读；判不出（未绑定/origin 读不到）不算不一致，不误报。 */
  if (initialized) {
    try {
      const loaded = api.contract.loadContract(ctx.root)
      collectWarnings(loaded.warnings)
      const binding = api.remote.remoteBindingStatus(ctx.root, loaded.contract)
      if (binding.error !== undefined) {
        report.findings.push({
          id: 'remote-binding',
          level: 'warn',
          message: 'remote.json 读不出来：' + binding.error,
          hint: 'flow remote bind 重建绑定，或删除 .agents/flow/remote.json 回到未绑定',
        })
      } else if (binding.bound === false) {
        report.findings.push({ id: 'remote-binding', level: 'ok', message: '未绑定（任务只存本地）' })
      } else if (binding.matchesOrigin === false) {
        report.findings.push({
          id: 'remote-binding',
          level: 'warn',
          message:
            '绑定的远程与 origin 不一致：绑定 ' + remoteLabelOf(binding.binding) +
            '，origin ' + (binding.origin === null ? '读不到（没有 origin 或不在 git 仓）' : remoteLabelOf(binding.origin)),
          hint: 'flow remote bind 按当前 origin 重新绑定，或确认 origin 是否换了仓',
        })
      } else if (binding.matchesOrigin === true) {
        report.findings.push({ id: 'remote-binding', level: 'ok', message: '已绑定 ' + remoteLabelOf(binding.binding) + '（与 origin 一致）' })
      } else {
        report.findings.push({
          id: 'remote-binding',
          level: 'ok',
          message: '已绑定 ' + remoteLabelOf(binding.binding) + '（origin 读不到，未比对）',
        })
      }
    } catch (error) {
      report.findings.push({
        id: 'remote-binding',
        level: 'warn',
        message: 'unavailable：' + (error?.message ?? String(error)) + '（不代表健康）',
        hint: '检查 .agents/flow/remote.json 与 flow remote status',
      })
    }
  }
  if (jsonMode === false) {
    for (const finding of report.findings) {
      if (finding.id.startsWith('rules-consistency')) continue
      const mark = finding.level === 'ok' ? '✓' : finding.level === 'warn' ? '!' : '✗'
      out(`${mark} ${finding.id}：${finding.message}${finding.hint === undefined ? '' : `（建议：${finding.hint}）`}`)
    }
    if (initialized === false) {
      out('! rules-consistency：台账未初始化，跳过规则互斥检测')
    } else if (consistency !== null) {
      if (consistency.conflicts.length === 0) {
        out(`✓ rules-consistency：未发现可判定的规则互斥（本次对表 ${consistency.checked.pairs} 对，已登记非穷尽）`)
      } else {
        out(`! rules-consistency：${consistency.conflicts.length} 对规则互斥（只读检测，不影响退出码）`)
        for (const conflict of consistency.conflicts) {
          out(`  ${conflict.id}（${conflict.level}）对象 ${conflict.objectKey}`)
          for (const rule of conflict.rules) {
            out(`    - ${rule.id} ${rule.source.file}:${rule.source.line}（${rule.strength}）${rule.statement}`)
          }
          out(`    为什么互斥：${conflict.why}`)
          out(`    建议方向：${conflict.suggestion}`)
        }
      }
      if (consistency.sequenceSensitivity.length > 0) {
        out(`  顺序敏感性（非互斥，可绕开）${consistency.sequenceSensitivity.length} 项：`)
        for (const item of consistency.sequenceSensitivity) {
          out(`  ${item.id}（${item.level}）对象 ${item.objectKey}`)
          for (const rule of item.rules) {
            out(`    - ${rule.id} ${rule.source.file}:${rule.source.line}（${rule.strength}）${rule.statement}`)
          }
          out(`    为什么是风险：${item.why}`)
          out(`    建议动作：${item.action}`)
          out(
            `    观测：implemented 计划 ${item.observed.implementedPlans} 条，走时间分支（无 test/** 或文件不存在）${
              item.observed.timeBranchActivePlans
            } 条，因计划含 test/** 跳过时间比较 ${item.observed.testsExistSkippedPlans} 条`,
          )
        }
      }
      if (consistency.undetermined.length > 0) {
        out(`  未判定 ${consistency.undetermined.length} 对（前提求不出，不判互斥）：`)
        for (const item of consistency.undetermined) out(`    ? ${item.id}：${item.reason}`)
      }
    }
    const errors = report.findings.filter((item) => item.level === 'error').length
    const warns = report.findings.filter((item) => item.level === 'warn').length
    out(`结果 ${report.ok ? '可用' : '不可用'}（error ${errors} · warn ${warns}）`)
  }
  if (report.ok === false) {
    const errors = report.findings.filter((item) => item.level === 'error').map((item) => item.message)
    throw new CliError('check-failed', `台账不可用：${errors.join('；')}`)
  }
  return report
}
