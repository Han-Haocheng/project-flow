// project-flow — the `flow_task` tool definition.
//
// Moved verbatim out of index.js (buildToolDefinitions) so the shared
// `project-flow` plugin and the `@local/project-flow/tasks` sub-plugin register
// the same object. Only the mount context and its root resolver arrive through
// `deps`; every rule (store probe, core accessor, field whitelists, caps) is
// imported from the single shared implementation.

import { spawnSync } from 'node:child_process'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import {
  DEFAULT_STAGE,
  NEXT_TERMINAL_STAGES,
  STAGE_ZH,
  completeBoardTask,
  mountTaskOnBoard,
  stageNextStep,
  taskCountsOf,
  teamMountEnabled,
} from '../../core/entry/state.mjs'
import { contract as backendContract, gates, heartbeats, remote, runner, tasks } from '../../core/entry/backend.mjs'
import {
  adoptLine,
  autoDispatchEnabled,
  autoDispatchTask,
  AGGREGATE_ROUND,
  dispatchEnabled,
  dispatchModelExplicit,
  dispatchModelRequired,
  dispatchPlan,
  dispatchProvider,
  dispatchRoleModel,
  dispatchTaskRecord,
  dropLineRecord,
  resolveRevision,
} from '../../core/entry/dispatch.mjs'
import { claimTask, listArtifacts, putArtifact, readArtifact, releaseTask } from '../../core/entry/records.mjs'
import { FlowError, isPlainObject } from '../../core/entry/fs.mjs'
import {
  assertOnlyFields,
  EMPTY_STORE_NOTE,
  hasStore,
  ID_PROPERTY,
  MAX_TOOL_ITEMS,
  normalizeTaskParent,
  pickFields,
  requireId,
  requireStore,
  ROOT_PROPERTY,
  TASK_ACTION_FIELDS,
  TASK_ADD_FIELDS,
  TASK_PLAN_FIELDS,
  TASK_UPDATE_FIELDS,
  toolOutput,
} from '../plugin/shared.mjs'

/**
 * `update` 的入参白名单：在核心字段之外单独放行 `expectedRevision`。
 *
 * 为什么不在 `lib/plugin/shared.mjs` 改 `TASK_UPDATE_FIELDS`：那份白名单同时是
 * `pickFields()` 的取值清单，而 `expectedRevision` 是**写路径选项**不是记录字段
 * （core 的 `updateTask` 从 `options` 读，永不落盘）。两用一张表会把并发令牌写进
 * 记录，进而污染 revision 本身。所以这里只给 `assertOnlyFields` 一张本地表。
 */
const TASK_UPDATE_ARG_FIELDS = Object.freeze([...TASK_UPDATE_FIELDS, 'expectedRevision'])
/**
 * 每个动作的入参白名单（D-20261130-01 hybrid：补齐「会话日常写路径」）。
 *
 * 新参数与 CLI 的 flag 一一对齐：`mount`/`mountKind`（--mount/--mount-kind）、
 * `branch`/`base`（--branch/--base）、`remote`/`adapter`/`repo`（M1/M2-lite）、
 * `noDispatch`/`noArtifact`/`role`（回执门覆盖）、`pr`、`text`/`author`/`verdict`、
 * `agent`/`outcome`/`summary`/`file`、`timeout`。不在这张表里的参数一律拒绝——
 * `assertOnlyFields` 是唯一拦截点，白名单漏登记等于新参数被静默丢成「工具不收」。
 */
const TASK_ACTION_ARG_FIELDS = Object.freeze({
  ...TASK_ACTION_FIELDS,
  list: ['remote', 'adapter', 'repo'],
  show: ['remote', 'adapter', 'repo'],
  add: [...TASK_ADD_FIELDS, 'reason', 'mount', 'mountKind', 'branch', 'base', 'remote', 'adapter', 'repo'],
  update: [...TASK_UPDATE_ARG_FIELDS, 'reason', 'mergedInto', 'mount', 'mountKind', 'noDispatch', 'noArtifact', 'role'],
  remove: [...(Array.isArray(TASK_ACTION_FIELDS.remove) ? TASK_ACTION_FIELDS.remove : []), 'reason', 'purge'],
  done: ['pr', 'adapter', 'repo', 'reason', 'noDispatch', 'noArtifact', 'role'],
  next: [],
  verify: ['timeout'],
  claim: ['agent', 'role', 'reason'],
  release: ['agent', 'outcome', 'reason', 'role', 'summary', 'file'],
  art: ['role', 'summary', 'file', 'agent'],
  analysis: ['text', 'author'],
  review: ['text', 'author', 'role', 'verdict'],
})

/** CAS 令牌形状：`taskRevisionOf()` 的 16 位小写十六进制签名。 */
const TASK_REVISION_RE = /^[0-9a-f]{16}$/

/**
 * 工具级超时：`verify` 会在进程内跑 acceptance 的 cmd:/gate:（每条默认 600s），
 * 30s 的写超时会把它腰斩。其余动作远短于这个上限，只有超时上限被放宽。
 */
const TASK_TOOL_TIMEOUT_MS = 15 * 60 * 1000

/**
 * 校验并归一 `expectedRevision`：缺省/空串表示「不带 CAS」，与旧调用完全兼容；
 * 给了但不是 16 位小写 hex 就是调用方手误，必须拒绝——静默忽略会让 CAS 形同虚设。
 *
 * @returns {string} 归一后的令牌，或 `''`（不启用 CAS）
 */
function requireExpectedRevision(value) {
  if (value === undefined) return ''
  if (typeof value !== 'string') {
    throw new FlowError('invalid', 'flow_task update 的 expectedRevision 必须是字符串（16 位小写十六进制）；做法：先 flow_task show 取 revision，再原样带回')
  }
  const token = value.trim()
  if (TASK_REVISION_RE.test(token) === false) {
    throw new FlowError(
      'invalid',
      `flow_task update 的 expectedRevision 必须是 16 位小写十六进制（当前 ${JSON.stringify(value)}）；做法：先 flow_task show 取 revision，再原样带回`,
    )
  }
  return token
}

/**
 * 给工具输出补当前磁盘 revision。读不出来（记录被删/损坏）就省略——列表是尽力
 * 而为的投影，不能因为一条坏记录让整页失败；show/update 的记录刚刚读过，正常路径
 * 一定拿得到。
 */
function taskWithRevision(root, contract, task) {
  if (task === null || task === undefined || typeof task !== 'object') return task
  try {
    const revision = tasks.taskRevisionOf(root, contract, task.id)
    return typeof revision === 'string' && revision !== '' ? { ...task, revision } : task
  } catch {
    return task
  }
}

// ------------------------------------------- 会话日常写路径（D-20261130-01 hybrid）
//
// 2026-11-30：`flow_task` 的动作面补齐到「会话日常写路径」。口径逐条对齐 CLI
// （packages/cli/lib/cli/tasks.mjs），能力只从 packages/core/entry 取：远程 issue 走
// `remote`，claim/release/art 走 `records` 入口，阶段机走 `state`。下面每个 helper 都只做
// 「CLI 里那几行」的等价物，不在这里造第二套规则。

/** 入参 → 远程选项（形状与校验同 CLI 的 remoteOptionsOf）。 */
function remoteOptions(args) {
  const raw = typeof args.repo === 'string' ? args.repo.trim() : ''
  const parts = raw !== '' && raw.includes('/') ? raw.split('/') : []
  if (raw !== '' && (parts.length !== 2 || parts[0] === '' || parts[1] === '')) {
    throw new FlowError('usage', 'repo 需要 <owner>/<repo> 形式：' + raw)
  }
  const adapter = typeof args.adapter === 'string' ? args.adapter.trim() : ''
  return { adapterName: adapter, ...(parts.length === 2 ? { owner: parts[0], repo: parts[1] } : {}) }
}

/** list/show 的远程连通性门：不通就报「需要联网」，绝不返回空列表冒充没任务。 */
function requireRemoteOnline(root, contract, options) {
  try {
    return remote.assertRemoteReachable(root, contract, options)
  } catch (error) {
    throw new FlowError(typeof error?.code === 'string' ? error.code : 'io', String(error?.message ?? error))
  }
}

/** 远端校验失败 → FlowError：kind=invalid 是配置错，其余（offline/auth/not-found）一律 io。 */
function remoteCheckFailure(error) {
  const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
  const message = error instanceof Error ? error.message : String(error)
  return new FlowError(
    kind === 'invalid' ? 'invalid' : 'io',
    '远端校验失败（' + kind + '）：' + message + '；卡没有动，校验失败不放行',
  )
}

/** `pr`：正整数（与 CLI 的 --pr 同口径；其余是用法错误）。 */
function requirePrNumber(value) {
  if (value === undefined) return undefined
  const number = Number(value)
  if (Number.isInteger(number) === false || number <= 0) {
    throw new FlowError('usage', 'pr 需要正整数 PR 编号：' + String(value))
  }
  return number
}

/** 卡上的 `remote` 投影；拿不到合法编号视为「没有远程」（与 core 的漂移检查同口径）。 */
function taskRemoteLinkOf(record) {
  const value = record !== null && typeof record === 'object' ? record.remote : null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const number = Number(value.number)
  if (Number.isInteger(number) === false || number <= 0) return null
  const text = (item) => (typeof item === 'string' ? item.trim() : '')
  return { provider: text(value.provider), owner: text(value.owner), repo: text(value.repo), number }
}

/**
 * add 的即时提交：**直接建 issue，建成才写卡**（与 CLI 的 submitToRemote 同一顺序）。
 * 失败语义由 core 负责回滚（卡与 issue 都不留半成品），这里只翻译错误、点明「需要联网」。
 */
function submitToRemote(root, contract, args, record) {
  let result
  try {
    result = remote.submitTask(root, contract, record, remoteOptions(args))
  } catch (error) {
    const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
    const detail = String(error?.message ?? error)
    throw new FlowError(
      'io',
      detail + '（错误类型：' + kind + '）\n本次没有留下任何本地记录：任务卡已回滚，也没有 pending 缓冲（设计如此）。',
    )
  }
  return result
}

/**
 * `mount`/`mountKind` 必须成对给出；`mount: none|null|''` 表示清空。
 * 与 CLI 的 readMountFlags 同一规则（清空不需要 kind，设置必须成对）。
 */
function mountOfArgs(args) {
  const kind = typeof args.mountKind === 'string' && args.mountKind.trim() !== '' ? args.mountKind.trim() : undefined
  const raw = typeof args.mount === 'string' ? args.mount.trim() : undefined
  if (kind === undefined && raw === undefined) return undefined
  if (raw !== undefined && (/^(none|null)$/i.test(raw) || raw === '')) return null
  if (kind === undefined || raw === undefined) {
    throw new FlowError('usage', 'mount 与 mountKind 必须成对给出（清空只给 mount=none/null/空串）')
  }
  return { kind, id: raw }
}

/** 一次 git 调用（数组参数，不拼 shell）。 */
function runGit(root, gitArgs) {
  const result = spawnSync('git', ['-C', root, ...gitArgs], { encoding: 'utf8' })
  return {
    status: result.status,
    stdout: String(result.stdout ?? '').trim(),
    stderr: String(result.stderr ?? '').trim(),
  }
}

/**
 * add 的开线分支（`branch: true`）：与 CLI `task add --branch` 同一顺序——
 * 切分支 → 写卡（含 source.line）→ 登记 worktrees.json；任一步失败按相反顺序补偿
 * （撤记录 → 删卡（--purge 留审计）→ 删分支），并把回滚结果写进错误文案。
 */
async function addTaskWithBranch({ root, contract, input, args }) {
  const baseRev = typeof args.base === 'string' && args.base.trim() !== '' ? args.base.trim() : 'main'
  const baseSha = resolveRevision(root, baseRev)
  if (baseSha === '') throw new FlowError('invalid', 'base 不存在：' + baseRev + '（未创建分支与卡）')
  let branch = ''
  let created = null
  const rolledBack = []
  try {
    created = await tasks.addTask(root, contract, input, {
      onLine: (record) => {
        const name = 'line/' + record.id.toLowerCase()
        const made = runGit(root, ['branch', name, baseSha])
        if (made.status !== 0) {
          throw new FlowError(
            made.status === 128 ? 'conflict' : 'io',
            '创建分支失败：' + name + '：' + (made.stderr || made.stdout),
          )
        }
        branch = name
        return { branch: name, base: baseSha }
      },
    })
    adoptLine(root, { branch, card: created.id, base: baseSha, materialize: true })
  } catch (error) {
    if (branch !== '') {
      try {
        const dropped = dropLineRecord(root, { branch })
        if (dropped.dropped === true) rolledBack.push('台账记录 ' + branch)
      } catch {
        rolledBack.push('台账记录 ' + branch + '（回滚失败，需人工处理）')
      }
    }
    if (created !== null) {
      try {
        tasks.removeTask(root, contract, created.id, {
          purge: true,
          reason: 'flow_task add branch 补偿回滚：' + (error?.message ?? String(error)),
        })
        rolledBack.push('卡 ' + created.id + '（--purge，已留审计）')
      } catch {
        rolledBack.push('卡 ' + created.id + '（回滚失败，需人工处理）')
      }
    }
    if (branch !== '') {
      const deleted = runGit(root, ['branch', '-D', branch])
      if (deleted.status === 0) rolledBack.push('分支 ' + branch)
      else rolledBack.push('分支 ' + branch + '（回滚失败：' + (deleted.stderr || deleted.stdout) + '）')
    }
    const detail = rolledBack.length === 0 ? '未创建分支与卡（无可回滚项）' : '已回滚：' + rolledBack.join('、')
    throw new FlowError(error?.code ?? 'io', String(error?.message ?? error) + '\n' + detail)
  }
  return created
}

/** 边说明里的 `{id}` 占位符代入（stage.mjs 不认识记录，渲染在调用方）。 */
function renderTemplate(template, id) {
  if (typeof template !== 'string' || template === '') return ''
  return template.split('{id}').join(id)
}

/** 一条边的人类可读投影（与 CLI 的 nextEdgeView 同形状）。 */
function nextEdgeView(row, id) {
  return {
    stage: row.stage,
    stageZh: row.zh,
    actor: row.actor,
    back: row.back === true,
    action: renderTemplate(row.action, id),
    verify: row.verify === null || row.verify === undefined ? null : renderTemplate(row.verify, id),
    command: renderTemplate(row.command, id),
  }
}

/** 验收状态投影（与 CLI `task next` 的 acceptance 块同形状）。 */
function acceptanceView(record) {
  const verification = tasks.verificationStateOf(record)
  return {
    executable: verification.executable,
    cmd: verification.cmd,
    gate: verification.gate,
    passed: verification.passed,
    verified: verification.ok === true,
    fresh: verification.fresh,
    at: verification.at,
    verifyCommand: verification.executable > 0 ? 'flow task verify ' + record.id : null,
  }
}

/** acceptance 的 `cmd:` 里再包一层门禁运行 = 反模式（T-20261113110938，与 CLI 同一拦截）。 */
const NESTED_GATE_RUN_RE = /\bflow(?:\.mjs)?\s+gate\s+run\b/

/** 正整数校验（verify 的 timeout 秒）。 */
function positiveIntegerArg(value, label) {
  if (value === undefined) return undefined
  const number = Number(value)
  if (Number.isInteger(number) === false || number <= 0) {
    throw new FlowError('usage', label + ' 需要正整数（收到 ' + String(value) + '）')
  }
  return number
}

/**
 * `verify`：执行 acceptance 里可执行的 `cmd:`/`gate:` 条目，并把回执写回那一次验证
 * （与 CLI `task verify` 同一条路径；失败时同样只在**写回回执之后**抛 check-failed）。
 */
async function runAcceptanceVerify({ root, contract, id, timeout }) {
  const record = tasks.getTask(root, contract, id)
  const plan = tasks.acceptancePlan(record)
  if (plan.steps.length === 0) {
    return {
      root,
      id: record.id,
      ok: true,
      executed: 0,
      passed: 0,
      failed: [],
      steps: [],
      skipped: 'no-executable-acceptance',
      verification: null,
      note: 'acceptance 里没有 cmd:/gate: 条目，什么都没验；把验收写成 cmd:<命令> 或 gate:<gateId> 后可重跑',
    }
  }
  const nested = plan.steps.find((item) => item.kind === 'cmd' && NESTED_GATE_RUN_RE.test(item.target))
  if (nested !== undefined) {
    throw new FlowError(
      'usage',
      'acceptance 第 ' + (nested.index + 1) + ' 项是反模式：cmd 里包含 "flow gate run"（' + nested.target + '）\n' +
        '  门禁会重复执行，且门禁失败时该命令仍可能 exit 0（假阳性）。改写成 gate:<gateId>。',
    )
  }
  const defaultSeconds = timeout === undefined ? 600 : timeout
  const steps = []
  for (const item of plan.steps) {
    if (item.kind === 'gate') {
      const started = Date.now()
      let result
      try {
        const run = await gates.runGate(root, contract, item.target, {})
        const failedSteps = Array.isArray(run.steps) ? run.steps.filter((one) => one.ok !== true) : []
        const gateTail = failedSteps
          .map((one) => {
            const head = one.id + ' exit ' + (one.exit ?? '?')
            return typeof one.tail === 'string' && one.tail !== '' ? head + '\n' + one.tail : head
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
          repair: 'flow gate run ' + item.target,
        }
      } catch (error) {
        if (!(error instanceof FlowError)) throw error
        result = {
          index: item.index,
          kind: 'gate',
          target: item.target,
          ok: false,
          exit: null,
          durationMs: Date.now() - started,
          tail: error.message,
          repair: 'flow gate run ' + item.target,
          error: { code: error.code, message: error.message },
        }
      }
      steps.push(result)
      continue
    }
    const seconds =
      item.timeoutSeconds === null || item.timeoutSeconds === undefined ? defaultSeconds : item.timeoutSeconds
    const run = await runner.runStep(
      root,
      { id: 'acceptance-' + (item.index + 1), run: item.target, expect: item.expect },
      seconds * 1000,
      40,
    )
    steps.push({
      index: item.index,
      kind: 'cmd',
      target: item.target,
      ok: run.ok === true,
      exit: run.exit,
      durationMs: run.durationMs,
      tail: run.ok === true ? '' : typeof run.tail === 'string' ? run.tail : '',
      repair: 'flow task verify ' + record.id,
    })
  }
  const failed = steps.filter((step) => step.ok !== true)
  const ok = failed.length === 0
  const written = tasks.recordTaskVerification(root, contract, record.id, {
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
    root,
    id: record.id,
    ok,
    executed: steps.length,
    passed: steps.length - failed.length,
    failed: failed.map((step) => step.kind + ':' + step.target),
    steps,
    verification: written.verification ?? null,
    repair: ok ? null : 'flow task verify ' + record.id,
  }
  if (!ok) {
    const error = new FlowError(
      'check-failed',
      '验收未通过：' + failed.length + '/' + steps.length + ' 项失败（' + data.failed.join('、') + '） — 修复后重跑 ' + data.repair,
    )
    error.payload = { verification: data }
    throw error
  }
  return data
}

/**
 * claim 的会话判活：优先用宿主 agents 注册表（同 update 的 owner 守卫），
 * 没有该服务时退回 CLI 的心跳判活口径。`undefined` 仍表示「没有证据」，
 * 绝不用假 false 把活会话判死。
 */
function claimLiveProbe({ ctx, root, contract }) {
  const fromHost = sessionLiveProbe(ctx)
  if (fromHost !== undefined) return fromHost
  return (session) => {
    if (typeof session !== 'string' || session.trim() === '') return false
    try {
      const status = heartbeats.heartbeatStatus(root, contract, session)
      if (status === null || typeof status !== 'object') return undefined
      const record = status.record
      if (record !== null && record !== undefined && record.status === 'done') return false
      return status.liveness === 'live'
    } catch {
      return undefined
    }
  }
}

/**
 * 合并 update 的两条派工结果（复审红-4）：`automatic` 是本次写入触发的自动派工，
 * `after` 是父任务聚合触发的派工。两者当前在阶段机上互斥（聚合要求任务已到终态，
 * 自动派工只会落在 working 阶段），但结果对象里两个 `dispatch` spread 会**静默互相
 * 覆盖**——所以这里显式合并，而不是靠「碰不到」：
 *   - 只有一条：仍叫 `dispatch`（旧调用方与既有断言零变化）；
 *   - 两条同时存在：第一条留在 `dispatch`，第二条进 `afterDispatch`，模型一次都看得到。
 *
 * @param {object|undefined} automatic 本次写入的自动派工结果
 * @param {object|undefined} after 父任务聚合的派工结果
 * @returns {object} 可直接展开进结果对象的键集合
 */
export function mergeDispatchResults(automatic, after) {
  if (automatic === undefined) return after === undefined ? {} : { dispatch: after }
  if (after === undefined) return { dispatch: automatic }
  return { dispatch: automatic, afterDispatch: after }
}

/**
 * 阶段写入之后的插件侧收尾（沿用既有 update 的顺序，done 走同一套，保证
 * 「done 无 remote 时等价于 update stage=done」）：
 * ① 子任务终态 → 父任务聚合回 queued-analysis 并派分析者；
 * ② 终态同步（默认 off）：只认 stage=done 的团队板卡。
 */
async function afterStageWrite({ c, ctx, exec, root, contract, task, config }) {
  if (task.stage === 'done' || task.stage === 'archived' || task.stage === 'cancelled') {
    const settled = await settleParentAfterChild({ c, ctx, exec, root, contract, task, config })
    if (settled !== null) return { task: settled.task, dispatch: settled.dispatch }
  }
  let team
  if (teamMountEnabled(config) === true && task.stage === 'done') {
    team = await completeBoardTask(ctx, exec !== null && exec !== undefined ? exec.agent : undefined, task)
  }
  return { task, team }
}

/**
 * 派工一次：起子代理 → 写回执 → 走 plugin 边到 working 阶段。
 * 显式 `dispatch` 动作与「阶段入口自动派工」共用这一条实现，避免两套语义。
 */
async function dispatchOnce({ c, ctx, exec, root, contract, task, config }) {
  const agent = exec !== null && exec !== undefined ? exec.agent : undefined
  /* 派工模型（2026-11-12 任务书【B 派工模型】）：只有 config.dispatch 显式声明了
     model/models 才按角色取模型透传；没声明时传空串，请求里不出现 agentOptions
     （与今天逐字节一致）。 */
  const plan = dispatchPlan(task)
  const result = await dispatchTaskRecord({
    c,
    ctx,
    agent,
    root,
    contract,
    task,
    provider: dispatchProvider(config),
    model: dispatchModelExplicit(config) && plan.ok ? dispatchRoleModel(config, plan.role) : '',
    requireModel: dispatchModelRequired(config),
    // aspect 排队预算从插件配置读（config.aspectLock.waitMs，缺省 1500）。
    config,
    signal: exec !== null && exec !== undefined ? exec.signal : undefined,
  })
  /* 团队板旁路（默认 off）：派工即开工，建一次板卡并领取。失败只回报，不影响派工。 */
  let team
  let finalTask = result.task
  if (teamMountEnabled(config) === true) {
    const mounted = await mountTaskOnBoard(ctx, agent, result.task, root, contract)
    if (isPlainObject(mounted) === true) {
      if (isPlainObject(mounted.record)) finalTask = mounted.record
      const { record: _record, ...status } = mounted
      team = status
    }
  }
  return {
    task: finalTask,
    dispatch: { ...result.dispatch, ...(team === undefined ? {} : { team }) },
  }
}

/**
 * 阶段入口自动派工（P3b 第二批）：`flow_task update` 把任务推进到 queued-* 之后，
 * 插件直接起对应角色的子代理。捕获建卡走 core（不经这个工具），所以聊天消息不会
 * 触发派工——只有会话「显式把任务排进队列」才派，避免每句话都生一个子代理。
 *
 * 失败不拖垮 update：台账已经写成功，结果里带 `dispatch.ok:false` 和原因，让调用方
 * 决定重试（显式 dispatch）还是人工处理。
 */
async function autoDispatchAfterUpdate({ c, ctx, exec, root, contract, task, config }) {
  if (autoDispatchEnabled(config, contract) === false) return null
  if (dispatchPlan(task).ok === false) return null
  const agent = exec !== null && exec !== undefined ? exec.agent : undefined
  /* 与 add/update/plan 共用 `lib/dispatch.mjs` 的 `autoDispatchTask`：它自己把
     「起子代理失败」折成 `dispatch.ok:false`，所以这里不再重复一层 try/catch。 */
  const result = await autoDispatchTask({
    c,
    ctx,
    agent,
    root,
    contract,
    task,
    config,
    signal: exec !== null && exec !== undefined ? exec.signal : undefined,
  })
  if (result === null) return null
  /* 团队板旁路（默认 off）：派工即开工，建一次板卡并领取。失败只回报，不影响派工。 */
  let team
  let finalTask = result.task
  if (result.dispatch.ok !== false && teamMountEnabled(config) === true) {
    const mounted = await mountTaskOnBoard(ctx, agent, result.task, root, contract)
    if (isPlainObject(mounted) === true) {
      if (isPlainObject(mounted.record)) finalTask = mounted.record
      const { record: _record, ...status } = mounted
      team = status
    }
  }
  return {
    task: finalTask,
    dispatch: { ...result.dispatch, ...(team === undefined ? {} : { team }) },
  }
}

/**
 * 子任务完成后的父任务聚合（2026-11-11 用户口径）：某个子任务进入终态时，若同一
 * 父任务的所有子任务都已终态，就把父任务推进到 queued-review 并自动派审查者。
 * 主会话不参与子任务流转，只在最后看审查结论。
 */
async function settleParentAfterChild({ c, ctx, exec, root, contract, task, config }) {
  try {
    if (task === null || typeof task !== 'object') return null
    if (typeof task.parent !== 'string' || task.parent === '') return null
    if (task.stage !== 'done' && task.stage !== 'archived' && task.stage !== 'cancelled') return null
    const all = c.listTasks(root, contract)
    const siblings = all.filter((item) => item !== null && typeof item === 'object' && item.parent === task.parent)
    if (siblings.length === 0) return null
    const unfinished = siblings.filter((item) => item.stage !== 'done' && item.stage !== 'archived' && item.stage !== 'cancelled')
    if (unfinished.length > 0) return null
    const parent = c.getTask(root, contract, task.parent)
    if (parent === null || typeof parent !== 'object') return null
    if (parent.stage !== 'analyzing' && parent.stage !== 'implementing') return null
    // 用户口径（2026-11-11）：子任务全部审查通过后，由**分析者**汇总并回报 lead，
    // 而不是再派一个父任务审查者。父任务回到 queued-analysis → 插件重新派分析者，
    // 分析者进入"汇总轮"（见 dispatchPrompt 的聚合指令）。
    const notes = `${parent.notes === '' ? '' : `${parent.notes}\n`}[auto] 子任务 ${siblings.length} 条全部完成，汇总并回报 lead`
    /* 汇总轮标记（T-20261111170544）：把父任务记为 `汇总轮`，派工器认这个标记就直接走
       `analyzing`（normalizeTask），而不是 queued-analysis→analyzing 那次插件边。
       为什么必须绕开：派工闸 2 的幂等只认 `from`，首轮分析者的 `from: 'queued-analysis'`
       回执会让汇总轮的派工被判成"已派过"（reused），汇总轮根本起不来——修复前整条
       流水线就卡在这里。标记因此进 patch 的**同一次写入**，CAS 之后不会被别人覆盖。 */
    // 标记值只在本模块定义一次（派工器认的是同一个 'aggregate' 字符串）。
    const dispatchRound = AGGREGATE_ROUND
    const updated = c.updateTask(
      root,
      contract,
      parent.id,
      { stage: 'queued-analysis', notes, dispatchRound },
      { source: 'internal' },
    )
    const dispatched = await autoDispatchAfterUpdate({ c: tasks, ctx, exec, root, contract, task: updated, config })
    return {
      task: dispatched !== null ? dispatched.task : updated,
      dispatch: dispatched !== null ? dispatched.dispatch : undefined,
    }
  } catch (error) {
    try {
      ctx?.logger?.warn?.(`project-flow: settle parent ${task !== null && typeof task === 'object' ? task.parent : '?'}: ${error.message}`)
    } catch {
      // observer only
    }
    return null
  }
}

/** The calling session id of one tool run, or '' when the run has no live agent. */
function sessionOfExec(exec) {
  try {
    const agent = exec !== null && exec !== undefined ? exec.agent : undefined
    const id = agent !== null && agent !== undefined ? agent.id : undefined
    return typeof id === 'string' && id.trim() !== '' ? id.trim() : ''
  } catch {
    return ''
  }
}

/**
 * `owner === live session` evidence for the session-ownership guard
 * (D-20261108-05 = extend-owner), taken from the optional host `agents` service.
 * `undefined` = no evidence (a host without the service must not start refusing
 * everything); `false` = the registry says the session is gone.
 */
function sessionLiveProbe(ctx) {
  let agents
  try {
    agents = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  } catch {
    agents = undefined
  }
  if (agents === null || agents === undefined) return undefined
  let live = null
  return (session) => {
    if (typeof session !== 'string' || session.trim() === '') return false
    try {
      if (typeof agents.get === 'function' && agents.get(session) !== undefined && agents.get(session) !== null) return true
    } catch {
      // Fall through to the list projection.
    }
    if (live === null) {
      const ids = new Set()
      for (const method of ['roots', 'list']) {
        try {
          if (typeof agents[method] !== 'function') continue
          const value = agents[method]()
          if (Array.isArray(value)) {
            for (const agent of value) {
              const id = agent !== null && agent !== undefined && typeof agent.id === 'string' ? agent.id.trim() : ''
              if (id !== '') ids.add(id)
            }
          }
        } catch {
          // An unavailable registry is "no evidence", never a hard failure.
        }
      }
      live = ids
    }
    return live.has(session)
  }
}

// ---------------------------------------------------------------- plan 接入（2026-11-11）
//
// 用户口径：「lead 专门负责分析我说的话，分析的结果变成任务进行处理」。lead 不再
// 逐张 `flow_task add`，而是交一份**结构化计划**；插件校验、建卡、复用自动派工。
// 旧「每句话自动建卡」（capture）保持默认关闭，这里只做显式工具入口。

/** 一份计划最多几张卡：防止一次把整个项目摊成几十个无人看的任务。 */
const MAX_PLAN_TASKS = 8

/** 计划单条允许的字段。`parent` 故意不在：主任务由插件建，lead 不能指定父子。 */
const PLAN_ITEM_FIELDS = Object.freeze(['type', 'title', 'scope', 'acceptance', 'notes', 'priority'])

/** 与 core `TASK_TYPES` 同值的十枚举（schema 也用它，两处必须一致）。 */
const PLAN_TYPE_ENUM = Object.freeze(['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'chore', 'build', 'ci'])

/** 校验失败一律抛可执行的 FlowError：点名字段 + 做法，绝不静默跳过。 */
function planInvalid(field, problem, fix) {
  return new FlowError('invalid', `flow_task plan 校验失败：${field} ${problem}；做法：${fix}`)
}

/**
 * 把一条写域路径归一到项目根内的 POSIX 相对路径；空串/越界/根外绝对路径返回
 * null。绝对路径只有在根内时才允许（归一后仍存相对路径，便于重复判定）。
 */
function planScopePath(root, raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return null
  const absRoot = resolve(root)
  const target = isAbsolute(text) ? resolve(text) : resolve(absRoot, text)
  const rel = relative(absRoot, target)
  if (rel === '') return '.'
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return null
  return rel.split(sep).join('/')
}

/** 标题归一：去首尾空白、折叠内部空白、统一小写（只用于**重复判定**，不改标题）。 */
function normalizedPlanTitle(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : ''
}

/**
 * 一组写域路径的归一视图（用于与既有任务的 `scope.allow` 比较）。既有记录里可能
 * 是 `./lib/x`、`lib/x`、反斜杠或根内绝对路径，先归一到同一个相对形式再比。
 */
function normalizedScopeAllow(root, scope) {
  if (isPlainObject(scope) === false || Array.isArray(scope.allow) === false) return []
  return scope.allow.map((entry) => {
    if (typeof entry !== 'string') return ''
    const path = planScopePath(root, entry)
    return path === null ? entry.trim() : path
  })
}

/** 顺序敏感的全等比较：写域是声明，不是集合；顺序不同就不是「完全相同」。 */
function scopeAllowEqual(root, plannedAllow, existingScope) {
  const existing = normalizedScopeAllow(root, existingScope)
  if (existing.length === 0 || plannedAllow.length !== existing.length) return false
  return plannedAllow.every((entry, index) => entry === existing[index])
}

/**
 * 校验一份计划并返回归一后的条目。全部通过前**不写盘**。
 *
 * @returns {{items: Array<object>, rationale: string}}
 */
function validateTaskPlan(root, args) {
  if (args.rationale !== undefined && typeof args.rationale !== 'string') {
    throw planInvalid('rationale', '必须是字符串', '写一段为什么这样拆的说明，或删掉该字段')
  }
  const raw = args.tasks
  if (Array.isArray(raw) === false) {
    throw planInvalid('tasks', '必须是数组', `传 tasks:[{type,title,scope:{allow:[...]},acceptance:[...]}]，1..${MAX_PLAN_TASKS} 条`)
  }
  if (raw.length === 0 || raw.length > MAX_PLAN_TASKS) {
    throw planInvalid(
      'tasks',
      `必须是 1..${MAX_PLAN_TASKS} 条（当前 ${raw.length} 条）`,
      `把计划拆成 1..${MAX_PLAN_TASKS} 条主任务后重试`,
    )
  }
  const items = []
  for (const [index, item] of raw.entries()) {
    const at = `plan.tasks[${index}]`
    if (isPlainObject(item) === false) {
      throw planInvalid(at, '必须是对象', '每条写成 {type,title,scope:{allow:[...]},acceptance:[...]}')
    }
    for (const key of Object.keys(item)) {
      if (PLAN_ITEM_FIELDS.includes(key)) continue
      throw planInvalid(
        `${at}.${key}`,
        '不是 plan 支持的字段',
        `删掉 ${key}；每条只允许 ${PLAN_ITEM_FIELDS.join('/')}（parent 由插件统一置空）`,
      )
    }
    const type = typeof item.type === 'string' ? item.type.trim() : ''
    if (type === '' || PLAN_TYPE_ENUM.includes(type) === false) {
      throw planInvalid(
        `${at}.type`,
        `必须是 ${PLAN_TYPE_ENUM.join('|')} 之一（当前 ${JSON.stringify(item.type)}）`,
        '改成十种 conventional commit 类型之一',
      )
    }
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (title === '') throw planInvalid(`${at}.title`, '必须是非空字符串', '用一句能当标题也可当目标的话')
    if (isPlainObject(item.scope) === false) {
      throw planInvalid(`${at}.scope`, '必须是对象', '传 scope:{allow:["lib/x.mjs"]}（写域不能为空）')
    }
    for (const key of Object.keys(item.scope)) {
      if (key === 'allow' || key === 'deny') continue
      throw planInvalid(`${at}.scope.${key}`, '不是 plan 支持的字段', 'scope 只允许 allow/deny')
    }
    const allowRaw = item.scope.allow
    if (Array.isArray(allowRaw) === false || allowRaw.length === 0) {
      throw planInvalid(
        `${at}.scope.allow`,
        '必须是非空的字符串数组（写域不能为空）',
        '至少列出一条项目根内的相对路径，例如 lib/tools/tasks.mjs',
      )
    }
    const allow = []
    for (const [pathIndex, entry] of allowRaw.entries()) {
      const atPath = `${at}.scope.allow[${pathIndex}]`
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw planInvalid(atPath, '必须是非空字符串', '写成项目根内的相对路径')
      }
      const normalized = planScopePath(root, entry)
      if (normalized === null) {
        throw planInvalid(
          atPath,
          `“${entry}” 不在项目根 ${root} 内`,
          '改成项目根内的相对路径，不要用 .. 或根外绝对路径',
        )
      }
      allow.push(normalized)
    }
    const deny = []
    if (item.scope.deny !== undefined) {
      if (Array.isArray(item.scope.deny) === false) {
        throw planInvalid(`${at}.scope.deny`, '必须是字符串数组', '删掉 deny 或写成 ["path"]')
      }
      for (const [denyIndex, entry] of item.scope.deny.entries()) {
        const atPath = `${at}.scope.deny[${denyIndex}]`
        if (typeof entry !== 'string' || entry.trim() === '') {
          throw planInvalid(atPath, '必须是非空字符串', '写成项目根内的相对路径')
        }
        const normalized = planScopePath(root, entry)
        if (normalized === null) {
          throw planInvalid(atPath, `“${entry}” 不在项目根 ${root} 内`, '改成项目根内的相对路径')
        }
        deny.push(normalized)
      }
    }
    const acceptanceRaw = item.acceptance
    if (Array.isArray(acceptanceRaw) === false || acceptanceRaw.length === 0) {
      throw planInvalid(
        `${at}.acceptance`,
        '至少需要一条验收项',
        '写 cmd:<shell 命令> 或 gate:<gateId>（至少一条可执行项）',
      )
    }
    const acceptance = []
    let executable = 0
    for (const [acceptIndex, entry] of acceptanceRaw.entries()) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw planInvalid(`${at}.acceptance[${acceptIndex}]`, '必须是非空字符串', '每条验收写成字符串')
      }
      const text = entry.trim()
      if (text.startsWith('cmd:') || text.startsWith('gate:')) executable += 1
      acceptance.push(text)
    }
    if (executable === 0) {
      throw planInvalid(
        `${at}.acceptance`,
        '没有可执行项（至少一条以 cmd: 或 gate: 开头）',
        '把验收写成 cmd:<shell 命令> 或 gate:<gateId>',
      )
    }
    if (item.notes !== undefined && typeof item.notes !== 'string') {
      throw planInvalid(`${at}.notes`, '必须是字符串', '把任务书要点写成一段文字，或删掉该字段')
    }
    if (item.priority !== undefined && (typeof item.priority !== 'string' || item.priority.trim() === '')) {
      throw planInvalid(`${at}.priority`, '必须是非空字符串', '写 high/normal/low 之类的排序提示，或删掉该字段')
    }
    items.push({
      type,
      title,
      allow,
      deny,
      acceptance,
      notes: item.notes === undefined ? '' : item.notes.trim(),
      priority: item.priority === undefined ? undefined : item.priority.trim(),
    })
  }
  return { items, rationale: typeof args.rationale === 'string' ? args.rationale.trim() : '' }
}

/**
 * 重复判定：只与**未完成任务**（stage 不是 done/archived）比，规则只有两条，满
 * 足任一条即冲突：
 *   1. 标题归一后完全相同；
 *   2. `scope.allow` 归一后完全相同（顺序敏感的全等）。
 *
 * 为什么不用相似度（编辑距离/词向量）：相似度阈值不是事实，同一份计划在不同
 * 模型/不同措辞下会时过时不过；误判会挡住合法任务，漏判会建出两张同义卡，两者
 * 都无法解释。这两条规则是确定性的：同一输入永远得到同一结论，冲突能指出具体
 * 任务 id 与规则，测试也能白盒覆盖。
 *
 * @returns {Array<{id: string, rule: string, title: string}>} 去重后的冲突列表
 */
function openTaskConflicts(tasks, root, contract, items) {
  const records = tasks.listTasks(root, contract)
  const open = records.filter(
    (task) => isPlainObject(task) && task.stage !== 'done' && task.stage !== 'archived' && task.stage !== 'cancelled',
  )
  const conflicts = []
  const seen = new Set()
  for (const item of items) {
    const title = normalizedPlanTitle(item.title)
    for (const task of open) {
      const id = typeof task.id === 'string' ? task.id : ''
      const existingTitle = normalizedPlanTitle(task.title)
      const rules = []
      if (title !== '' && existingTitle === title) rules.push('标题相同')
      if (scopeAllowEqual(root, item.allow, task.scope)) rules.push('scope.allow 相同')
      for (const rule of rules) {
        const key = `${id}:${rule}`
        if (seen.has(key)) continue
        seen.add(key)
        conflicts.push({ id, rule, title: typeof task.title === 'string' ? task.title : '' })
      }
    }
  }
  return conflicts
}

/** `priority` 不是 core 的任务字段：落进 notes 第一行，信息不丢。 */
function planNotes(notes, priority) {
  const base = typeof notes === 'string' ? notes.trim() : ''
  if (priority === undefined) return base
  const tag = `优先级：${priority}`
  return base === '' ? tag : `${tag}\n${base}`
}

/**
 * The moved literal is written against `toolRoot(ctx, args, exec)` and uses `ctx`
 * verbatim, so a mount hands it exactly those two: the scoped context and the
 * root resolver bound to that context. `config` is the plugin config of this
 * mount, used only by the `dispatch` action (`config.dispatch`).
 *
 * @param {{ctx: unknown, toolRoot: (ctx: unknown, args: unknown, exec: unknown) => string}} deps
 * @param {unknown} [config]
 */
export function buildDefinition(deps, config) {
  const { ctx, toolRoot } = deps
  return {
    name: 'flow_task',
    description:
      'List, inspect or drive project-flow tasks. Reads: list, show, next (pure stage-table lookup — terminal tasks report terminal:true and next:null instead of guessing a step), verify (runs the acceptance cmd:/gate: items and writes the verification receipt). Session write path: add, update, done, claim, release, art, analysis, review; remove cancels (default) or purges with --purge. `title` carries both the heading and the goal — `goal` was merged into `title` (legacy `goal` keys on disk are migrated by the format gate, not accepted here). All actions require the .agents/flow store. `type` is required on add and is one of feat/fix/docs/style/refactor/perf/test/chore/build/ci (conventional commit kinds). `title` and `type` cannot be changed by update. `parent` links a subtask to an existing task (the parent must exist; self-reference and cycles are invalid; empty string/none/null makes it a root). `update` supports optimistic concurrency: call `show` first to read the task `revision`, then pass it back as `expectedRevision` (16 lowercase hex); a stale revision fails with `conflict` and nothing is written — re-`show` and retry with the new revision. Edges a session may walk itself: analyzing→queued-implementation (after the description plan), analyzing→done (aggregate round: all children finished — verify first), implementing→queued-review (release the implementer claim), and any non-terminal→cancelled (needs reason). Plugin edges (created→queued-analysis, *→analyzing/implementing/reviewing, done→archived) belong to the dispatcher: use `dispatch`, do not rewrite them by hand. `done` closes the remote issue when the card has one (it validates `pr` is merged first; any remote failure leaves the card untouched). `claim`/`release` are the dispatch receipts (claim opens, release closes with outcome ok|aborted); `art` puts an artifact when role+summary+file are all given, shows the latest one when only role is given, and lists pointers otherwise; analysis/review append their verdicts (review.author must not be the implementer). When one `update` produces both an automatic dispatch and a parent-round dispatch, the result exposes `dispatch` (this write) and `afterDispatch` (aggregate round) instead of letting one overwrite the other.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'show', 'add', 'update', 'remove', 'dispatch', 'done', 'next', 'verify', 'claim', 'release', 'art', 'analysis', 'review'],
        },
        root: ROOT_PROPERTY,
        id: ID_PROPERTY,
        title: {
          type: 'string',
          description: 'Heading and goal of the task; required on add and cannot be changed by update.',
        },
        type: {
          type: 'string',
          enum: ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'chore', 'build', 'ci'],
          description: 'Conventional commit type; required on add and cannot be changed by update.',
        },
        status: { type: 'string', enum: ['draft', 'active', 'done', 'archived', 'cancelled'] },
        stage: {
          type: 'string',
          enum: ['created', 'queued-analysis', 'analyzing', 'queued-implementation', 'implementing', 'queued-review', 'reviewing', 'done', 'archived', 'cancelled'],
          description:
            'update only: 十阶段之一。写它会派生 status（created→draft，done→done，archived→archived，cancelled→cancelled，其余→active），不要同时给矛盾的 status。写 cancelled 必须同时给 reason。会话只能推进 actor=session 的边；其余边由插件/审查者推进（P2 guard）。',
        },
        owner: { type: 'string' },
        notes: { type: 'string' },
        experiment: {
          type: 'string',
          description: 'Linked experiment id (optional; an unknown id only warns, a malformed one is invalid).',
        },
        parent: {
          type: 'string',
          description: '父任务 id（可选；空串/none/null = 根）。父须存在，禁自指/禁环。',
        },
        commits: { type: 'array', items: { type: 'string' }, description: 'Short commit shas.' },
        scope: {
          type: 'object',
          properties: {
            allow: { type: 'array', items: { type: 'string' } },
            deny: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: false,
        },
        acceptance: { type: 'array', items: { type: 'string' } },
        mountKind: {
          type: 'string',
          enum: ['module', 'aspect'],
          description: 'add/update: 与 mount 成对给出（module|aspect）。',
        },
        mount: {
          type: 'string',
          description: 'add/update: 挂载点 id；none/null/空串 = 清空（清空只给 mount）。',
        },
        branch: {
          type: 'boolean',
          description: 'add only: 建卡即开线（line/<卡号> 分支 + worktrees.json 登记）；默认关。',
        },
        base: { type: 'string', description: 'add + branch: 分支起点（默认 main）；基线不存在时整笔回滚。' },
        remote: {
          type: 'boolean',
          description: 'add/list/show: 远程真源开关。add 直接建 issue（建成才写卡，失败回滚）；list/show 先证明能联网。',
        },
        adapter: { type: 'string', description: '远程 adapter（github|local）；缺省跟随卡上的 remote 或 origin 推导。' },
        repo: { type: 'string', description: '远程仓库覆盖，形如 <owner>/<repo>。' },
        noDispatch: {
          type: 'boolean',
          description: 'update/done: 没有 reviewer 回执时覆盖派工门，必须同时给 reason（写 kind=no-dispatch 回执）。',
        },
        noArtifact: {
          type: 'string',
          description: 'update/done: 跳过交接产物硬门的理由（写 kind=no-artifact 回执并记进 notes）。',
        },
        role: {
          type: 'string',
          description: 'update/done/claim/release/art/review: 角色（analyzer|implementer|reviewer）；review 默认 reviewer。',
        },
        pr: { type: 'number', description: 'done only: 校验该 PR 已 merged 后才关闭 issue（未合并则卡不动）。' },
        text: { type: 'string', description: 'analysis/review: 追加的正文。' },
        author: { type: 'string', description: 'analysis/review: 作者（review 的 author 不得是实现者）。' },
        verdict: {
          type: 'string',
          enum: ['accept', 'reject', 'request-rebase'],
          description: 'review only: 审查结论。',
        },
        agent: {
          type: 'string',
          description: 'claim/release/art: 执行该角色的 agent 名（release 必须与 open claim 的 agent 一致）。',
        },
        outcome: { type: 'string', enum: ['ok', 'aborted'], description: 'release only: 回执结论。' },
        summary: { type: 'string', description: 'art put: 产物摘要；release 也可带（与 file 一起登记产物）。' },
        file: { type: 'string', description: 'art put / release: 报告文件（项目根内路径；正文拷进 .agents/reports）。' },
        timeout: { type: 'integer', description: 'verify only: 单条 cmd 验收超时（秒，默认 600；条目自带 timeoutSeconds 优先）。' },
        reason: {
          type: 'string',
          description: '撤销原因（stage=cancelled 必填）或 remove 的审计原因；普通 update 不写。',
        },
        mergedInto: {
          type: 'string',
          description: '合并去向（cancelled 时可带；目标任务必须存在）。',
        },
        purge: {
          type: 'boolean',
          description: 'remove only: 显式物理删除并写审计；默认 remove = 撤销（cancelled）。',
        },
        expectedRevision: {
          type: 'string',
          description:
            'update only: 并发写保护。先 show 取 revision，再带 revision update（16 位小写十六进制）；记录在你读取后被人改过就抛 conflict 且不写入，重新 show 后用新 revision 重试。不传 = 不加 CAS（旧行为）。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: toolOutput('flow_task'),
    isConcurrencySafe: false,
    timeoutMs: TASK_TOOL_TIMEOUT_MS,
    async execute(args, exec) {
      const root = toolRoot(ctx, args, exec)
      const action = args.action
      assertOnlyFields('flow_task', action, args, TASK_ACTION_ARG_FIELDS[action])
      if (action !== 'list') requireStore(root)

      const { contract } = backendContract.loadContract(root)
      /* 远程真源（M1）：list/show 先证明能联网，绝不用空列表冒充「没有任务」。 */
      if ((action === 'list' || action === 'show') && args.remote === true) {
        requireRemoteOnline(root, contract, remoteOptions(args))
      }
      if (action === 'list' && hasStore(root) === false) {
        return {
          root,
          store: false,
          source: 'store',
          total: 0,
          counts: { draft: 0, active: 0, done: 0, archived: 0, cancelled: 0, other: 0 },
          current: null,
          items: [],
          note: EMPTY_STORE_NOTE,
        }
      }
      if (action === 'list') {
        const records = tasks.listTasks(root, contract)
        return {
          root,
          store: true,
          source: 'store',
          total: records.length,
          counts: taskCountsOf(records),
          current: typeof contract.tasks.current === 'string' ? contract.tasks.current : null,
          items: records.slice(0, MAX_TOOL_ITEMS).map((task) => taskWithRevision(root, contract, task)),
          ...(records.length > MAX_TOOL_ITEMS ? { truncated: true } : {}),
        }
      }
      if (action === 'show') {
        const task = tasks.getTask(root, contract, requireId('flow_task', action, args.id))
        /* `revision` 是**磁盘记录的签名**，与 update 的 CAS 同源；读投影本身不带它
           （getTask 不动），所以在这里补。调用方拿它做 CAS 时不必再猜。 */
        return { root, task: taskWithRevision(root, contract, task) }
      }
      if (action === 'add') {
        const input = pickFields(args, TASK_ADD_FIELDS)
        if (input.stage === 'cancelled' || input.status === 'cancelled') {
          if (typeof args.reason !== 'string' || args.reason.trim() === '') {
            throw new Error('flow_task add --stage cancelled requires reason')
          }
          input.cancelReason = args.reason.trim()
        }
        const mount = mountOfArgs(args)
        if (mount !== undefined) input.mount = mount
        const normalized = normalizeTaskParent(tasks, input)
        /* 建卡即开线（--branch 等价物）：先切分支再写卡（含 source.line）并登记
           worktrees.json；失败按相反顺序回滚。与 remote 的组合按 CLI 口径跳过并如实回报。 */
        if (args.branch === true) {
          const created = await addTaskWithBranch({ root, contract, input: normalized, args })
          const line =
            created !== null && typeof created === 'object' && created.source !== null && typeof created.source === 'object'
              ? (created.source.line ?? null)
              : null
          const dispatched = await autoDispatchAfterUpdate({ c: tasks, ctx, exec, root, contract, task: created, config })
          return {
            root,
            task: taskWithRevision(root, contract, dispatched === null ? created : dispatched.task),
            line,
            ...(args.remote === true
              ? { remoteSkipped: 'branch 与 remote 暂不组合：本次只写本地卡（远程 issue 需人工补建，没有离线缓冲）' }
              : {}),
          }
        }
        const task = tasks.addTask(root, contract, normalized)
        /* 远程真源：建成 issue 才算建卡成功；失败由 core 回滚刚建的卡并抛错（没有离线缓冲）。 */
        if (args.remote === true) {
          const submitted = submitToRemote(root, contract, args, task)
          return {
            root,
            task: taskWithRevision(root, contract, tasks.getTask(root, contract, task.id)),
            remote: submitted.remote,
            url: submitted.url,
          }
        }
        // 主会话建好主任务即派分析者（阶段入口不在 queued-* 时不派）。
        const dispatched = await autoDispatchAfterUpdate({ c: tasks, ctx, exec, root, contract, task, config })
        if (dispatched === null) return { root, task }
        return { root, task: dispatched.task, dispatch: dispatched.dispatch }
      }
      if (action === 'update') {
        const id = requireId('flow_task', action, args.id)
        const patch = pickFields(args, TASK_UPDATE_FIELDS)
        /* mount 是结构化字段（{kind,id}）：CLI 用 --mount/--mount-kind 拼，工具用
           mountKind/mount 拼，规则同一份（清空 = mount: none/null/空串）。 */
        const mount = mountOfArgs(args)
        if (mount !== undefined) patch.mount = mount
        if (Object.keys(patch).length === 0) throw new Error('flow_task update requires at least one field to change')
        /* CAS 令牌只进 options，不进 patch 也不进记录：它描述「我基于哪一版写」，
           不是任务字段。旧调用不带它，行为不变。 */
        const expectedRevision = requireExpectedRevision(args.expectedRevision)
        if (Object.hasOwn(patch, 'owner')) patch.owner = tasks.normalizeOwnerInput(patch.owner)
        const ownerOptions = {}
        const actorSession = sessionOfExec(exec)
        if (actorSession !== '') ownerOptions.actorSession = actorSession
        const isSessionLive = sessionLiveProbe(ctx)
        if (isSessionLive !== undefined) ownerOptions.isSessionLive = isSessionLive
        /* `conflict` 从这里原样上抛（code=conflict，消息已带「重新 show」指引）：
           工具层不重试、不覆盖——那正是本卡要堵的竞态。 */
        const updateReason = typeof args.reason === 'string' ? args.reason.trim() : ''
        if (updateReason !== '') {
          ownerOptions.cancelReason = updateReason
          ownerOptions.reason = updateReason
        }
        if (typeof args.mergedInto === 'string' && args.mergedInto.trim() !== '') ownerOptions.mergedInto = args.mergedInto.trim()
        /* 回执门覆盖（T-20261113163323）：与 CLI 的 --no-dispatch --reason 同一口径。 */
        if (typeof args.noArtifact === 'string' && args.noArtifact.trim() !== '') ownerOptions.noArtifact = args.noArtifact.trim()
        if (typeof args.role === 'string' && args.role.trim() !== '') ownerOptions.actorRole = args.role.trim()
        if (args.noDispatch === true) {
          if (updateReason === '') {
            throw new FlowError('usage', 'update 的 noDispatch 必须同时给 reason（覆盖审查回执要留痕）')
          }
          ownerOptions.noDispatch = true
          ownerOptions.dispatchReason = updateReason
        }
        const writeOptions = expectedRevision === '' ? ownerOptions : { ...ownerOptions, expectedRevision }
        const before = tasks.getTask(root, contract, id)
        const updated = tasks.updateTask(root, contract, id, normalizeTaskParent(tasks, patch), writeOptions)
        /* 只有「这次 update 真的把 stage 换成了 queued-*」才自动派工：对已经停在
           queued-analysis 的任务改 notes/owner 不能又起一个 worker（否则一个 update 重试
           就多派一次）。显式 dispatch 动作不受这条限制。 */
        const stageEntered = updated.stage !== before.stage && typeof patch.stage === 'string'
        const automatic = stageEntered
          ? await autoDispatchAfterUpdate({ c: tasks, ctx, exec, root, contract, task: updated, config })
          : null
        const finalTask = automatic === null ? updated : automatic.task
        /* 子任务终态聚合与团队板终态同步：与 done 共用同一条收尾（afterStageWrite），
           保证「done 无 remote 时等价于 update stage=done」。 */
        const after = await afterStageWrite({ c: tasks, ctx, exec, root, contract, task: finalTask, config })
        /* 两条派工结果显式合并：单条仍叫 dispatch，同时发生时第二条进 afterDispatch，
           绝不让后一个 spread 覆盖前一个（复审红-4）。 */
        const dispatches = mergeDispatchResults(
          automatic === null ? undefined : automatic.dispatch,
          after.dispatch,
        )
        return {
          root,
          task: taskWithRevision(root, contract, after.task),
          ...dispatches,
          ...(after.team === undefined ? {} : { team: after.team }),
        }
      }
      if (action === 'remove') {
        const id = requireId('flow_task', action, args.id)
        return { root, ...tasks.removeTask(root, contract, id, { reason: args.reason, purge: args.purge === true }) }
      }
      /* P3b（D-20261109-01）：主会话不直接调度，改为让插件派角色子代理。
         顺序：先起子代理拿 childId，再写回执并走 plugin 边到 working 阶段——
         写台账失败时子代理已经在跑，所以错误文案必须带上 childId 与补救步骤。 */
      if (action === 'dispatch') {
        const id = requireId('flow_task', action, args.id)
        if (dispatchEnabled(config) === false) {
          throw new Error('flow_task dispatch 已被禁用（config.dispatch.enabled=false）；请人工处理该任务')
        }
        const task = tasks.getTask(root, contract, id)
        const result = await dispatchOnce({ c: tasks, ctx, exec, root, contract, task, config })
        return { root, task: result.task, dispatch: result.dispatch }
      }
      /* ---- 会话日常写路径（D-20261130-01 hybrid）--------------------------------
         done/next/verify/claim/release/art/analysis/review 逐个对齐 CLI 的
         `flow task <sub>`：同样的写入顺序、同样的「校验失败则卡不动」语义。 */

      if (action === 'done') {
        const id = requireId('flow_task', action, args.id)
        const prNumber = requirePrNumber(args.pr)
        const current = tasks.getTask(root, contract, id)
        const link = taskRemoteLinkOf(current)
        const remoteCheck = {}
        let adapter = null
        let issueState = ''
        if (link === null) {
          if (prNumber !== undefined) {
            throw new FlowError(
              'io',
              '这张卡没有 remote（没有对应的远程 issue），无法校验 PR #' + prNumber + '：要么先 add remote=true，要么去掉 pr',
            )
          }
        } else {
          /* 默认跟随卡上的 remote（provider/owner/repo）；显式 adapter/repo 才覆盖。 */
          const explicit = remoteOptions(args)
          const adapterOptions = {
            contract,
            adapterName: explicit.adapterName === '' ? link.provider || undefined : explicit.adapterName,
            owner: explicit.owner === undefined ? link.owner || undefined : explicit.owner,
            repo: explicit.repo === undefined ? link.repo || undefined : explicit.repo,
          }
          let issue
          try {
            adapter = remote.createAdapterFor(root, adapterOptions)
            issue = adapter.getIssue({ number: link.number })
          } catch (error) {
            throw remoteCheckFailure(error)
          }
          issueState = typeof issue?.state === 'string' ? issue.state : ''
          /* pr 必须在关闭 issue **之前**验：先关 issue 等于把「没合完」记成「合完了」。 */
          if (prNumber !== undefined) {
            let pr
            try {
              pr = adapter.getPullRequest({ number: prNumber })
            } catch (error) {
              throw remoteCheckFailure(error)
            }
            if (pr === null || typeof pr !== 'object' || pr.merged !== true) {
              const state = typeof pr?.state === 'string' && pr.state !== '' ? pr.state : 'unknown'
              const extra = pr?.unsupported === true ? '；adapter ' + (link.provider || '?') + ' 没有 PR 概念' : ''
              throw new FlowError(
                'io',
                'PR #' + prNumber + ' 未合并（state=' + state + '）' + extra + '；卡没有动，合并后再跑 done',
              )
            }
            remoteCheck.pr = { number: prNumber, state: String(pr.state ?? ''), merged: true }
          }
        }
        const noDispatch = args.noDispatch === true
        const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
        if (noDispatch && reason === '') {
          throw new FlowError('usage', 'done 的 noDispatch 必须同时给 reason（覆盖审查回执要留痕）')
        }
        /* 本地收口与 CLI 同一条写路径、同一组门：CLI 是用户路径，交接产物门按硬门执行。 */
        const options = { artifactGate: 'hard' }
        if (reason !== '') options.reason = reason
        if (typeof args.noArtifact === 'string' && args.noArtifact.trim() !== '') options.noArtifact = args.noArtifact.trim()
        if (typeof args.role === 'string' && args.role.trim() !== '') options.actorRole = args.role.trim()
        if (noDispatch) {
          options.noDispatch = true
          options.dispatchReason = reason
        }
        const updated = tasks.updateTask(root, contract, id, { stage: 'done' }, options)
        const after = await afterStageWrite({ c: tasks, ctx, exec, root, contract, task: updated, config })
        /* 最后才关闭 issue：本地写失败时远端一字未动；关闭失败时卡已 done 而 issue 还开着，
           那正是 `check issue-drift` 要报的漂移，重跑 done 幂等收敛。 */
        if (adapter !== null) {
          if (issueState.toLowerCase() === 'closed') {
            remoteCheck.issue = { number: link.number, state: issueState, closed: true }
          } else {
            try {
              const closed = adapter.closeIssue({ number: link.number })
              issueState = typeof closed?.state === 'string' && closed.state !== '' ? closed.state : 'closed'
            } catch (error) {
              const kind = typeof error?.kind === 'string' && error.kind !== '' ? error.kind : 'io'
              const message = error instanceof Error ? error.message : String(error)
              throw new FlowError(
                'io',
                '任务已收口，但关闭 issue #' + link.number + ' 失败（' + kind + '）：' + message + '；重跑 done 幂等重试',
              )
            }
            remoteCheck.issue = { number: link.number, state: issueState, closed: true }
          }
        }
        return { root, task: taskWithRevision(root, contract, after.task), remoteCheck }
      }

      if (action === 'next') {
        const id = requireId('flow_task', action, args.id)
        const record = tasks.getTask(root, contract, id)
        const current = typeof record.stage === 'string' && record.stage !== '' ? record.stage : DEFAULT_STAGE
        const base = {
          root,
          id: record.id,
          title: typeof record.title === 'string' ? record.title : '',
          stage: current,
          stageZh: STAGE_ZH[current] ?? current,
          owner: typeof record.owner === 'string' ? record.owner : '',
          terminal: NEXT_TERMINAL_STAGES.includes(current),
          acceptance: acceptanceView(record),
        }
        /* 只读：终态明确说「没有下一步」，不写台账、也不猜一个动作出来。 */
        if (base.terminal) {
          return {
            ...base,
            actor: null,
            next: null,
            alternatives: [],
            note: '终态：没有可执行的下一步（归档由插件按 tasks.archiveAfterDays 自动完成）',
          }
        }
        const step = stageNextStep(current)
        const next = step.primary === null ? null : nextEdgeView(step.primary, record.id)
        return {
          ...base,
          actor: next === null ? step.actor : next.actor,
          next,
          alternatives: step.alternatives.map((row) => nextEdgeView(row, record.id)),
        }
      }

      if (action === 'verify') {
        const id = requireId('flow_task', action, args.id)
        const timeout = positiveIntegerArg(args.timeout, 'timeout')
        return await runAcceptanceVerify({ root, contract, id, timeout })
      }

      if (action === 'claim') {
        const id = requireId('flow_task', action, args.id)
        const agent = typeof args.agent === 'string' ? args.agent.trim() : ''
        const role = typeof args.role === 'string' ? args.role.trim() : ''
        if (agent === '' || role === '') {
          throw new FlowError('usage', 'claim 需要 agent 与 role（analyzer|implementer|reviewer）')
        }
        const options = {}
        const probe = claimLiveProbe({ ctx, root, contract })
        if (probe !== undefined) options.isSessionLive = probe
        const session = sessionOfExec(exec)
        const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
        const record = claimTask(
          root,
          contract,
          id,
          { agent, role, ...(session === '' ? {} : { session }), ...(reason === '' ? {} : { reason }) },
          options,
        )
        return { root, task: taskWithRevision(root, contract, record) }
      }

      if (action === 'release') {
        const id = requireId('flow_task', action, args.id)
        const agent = typeof args.agent === 'string' ? args.agent.trim() : ''
        const outcome = typeof args.outcome === 'string' ? args.outcome.trim() : ''
        if (agent === '' || outcome === '') {
          throw new FlowError('usage', 'release 需要 agent 与 outcome（ok|aborted）')
        }
        const textArg = (key) => (typeof args[key] === 'string' && args[key].trim() !== '' ? args[key].trim() : undefined)
        const reason = textArg('reason')
        const role = textArg('role')
        const summary = textArg('summary')
        const file = textArg('file')
        const record = releaseTask(root, contract, id, {
          agent,
          outcome,
          ...(reason === undefined ? {} : { reason }),
          ...(role === undefined ? {} : { role }),
          ...(summary === undefined ? {} : { summary }),
          ...(file === undefined ? {} : { file }),
        })
        return { root, task: taskWithRevision(root, contract, record) }
      }

      if (action === 'art') {
        const id = requireId('flow_task', action, args.id)
        const textArg = (key) => (typeof args[key] === 'string' ? args[key].trim() : '')
        const role = textArg('role')
        const summary = textArg('summary')
        const file = textArg('file')
        const agent = textArg('agent')
        /* 一个动作覆盖 CLI 的 art put|list|show：给足 put 三件套就是写；只给 role 是读该角色
           最近一条产物；什么都不给是列指针。 */
        if (summary !== '' || file !== '') {
          if (role === '' || summary === '' || file === '') {
            throw new FlowError('usage', 'art put 需要 role、summary、file 同时给出（写产物指针）')
          }
          const record = putArtifact(root, contract, id, { role, summary, file, ...(agent === '' ? {} : { agent }) })
          const artifacts = Array.isArray(record.artifacts) ? record.artifacts : []
          return { root, task: taskWithRevision(root, contract, record), artifact: artifacts.at(-1) ?? null }
        }
        if (role !== '') {
          const shown = readArtifact(root, contract, id, { role })
          return { root, id: shown.task, role: shown.role, artifact: shown.artifact, content: shown.content }
        }
        const items = listArtifacts(root, contract, id)
        return { root, id, total: items.length, items }
      }

      if (action === 'analysis' || action === 'review') {
        const id = requireId('flow_task', action, args.id)
        const textValue = typeof args.text === 'string' ? args.text.trim() : ''
        const author = typeof args.author === 'string' ? args.author.trim() : ''
        if (textValue === '' || author === '') {
          throw new FlowError(
            'usage',
            action + ' 需要 text 与 author（写清是谁的' + (action === 'analysis' ? '分析' : '审查') + '）',
          )
        }
        if (action === 'analysis') {
          const record = tasks.appendTaskAnalysis(root, contract, id, { text: textValue, author })
          return { root, task: taskWithRevision(root, contract, record) }
        }
        const verdict = typeof args.verdict === 'string' ? args.verdict.trim() : ''
        if (verdict === '') throw new FlowError('usage', 'review 需要 verdict（accept|reject|request-rebase）')
        const role = typeof args.role === 'string' && args.role.trim() !== '' ? args.role.trim() : 'reviewer'
        const record = tasks.appendTaskReview(root, contract, id, { text: textValue, author, verdict, role })
        return { root, task: taskWithRevision(root, contract, record) }
      }

      throw new Error(`unknown flow_task action: ${String(action)}`)
    },
  }
}
