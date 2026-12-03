// 任务命令实现（自 packages/cli/bin/flow.mjs 原样搬出）
//
// `flow task *`、next/verify、archive/sweep/normalize 与任务格式门禁助手。

import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

import { CliError, clip, collectWarnings, confirmDelete, drainCoreWarnings, fmtDuration, fmtTime, loadContractFor, out, printListFooter, printRecord, readInteger, readJsonObject, readList, readPositiveInteger, readString, requireString, shortSha, sliceForHuman, table, textWidth } from './shared.mjs'
import { createBackup } from '../../../core/entry/fs.mjs'
import { FlowError, contract as backendContract, derive, gates, heartbeats, intents, remote, runner, tasks, warnings } from '../../../core/entry/backend.mjs'
import { adoptLine, dropLineRecord, resolveRevision } from '../../../core/entry/dispatch.mjs'
/* G4（T-20261202171525）：否决面的三个写入原语都走 core 公开面；语义词表（VETO_CHOICES）
   还没进 entry，只能深引用——cli→core 深引用在包方向矩阵里放行（同 contract-cmd.mjs）。 */
import { applyVetoAnswer, vetoSubtask, vetoTask } from '../../../core/entry/state.mjs'
import { VETO_CHOICES } from '../../../core/lib/veto.mjs'

/** 文本模式的归档结果（core 返回 {archived, candidates, days, cutoff, dryRun, locked}）。 */
export function printArchiveResult(result, days, dryRun) {
  const ids = result !== null && typeof result === 'object' && Array.isArray(result.archived) ? result.archived : []
  const candidates = result !== null && typeof result === 'object' && Number.isInteger(result.candidates) ? result.candidates : ids.length
  const cutoff =
    result !== null && typeof result === 'object' && (typeof result.cutoff === 'string' || typeof result.cutoff === 'number')
      ? String(result.cutoff)
      : ''
  const suffix = cutoff === '' ? '' : `，早于 ${cutoff}`
  if (result !== null && typeof result === 'object' && result.locked === true) {
    out('归档被写锁占用，本次跳过（下次运行会重试）')
    return
  }
  if (dryRun === true) {
    out(
      `检测到 ${candidates} 个到期任务（阈值 ${days} 天${suffix}）` +
        `${ids.length > 0 ? `：${ids.join(', ')}` : ''}（dry-run，未写盘）`,
    )
    return
  }
  if (ids.length === 0) out(`没有需要归档的任务（阈值 ${days} 天${suffix}）`)
  else out(`已归档 ${ids.length} 个任务（阈值 ${days} 天${suffix}）：${ids.join(', ')}`)
}

/** `task prune` 的人类输出行数上限（与 §9.9 的 --limit 默认值一致）。 */
const TASK_PRUNE_ROWS = 40

/** `task prune --status` 的 CLI 侧白名单：值非法按 usage（exit 1）拒绝，不静默过滤。 */
const TASK_PRUNE_STATUSES = ['draft', 'cancelled', 'archived']

/** `--status` 解析：缺省 cancelled,archived（**绝不**默认含 draft）。 */
function pruneStatusList(raw) {
  const values =
    raw === undefined
      ? ['cancelled', 'archived']
      : raw.split(',').map((value) => value.trim()).filter((value) => value !== '')
  for (const value of values) {
    if (TASK_PRUNE_STATUSES.includes(value) === false) {
      throw new CliError(
        'usage',
        `--status 只接受 ${TASK_PRUNE_STATUSES.join(',')}；${JSON.stringify(value)} 不是可清理状态（active/done 等非终态一律拒绝）`,
      )
    }
  }
  if (values.length === 0) throw new CliError('usage', `--status 至少给一个状态（${TASK_PRUNE_STATUSES.join(',')}）`)
  return values
}

/** 被跳过（引用 / created_at 读不出）的卡：原因或引用者清单一列。 */
function printPruneKept(kept) {
  out(`跳过 ${kept.length} 张：`)
  for (const row of kept.slice(0, TASK_PRUNE_ROWS)) {
    const detail = Array.isArray(row.refs) && row.refs.length > 0 ? row.refs.join('、') : row.reason
    out(`  ${row.id}  ${row.status}  ${detail}`)
  }
  if (kept.length > TASK_PRUNE_ROWS) out(`  … 其余 ${kept.length - TASK_PRUNE_ROWS} 张（--json 看全量）`)
}

/**
 * `task prune` 的人类输出（T-20261201233926）：清单 + 计数 + 下一步。
 * `--json` 形状由 core 返回值决定，这里不动它（§9.9）。
 */
export function printTaskPrune(result) {
  const removed = Array.isArray(result?.removed) ? result.removed : []
  const kept = Array.isArray(result?.kept) ? result.kept : []
  const statusText = Array.isArray(result?.status) ? result.status.join(',') : ''
  const ageText = result?.days === 0 ? '不按年龄过滤' : `早于 ${String(result?.cutoff ?? '?')}`
  if (result?.dryRun === true) {
    if (removed.length === 0) {
      out(`没有可清理的任务卡（状态 ${statusText}；${ageText}）`)
    } else {
      out(`将清理 ${removed.length} 张任务卡（状态 ${statusText}；${ageText}）：`)
      out(
        table(
          ['任务', '状态', '创建'],
          removed.slice(0, TASK_PRUNE_ROWS).map((row) => [
            row.id,
            row.status,
            row.created_at === null || row.created_at === undefined ? '-' : fmtTime(row.created_at),
          ]),
        ),
      )
      if (removed.length > TASK_PRUNE_ROWS) out(`… 其余 ${removed.length - TASK_PRUNE_ROWS} 张（--json 看全量）`)
    }
    if (kept.length > 0) printPruneKept(kept)
    out('（dry-run：没有写盘；真删加 --apply —— 会先强制 backup，被引用的卡默认跳过）')
    return
  }
  if (typeof result?.backup === 'string' && result.backup !== '') out(`已备份台账快照 ${result.backup}`)
  if (removed.length === 0) out(`没有可清理的任务卡（状态 ${statusText}；${ageText}）`)
  else out(`已清理 ${removed.length} 张任务卡（状态 ${statusText}；${ageText}）`)
  if (typeof result?.audit === 'string' && result.audit !== '') out(`审计 ${result.audit}`)
  if (kept.length > 0) printPruneKept(kept)
}

/** 任务列表标题列宽（显示宽度，宽字符按 2 算；与改动前一致）。 */
const TASK_LIST_TITLE_WIDTH = 56
/** 捕获噪声标记（M5）：只在文本列表出现，`--json` 不动。 */
const CAPTURE_MARK = ' [capture]'

/**
 * 任务列表的标题列（T-20261112151422 / M5）。
 *
 * `source.kind === 'utterance'` 且**未到终态**的卡在列尾加 `[capture]`：这正是需要
 * 人工清理的「捕获噪声卡」；已 done/archived 的旧捕获卡不标（标记的目的是待办可见，
 * 不是给历史记账加噪）。标记的宽度先让出来再裁剪标题，保证整列不超过
 * {@link TASK_LIST_TITLE_WIDTH} 个显示宽度（中文标题也成立）。
 */
export function listTitle(record, terminalStages = []) {
  const terminal = terminalStages instanceof Set ? terminalStages : new Set(terminalStages)
  const capture = record?.source?.kind === 'utterance' && terminal.has(record.stage) === false
  if (capture === false) return clip(record?.title, TASK_LIST_TITLE_WIDTH)
  return `${clip(record?.title, TASK_LIST_TITLE_WIDTH - textWidth(CAPTURE_MARK))}${CAPTURE_MARK}`
}

/**
 * `--parent <T-id>`：`''`/`none`/`null` 表示清空（根）。其余原样交给 core 校验
 * （宽引用/父须存在/禁自指/禁环 → invalid/退出码 2）。
 */
export function readParentFlag(flags) {
  const raw = readString(flags, 'parent')
  if (raw === undefined) return undefined
  // 归一规则与 `flow_task` 共用 api.tasks.normalizeParentInput（''/none/null → 根）。
  return tasks.normalizeParentInput(raw)
}

// ------------------------------------------- 远程 issue（M1 / T-20261129202339）
//
// opt-in：显式 `--remote`，或项目契约写了 `tasks.source='remote'`。默认不启用，
// 所以既有 add/list/show 的行为完全不变。
//
// 任务推进**必须在线**（用户 2026-11-29 决定）：没有 pending 缓冲、没有离线同步命令。
// add --remote 直接建 issue，建成才写卡；任何失败都回滚本次新建的卡并报错 exit 4。

/** 项目绑定（M3 / T-20261201233719）：读不到返回 null；文件坏了按 invalid 抛（不静默当「未绑定」）。 */
function remoteBindingOf(ctx, contract) {
  try {
    return remote.readRemoteBinding(ctx.root, contract)
  } catch (error) {
    const kind = typeof error?.kind === 'string' ? error.kind : 'io'
    throw new CliError(kind === 'invalid' ? 'invalid' : 'io', String(error?.message ?? error))
  }
}

/** 只读命令（list/show）的远程模式：只有显式 `--remote` 或契约 `tasks.source=remote`。
    项目绑定不把只读命令变成「必须联网」——薄卡本地有 title/status，离线也能显示。 */
function wantsRemote(flags, contract) {
  return flags.remote === true || remote.remoteModeOf(contract)
}

/**
 * `task add` 的远程模式（M3 默认走绑定）。优先级：
 *   `--local`（显式降级）> `--remote`（显式）> 契约 `tasks.source=remote` > 项目绑定。
 */
function addWantsRemote(ctx, contract) {
  if (ctx.flags.local === true) return false
  if (ctx.flags.remote === true) return true
  if (remote.remoteModeOf(contract)) return true
  return remoteBindingOf(ctx, contract) !== null
}

/** `--adapter github|local` / `--repo owner/repo` 归一成 core 的 options。 */
function remoteOptionsOf(flags) {
  const raw = readString(flags, 'repo')
  const parts = typeof raw === 'string' && raw.includes('/') ? raw.trim().split('/') : []
  if (typeof raw === 'string' && raw.trim() !== '' && (parts.length !== 2 || parts[0] === '' || parts[1] === '')) {
    throw new CliError('usage', '--repo 需要 <owner>/<repo> 形式：' + raw)
  }
  return { adapterName: readString(flags, 'adapter'), owner: parts[0], repo: parts[1] }
}

/**
 * adapter 选项 = 显式 `--adapter`/`--repo` 优先，其余取项目绑定（labels 一并带上）。
 * 没有绑定时与 ({@link remoteOptionsOf}) 等价，既有 `--remote` 行为不变。
 */
function remoteOptionsFor(ctx, contract) {
  return remote.resolveRemoteOptions(ctx.root, contract, remoteOptionsOf(ctx.flags))
}

/** 远程真源下 list/show 先证明能联网：断网明确报「需要联网」，绝不返回空列表冒充没任务。 */
function requireRemoteOnline(ctx, contract) {
  try {
    return remote.assertRemoteReachable(ctx.root, contract, remoteOptionsFor(ctx, contract))
  } catch (error) {
    throw new CliError(typeof error?.code === 'string' ? error.code : 'io', String(error?.message ?? error))
  }
}

// ------------------------------------------- 远端校验（M2-lite / T-20261129212045）
//
// 「合并即关闭」：卡收口时远端必须跟着走。三条纪律：
//   1. 关闭/读取一律 `gh api` REST（`gh issue close` 走 GraphQL，真机连续 504）；
//   2. 校验失败**不放行**——离线/凭据/PR 没合并都 exit 4，卡一字不动；
//   3. `RemoteError.kind` 必须进文案：offline 等网络、auth 修凭据、not-found 补 issue。

/**
 * 远端校验失败 → CLI 错误。离线/凭据/不存在都是 **exit 4**（io）；
 * 只有 adapter 配置非法（kind=invalid）是 exit 2，那是用法/配置错误不是网络问题。
 */
function remoteCheckFailure(error) {
  const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
  const message = error instanceof Error ? error.message : String(error)
  const code = kind === 'invalid' ? 'invalid' : 'io'
  return new CliError(code, '远端校验失败（' + kind + '）：' + message + '；卡没有动，校验失败不放行')
}

/** `--pr <n>`：正整数；其余是用法错误。 */
function readPrNumber(flags) {
  const raw = readString(flags, 'pr')
  if (raw === undefined) return undefined
  const number = Number(raw)
  if (Number.isInteger(number) === false || number <= 0) {
    throw new CliError('usage', '--pr 需要正整数 PR 编号：' + raw)
  }
  return number
}

/** 卡上的 `remote` 投影；拿不到合法编号视为「没有远程」（与 core 的漂移检查同口径）。 */
function taskRemoteLinkOf(record) {
  const value = record?.remote
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const number = Number(value.number)
  if (Number.isInteger(number) === false || number <= 0) return null
  const text = (item) => (typeof item === 'string' ? item.trim() : '')
  return { provider: text(value.provider), owner: text(value.owner), repo: text(value.repo), number }
}

/**
 * add 的即时提交：**直接建 issue**，建成才写卡。
 *
 * 失败语义（用户 2026-11-29 决定，无离线缓冲）：
 *   - 建 issue 失败（离线/凭据/其它）→ core 回滚刚建的卡，这里统一报 exit 4，
 *     文案点明「任务真源在远程 issue，需要联网；本地不缓存（设计如此）」；
 *   - 写卡失败 → core 关闭刚建的 issue 并评论说明（不留孤儿），同样回滚卡后报错。
 */
/** M4：薄卡判据——远程投影 + 合法 issue 编号（与 card-format 的 isRemoteBackedCard 同口径）。 */
function isThinCard(record) {
  return record?.projectedFrom === 'remote' && taskRemoteLinkOf(record) !== null
}

/**
 * M4：按**卡上的 remote** 建 adapter（显式 --adapter/--repo 覆盖，其余跟卡走），
 * 让 sync/note/manual-review/done 都读同一张 issue/PR，不各建各的。
 */
function adapterForCard(ctx, contract, record) {
  const link = taskRemoteLinkOf(record)
  if (link === null) return null
  const explicit = remoteOptionsOf(ctx.flags)
  return remote.createAdapterFor(ctx.root, {
    contract,
    adapterName: explicit.adapterName === undefined ? link.provider || undefined : explicit.adapterName,
    owner: explicit.owner === undefined ? link.owner || undefined : explicit.owner,
    repo: explicit.repo === undefined ? link.repo || undefined : explicit.repo,
  })
}

function submitToRemote(ctx, contract, record) {
  let result
  try {
    result = remote.submitTask(ctx.root, contract, record, remoteOptionsFor(ctx, contract))
  } catch (error) {
    const kind = typeof error?.kind === 'string' ? error.kind : 'io'
    const detail = String(error?.message ?? error)
    throw new CliError(
      'io',
      detail + '（错误类型：' + kind + '）\n本次没有留下任何本地记录：任务卡已回滚，也没有 pending 缓冲（设计如此）。',
    )
  }
  if (!ctx.json) {
    const where = [result.remote.owner, result.remote.repo].filter((part) => part !== '').join('/')
    out('  已建成远程 issue #' + String(result.remote.number) + '（' + result.remote.provider + (where === '' ? '' : ' ' + where) + '）')
    if (result.url !== '') out('  ' + result.url)
  }
  return tasks.getTask(ctx.root, contract, record.id)
}

/**
 * `--source-json` 的形状闸（G2，T-20261202171525）。
 *
 * 只判「core 会不会接受」，不重写语义：core 的 `validateCaptureSource` 要求捕获来源
 * 是 `kind/key/at` 三元组（kind 只接受 utterance|control），建卡 git 绑定是
 * `line={branch,base}`（T-20261128085512 拆的 union），两者**可以同时给**（core 允许）；
 * 两者皆无的空 source 一律拒——那正是「插件自己拼 source 拼漏了」的样子。
 * `attachments` 等结构交给 core 严格校验（这里只挡连形状都不成立、会变成 exit 2 的输入）。
 */
function validateSourceInput(source) {
  const isObject = source !== null && typeof source === 'object' && Array.isArray(source) === false
  if (isObject === false) throw new CliError('usage', '--source-json 需要一个 JSON 对象（与 core 的 task.source 同形）')
  const line = source.line
  const hasLine = line !== undefined && line !== null
  if (hasLine) {
    if (typeof line !== 'object' || Array.isArray(line)) {
      throw new CliError('usage', '--source-json 的 line 必须是 {branch, base} 对象')
    }
    for (const name of ['branch', 'base']) {
      if (typeof line[name] !== 'string' || line[name].trim() === '') {
        throw new CliError('usage', '--source-json 的 line.' + name + ' 必须是非空字符串')
      }
    }
  }
  const hasCaptureFacts = source.kind !== undefined || source.key !== undefined || source.at !== undefined
  if (hasCaptureFacts === false) {
    if (hasLine) return
    throw new CliError(
      'usage',
      '--source-json 必须带捕获三元组（kind/key/at）或 line={branch,base}（core 拒绝空 source）',
    )
  }
  if (source.kind !== 'utterance' && source.kind !== 'control') {
    throw new CliError('usage', "--source-json 的 kind 只接受 'utterance'|'control'（捕获来源）")
  }
  for (const name of ['key', 'at']) {
    if (typeof source[name] !== 'string' || source[name].trim() === '') {
      throw new CliError('usage', '--source-json 的 ' + name + ' 必须是非空字符串（source 与 core 同形：kind/key/at）')
    }
  }
}

/**
 * 有绑定的建卡路径（M3 / T-20261201233719 薄卡模型）：**先建 issue、再写薄卡**。
 *
 * 薄卡不复制内容：`--notes` 只进 issue 正文，本地不存；`--parent` / `--experiment` /
 * `--mount` 是厚卡的本地结构，薄卡无处安放——显式拒绝而不是静默丢掉（要厚卡就 `--local`）。
 *
 * 失败语义沿用远程路径（用户 2026-11-29 决定）：任何失败 exit 4，本地零残留；issue 已建成
 * 但写卡失败时 core 会关闭该 issue 并留评论（不留孤儿）。
 */
async function submitThinCard(ctx, contract, input) {
  const unsupported = [
    ['parent', '--parent'],
    ['experiment', '--experiment'],
    ['mount', '--mount / --mount-kind'],
  ].filter(([field]) => Object.hasOwn(input, field))
  if (unsupported.length > 0) {
    throw new CliError(
      'usage',
      unsupported.map(([, flag]) => flag).join(' / ') + ' 与项目绑定（远程薄卡）不能同时使用：' +
        '薄卡以 issue 为准，这些本地结构不会被写进卡；需要本地厚卡请加 --local',
    )
  }
  /* 终态建卡是厚卡的形状（done_at/archived_at/cancelReason 白名单外）：薄卡不支持，显式拒绝，
     不做「悄悄丢掉时间戳/撤销原因」的半成品。 */
  if (input.stage === 'done' || input.stage === 'archived' || input.stage === 'cancelled') {
    throw new CliError(
      'usage',
      '薄卡不支持建卡即 ' + input.stage + '：请先普通建卡，再用 task done/rm 推进；要本地厚卡请加 --local',
    )
  }
  const thin = { title: input.title, type: input.type }
  if (typeof input.id === 'string' && input.id.trim() !== '') thin.id = input.id.trim()
  if (typeof input.stage === 'string') thin.stage = input.stage
  if (typeof input.status === 'string') thin.status = input.status
  if (typeof input.owner === 'string' && input.owner.trim() !== '') thin.owner = input.owner
  /* M4：审查方式随薄卡一起投影（它是一条人写下来的本地事实，内容仍在 issue）。 */
  if (typeof input.reviewMode === 'string' && input.reviewMode.trim() !== '') thin.reviewMode = input.reviewMode.trim()
  /* G2（T-20261202171525）：捕获来源随薄卡一起投影（薄卡白名单里有 source；内容仍在 issue）。 */
  if (input.source !== undefined) thin.source = input.source
  if (typeof input.notes === 'string' && input.notes.trim() !== '') thin.notes = input.notes
  let result
  try {
    result = remote.submitThinTask(ctx.root, contract, thin, remoteOptionsFor(ctx, contract))
  } catch (error) {
    const kind = typeof error?.kind === 'string' ? error.kind : 'io'
    const detail = String(error?.message ?? error)
    throw new CliError(
      kind === 'invalid' ? 'invalid' : 'io',
      detail + '（错误类型：' + kind + '）\n本次没有留下任何本地记录：薄卡还没写，也没有 pending 缓冲（设计如此）。',
    )
  }
  if (!ctx.json) {
    const where = [result.remote.owner, result.remote.repo].filter((part) => part !== '').join('/')
    out('已创建任务 ' + result.task + '  ' + input.title)
    out('  远程 issue #' + String(result.remote.number) + '（' + result.remote.provider + (where === '' ? '' : ' ' + where) + '）')
    if (result.url !== '') out('  ' + result.url)
    out('  薄卡：内容以 issue 为准（本地只存 id/remote/scope/acceptance/stage/syncState）')
  }
  /* 返回契约登记的 TASK 形状（与 list/show 同一条读投影）：薄卡磁盘上只有白名单字段，
     直接回 addTask 的原始记录会缺 parent/analysis/review 等必填键，还会多一个未登记的
     url——JSON 面必须过 validateInvocation('task.add')（用例钉住）。issue 链接不塞进
     记录里，要地址就 flow remote status / issue 本身。 */
  return tasks.getTask(ctx.root, contract, result.task)
}

/** 会写台账的子命令：跑一次 intent 恢复扫描（多步写崩溃后的补偿入口）。 */
const TASK_WRITE_SUBS = new Set(['add', 'update', 'done', 'claim', 'release', 'art', 'dispatch-queue', 'dispatch-ack', 'dispatch-close', 'archive', 'sweep', 'normalize', 'link', 'unlink', 'rm'])

/**
 * 任务域写原语的惰性加载入口（claim/release/art/dispatch-*）。
 *
 * claim/release 只在 lib/tasks/records.mjs 里实现一次；CLI 不复制规则。backend/api
 * 的 `tasks` 命名空间是显式白名单（别的域的写域），所以这里直接 import 域模块。
 */
async function loadTaskRecords() {
  return await import(new URL('../../../core/entry/records.mjs', import.meta.url).href)
}

/** 会话判活探针（心跳台账，与 task update 的 owner 守卫同一口径）。 */
function livenessProbe(root, contract) {
  return (session) => {
    try {
      const status = heartbeats.heartbeatStatus(root, contract, session)
      if (status.record !== null && status.record !== undefined && status.record.status === 'done') return false
      return status.liveness === 'live'
    } catch {
      return undefined
    }
  }
}

/**
 * acceptance 的 `cmd:` 条目里再包一层门禁运行 = 反模式（T-20261113110938）。
 *
 * `gate:<gateId>` 由 verify 进程内走 `core.runGate`，门禁失败会如实判负；而
 * `cmd:node packages/cli/bin/flow.mjs gate run <id>` 是**再起一个 CLI**：门禁会重复执行，且外层
 * 命令的退出码不承载门禁结论（`gate run` 门禁失败时进程仍 exit 0 → 假阳性）。
 * 命中即 usage 错误，引导改写成 `gate:<gateId>`。
 */
const NESTED_GATE_RUN_RE = /\bflow(?:\.mjs)?\s+gate\s+run\b/


/**
 * --mount-kind/--mount 必须成对给出；--mount none/null/'' 清空挂载。
 * 单值：CLI 不给重复 flag，多值形状由 core 的 normalizeMountField 再拒一次。
 */
function readMountFlags(flags, hint) {
  const kind = readString(flags, 'mount-kind')
  const raw = readString(flags, 'mount')
  if (kind === undefined && raw === undefined) return undefined
  /* 清空允许只给 --mount none（不需要 kind）；设置则必须成对。 */
  if (raw !== undefined && (/^(none|null)$/i.test(raw.trim()) || raw.trim() === '')) return null
  if (kind === undefined || raw === undefined) throw new CliError('usage', hint)
  return { kind: kind.trim(), id: raw.trim() }
}

/** T-20261128085512：建卡即开线的 git 薄封装（--branch 只建分支，不建工作树）。 */
function runGit(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  return {
    status: result.status,
    stdout: String(result.stdout ?? '').trim(),
    stderr: String(result.stderr ?? '').trim(),
  }
}

export async function cmdTask(ctx, sub) {
  const { flags } = ctx
  if (!sub) {
    throw new CliError(
      'usage',
      '用法: flow task <list|show|sync|note|next|verify|add|update|done|claim|release|art|dispatch-queue|dispatch-ack|dispatch-close|dispatch-list|archive|sweep|prune|normalize|link|unlink|rm>',
    )
  }
  const contract = loadContractFor(ctx, ctx.root)

  /* T-20261112183138-02：命令入口恢复扫描。只写一次（幂等），失败只记 warning——
     补偿扫描不该挡住用户本来要做的命令。 */
  if (TASK_WRITE_SUBS.has(sub)) {
    try {
      const recovered = intents.recoverIntents(ctx.root, contract)
      if (ctx.json !== true && recovered.items.length > 0) {
        const settled = recovered.items.filter((item) => item.action !== 'skipped').length
        out(`intent 恢复：扫描 ${recovered.scanned} 条，处理 ${settled} 条`)
      }
    } catch (error) {
      collectWarnings([`intent-recovery-skipped: ${error?.message ?? String(error)}`])
    }
  }

  if (sub === 'list') {
    if (wantsRemote(flags, contract)) requireRemoteOnline(ctx, contract)
    const records = await tasks.listTasks(ctx.root, contract)
    /* 派工回执投影（T-20261113163323）：open claim 与孤儿标记是**读投影**，只加在
       CLI 列表上（面板另片）。`claim` 字段是可选形状（lib/cli/contract.mjs 的 TASK）。 */
    const taskClaims = await loadTaskRecords()
    const probe = livenessProbe(ctx.root, contract)
    const projected = records.map((record) => {
      const claim = taskClaims.claimStateOf(record, { isSessionLive: probe })
      return claim === null ? record : { ...record, claim }
    })
    if (!ctx.json) {
      if (records.length === 0) out('（没有任务记录）')
      else {
        /* 捕获噪声标记（T-20261112151422 / M5）：`source.kind === 'utterance'` 且
           还没到终态的行，在标题列尾加 `[capture]`，让「待人工清理的捕获卡」一眼可见。
           终态集合取自阶段机的单一真源（懒加载，与 `flow task next` 同一入口）。
           文本模式专用：`--json` 不改形状（`source` 本来就在记录里）。 */
        const utterance = records.some((record) => record?.source?.kind === 'utterance')
        const terminal = utterance === false ? new Set() : new Set((await loadStageModel()).NEXT_TERMINAL_STAGES)
        const { shown, total } = sliceForHuman(projected, ctx.flags)
        out(
          table(
            ['ID', '状态', 'owner', '更新', '标题'],
            shown.map((record) => [
              record.id,
              /* M4：薄卡打印派生阶段（阶段列由 GitHub 事实派生，不是本地 stage 字段）。 */
              ((view) => (view.derived === true ? (record.status || '-') + ' · ' + view.stage + '（派生）' : record.status || '-'))(derive.derivedViewOf(record)),
              clip(record.owner || '-', 16),
              fmtTime(record.updated_at),
              (listTitle(record, terminal) || '（需联网从 issue 读取）') + (record.claim?.orphan === true ? ' [orphan]' : ''),
            ]),
          ),
        )
        printListFooter(total, shown.length)
      }
    }
    return projected
  }

  if (sub === 'show') {
    const id = requireString(flags, 'id', '用法: flow task show <id>')
    if (wantsRemote(flags, contract)) requireRemoteOnline(ctx, contract)
    const record = await tasks.getTask(ctx.root, contract, id)
    /* M4：薄卡打印派生阶段 + 待审项；厚卡继续用九段状态机（derived=false，不打印）。 */
    const view = derive.derivedViewOf(record)
    if (view.derived === true && !ctx.json) {
      const syncedAt = typeof record.lastKnown?.syncedAt === 'string' && record.lastKnown.syncedAt !== '' ? record.lastKnown.syncedAt : '未同步'
      out(
        '阶段 ' + view.stage + '（派生；reviewMode=' + view.reviewMode + '；synced ' + syncedAt + '）' +
          (view.reviewPending.length > 0 ? '；待审 ' + view.reviewPending.join('+') : ''),
      )
    }
    const showRecords = await loadTaskRecords()
    const openDecisions = typeof showRecords.openTaskDecisions === 'function' ? showRecords.openTaskDecisions(ctx.root, contract, id) : []
    if (openDecisions.length > 0 && !ctx.json) out('open 决策：' + openDecisions.join(', '))
    if (!ctx.json) printRecord(record)
    /* G1（T-20261202161503）：CAS 的读入口。revision 是整条磁盘记录的 sha256 前 16 位
       （taskRevisionOf），只在读时投影、不落盘：插件先 show 取 revision，再带
       `task update --expected-revision` 写回，记录被并发改过就 conflict。
       M4：薄卡额外带派生阶段视图 derived（厚卡 derived=false，不打印）。 */
    return { ...record, openDecisions, derived: view, revision: tasks.taskRevisionOf(ctx.root, contract, id) }
  }

  if (sub === 'add') {
    const input = {}
    for (const key of ['title', 'type', 'status', 'stage', 'owner', 'notes']) {
      const value = readString(flags, key)
      if (value !== undefined) input[key] = value
    }
    const experiment = readString(flags, 'experiment')
    if (experiment !== undefined) input.experiment = experiment.trim() === '' ? null : experiment
    /* M4（T-20261202131547）：审查方式由**人**显式声明（缺省 remote，不按关键词猜）。 */
    const reviewMode = readString(flags, 'review')
    if (reviewMode !== undefined) {
      const mode = reviewMode.trim().toLowerCase()
      if (['remote', 'manual', 'both'].includes(mode) === false) {
        throw new CliError('usage', '--review 只接受 remote|manual|both：' + reviewMode)
      }
      input.reviewMode = mode
    }
    const mount = readMountFlags(flags, '用法: flow task add … --mount-kind module|aspect --mount <id>')
    if (mount !== undefined) input.mount = mount
    /* G2（T-20261202171525）：捕获来源由调用方以 JSON 传入（插件不再自己拼 source）。
       形状闸在这里做（usage/exit 1）：core 仍会严格复核，但 CLI 是输入通道，坏输入
       不该落进 core 的 invalid（exit 2）里被当成「校验失败」。 */
    const sourceJson = readJsonObject(flags, 'source-json')
    if (sourceJson !== undefined) {
      validateSourceInput(sourceJson)
      input.source = sourceJson
    }
    const addReason = readString(flags, 'reason')
    if (input.stage === 'cancelled' || input.status === 'cancelled') {
      if (addReason === undefined || addReason.trim() === '') {
        throw new CliError('usage', 'task add --stage cancelled 必须给 --reason <原因>')
      }
      input.cancelReason = addReason.trim()
    }
    const explicitId = readString(flags, 'id')
    if (explicitId !== undefined && explicitId.trim() !== '') input.id = explicitId.trim()
    const parent = readParentFlag(flags)
    if (parent !== undefined) input.parent = parent
    if (!input.title) throw new CliError('usage', '用法: flow task add --title T [...]')
    /* T-20261128085512：建卡即开线（默认关：不加 --branch 时行为完全不变）。
       顺序固定「切分支 → 写卡（含 source.line）→ 登记 worktrees.json」；任一步失败
       按相反顺序补偿（撤记录 → 删卡 → 删分支），打印已回滚项，exit 非 0。 */
    if (flags.local === true && flags.remote === true) {
      throw new CliError('usage', '--local 与 --remote 互斥：--local 是显式降级为纯本地卡')
    }
    const wantsBranch = flags['branch'] === true
    /* --branch 自己写 source.line（bindTaskLine）；再收一份 --source-json 就是同一张卡上
       两份互相覆盖的 source 事实，直接拒绝而不是让后写的静默赢。 */
    if (wantsBranch === true && input.source !== undefined) {
      throw new CliError('usage', '--branch 与 --source-json 互斥：--branch 自己写 source.line，同一张卡不能带两份 source 事实')
    }
    /* `--branch` 建卡即开线是本地厚卡的形态（source.line + 分支/工作树登记），薄卡内容在
       issue、本地无处安放这些结构：绑定/远程真源下要开线必须显式 --local，不静默退回厚卡
       （否则「有绑定默认走远程」会在这条路径上悄悄失效）。 */
    /* M4（T-20261202131547）：薄卡也能开线——线名从**卡号派生**（line/<id 小写>），
       不再要求卡里存 source.line（薄卡不存本地结构）。issue/卡一旦建成就是远端真源，
       分支失败不回滚它们，只降级成警告（一次 git 失败不该把已建好的任务丢掉）。 */
    if (wantsBranch === true && flags.local !== true && addWantsRemote(ctx, contract)) {
      /* 先把 base 解析出来再建卡：校验失败必须发生在任何副作用之前（否则卡与 issue 已建、分支没建）。 */
      const thinBaseFlag = readString(flags, 'base')
      const thinBaseRev = thinBaseFlag === undefined || thinBaseFlag.trim() === '' ? 'main' : thinBaseFlag.trim()
      const thinBaseSha = resolveRevision(ctx.root, thinBaseRev)
      if (thinBaseSha === '') {
        throw new CliError('invalid', 'base 不存在：' + thinBaseRev + '（未创建任务卡与 issue：--branch 要求 base 可解析）')
      }
      const created = await submitThinCard(ctx, contract, input)
      const derived = 'line/' + String(created.id).toLowerCase()
      const made = runGit(ctx.root, ['branch', derived, thinBaseSha])
      if (made.status !== 0) {
        collectWarnings([
          'branch-skipped: 分支 ' + derived + ' 创建失败（' + (made.stderr || made.stdout) + '）；任务卡与 issue 已建，' +
            '可稍后 flow worktree new ' + String(created.id).toLowerCase() + ' --card ' + created.id + ' 补线',
        ])
      } else {
        try {
          adoptLine(ctx.root, { branch: derived, card: created.id, base: thinBaseSha, materialize: true })
        } catch (error) {
          collectWarnings([
            'line-record-skipped: 线记录登记失败（' + String(error?.message ?? error) + '）；分支已建，' +
              '可稍后 flow worktree adopt ' + derived + ' --card ' + created.id,
          ])
        }
        if (!ctx.json) out('  分支：' + derived + '（base ' + thinBaseSha.slice(0, 12) + '；线名由卡号派生，薄卡不存 source.line）')
      }
      return created
    }
    /* 项目绑定 + 无 --branch：先建 issue、再写薄卡（M3 薄卡模型）；--local 显式降级为厚卡
       （旧行为不变，只多一个 syncState:'local-only' 标记）。 */
    if (wantsBranch === false) {
      if (addWantsRemote(ctx, contract)) return submitThinCard(ctx, contract, input)
      if (flags.local === true) input.syncState = 'local-only'
      const record = await tasks.addTask(ctx.root, contract, input)
      if (!ctx.json) out(`已创建任务 ${record.id}  ${record.title}`)
      if (flags.local !== true && wantsRemote(flags, contract)) return submitToRemote(ctx, contract, record)
      return record
    }
    const baseFlag = readString(flags, 'base')
    const baseRev = baseFlag === undefined || baseFlag.trim() === '' ? 'main' : baseFlag.trim()
    const baseSha = resolveRevision(ctx.root, baseRev)
    if (baseSha === '') throw new CliError('invalid', 'base 不存在：' + baseRev + '（未创建分支与卡）')
    let branch = ''
    let created = null
    const rolledBack = []
    try {
      created = await tasks.addTask(ctx.root, contract, input, {
        onLine: (record) => {
          const name = 'line/' + record.id.toLowerCase()
          const made = runGit(ctx.root, ['branch', name, baseSha])
          if (made.status !== 0) {
            throw new CliError(made.status === 128 ? 'conflict' : 'io', '创建分支失败：' + name + '：' + (made.stderr || made.stdout))
          }
          branch = name
          return { branch: name, base: baseSha }
        },
      })
      /* 第三步：登记 worktrees.json（一律走 CLI/核心，禁止手改 JSON）。 */
      adoptLine(ctx.root, { branch, card: created.id, base: baseSha, materialize: true })
    } catch (error) {
      /* 补偿顺序与创建相反：撤台账记录 → 删卡（--purge 留审计）→ 删分支。 */
      if (branch !== '') {
        try {
          const dropped = dropLineRecord(ctx.root, { branch })
          if (dropped.dropped === true) rolledBack.push('台账记录 ' + branch)
        } catch {
          rolledBack.push('台账记录 ' + branch + '（回滚失败，需人工处理）')
        }
      }
      if (created !== null) {
        try {
          const records = await loadTaskRecords()
          records.removeTask(ctx.root, contract, created.id, {
            purge: true,
            reason: 'task add --branch 补偿回滚：' + (error?.message ?? String(error)),
          })
          rolledBack.push('卡 ' + created.id + '（--purge，已留审计）')
        } catch {
          rolledBack.push('卡 ' + created.id + '（回滚失败，需人工处理）')
        }
      }
      if (branch !== '') {
        const deleted = runGit(ctx.root, ['branch', '-D', branch])
        if (deleted.status === 0) rolledBack.push('分支 ' + branch)
        else rolledBack.push('分支 ' + branch + '（回滚失败：' + (deleted.stderr || deleted.stdout) + '）')
      }
      const detail = rolledBack.length === 0 ? '未创建分支与卡（无可回滚项）' : '已回滚：' + rolledBack.join('、')
      throw new CliError(error?.code ?? 'io', String(error?.message ?? error) + '\n' + detail)
    }
    if (!ctx.json) {
      out(`已创建任务 ${created.id}  ${created.title}`)
      out('  分支：' + branch + '（base ' + baseSha.slice(0, 12) + '）')
      out('  worktrees.json 已登记；source.line 已写入卡')
    }
    /* 建卡即开线（--branch）暂不与 --remote 组合：分支/工作树是本地事实，远程提交与它
       不是一回事，混在一起会让回滚语义变复杂（本卡不做）。这里只提示，不静默丢。 */
    if (wantsRemote(flags, contract)) {
      collectWarnings(['remote-skipped: --branch 建卡即开线的路径暂不与 --remote 组合；本次只写本地卡（远程 issue 需人工补建，没有离线缓冲）'])
    }
    return created
  }


  if (sub === 'dispatch') {
    const { resolvePluginMode } = await import('../../../core/entry/dispatch.mjs')
    const { modeOf: legacyModeOf } = await import('../../../core/entry/dispatch.mjs')
    const pluginMode = resolvePluginMode({ root: ctx.root })
    if (pluginMode.mode === 'simple' || legacyModeOf(ctx.root) === 'simple') {
      throw new CliError('mode-denied', 'mode=simple 下 canDispatch=false：task dispatch 不可用；flow mode set multi 后重试')
    }
    const id = requireString(flags, 'id', '用法: flow task dispatch <id> --role analyzer|implementer|reviewer')
    const role = requireString(flags, 'role', 'flow task dispatch 需要 --role analyzer|implementer|reviewer')
    const normalized = role.trim() === 'analyzer' ? 'analyzer' : role.trim() === 'implementer' ? 'implementer' : role.trim() === 'reviewer' ? 'reviewer' : ''
    if (normalized === '') throw new CliError('usage', 'role 只接受 analyzer|implementer|reviewer')
    const task = tasks.getTask(ctx.root, contract, id)
    if (task === null) throw new CliError('not-found', '任务不存在：' + id)
    const from = task.stage ?? 'created'
    const targets = {
      analyzer: { created: 'queued-analysis', 'queued-analysis': 'analyzing' },
      implementer: { 'queued-implementation': 'implementing' },
      reviewer: { 'queued-review': 'reviewing' },
    }
    const to = targets[normalized][from]
    if (to === undefined) {
      throw new CliError('invalid', 'role=' + normalized + ' 不能从 stage=' + from + ' 派工；该阶段应找 ' + (from.startsWith('review') ? 'reviewer' : from.startsWith('implement') ? 'implementer' : 'analyzer'))
    }
    /* 派工即写 owner(session)+stage；role 边界由 assertRoleTransition 复核。 */
    const owner = readString(flags, 'owner') ?? readString(flags, 'session') ?? 'cli'
    const session = readString(flags, 'session')
    const taskRecords = await loadTaskRecords()
    const priorClaims = Array.isArray(task.checkpoints) ? task.checkpoints.filter((item) => item?.kind === 'claim') : []
    const prior = priorClaims.at(-1)
    if (prior && typeof prior.agent === 'string' && prior.role !== normalized) {
      try {
        taskRecords.releaseTask(ctx.root, contract, id, { agent: prior.agent, outcome: 'ok', reason: 'dispatch handoff to ' + normalized })
      } catch {
        /* 无 open claim 时忽略 */
      }
    }
    try {
      taskRecords.claimTask(ctx.root, contract, id, {
        agent: owner,
        role: normalized,
        ...(session === undefined ? {} : { session }),
      })
    } catch (error) {
      if (/already|已存在|重复/.test(String(error?.message)) === false) throw error
    }
    const updated = await tasks.updateTask(ctx.root, contract, id, { stage: to, owner }, {
      actorRole: normalized,
      reason: 'dispatch role=' + normalized,
      artifactGate: 'soft',
    })
    const summary = readString(flags, 'summary')
    const file = readString(flags, 'file')
    let artifact = null
    if (summary !== undefined && file !== undefined) {
      const withArtifact = taskRecords.putArtifact(ctx.root, contract, id, { role: normalized, summary, file })
      artifact = withArtifact.artifacts.at(-1)
    }
    const result = { ...updated, dispatch: { role: normalized, owner, from, to, artifact } }
    if (!ctx.json) out('已派工 ' + id + ' role=' + normalized + ' ' + from + ' → ' + to + ' owner=' + owner)
    return result
  }

  if (sub === 'update') {
    const id = requireString(flags, 'id', '用法: flow task update <id> [...]')
    const patch = {}
    for (const key of ['title', 'type', 'status', 'stage', 'owner', 'notes']) {
      const value = readString(flags, key)
      if (value !== undefined) patch[key] = value
    }
    // 与 `flow exp update --commits` 对齐：逗号分隔的短 sha 列表 → 记录的 commits 数组。
    const commits = readList(flags, 'commits')
    if (commits !== undefined) patch.commits = commits
    const experiment = readString(flags, 'experiment')
    if (experiment !== undefined) patch.experiment = experiment.trim() === '' ? null : experiment
    const parent = readParentFlag(flags)
    if (parent !== undefined) patch.parent = parent
    /* mount 解析必须在空 patch 检查之前：`--mount-kind/--mount` 本身就是合法字段。 */
    const noArtifact = readString(flags, 'no-artifact')
    const mount = readMountFlags(flags, '用法: flow task update … --mount-kind module|aspect --mount <id>')
    if (mount !== undefined) patch.mount = mount
    if (Object.keys(patch).length === 0) {
      throw new CliError('usage', 'task update 至少需要一个字段参数（如 --status）')
    }
    if (Object.hasOwn(patch, 'owner')) patch.owner = tasks.normalizeOwnerInput(patch.owner)
    /* Session ownership (D-20261108-05 = extend-owner): the CLI is an operator
       entry, so it does not impersonate a session; but it must not let anyone
       rewrite a task held by a **live** session. Liveness comes from the
       heartbeat ledger (pid/boot evidence), the same rule the panel uses. */
    const ownerOptions = {}
    if (Object.hasOwn(patch, 'owner')) {
      ownerOptions.isSessionLive = (session) => {
        try {
          const status = heartbeats.heartbeatStatus(ctx.root, contract, session)
          // A closed heartbeat (`endHeartbeat` → status done) is not an active
          // session even while its pid is still the host process.
          if (status.record !== null && status.record !== undefined && status.record.status === 'done') return false
          return status.liveness === 'live'
        } catch {
          return undefined
        }
      }
    }
    /* 派工回执覆盖通道（T-20261113163323）：没有 reviewer 回执时允许
       --no-dispatch --reason 收口，原因写进 kind:'no-dispatch' 回执。只对 done 生效。 */
    const noDispatch = flags['no-dispatch'] === true
    const dispatchReason = readString(flags, 'reason')
    if (noDispatch && (dispatchReason === undefined || dispatchReason.trim() === '')) {
      throw new CliError('usage', 'task update --no-dispatch 必须同时给 --reason <原因>（覆盖审查回执要留痕）')
    }
    const updateReason = readString(flags, 'reason')
    const mergedInto = readString(flags, 'merged-into')
    const cancelOptions = {}
    if (patch.stage === 'cancelled') {
      if (updateReason === undefined || updateReason.trim() === '') {
        throw new CliError('usage', 'task update --stage cancelled 必须给 --reason <原因>')
      }
      cancelOptions.cancelReason = updateReason.trim()
      if (mergedInto !== undefined && mergedInto.trim() !== '') cancelOptions.mergedInto = mergedInto.trim()
    }
    const actorRole = readString(flags, 'role')
    /* G1（T-20261202161503）：与 `flow config set --expected-revision` 同语义。
       传了就必须是非空字符串（core 侧校验），冲突由 core 抛 conflict（exit 2）。 */
    const expectedRevision = readString(flags, 'expected-revision')
    const writeOptions = {
      ...ownerOptions,
      ...cancelOptions,
      ...(actorRole === undefined ? {} : { actorRole }),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(updateReason === undefined ? {} : { reason: updateReason }),
      ...(noArtifact === undefined ? {} : { noArtifact }),
      // CLI 是用户/前端路径：交接产物门在这里按硬门执行。
      artifactGate: 'hard',
      ...(noDispatch ? { noDispatch: true, dispatchReason: dispatchReason.trim() } : {}),
    }
    const record = await tasks.updateTask(ctx.root, contract, id, patch, writeOptions)
    if (!ctx.json) out(`已更新任务 ${record.id}  ${record.status || '-'}  ${record.title}`)
    return { ...record, revision: tasks.taskRevisionOf(ctx.root, contract, id) }
  }

  /* M2-lite（T-20261129212045）：「把这张卡收口」的单一入口。
     无 remote → 就是 `task update <id> --stage done`，行为一字不变（既有 archived
     卡不受影响）；有 remote → 先只读校验远端，再写本地卡，最后关闭 issue。
     任何远程失败都 exit 4 且**本地一字未动**：校验失败不放行。 */
  if (sub === 'done') {
    const id = requireString(flags, 'id', '用法: flow task done <id> [--pr <number>]')
    const prNumber = readPrNumber(flags)
    const current = await tasks.getTask(ctx.root, contract, id)
    const link = taskRemoteLinkOf(current)
    const remoteCheck = {}
    let adapter = null
    let issueState = ''

    /* M4（T-20261202131547）：薄卡收口门——薄卡没有九段 stage，收口事实记在 syncState。
       三道门，缺一不放行（都 exit 4，卡一字不动）：
         1. 必须能在线核对远端（离线不算通过）；
         2. 关联 PR 必须 merged（只认 REST 布尔，不看 state）；
         3. reviewMode 含 manual 时，PR 评论里最后一条人工验证必须是 pass。 */
    if (current.projectedFrom === 'remote') {
      if (link === null) throw new CliError('invalid', '薄卡缺少 remote：阶段无处派生，先修好 remote 再收口')
      adapter = adapterForCard(ctx, contract, current)
      let synced
      try {
        synced = tasks.syncTaskRemote(ctx.root, contract, id, { adapter, ...(prNumber === undefined ? {} : { pr: prNumber }) })
      } catch (error) {
        const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
        throw new CliError('io', '远端校验失败（' + kind + '）：薄卡收口前必须在线核对远端：' + String(error?.message ?? error) + '；卡没有动')
      }
      if (synced.offline === true) throw new CliError('io', '远端不可达（offline）：薄卡收口必须在线核对 PR 合并状态；卡没有动')
      const gate = derive.doneGateOf(derive.factsOf(synced.record))
      if (gate.ok === false) {
        throw new CliError('io', '薄卡收口被拒（当前派生阶段 ' + synced.after + '）：' + gate.reasons.join('；') + '；卡没有动')
      }
      const closedRecord = tasks.markTaskSyncState(ctx.root, contract, id, 'closed')
      /* issue 关闭放在最后：本地写失败时远端一字未动；关闭失败时卡已 closed 而 issue 还开着，
         那正是 check issue-drift 要报的漂移，重跑 task done 幂等收敛。 */
      const issueStateValue = typeof synced.record.lastKnown?.issueState === 'string' ? synced.record.lastKnown.issueState : ''
      if (issueStateValue.toLowerCase() === 'closed') {
        remoteCheck.issue = { number: link.number, state: issueStateValue, closed: true }
        if (!ctx.json) out('issue #' + link.number + ' 已是 closed（跳过）')
      } else {
        try {
          const closed = adapter.closeIssue({ number: link.number })
          remoteCheck.issue = { number: link.number, state: typeof closed?.state === 'string' && closed.state !== '' ? closed.state : 'closed', closed: true }
        } catch (error) {
          const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
          throw new CliError('io', '薄卡已收口，但关闭 issue #' + link.number + ' 失败（' + kind + '）：' + String(error?.message ?? error) + '；重跑 task done 幂等重试')
        }
        if (!ctx.json) out('已关闭 issue #' + link.number)
      }
      /* remoteCheck.pr 的形状是契约里的 {number,state,merged}：state 取同步到的 PR 状态（不猜）。 */
      const prStateOf = synced.record.remote?.pr?.state ?? synced.record.lastKnown?.prState ?? ''
      remoteCheck.pr = { number: Number(synced.record.remote?.pr?.number), state: String(prStateOf), merged: true }
      if (!ctx.json) out('已完成任务 ' + closedRecord.id + '（薄卡：阶段 done 由 PR merged 派生，syncState=closed）')
      return { ...closedRecord, remoteCheck }
    }

    if (link === null) {
      if (prNumber !== undefined) {
        throw new CliError(
          'io',
          '这张卡没有 remote（没有对应的远程 issue），无法校验 PR #' + prNumber + '：要么先 `task add --remote`，要么去掉 --pr',
        )
      }
    } else {
      const explicit = remoteOptionsOf(flags)
      /* 默认跟随卡上的 remote（provider/owner/repo）；显式 --adapter/--repo 才覆盖。 */
      const adapterOptions = {
        contract,
        adapterName: explicit.adapterName === undefined ? link.provider || undefined : explicit.adapterName,
        owner: explicit.owner === undefined ? link.owner || undefined : explicit.owner,
        repo: explicit.repo === undefined ? link.repo || undefined : explicit.repo,
      }
      let issue
      try {
        adapter = remote.createAdapterFor(ctx.root, adapterOptions)
        issue = adapter.getIssue({ number: link.number })
      } catch (error) {
        throw remoteCheckFailure(error)
      }
      issueState = typeof issue?.state === 'string' ? issue.state : ''
      /* --pr 必须在关闭 issue **之前**验：PR 没合并就先把 issue 关了，等于用一次远端
         写把「没合完」记成「合完了」，事后再怎么查都补不回来。 */
      if (prNumber !== undefined) {
        let pr
        try {
          pr = adapter.getPullRequest({ number: prNumber })
        } catch (error) {
          throw remoteCheckFailure(error)
        }
        if (pr === null || typeof pr !== 'object' || pr.merged !== true) {
          const state = typeof pr?.state === 'string' && pr.state !== '' ? pr.state : 'unknown'
          const extra = pr?.unsupported === true ? '；adapter ' + link.provider + ' 没有 PR 概念' : ''
          throw new CliError(
            'io',
            'PR #' + prNumber + ' 未合并（state=' + state + '）' + extra + '；卡没有动，合并后再跑 task done',
          )
        }
        remoteCheck.pr = { number: prNumber, state: String(pr.state ?? ''), merged: true }
      }
    }

    /* 本地收口：与 `task update --stage done` 同一条写路径、同一组门（acceptance /
       派工 / 交接产物）；CLI 是用户路径，交接产物门按硬门执行。 */
    const noDispatch = flags['no-dispatch'] === true
    const reason = readString(flags, 'reason')
    if (noDispatch && (reason === undefined || reason.trim() === '')) {
      throw new CliError('usage', 'task done --no-dispatch 必须同时给 --reason <原因>（覆盖审查回执要留痕）')
    }
    const noArtifact = readString(flags, 'no-artifact')
    const actorRole = readString(flags, 'role')
    const updated = await tasks.updateTask(ctx.root, contract, id, { stage: 'done' }, {
      artifactGate: 'hard',
      ...(actorRole === undefined ? {} : { actorRole }),
      ...(reason === undefined ? {} : { reason }),
      ...(noArtifact === undefined ? {} : { noArtifact }),
      ...(noDispatch ? { noDispatch: true, dispatchReason: reason.trim() } : {}),
    })

    /* 最后才关闭 issue：本地写失败时远端一字未动；关闭失败时卡已 done 而 issue 还开着
       ——那正是 `check issue-drift` 要报的漂移，重跑 task done 幂等收敛。 */
    if (adapter !== null) {
      if (issueState.toLowerCase() === 'closed') {
        remoteCheck.issue = { number: link.number, state: issueState, closed: true }
        if (!ctx.json) out('issue #' + link.number + ' 已是 closed（跳过）')
      } else {
        try {
          const closed = adapter.closeIssue({ number: link.number })
          issueState = typeof closed?.state === 'string' && closed.state !== '' ? closed.state : 'closed'
        } catch (error) {
          const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
          const message = error instanceof Error ? error.message : String(error)
          throw new CliError(
            'io',
            '任务已收口，但关闭 issue #' + link.number + ' 失败（' + kind + '）：' + message + '；重跑 task done 幂等重试',
          )
        }
        remoteCheck.issue = { number: link.number, state: issueState, closed: true }
        if (!ctx.json) out('已关闭 issue #' + link.number)
      }
    }

    if (!ctx.json) out('已完成任务 ' + updated.id + '  ' + (updated.status || '-') + '  ' + updated.title)
    return { ...updated, remoteCheck }
  }

  if (sub === 'analysis' || sub === 'review') {
    const id = requireString(flags, 'id', '用法: flow task ' + sub + ' set <id> …')
    /* M4：人工验证（--manual-pass/--manual-fail）是**另一条**路径：记录必须落 PR 评论（真源在
       PR），本地只留 lastKnown 快照。--text/--verdict 的本地审查记录不适用于薄卡内容归 issue 的模型。 */
    const manualPass = flags['manual-pass'] === true
    const manualFail = flags['manual-fail'] === true
    if (sub === 'review' && (manualPass || manualFail)) {
      if (manualPass && manualFail) throw new CliError('usage', '--manual-pass 与 --manual-fail 互斥')
      const evidence = readString(flags, 'evidence')
      if (evidence === undefined || evidence.trim() === '') {
        throw new CliError('usage', 'flow task review --manual-pass|--manual-fail 必须给 --evidence "<读数/截图路径/命令输出>"（真机验证不接受「已验证」）')
      }
      const record = await tasks.getTask(ctx.root, contract, id)
      const adapter = adapterForCard(ctx, contract, record)
      if (adapter === null) throw new CliError('invalid', '这张卡没有 remote：人工验证记录必须落在 PR 上')
      let result
      try {
        result = tasks.manualReviewTaskRemote(ctx.root, contract, id, { verdict: manualPass ? 'pass' : 'fail', evidence }, { adapter })
      } catch (error) {
        const kind = typeof error?.kind === 'string' ? error.kind : ''
        throw new CliError(kind === 'invalid' || error?.code === 'invalid' ? 'usage' : 'io', '记录人工验证失败：' + String(error?.message ?? error))
      }
      if (!ctx.json) {
        out('已记录人工验证 ' + result.verdict + '（' + id + '，PR 评论）')
        if (result.url !== '') out('  ' + result.url)
        out('  阶段 ' + result.stage + '（派生）' + (result.reviewPending.length > 0 ? '；待审 ' + result.reviewPending.join('+') : '；审查待审项已清空'))
      }
      return { id: result.id, url: result.url, verdict: result.verdict, stage: result.stage, reviewPending: result.reviewPending }
    }
    if (sub === 'analysis') {
      const text = requireString(flags, 'text', 'flow task analysis set 需要 --text')
      const author = requireString(flags, 'author', 'flow task analysis set 需要 --author')
      const record = tasks.appendTaskAnalysis(ctx.root, contract, id, { text, author })
      if (!ctx.json) {
        out('已追加分析：' + record.id + '（author=' + author + '）')
        printRecord(record)
      }
      return record
    }
    const text = requireString(flags, 'text', 'flow task review set 需要 --text')
    const author = requireString(flags, 'author', 'flow task review set 需要 --author（不得是实现者）')
    const verdict = requireString(flags, 'verdict', 'flow task review set 需要 --verdict accept|reject|request-rebase')
    const role = readString(flags, 'role') ?? 'reviewer'
    const record = tasks.appendTaskReview(ctx.root, contract, id, { text, author, verdict, role })
    if (!ctx.json) {
      out('已记录审查：' + record.id + '（verdict=' + verdict + '，author=' + author + '）')
      printRecord(record)
    }
    return record
  }

  /* M4（T-20261202131547）：`task sync` —— 唯一「刷新远端事实」的入口。
     薄卡阶段由事实派生，所以同步是幂等的只读+写 lastKnown；离线时**一字不写**并提示。 */
  if (sub === 'sync') {
    const all = flags.all === true
    const id = all ? '' : requireString(flags, 'id', '用法: flow task sync <id> [--pr <n>] | flow task sync --all')
    const prNumber = readPrNumber(flags)
    const adapter = remote.createAdapterFor(ctx.root, { contract, ...remoteOptionsOf(flags) })
    let ids
    if (all) {
      const records = await tasks.listTasks(ctx.root, contract)
      ids = records.filter((record) => isThinCard(record)).map((record) => record.id)
      if (ids.length === 0) {
        if (!ctx.json) out('（没有需要同步的薄卡）')
        return { cards: [], offline: 0, changed: 0 }
      }
    } else {
      ids = [id]
    }
    const cards = []
    let offline = 0
    for (const taskId of ids) {
      let result
      try {
        result = tasks.syncTaskRemote(ctx.root, contract, taskId, { adapter, ...(prNumber === undefined ? {} : { pr: prNumber }) })
      } catch (error) {
        const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
        const code = error?.code === 'invalid' || kind === 'invalid' ? 'usage' : 'io'
        throw new CliError(code, '同步 ' + taskId + ' 失败（' + kind + '）：' + String(error?.message ?? error))
      }
      if (result.offline === true) {
        offline += 1
        if (!ctx.json) out('  ' + taskId + '：离线，保持 lastKnown 不变（阶段 ' + result.before + '）')
        continue
      }
      cards.push({ id: taskId, before: result.before, after: result.after, reviewPending: result.reviewPending, url: result.url })
      if (!ctx.json) {
        out(
          '  ' + taskId + '：' + result.before + ' → ' + result.after +
            (result.reviewPending.length > 0 ? '（待审 ' + result.reviewPending.join('+') + '）' : ''),
        )
      }
    }
    if (!ctx.json) out('已同步 ' + cards.length + ' 张薄卡' + (offline > 0 ? '；离线 ' + offline + ' 张保持上一次快照' : ''))
    return { cards, offline, changed: cards.filter((item) => item.before !== item.after).length }
  }

  /* M4：`task note` —— 分析/审查记录落 issue 评论区（本地不存副本），成功打印链接。 */
  if (sub === 'note') {
    const id = requireString(flags, 'id', '用法: flow task note <id> --text "<评论>"')
    const text = requireString(flags, 'text', 'flow task note 需要 --text "<评论>"')
    const record = await tasks.getTask(ctx.root, contract, id)
    const adapter = adapterForCard(ctx, contract, record)
    if (adapter === null) throw new CliError('invalid', '这张卡没有 remote：评论无处可发（厚卡的记录请用 task analysis/review --text）')
    let result
    try {
      result = tasks.noteTaskRemote(ctx.root, contract, id, text, { adapter })
    } catch (error) {
      const kind = typeof error?.kind === 'string' ? error.kind : ''
      throw new CliError(kind === 'invalid' || error?.code === 'invalid' ? 'usage' : 'io', '发评论失败：' + String(error?.message ?? error))
    }
    if (!ctx.json) {
      out('已发评论到 issue（' + id + '）')
      if (result.url !== '') out('  ' + result.url)
      out('  阶段 ' + result.stage + '（派生）')
    }
    return { id: result.id, url: result.url, stage: result.stage }
  }

  if (sub === 'claim') {
    const id = requireString(flags, 'id', '用法: flow task claim <id> --agent <name> --role analyzer|implementer|reviewer [--session <id>]')
    const agent = requireString(flags, 'agent', '用法: flow task claim <id> --agent <name> --role analyzer|implementer|reviewer')
    const role = requireString(flags, 'role', '用法: flow task claim <id> --agent <name> --role analyzer|implementer|reviewer')
    const session = readString(flags, 'session')
    const reason = readString(flags, 'reason')
    const taskRecords = await loadTaskRecords()
    const record = taskRecords.claimTask(
      ctx.root,
      contract,
      id,
      { agent, role, ...(session === undefined ? {} : { session }), ...(reason === undefined ? {} : { reason }) },
      { isSessionLive: livenessProbe(ctx.root, contract) },
    )
    if (!ctx.json) out(`已领取任务 ${record.id}（role=${role}，agent=${agent}）`)
    return record
  }

  if (sub === 'release') {
    const id = requireString(flags, 'id', '用法: flow task release <id> --agent <name> --outcome ok|aborted')
    const agent = requireString(flags, 'agent', '用法: flow task release <id> --agent <name> --outcome ok|aborted')
    const outcome = requireString(flags, 'outcome', '用法: flow task release <id> --agent <name> --outcome ok|aborted')
    const reason = readString(flags, 'reason')
    const file = readString(flags, 'file')
    const summary = readString(flags, 'summary')
    const role = readString(flags, 'role')
    const taskRecords = await loadTaskRecords()
    const record = taskRecords.releaseTask(ctx.root, contract, id, {
      agent,
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ...(file === undefined ? {} : { file }),
      ...(summary === undefined ? {} : { summary }),
      ...(role === undefined ? {} : { role }),
    })
    if (!ctx.json) out(`已关闭 ${record.id} 的 claim（agent=${agent}，outcome=${outcome}）`)
    return record
  }

  if (sub === 'art') {
    const verb = typeof ctx.artAction === 'string' ? ctx.artAction : ''
    const id = requireString(flags, 'id', '用法: flow task art <put|list|show> <id> [options]')
    const taskRecords = await loadTaskRecords()
    if (verb === 'put') {
      const role = requireString(flags, 'role', '用法: flow task art put <id> --role analyzer|implementer|reviewer --summary <摘要> --file <报告文件>')
      const summary = requireString(flags, 'summary', '用法: flow task art put <id> --role <角色> --summary <摘要> --file <报告文件>')
      const file = requireString(flags, 'file', '用法: flow task art put <id> --role <角色> --summary <摘要> --file <报告文件>')
      const agent = readString(flags, 'agent')
      const record = taskRecords.putArtifact(ctx.root, contract, id, {
        role,
        summary,
        file,
        ...(agent === undefined ? {} : { agent }),
      })
      const artifact = record.artifacts.at(-1)
      if (!ctx.json) out('已登记产物 ' + record.id + '  role=' + role + '  sha256=' + shortSha(artifact.sha256) + '  ' + artifact.path)
      return record
    }
    if (verb === 'list') {
      const role = readString(flags, 'role')
      const list = taskRecords.listArtifacts(ctx.root, contract, id, role === undefined ? {} : { role })
      if (!ctx.json) {
        if (list.length === 0) out('（没有产物）')
        else {
          out(table(
            ['角色', '阶段', '时间', 'sha256', '摘要', '路径'],
            list.map((item) => [item.role, item.stage, fmtTime(item.at), item.sha256.slice(0, 12), clip(item.summary, 32), item.path]),
          ))
        }
      }
      return list
    }
    if (verb === 'show') {
      const role = requireString(flags, 'role', '用法: flow task art show <id> --role analyzer|implementer|reviewer')
      const result = taskRecords.readArtifact(ctx.root, contract, id, { role })
      if (!ctx.json) {
        out('任务 ' + result.task + '  ' + result.role + '  ' + result.artifact.stage + '  ' + result.artifact.at)
        out('sha256 ' + shortSha(result.artifact.sha256) + '（--json 看全量）')
        out('路径   ' + result.artifact.path)
        out('摘要   ' + result.artifact.summary)
        out('')
        if (result.content !== '') out(result.content)
      }
      return result
    }
    throw new CliError('usage', '用法: flow task art <put|list|show> <id> [options]')
  }

  if (sub === 'dispatch-queue') {
    const id = requireString(flags, 'id', '用法: flow task dispatch-queue <id> --agent <name> --role analyzer|implementer|reviewer [--ttl 秒]')
    const agent = requireString(flags, 'agent', '用法: flow task dispatch-queue <id> --agent <name> --role <role>')
    const role = requireString(flags, 'role', '用法: flow task dispatch-queue <id> --agent <name> --role <role>')
    const ttl = readPositiveInteger(flags, 'ttl', '（--ttl 秒）')
    const taskRecords = await loadTaskRecords()
    const record = taskRecords.queueDispatch(ctx.root, contract, id, {
      agent,
      role,
      ...(ttl === undefined ? {} : { ttl }),
      requester: typeof process.env.DSH_SESSION_ID === 'string' ? process.env.DSH_SESSION_ID : '',
    })
    if (!ctx.json) out('已下单 ' + record.dispatch.id + '：task=' + record.id + ' agent=' + agent + ' role=' + role + ' attempt=' + record.dispatch.attempt)
    return record
  }

  if (sub === 'dispatch-ack') {
    const id = requireString(flags, 'id', '用法: flow task dispatch-ack <id> --agent <name>')
    const agent = requireString(flags, 'agent', '用法: flow task dispatch-ack <id> --agent <name>')
    const sessionFlag = readString(flags, 'session')
    const requester = readString(flags, 'requester')
    const taskRecords = await loadTaskRecords()
    const session =
      sessionFlag !== undefined && sessionFlag.trim() !== ''
        ? sessionFlag
        : typeof process.env.DSH_SESSION_ID === 'string' && process.env.DSH_SESSION_ID !== ''
          ? process.env.DSH_SESSION_ID
          : undefined
    const record = taskRecords.ackDispatch(ctx.root, contract, id, {
      agent,
      ...(session === undefined ? {} : { session }),
      ...(requester === undefined ? {} : { requester }),
    })
    if (!ctx.json) out('已领单 ' + record.dispatch.id + '（agent=' + agent + '，claim 已同批写入）')
    return record
  }

  if (sub === 'dispatch-close') {
    const id = requireString(flags, 'id', '用法: flow task dispatch-close <id> --outcome ok|failed|expired [--reason <原因>]')
    const outcome = requireString(flags, 'outcome', '用法: flow task dispatch-close <id> --outcome ok|failed|expired')
    const reason = readString(flags, 'reason')
    if (flags.force === true && (reason === undefined || reason.trim() === '')) {
      throw new CliError('usage', 'task dispatch-close --force 必须同时给 --reason <原因>（要写审计）')
    }
    const taskRecords = await loadTaskRecords()
    const record = taskRecords.closeDispatch(ctx.root, contract, id, {
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ...(flags.force === true ? { force: true } : {}),
    })
    if (!ctx.json) out('已关闭工单 ' + record.dispatch.id + '（outcome=' + outcome + '）')
    return record
  }

  if (sub === 'dispatch-list') {
    const stale = flags.stale === true
    const orphan = flags.orphan === true
    const session = readString(flags, 'session')
    const agent = readString(flags, 'agent')
    const taskRecords = await loadTaskRecords()
    let rows = taskRecords.listDispatches(ctx.root, contract, {
      stale,
      orphan,
      ...(session === undefined ? {} : { session }),
      isSessionLive: livenessProbe(ctx.root, contract),
    })
    /* T-20261113205947：--agent 支持精确名（role:taskId）与角色前缀（analyzer）。
       精确名含 ':'；不含 ':' 时按角色名过滤，便于一次看同角色所有卡。 */
    if (agent !== undefined && agent.trim() !== '') {
      const wanted = agent.trim()
      rows = rows.filter((row) => row.agent === wanted || (wanted.includes(':') === false && row.role === wanted))
    }
    if (!ctx.json) {
      if (rows.length === 0) out(stale ? '（没有过期/孤儿工单）' : '（没有工单）')
      else {
        out(table(
          ['任务', '工单', '状态', '角色', 'agent', 'attempt', '创建', '过期', '孤儿'],
          rows.map((row) => [
            row.task, row.id, row.status, row.role, row.agent, String(row.attempt),
            fmtTime(row.createdAt), fmtTime(row.expiresAt), row.orphan ? 'yes' : '-',
          ]),
        ))
      }
    }
    return rows
  }

  if (sub === 'archive') {
    const olderThan = readPositiveInteger(flags, 'older-than', '--older-than 需要正整数天数（例如 --older-than 30）')
    const dryRun = flags['dry-run'] === true
    // 与 task add 同一条判定（core 的 STORE_CONTRACT 是固定的 .agents/flow/flow.json）：
    // 未初始化按用法错误退出 1，由命令自己给出可操作的下一步。
    if (existsSync(path.join(ctx.root, '.agents', 'flow', 'flow.json')) === false) {
      throw new CliError('usage', '未初始化（未找到 .agents/flow/flow.json）；先运行 flow init')
    }
    // 0=关闭与越界 clamp/warning 都由 core.archiveTasks 统一判定（含 --older-than 覆盖）；
    // CLI 只负责人类输出与 `closed` 标记，不重复一套窗口逻辑。
    const reported = await tasks.archiveTasks(ctx.root, contract, {
      ...(olderThan === undefined ? {} : { days: olderThan }),
      dryRun,
    })
    const result =
      reported !== null && typeof reported === 'object' && reported.days === 0 ? { ...reported, closed: true } : reported
    if (!ctx.json) {
      if (result !== null && typeof result === 'object' && result.days === 0) {
        out('任务归档已关闭（tasks.archiveAfterDays=0）；用 --older-than N 显式指定天数')
      } else {
        printArchiveResult(result, result?.days, dryRun)
      }
    }
    return result
  }

  if (sub === 'sweep') {
    const hours = readPositiveInteger(
      flags,
      'older-than-hours',
      '--older-than-hours 需要正整数小时（例如 --older-than-hours 24）',
    )
    const dryRun = flags['dry-run'] === true
    if (existsSync(path.join(ctx.root, '.agents', 'flow', 'flow.json')) === false) {
      throw new CliError('usage', '未初始化（未找到 .agents/flow/flow.json）；先运行 flow init')
    }
    const result = await tasks.sweepUtteranceTasks(ctx.root, contract, {
      ...(hours === undefined ? {} : { olderThanHours: hours }),
      dryRun,
    })
    if (!ctx.json) {
      const closed = Array.isArray(result.closed) ? result.closed : []
      if (closed.length === 0) {
        out(`没有需要归档的捕获噪声卡（阈值 ${result.olderThanHours} 小时）`)
      } else {
        /* 结果语义是 archived（M4，Lead 裁决），文案跟着说「归档」；字段名 closed 保留
           给既有调用方/测试，避免额外的契约变更。 */
        out(`${dryRun ? '将归档' : '已归档'} ${closed.length} 张捕获噪声卡（阈值 ${result.olderThanHours} 小时）：`)
        for (const row of closed) out(`  ${row.id}  ${row.ageHours}h  ${clip(row.title, 56)}`)
        if (dryRun) out('（--dry-run：没有写盘）')
      }
    }
    return result
  }

  if (sub === 'prune') {
    /* T-20261201233926：物理清理，守卫按最严——
       ① 默认 dry-run（一个字都不写）；② --apply 前 core 强制 backup（这里注入回调，失败即中止）；
       ③ --status 白名单只有 draft/cancelled/archived，其余按 usage 拒绝。 */
    const dryRun = flags['dry-run'] === true
    const apply = flags['apply'] === true
    if (dryRun === true && apply === true) {
      throw new CliError('usage', '--dry-run 与 --apply 只能给一个（默认就是 dry-run，--apply 才真删）')
    }
    const statuses = pruneStatusList(readString(flags, 'status'))
    const olderThan = readInteger(flags, 'older-than')
    /* 判据走**台账根**而不是当前树：worktree 会话共享主工作区的 .agents，
       按 ctx.root 判会把已初始化的项目误报成未初始化。 */
    if (backendContract.initialized(ctx.root) === false) {
      throw new CliError('usage', '未初始化（未找到 .agents/flow/flow.json）；先运行 flow init')
    }
    /* 备份/删除的对象都是**台账根**，不是当前树的 .agents。 */
    const ledgerRoot = backendContract.resolveProjectRoot(ctx.root)
    const result = await tasks.pruneTasks(ctx.root, contract, {
      status: statuses,
      ...(olderThan === undefined ? {} : { days: olderThan }),
      apply,
      force: flags['force'] === true,
      backup: () => createBackup(ledgerRoot),
    })
    if (!ctx.json) printTaskPrune(result)
    return result
  }

  if (sub === 'normalize') {
    // 写盘通道与只读门禁（check tasks）分开：--dry-run 只报告，真跑在 core 写锁内迁移。
    return runTaskNormalize(ctx)
  }

  if (sub === 'link') {
    const id = requireString(flags, 'id', '用法: flow task link <TASK-ID> --issue <N> | --team <BOARD-ID>')
    const issueRaw = readString(flags, 'issue')
    const teamRaw = readString(flags, 'team')
    if (issueRaw !== undefined && teamRaw !== undefined) {
      throw new CliError('usage', '--issue 与 --team 互斥：前者挂远程 issue，后者挂团队板')
    }
    /* M3（T-20261201233719）：按需把一张**本地卡**显式挂到已有 issue。存量 375 张卡不回填，
       要挂哪张就挂哪张——这是唯一允许写单张卡 remote 字段的入口。 */
    if (issueRaw !== undefined) {
      const number = Number(issueRaw)
      if (Number.isInteger(number) === false || number <= 0) {
        throw new CliError('usage', '--issue 需要正整数 issue 编号：' + issueRaw)
      }
      const options = remoteOptionsFor(ctx, contract)
      let adapter
      let info = {}
      /* 先证明这个 issue 真的存在（读不到就不改卡）：手动挂载也要 fail-closed，
         否则一个手误编号会把卡永久指向不存在的 issue，且没有本地索引可以复核。 */
      try {
        adapter = remote.createAdapterFor(ctx.root, { ...options, contract })
        const described = typeof adapter.describe === 'function' ? adapter.describe() : {}
        if (described !== null && typeof described === 'object') info = described
        adapter.getIssue({ number })
      } catch (error) {
        const kind = typeof error?.kind === 'string' ? error.kind : 'io'
        const message = error instanceof Error ? error.message : String(error)
        const code = kind === 'not-found' ? 'not-found' : kind === 'invalid' ? 'invalid' : 'io'
        throw new CliError(code, 'issue #' + number + ' 读取失败（' + kind + '）：' + message + '；卡没有动')
      }
      let record
      try {
        record = remote.recordTaskRemote(
          ctx.root,
          contract,
          id,
          {
            provider: typeof info.provider === 'string' && info.provider !== '' ? info.provider : (options.adapterName ?? 'local'),
            owner: typeof info.owner === 'string' ? info.owner : '',
            repo: typeof info.repo === 'string' ? info.repo : '',
            number,
          },
          { syncState: 'linked' },
        )
      } catch (error) {
        const kind = typeof error?.kind === 'string' ? error.kind : 'io'
        throw new CliError(kind === 'not-found' ? 'not-found' : kind === 'invalid' ? 'invalid' : 'io', String(error?.message ?? error))
      }
      if (!ctx.json) out(`已把 ${record.id} 挂到 issue #${number}（内容以 issue 为准；本地不复制）`)
      return record
    }
    if (teamRaw === undefined || teamRaw.trim() === '') {
      throw new CliError('usage', '用法: flow task link <TASK-ID> --issue <N> | --team <BOARD-ID>')
    }
    const teamSync = await loadTeamSync()
    const boardId = teamRaw.trim()
    const record = teamSync.linkTask(ctx.root, contract, id, boardId)
    if (!ctx.json) out(`已挂载 ${record.id} → ${record.team?.taskId ?? boardId}`)
    return record
  }

  if (sub === 'unlink') {
    const teamSync = await loadTeamSync()
    const id = requireString(flags, 'id', '用法: flow task unlink <TASK-ID>')
    const record = teamSync.unlinkTask(ctx.root, contract, id)
    if (!ctx.json) out(`已解除 ${record.id} 的团队板挂载`)
    return record
  }

  if (sub === 'next') {
    const id = requireString(flags, 'id', '用法: flow task next <id>')
    const stage = await loadStageModel()
    const record = await tasks.getTask(ctx.root, contract, id)
    const current = typeof record.stage === 'string' && record.stage !== '' ? record.stage : stage.DEFAULT_STAGE
    const verification = tasks.verificationStateOf(record)
    const acceptance = {
      executable: verification.executable,
      cmd: verification.cmd,
      gate: verification.gate,
      passed: verification.passed,
      verified: verification.ok === true,
      fresh: verification.fresh,
      at: verification.at,
      verifyCommand: verification.executable > 0 ? `flow task verify ${record.id}` : null,
    }
    const base = {
      id: record.id,
      title: typeof record.title === 'string' ? record.title : '',
      stage: current,
      stageZh: stage.STAGE_ZH[current] ?? current,
      owner: typeof record.owner === 'string' ? record.owner : '',
      terminal: stage.NEXT_TERMINAL_STAGES.includes(current),
    }
    // 终态：明确说「没有下一步」，并按约定退非 0（3）。`done` 的归档是插件的边，
    // 不当作"下一步"——否则命令会永远有输出，"完成"这个事实被稀释。
    if (base.terminal) {
      const message =
        current === 'archived'
          ? `任务 ${record.id} 已归档（archived）：终态，没有下一步`
          : `任务 ${record.id} 已完成（done）：没有可执行的下一步（归档由插件按 tasks.archiveAfterDays 自动完成，或 flow task archive）`
      const error = new CliError('terminal', message)
      error.payload = { ...base, next: null, alternatives: [], acceptance }
      throw error
    }
    const step = stage.stageNextStep(current)
    const next = step.primary === null ? null : nextEdgeView(step.primary, record.id)
    const alternatives = step.alternatives.map((row) => nextEdgeView(row, record.id))
    const data = { ...base, actor: next === null ? step.actor : next.actor, next, alternatives, acceptance }
    if (!ctx.json) {
      out(`任务 ${record.id}  ${base.stageZh}（${base.stage}）  owner: ${base.owner === '' ? '-' : base.owner}`)
      if (next === null) {
        out('下一步  （这条阶段没有出边）')
      } else {
        out(`下一步  → ${next.stageZh}（${next.stage}）  ${next.actor}${next.back ? '  回退边' : '  主推荐'}`)
        out(`动作    ${next.action === '' ? '-' : next.action}`)
        out(`命令    ${next.command}`)
        out(`验证    ${next.verify === null ? '（无需验证）' : next.verify}`)
      }
      for (const row of alternatives) {
        out(`备选    → ${row.stageZh}（${row.stage}）  ${row.actor}${row.back ? '  回退边' : ''}`)
        out(`        ${row.action === '' ? '-' : row.action}`)
        out(`        ${row.command}`)
        if (row.verify !== null) out(`        ${row.verify}`)
      }
      out(`验收    ${acceptanceStateText(acceptance)}`)
      if (acceptance.executable > 0 && acceptance.passed !== true) {
        out(`提示    进入 reviewing/done 前必须先跑 ${acceptance.verifyCommand}`)
      }
    }
    return data
  }

  if (sub === 'verify') {
    const id = requireString(flags, 'id', '用法: flow task verify <id>')
    const timeoutSeconds = readPositiveInteger(flags, 'timeout', '--timeout 需要正整数秒（例如 --timeout 300）')
    const record = await tasks.getTask(ctx.root, contract, id)
    const plan = tasks.acceptancePlan(record)
    // 没有可执行验收项：不跑任何命令、不写回执、退出 0，但把"什么都没验"说清楚。
    // 静默成功会让调用方以为验收过了，比失败更危险。
    if (plan.steps.length === 0) {
      if (!ctx.json) {
        out(`验收 ${record.id}  没有可执行验收项（acceptance 里没有 cmd: / gate: 条目）`)
        out('做法    把验收写成 cmd:<shell 命令> 或 gate:<gateId>（flow_task update 的 acceptance 字段可写）')
        out(`重跑    flow task verify ${record.id}`)
      }
      return {
        id: record.id,
        ok: true,
        executed: 0,
        passed: 0,
        failed: [],
        steps: [],
        skipped: 'no-executable-acceptance',
        verification: null,
      }
    }
    /* 反模式拦截（T-20261113110938 ②）：必须在执行任何步骤之前失败——`cmd:` 里包
       `flow gate run` 既重复跑门禁，又让门禁失败被外层命令的 exit 0 吞掉（假阳性）。
       这里只判计划，不写盘、不 spawn。 */
    const nestedGateRun = plan.steps.find((item) => item.kind === 'cmd' && NESTED_GATE_RUN_RE.test(item.target))
    if (nestedGateRun !== undefined) {
      throw new CliError(
        'usage',
        `acceptance 第 ${nestedGateRun.index + 1} 项是反模式：cmd 里包含 "flow gate run"（${clip(nestedGateRun.target, 80)}）\n` +
          '  门禁会重复执行，且门禁失败时该命令仍可能 exit 0（假阳性）。\n' +
          '  改写成 gate:<gateId>（例如 gate:precommit）：verify 会在进程内跑门禁，失败如实判负。',
      )
    }
    if (!ctx.json) {
      out(
        `验收 ${record.id}  阶段 ${typeof record.stage === 'string' ? record.stage : '-'}  可执行 ${plan.steps.length} 项` +
          `（cmd ${plan.steps.filter((item) => item.kind === 'cmd').length}` +
          ` · gate ${plan.steps.filter((item) => item.kind === 'gate').length}）`,
      )
    }
    const steps = []
    for (const item of plan.steps) {
      if (item.kind === 'gate') {
        const started = Date.now()
        let result
        try {
          const run = await gates.runGate(ctx.root, contract, item.target, {})
          const failedSteps = Array.isArray(run.steps) ? run.steps.filter((one) => one.ok !== true) : []
          // 门禁失败时把内层步骤的 id/exit 也带出来：只报"gate X 没通过"没法定位。
          const gateTail = failedSteps
            .map((one) => {
              const head = `${one.id} exit ${one.exit ?? '?'}`
              return typeof one.tail === 'string' && one.tail !== '' ? `${head}\n${one.tail}` : head
            })
            .join('\n')
          result = {
            index: item.index,
            kind: 'gate',
            target: item.target,
            ok: run.ok === true,
            exit: null,
            durationMs: Number.isFinite(run.durationMs) ? run.durationMs : Date.now() - started,
            tail: gateTail,
            repair: `flow gate run ${item.target}`,
          }
        } catch (error) {
          if (!(error instanceof FlowError)) throw error
          // 门禁缺失/被禁用也是"没通过"：不能把跑不起来的门禁当成证据。
          result = {
            index: item.index,
            kind: 'gate',
            target: item.target,
            ok: false,
            exit: null,
            durationMs: Date.now() - started,
            tail: error.message,
            repair: `flow gate run ${item.target}`,
            error: { code: error.code, message: error.message },
          }
        }
        steps.push(result)
        if (!ctx.json) printAcceptanceStep(result)
        continue
      }
      const seconds = item.timeoutSeconds === null || item.timeoutSeconds === undefined
        ? (timeoutSeconds === undefined ? 600 : timeoutSeconds)
        : item.timeoutSeconds
      const run = await runner.runStep(
        ctx.root,
        { id: `acceptance-${item.index + 1}`, run: item.target, expect: item.expect },
        seconds * 1000,
        40,
      )
      const result = {
        index: item.index,
        kind: 'cmd',
        target: item.target,
        ok: run.ok === true,
        exit: run.exit,
        durationMs: run.durationMs,
        tail: run.ok === true ? '' : (typeof run.tail === 'string' ? run.tail : ''),
        repair: `flow task verify ${record.id}`,
      }
      steps.push(result)
      if (!ctx.json) printAcceptanceStep(result)
    }
    const failed = steps.filter((step) => step.ok !== true)
    const ok = failed.length === 0
    const written = tasks.recordTaskVerification(ctx.root, contract, record.id, {
      ok,
      signature: plan.signature,
      steps: steps.map((step) => ({
        index: step.index,
        kind: step.kind,
        target: step.target,
        ok: step.ok,
        exit: step.exit,
        durationMs: step.durationMs,
        tail: step.tail,
      })),
    })
    const data = {
      id: record.id,
      ok,
      executed: steps.length,
      passed: steps.length - failed.length,
      failed: failed.map((step) => `${step.kind}:${step.target}`),
      steps,
      verification: written.verification ?? null,
      repair: ok ? null : `flow task verify ${record.id}`,
    }
    if (!ctx.json) {
      out(
        `结果  ${ok ? '通过' : '未通过'}  ${steps.length - failed.length}/${steps.length}` +
          (ok ? '' : `（失败 ${failed.map((step) => `${step.kind}:${step.target}`).join('、')}）`),
      )
      if (ok) out(`回执  已写入 verification（${fmtTime(data.verification.at)}）`)
      else {
        out(`修复  ${data.repair}`)
        const gateRepairs = [...new Set(failed.filter((step) => step.kind === 'gate').map((step) => step.repair))]
        if (gateRepairs.length > 0) out(`      门禁可单独查：${gateRepairs.join('；')}`)
        out('      进入 reviewing/done 前必须让验收全绿')
      }
    }
    if (!ok) {
      const error = new CliError('check-failed', `验收未通过：${failed.length}/${steps.length} 项失败（${data.failed.join('、')}） — 修复后重跑 ${data.repair}`)
      error.payload = { verification: data }
      throw error
    }
    return data
  }

  /* G4（T-20261202171525）：分析期否决。语义一律由 core/lib/veto.mjs 决定，这里只做
     输入闸与输出：主任务否决必须上交决策（stage 必须是 analyzing，core 会拒），子任务
     否决是会话自决（不建决策、stage→done），--action answer 执行用户已给出的答案。
     `applied:false` 是幂等口径（决策已被自动路径应用过），不是失败。 */
  if (sub === 'veto') {
    const id = requireString(
      flags,
      'id',
      '用法: flow task veto <id> --reason <原因> [--target task|subtask] [--session <会话>]\n' +
        '      flow task veto <id> --action answer --choice modify|delete',
    )
    const rawAction = readString(flags, 'action')
    const action = rawAction === undefined ? 'veto' : rawAction.trim().toLowerCase()
    if (action !== 'veto' && action !== 'answer') {
      throw new CliError('usage', '--action 只接受 veto|answer：' + rawAction)
    }
    const rawTarget = readString(flags, 'target')
    const target = rawTarget === undefined ? 'task' : rawTarget.trim().toLowerCase()
    if (target !== 'task' && target !== 'subtask') {
      throw new CliError('usage', '--target 只接受 task|subtask：' + rawTarget)
    }
    const existing = await tasks.getTask(ctx.root, contract, id)
    if (existing === null || existing === undefined) throw new CliError('not-found', '任务不存在：' + id)

    if (action === 'answer') {
      if (target !== 'task') {
        throw new CliError('usage', '--action answer 只作用于主任务：子任务否决是会话自决，没有答题环节（去掉 --target subtask）')
      }
      const rawChoice = readString(flags, 'choice')
      const choice = rawChoice === undefined ? '' : rawChoice.trim()
      if (choice === '') throw new CliError('usage', 'task veto --action answer 需要 --choice modify|delete')
      if (VETO_CHOICES.includes(choice) === false) {
        throw new CliError('usage', '--choice 只接受 ' + VETO_CHOICES.join('|') + '：' + rawChoice)
      }
      const result = applyVetoAnswer(ctx.root, contract, { taskId: id, choice })
      if (!ctx.json) {
        if (result.applied === true) {
          out('已应用否决答复 task ' + id + ' choice=' + choice + '（stage=' + String(result.task?.stage ?? '?') + '；decision 指针已清空）')
        } else {
          out('任务 ' + id + ' 没有待办否决决策（答复已应用过，本次不重复推进阶段）')
        }
      }
      return result
    }

    const rawReason = readString(flags, 'reason')
    const reason = rawReason === undefined ? '' : rawReason.trim()
    if (reason === '') throw new CliError('usage', 'task veto 必须给 --reason <原因>（否决是历史事实，必须留痕）')

    if (target === 'subtask') {
      if (existing.parent === undefined || existing.parent === null || existing.parent === '') {
        throw new CliError('invalid', '任务 ' + id + ' 不是子任务（没有 parent）：主任务否决请用 --target task（要上交决策）')
      }
      const result = vetoSubtask(ctx.root, contract, { taskId: id, reason })
      if (!ctx.json) {
        const parentId = typeof result.parent?.id === 'string' ? result.parent.id : String(existing.parent)
        out('已否决子任务 ' + id + '（stage=' + String(result.task?.stage ?? 'done') + '；notes 记 [removed]；父任务 ' + parentId + ' 记一行）')
      }
      return result
    }

    const rawSession = readString(flags, 'session')
    const session = rawSession === undefined ? '' : rawSession.trim()
    const result = vetoTask(ctx.root, contract, {
      taskId: id,
      reason,
      ...(session === '' ? {} : { asked_session: session }),
    })
    if (!ctx.json) {
      out('已否决任务 ' + id + '（停在 ' + String(result.task?.stage ?? 'analyzing') + '；决策 ' + String(result.decision?.id ?? '?') + ' 等用户裁决）')
      out('  下一步：flow task veto ' + id + ' --action answer --choice modify|delete')
    }
    return result
  }

  if (sub === 'rm') {
    const id = requireString(flags, 'id', '用法: flow task rm <id> --reason <原因> [--purge] [--yes]')
    const reason = readString(flags, 'reason')
    if (reason === undefined || reason.trim() === '') {
      throw new CliError('usage', 'task rm 必须给 --reason <原因>（撤销也要留痕；物理删除仅限 --purge）')
    }
    const purge = flags.purge === true
    await confirmDelete(ctx, `任务 ${id}`)
    const result = await tasks.removeTask(ctx.root, contract, id, { reason: reason.trim(), purge })
    if (!ctx.json) {
      out(purge ? `已物理删除任务 ${id}（--purge，审计已写入）` : `已撤销任务 ${id}（stage=cancelled，台账保留）`)
    }
    return result
  }

  throw new CliError(
    'usage',
    `未知子命令 task ${sub}（可用 list|show|next|verify|add|update|veto|archive|sweep|prune|normalize|link|unlink|rm）`,
  )
}

/** `lib/stage.mjs`（边表 + 每边动作/验证命令）。懒加载，`flow --help` 不付钱。 */
export async function loadStageModel() {
  try {
    return await import(new URL('../../../core/entry/state.mjs', import.meta.url).href)
  } catch (error) {
    throw new CliError('io', `无法加载阶段机（lib/stage.mjs）：${error?.message || String(error)}`)
  }
}

/** doctrine 模板的 `{id}` 占位符代入（stage.mjs 不认识记录，不做渲染）。 */
export function renderNextTemplate(template, id) {
  if (typeof template !== 'string' || template === '') return ''
  return template.split('{id}').join(id)
}

/** 一条边的人类可读块（`next` 的主动作与备选共用）。 */
export function nextEdgeView(row, id) {
  return {
    stage: row.stage,
    stageZh: row.zh,
    actor: row.actor,
    back: row.back === true,
    action: renderNextTemplate(row.action, id),
    verify: row.verify === null || row.verify === undefined ? null : renderNextTemplate(row.verify, id),
    command: renderNextTemplate(row.command, id),
  }
}

/** 验收状态的一句话（人类输出用）：可执行项数与最近结论。 */
export function acceptanceStateText(acceptance) {
  const head = `${acceptance.executable} 项可执行（cmd ${acceptance.cmd} · gate ${acceptance.gate}）`
  if (acceptance.executable === 0) return `${head} · 没有可执行验收项`
  if (acceptance.passed === true) return `${head} · 最近验证 通过${acceptance.at === null ? '' : ` ${fmtTime(acceptance.at)}`}`
  if (acceptance.at === null) return `${head} · 未验证`
  if (acceptance.fresh === false) return `${head} · 最近验证已过期（验收被改动）`
  return `${head} · 最近验证 未通过`
}

/**
 * 一条验收步骤的人类输出（边跑边打，长命令不会看起来像卡住）。
 *
 * cmd 步恒打 `exit N`：失败时即使命令一个字都没输出也要能看出退出码；门禁步的
 * 内层退出码在 tail 里（`<step> exit N`），外层没有单独退出码。
 */
export function printAcceptanceStep(step) {
  const mark = step.ok === true ? '✓' : '✗'
  const exit = step.kind === 'cmd' && Number.isInteger(step.exit) ? `  exit ${step.exit}` : ''
  out(`${mark} acceptance[${step.index + 1}]  ${step.kind}:${step.target}${exit}  ${fmtDuration(step.durationMs)}`)
  if (step.ok !== true && typeof step.tail === 'string' && step.tail !== '') {
    for (const line of step.tail.split('\n').slice(-10)) out(`    ${line}`)
  }
}

/** 合并后的 title 超过这个宽度就提示复查（面板首行是 `type: title`，§9.1.4）。 */
export const TASK_TITLE_REVIEW_WIDTH = 120

/**
 * 待迁移记录在写盘后的 `title` 预览，按 `normalizeTaskRecord` 的同一条规则算
 * （只有 goal 非空、title 非空且两者不同才合并）。用于 `--dry-run` 的变更对照与
 * 长标题统计，不写盘。
 */
export function plannedTaskTitle(record) {
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  const goal = typeof record.goal === 'string' ? record.goal.trim() : ''
  if (goal === '' || title === '' || goal === title) return null
  return `${title} — ${goal}`
}

/** 文本显示宽度（CJK 记 2 列），用于判断合并后的 title 会不会顶掉面板布局。 */
export function displayWidthOf(text) {
  let width = 0
  for (const char of String(text)) {
    width += /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(char) ? 2 : 1
  }
  return width
}

/**
 * `flow task normalize`: the only write path for legacy task format (`goal` merge /
 * `type` backfill), kept deliberately separate from `check tasks` so the gate family
 * stays read-only. `--dry-run` is a report: `fix:false`, no lock, no write, exit 0.
 * Never guesses `type` — a record without a mapping stays unfixed and is reported.
 */
export async function runTaskNormalize(ctx) {
  const dryRun = ctx.flags['dry-run'] === true
  // P1-1（review-core task-17）：`--dry-run` 也必须在未初始化 root 上走 usage。
  // `normalizeTaskFormat({fix:false})` 对空目录返回 `{ok:true, issues:[]}`，"读不到台账"
  // 与"台账很干净"会输出成同一句话——复查 §3.3③ 时会被当成"已归零"（静默假绿）。
  backendContract.assertInitialized(ctx.root)
  const contract = loadContractFor(ctx, ctx.root)
  const mapPath = readString(ctx.flags, 'type-map')
  const typeById = mapPath === undefined ? {} : loadTypeMap(ctx.root, mapPath)
  if (mapPath !== undefined) warnTypeMapExtras(ctx.root, contract, typeById)

  // 预览用只读一遍（`fix:false` 不取锁）：--dry-run 直接用它，真跑用它算「写盘后还剩什么」。
  const planned = tasks.normalizeTaskFormat(ctx.root, contract, { fix: false, typeById })
  let result = planned
  let landed = []
  if (dryRun === false) {
    result = tasks.normalizeTaskFormat(ctx.root, contract, { fix: true, typeById })
    landed = Array.isArray(result.fixed) ? result.fixed : []
  }
  drainCoreWarnings()

  const records = new Map()
  for (const record of tasks.listTasks(ctx.root, contract)) {
    if (typeof record?.id === 'string') records.set(record.id, record)
  }
  const ratio = (kind) => result.issues.filter((item) => item.kind === kind).length
  const counts = { 'legacy-goal': ratio('legacy-goal'), 'missing-type': ratio('missing-type') }
  const remaining = { 'legacy-goal': 0, 'missing-type': 0 }
  if (dryRun === false) {
    // 写盘后的真实残留（core 的 ok 就是这个判定）：直接问一遍盘上状态，不自己推。
    const after = tasks.normalizeTaskFormat(ctx.root, contract, { fix: false, typeById })
    for (const item of after.issues) remaining[item.kind] = (remaining[item.kind] ?? 0) + 1
  }

  const lines = []
  const longTitles = []
  if (planned.issues.length === 0) {
    lines.push('（没有待迁移的旧记录）')
  } else if (dryRun) {
    for (const id of [...new Set(planned.issues.map((item) => item.id))]) {
      const record = records.get(id)
      const merged = plannedTaskTitle(record ?? {})
      const current = typeof record?.type === 'string' ? record.type.trim() : ''
      const mapped = typeById[id] === undefined ? null : typeById[id]
      const parts = [`${id}`]
      parts.push(merged === null ? '删 goal 键' : `title: ${JSON.stringify(record?.title ?? '')} → ${JSON.stringify(merged)}`)
      // 已有 type 的记录永不被 map 穿透（CONTRACT §3.2 规则 3）：只有真缺 type 才提补齐。
      if (current === '') parts.push(mapped === null ? 'type 仍缺（map 未覆盖）' : `type → ${JSON.stringify(mapped)}`)
      else parts.push(`type ${JSON.stringify(current)} 不动`)
      lines.push(`· ${parts.join(' · ')}`)
      if (merged !== null && displayWidthOf(merged) > TASK_TITLE_REVIEW_WIDTH) {
        longTitles.push({ id, width: displayWidthOf(merged), title: merged })
      }
    }
    lines.push(`将归一 ${new Set(planned.issues.map((item) => item.id)).size} 条：legacy-goal ${counts['legacy-goal']} · missing-type ${counts['missing-type']}（--dry-run：未写盘）`)
  } else {
    for (const id of landed) lines.push(`✓ 已归一 ${id}`)
    lines.push(`已归一 ${landed.length} 条（legacy-goal ${counts['legacy-goal']} · missing-type ${counts['missing-type']}）`)
    const left = remaining['legacy-goal'] + remaining['missing-type']
    if (left > 0) {
      lines.push(`仍有 ${left} 条待处理（legacy-goal ${remaining['legacy-goal']} · 缺 type：${remaining['missing-type']} 条）`)
      if (remaining['missing-type'] > 0) {
        lines.push('补 type 后再跑：flow task normalize --type-map <file.json>（不会替你猜 type）')
      }
    }
  }
  if (longTitles.length > 0) {
    lines.push(`⚠ 合并后 title 超过 ${TASK_TITLE_REVIEW_WIDTH} 列 ${longTitles.length} 条（面板首行是 type: title，请复查）：`)
    for (const item of longTitles) lines.push(`  ⚠ ${item.id} ${item.width} 列 ${clip(item.title, 60)}`)
  }
  const stdout = lines.join('\n')
  if (!ctx.json) {
    for (const line of lines) out(line)
  }
  return {
    fix: dryRun !== true,
    dryRun,
    ok: remaining['legacy-goal'] + remaining['missing-type'] === 0,
    issues: result.issues,
    fixed: landed,
    counts,
    remaining: dryRun ? null : remaining,
    longTitles: longTitles.map((item) => item.id),
    typeMap: mapPath ?? null,
  }
}

/**
 * Read and validate `--type-map` (a CLI input channel, hence bin-side rather
 * than core: core only ever sees an already-validated `typeById` object). Every
 * malformed shape is a `usage` error (exit 2), never a check failure: a wrong
 * config must not be mistaken for a dirty ledger. Runs before the core call, so
 * it never takes the store lock and never writes.
 */
export function loadTypeMap(root, mapPath) {
  if (mapPath.trim() === '') {
    throw new CliError('usage', '--type-map 需要一个文件路径（形如 .dsh-ops/type-map.json）')
  }
  const file = path.resolve(root, mapPath)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new CliError('usage', `--type-map 文件不存在：${mapPath}（${error.code ?? error.message}）`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CliError('usage', `--type-map 不是合法 JSON：${mapPath}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError('usage', `--type-map 顶层必须是对象 { "<T-id>": "<type>" }：${mapPath}`)
  }
  const types = tasks.TASK_TYPES
  const out = {}
  for (const [id, value] of Object.entries(parsed)) {
    const type = typeof value === 'string' ? value.trim() : ''
    if (types.includes(type) === false) {
      throw new CliError(
        'usage',
        `--type-map 里 ${id} 的值 ${JSON.stringify(value)} 不是合法 type（可用 ${types.join('|')}）：${mapPath}`,
      )
    }
    out[id] = type
  }
  return out
}

/**
 * D6 warnings for a `--type-map`: a key the ledger does not have, or one whose
 * record already carries a (different) type. Both are advisory only — the map is
 * allowed to be wider than what is missing (an AI-produced candidate list is),
 * and an already-typed record is never rewritten (CONTRACT §3.2 rule 3).
 * Read-only: `listTasks` uses the `{ unreadable }` collector so a broken file is
 * counted as a warning instead of being mistaken for "id absent".
 */
export function warnTypeMapExtras(root, contract, typeById) {
  const known = new Map()
  const unreadable = []
  for (const record of tasks.listTasks(root, contract, { unreadable })) {
    if (typeof record?.id === 'string') known.set(record.id, record)
  }
  for (const file of unreadable) warnings.noteWarning(`unreadable: ${file}`)
  for (const [id, type] of Object.entries(typeById)) {
    const record = known.get(id)
    if (record === undefined) {
      warnings.noteWarning(`type-map-unknown-id: ${id}`)
      continue
    }
    const current = typeof record.type === 'string' ? record.type.trim() : ''
    if (current !== '' && current !== type) {
      warnings.noteWarning(`type-map-unused: ${id} 已有 type "${current}"`)
    }
  }
}

/**
 * The Team-sync module (P3b). Loaded lazily like `loadCore`: `flow --help` and the
 * unrelated commands must not pay for a module they never call, and a package
 * missing `lib/team-sync.mjs` still has a working CLI for everything else.
 *
 * Both entries write the **local ledger only** — linking never calls the Team
 * service, so there is no external write to fail halfway.
 */
export async function loadTeamSync() {
  try {
    return await import(new URL('../../../core/entry/state.mjs', import.meta.url).href)
  } catch (error) {
    throw new CliError('io', `无法加载团队板同步模块（lib/team-sync.mjs）：${error?.message || String(error)}`)
  }
}
