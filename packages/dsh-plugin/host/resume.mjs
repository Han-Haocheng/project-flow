// project-flow — 重启/中断后的派工补偿扫描（T-20261115102534-02）。
//
// 症状：宿主重启（或子代理被直接杀掉）后，`subagent/end` / `agent/disposed` 两个收口
// 钩子都不会为**上一个进程里的子会话**再触发一次，于是卡永远停在 working 阶段，
// 它名下的工单/claim 永远 open；`queueDispatch` 又会以「已有未关闭工单」拒绝新派工，
// 队列因此不会再流动。这个模块在插件挂载后延时跑一次扫描，把「没人还在干」的卡捡回来：
//
//   1. **候选**：阶段属于派工入口（`lib/dispatch.mjs` 的 `DISPATCH_ROLES`，含
//      working 同阶段重派）且**没有活的 open claim** 的卡；另外把「open 工单」
//      （`task.dispatch` 有 id 但没有 closedAt）也拉进来——重启时它同样是遗留物。
//   2. **尊重终态**：`stage/status = cancelled|archived` 的卡一律 `skip:cancelled|archived`，
//      并把它们名下的遗留工单以 `outcome: 'expired'`（**不是 failed**）收尾。
//      历史噪音正是「撤销卡又产出一条 failed 工单」——本模块不再制造 failed。
//   3. **幂等**：`.agents/flow/resume-scan.json` 记每条候选的 `lastAttempt`（最近一次
//      结果 + 时间），冷却窗口内的成功派工直接 `skip:cooldown`；台账里的 open 工单
//      仍是最终互斥（`queueDispatch` 的锁会拒绝第二个进程）。
//
// 边界（如实记录）：
// - 只认宿主 `agents` 注册表的判活 + `sessionIsLive`；另一个 DSH 进程里还活着的子会话
//   不在本进程注册表里，会被当成本进程重启前的遗留（跨进程双派工风险），台账锁只能
//   阻止「同一卡第二条工单」，阻止不了第二个子代理已经被 spawn。只在单宿主进程的
//   正常重启下验证过。
// - 只在挂载后跑一次；不引入周期定时器。失败一律降级为 mount warning，不挡挂载。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { ensureDir, writeJsonAtomic } from '../../core/lib/atomic.mjs'
import { contract as backendContract, tasks as ledgerTasks } from '../../core/lib/backend/api.mjs'
import { DISPATCH_ROLES, ROLE_ZH, autoDispatchTask, dispatchPlan, hasSubagentService, resolveAutoDispatch } from '../../core/lib/dispatch.mjs'
import { hasStore } from '../plugin/shared.mjs'
import { service, warnMount } from '../plugin/mount.mjs'
import { formatIso, isPlainObject } from '../../core/lib/util.mjs'
import { agentRoot, rootSessionVerdict, sessionIsLive, usableSessionId } from './session.mjs'

/** 补偿扫描缓存文件（在 `storePaths().store` 下，不新增目录）。 */
export const SCAN_CACHE_FILE = 'resume-scan.json'
/** env 开关：`PROJECT_FLOW_RESUME_SCAN=0|off|false|no` 关；`PROJECT_FLOW_RESUME_SCAN_DELAY_MS` 覆盖延时。 */
export const SCAN_ENV = 'PROJECT_FLOW_RESUME_SCAN'
export const SCAN_DELAY_ENV = 'PROJECT_FLOW_RESUME_SCAN_DELAY_MS'
/** 挂载后延时默认 5 秒（等宿主把 agents/workingDirectory 服务与首个会话模型就位）。 */
export const DEFAULT_DELAY_MS = 5_000
/** 同一张卡的成功重派冷却（秒）：防止 re-apply/多根重复扫描时连环 spawn。 */
export const DEFAULT_COOLDOWN_MS = 60_000
const CACHE_MAX_ENTRIES = 200

function dispatchSection(config) {
  return isPlainObject(config) && isPlainObject(config.dispatch) ? config.dispatch : null
}

function boundedNumber(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  if (number < min) return min
  if (number > max) return max
  return number
}

/** 扫描总开关（默认开；只有显式 false 或 env 关闭才不跑）。 */
export function resumeScanEnabled(config) {
  const section = dispatchSection(config)
  if (section !== null && section.resume === false) return false
  const env = typeof process.env[SCAN_ENV] === 'string' ? process.env[SCAN_ENV].trim().toLowerCase() : ''
  if (env === '0' || env === 'off' || env === 'false' || env === 'no') return false
  return true
}

/** 挂载后延时（`config.dispatch.resumeDelaySeconds`，0–600 秒）。 */
export function resumeDelayMs(config) {
  const envValue = Number(process.env[SCAN_DELAY_ENV])
  if (Number.isFinite(envValue) && envValue >= 0 && envValue <= 600_000) return Math.floor(envValue)
  const section = dispatchSection(config)
  const seconds = boundedNumber(
    section === null ? undefined : section.resumeDelaySeconds,
    DEFAULT_DELAY_MS / 1000,
    0,
    600,
  )
  return Math.floor(seconds * 1000)
}

/** 成功重派的冷却窗口（`config.dispatch.resumeCooldownSeconds`，0–3600 秒）。 */
export function resumeCooldownMs(config) {
  const section = dispatchSection(config)
  const seconds = boundedNumber(
    section === null ? undefined : section.resumeCooldownSeconds,
    DEFAULT_COOLDOWN_MS / 1000,
    0,
    3600,
  )
  return Math.floor(seconds * 1000)
}

/** 未关闭的工单（没有 `closedAt`）；没有则 `null`。 */
export function openOrderOf(task) {
  if (isPlainObject(task) === false || isPlainObject(task.dispatch) === false) return null
  const order = task.dispatch
  if (typeof order.closedAt === 'string' && order.closedAt !== '') return null
  return order
}

/**
 * 最后一条 open 回执（claim 或 dispatch）。与 `lib/dispatch.mjs` 的 `openClaimEntryOf`
 * 同判据（那里没导出，宿主侧只能自带一份；改动时两处要一起看）。
 */
export function openClaimEntryOf(task) {
  if (isPlainObject(task) === false || Array.isArray(task.checkpoints) === false) return null
  for (let index = task.checkpoints.length - 1; index >= 0; index -= 1) {
    const item = task.checkpoints[index]
    if (isPlainObject(item) === false) continue
    if (item.kind !== 'claim' && item.kind !== 'dispatch') continue
    if (typeof item.closedAt === 'string' && item.closedAt !== '') continue
    if (item.outcome !== undefined && item.outcome !== null) continue
    return item
  }
  return null
}

/** 回执指向的子会话（claim 记 `session`，dispatch 回执记 `childId`）。 */
function claimSessionOf(claim) {
  if (claim === null) return ''
  const value = claim.kind === 'claim' ? claim.session : claim.childId
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 纯判定：把台账记录分类成「可重派」与「skip:<原因>」。
 *
 * @param input `{tasks, isSessionLive, auto, canDispatch}`
 *   `auto` = `resolveAutoDispatch` 的决议；`canDispatch` = auto 且宿主有 subagents 服务。
 * @returns 每张候选一行：`{id, task, stage, role, order, claim, action, reason}`，
 *   `action` 只可能是 `'dispatch'` 或 `'skip'`（非入口阶段不产生行，除非有遗留工单）。
 */
export function classifyResumeCandidates(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : []
  const isLive = typeof input.isSessionLive === 'function' ? input.isSessionLive : () => false
  const auto = input.auto === true
  const canDispatch = input.canDispatch === true
  const rows = []
  for (const task of tasks) {
    if (isPlainObject(task) === false || typeof task.id !== 'string' || task.id === '') continue
    const stage = typeof task.stage === 'string' ? task.stage.trim() : ''
    const status = typeof task.status === 'string' ? task.status.trim() : ''
    const order = openOrderOf(task)
    const claim = openClaimEntryOf(task)
    const base = { id: task.id, task, stage, status, order, claim }

    /* 终态优先：撤销/归档卡明确 skip，且不得再产出 failed 工单（本轮只做 expired 回收）。 */
    if (stage === 'cancelled' || status === 'cancelled') {
      rows.push({ ...base, role: '', action: 'skip', reason: 'skip:cancelled' })
      continue
    }
    if (stage === 'archived' || status === 'archived') {
      rows.push({ ...base, role: '', action: 'skip', reason: 'skip:archived' })
      continue
    }

    const role = DISPATCH_ROLES[stage]
    if (role === undefined) {
      /* 候选类 ① 的兜底：非入口阶段上的遗留 open 工单也要在报告里点名。 */
      if (order !== null) rows.push({ ...base, role: '', action: 'skip', reason: 'skip:stage:' + stage })
      continue
    }

    if (auto !== true) {
      rows.push({ ...base, role, action: 'skip', reason: 'skip:auto-off' })
      continue
    }
    if (canDispatch !== true) {
      rows.push({ ...base, role, action: 'skip', reason: 'skip:no-subagents' })
      continue
    }

    if (claim !== null) {
      const session = claimSessionOf(claim)
      if (session === '') {
        rows.push({ ...base, role, action: 'skip', reason: 'skip:claim-unknown' })
        continue
      }
      let live = false
      try {
        live = isLive(session) === true
      } catch {
        /* 判活探针坏掉不等于没人活着：按活处理，宁可不派也不误杀。 */
        live = true
      }
      if (live) {
        rows.push({ ...base, role, claimSession: session, action: 'skip', reason: 'skip:claim-live' })
        continue
      }
      /* 遗留 dispatch 回执（无队列入单路径的旧记录）没有可释放的执行权，也不该被
         本模块改写；交给 dispatch-close 人工收尾，避免「每次扫描都重派」的死循环。 */
      if (claim.kind !== 'claim') {
        rows.push({ ...base, role, claimSession: session, action: 'skip', reason: 'skip:claim-unknown' })
        continue
      }
      rows.push({ ...base, role, claimSession: session, action: 'dispatch', reason: 're-dispatch' })
      continue
    }

    rows.push({ ...base, role, action: 'dispatch', reason: 're-dispatch' })
  }
  return rows
}

function cachePathOf(root, contract) {
  try {
    const paths = backendContract.storePaths(root, contract)
    if (isPlainObject(paths) && typeof paths.store === 'string' && paths.store !== '') {
      return join(paths.store, SCAN_CACHE_FILE)
    }
  } catch {
    /* 路径解析失败：本次不写缓存（派工仍可继续）。 */
  }
  return ''
}

function readScanCache(file) {
  if (file === '') return { schema: 1, attempts: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (isPlainObject(parsed) === false || isPlainObject(parsed.attempts) === false) return { schema: 1, attempts: {} }
    return { schema: 1, attempts: parsed.attempts }
  } catch {
    return { schema: 1, attempts: {} }
  }
}

/** 保留最近 `CACHE_MAX_ENTRIES` 条：缓存是诊断提示，不是台账。 */
function pruneAttempts(attempts) {
  const entries = Object.entries(attempts).filter(([id, value]) => typeof id === 'string' && isPlainObject(value))
  if (entries.length <= CACHE_MAX_ENTRIES) return attempts
  entries.sort((left, right) => String(right[1].at ?? '').localeCompare(String(left[1].at ?? '')))
  return Object.fromEntries(entries.slice(0, CACHE_MAX_ENTRIES))
}

function writeScanCache(file, attempts, now) {
  if (file === '') return false
  try {
    ensureDir(dirname(file))
    writeJsonAtomic(file, { schema: 1, updatedAt: formatIso(new Date(now)), attempts: pruneAttempts(attempts) })
    return true
  } catch {
    return false
  }
}

function messageOf(error) {
  return error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
}

/**
 * 回收这张卡名下的遗留工单/claim。
 *
 * - 遗留工单以 `expired` 收尾（**不用 failed**）：`closeDispatch` 会在同一写入里把
 *   open claim 释放成 `aborted`，所以多数情况下不需要第二次 `releaseTask`；
 * - 没有工单、只有死会话 claim 时用 `releaseTask`（撤销卡同理，只回收不派工）。
 *
 * @returns `null` = 已清理干净；否则返回 `skip:<原因>`。
 */
function cleanupStaleHold({ c, root, contract, row, reason }) {
  const order = row.order
  const claim = row.claim
  if (order !== null) {
    try {
      c.closeDispatch(root, contract, row.id, {
        outcome: 'expired',
        reason: (reason === '' ? '重启补偿扫描' : reason) + '：关闭遗留未关闭工单 ' + (typeof order.id === 'string' ? order.id : '?'),
        force: true,
      })
    } catch (error) {
      return 'skip:order-close-failed'
    }
  }
  if (claim !== null && claim.kind === 'claim') {
    const agent = typeof claim.agent === 'string' ? claim.agent.trim() : ''
    const session = claimSessionOf(claim)
    if (agent === '') return 'skip:claim-unknown'
    try {
      c.releaseTask(root, contract, row.id, {
        agent,
        outcome: 'aborted',
        reason: '重启补偿扫描：释放已结束会话 ' + (session === '' ? '?' : session) + ' 的执行权',
      })
    } catch {
      /* 工单 close 已经释放了同一条 claim：只有仍存在 open claim 才算失败。 */
      try {
        const fresh = c.getTask(root, contract, row.id)
        const stillOpen = openClaimEntryOf(fresh)
        if (stillOpen !== null && stillOpen.kind === 'claim') return 'skip:claim-release-failed'
      } catch {
        return 'skip:claim-release-failed'
      }
    }
  }
  return null
}

/**
 * 跑一次补偿扫描（单根）。返回 `{root, auto, candidates, dispatched, skipped, cacheFile, cacheWritten}`。
 * 任何单卡失败只记进 `skipped`，不抛出（挂载钩子不能被一张坏卡带走）。
 */
export async function runResumeScan(options = {}) {
  const ctx = options.ctx
  const config = options.config
  const contract = options.contract
  const root = typeof options.root === 'string' ? options.root : ''
  const c = isPlainObject(options.ledger) ? options.ledger : ledgerTasks
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const result = { root, ledgerRoot: root, auto: false, candidates: [], dispatched: [], skipped: [], cacheFile: '', cacheWritten: false }
  if (resumeScanEnabled(config) === false || root === '') return result
  /* 会话根可能是 linked worktree：台账/缓存/派工都按 `resolveProjectRoot` 归一到主工作树，
     否则 `hasStore(worktree)` 会假阴性、扫描永远不跑（T-20261113153750 的同一口径）。 */
  let ledgerRoot = root
  try {
    const resolved = backendContract.resolveProjectRoot(root)
    if (typeof resolved === 'string' && resolved !== '') ledgerRoot = resolved
  } catch {
    ledgerRoot = root
  }
  result.ledgerRoot = ledgerRoot
  if (typeof c.listTasks !== 'function' || hasStore(ledgerRoot) === false) return result

  let tasks = []
  try {
    tasks = c.listTasks(ledgerRoot, contract)
  } catch (error) {
    result.error = messageOf(error)
    return result
  }
  const probe = typeof options.isSessionLive === 'function'
    ? options.isSessionLive
    : (session) => sessionIsLive(ctx, session)
  const auto = resolveAutoDispatch(config, undefined, contract) === true
  /* 注入 dispatch（测试/外部宿主）本身就是派工能力；否则以宿主 subagents 服务为准。 */
  const canDispatch = auto && (typeof options.dispatch === 'function' || hasSubagentService(ctx) === true)
  result.auto = auto

  const rows = classifyResumeCandidates({ tasks, isSessionLive: probe, auto, canDispatch })
  result.candidates = rows
  if (rows.length === 0) return result

  const cooldownMs = resumeCooldownMs(config)
  const cacheFile = cachePathOf(ledgerRoot, contract)
  result.cacheFile = cacheFile
  const cache = readScanCache(cacheFile)
  const attempts = { ...cache.attempts }
  const dispatchOnce = typeof options.dispatch === 'function' ? options.dispatch : autoDispatchTask
  let changed = false

  for (const row of rows) {
    const terminal = row.reason === 'skip:cancelled' || row.reason === 'skip:archived'
    if (row.action !== 'dispatch') {
      const skipReason = row.reason
      /* 撤销/归档卡的遗留工单只在 auto 打开时回收：关自动派工的项目不该被补偿扫描写台账。 */
      if (terminal && auto === true && (row.order !== null || row.claim !== null)) {
        const issue = cleanupStaleHold({
          c, root, contract, row,
          reason: row.reason === 'skip:cancelled' ? '撤销卡' : '归档卡',
        })
        if (issue !== null) result.skipped.push({ id: row.id, reason: issue, stage: row.stage })
        else {
          changed = true
          result.skipped.push({ id: row.id, reason: skipReason, stage: row.stage, cleaned: true })
        }
      } else {
        result.skipped.push({ id: row.id, reason: skipReason, stage: row.stage })
      }
      attempts[row.id] = { at: formatIso(new Date(now)), stage: row.stage, role: row.role, result: skipReason, ...(row.claimSession === undefined ? {} : { session: row.claimSession }) }
      continue
    }

    /* 冷却：同一张卡最近一次成功派工还在窗口内 → 不重复起子代理。 */
    const previous = attempts[row.id]
    if (
      cooldownMs > 0 &&
      isPlainObject(previous) &&
      previous.result === 're-dispatch' &&
      Number.isFinite(Date.parse(previous.at)) &&
      now - Date.parse(previous.at) < cooldownMs
    ) {
      result.skipped.push({ id: row.id, reason: 'skip:cooldown', stage: row.stage })
      continue
    }

    const cleanupIssue = cleanupStaleHold({ c, root, contract, row, reason: '' })
    if (cleanupIssue === null && (row.order !== null || (row.claim !== null && row.claim.kind === 'claim'))) changed = true
    if (cleanupIssue !== null) {
      result.skipped.push({ id: row.id, reason: cleanupIssue, stage: row.stage })
      attempts[row.id] = { at: formatIso(new Date(now)), stage: row.stage, role: row.role, result: cleanupIssue }
      continue
    }

    if (row.task !== null && dispatchPlan(row.task, { allowSameStage: true }).ok === false) {
      result.skipped.push({ id: row.id, reason: 'skip:stage:' + row.stage, stage: row.stage })
      attempts[row.id] = { at: formatIso(new Date(now)), stage: row.stage, role: row.role, result: 'skip:stage' }
      continue
    }

    let outcome
    try {
      outcome = await dispatchOnce({
        c,
        ctx,
        agent: options.agent,
        root: ledgerRoot,
        contract,
        task: row.task,
        config,
      })
    } catch (error) {
      outcome = { dispatch: { ok: false, error: messageOf(error) } }
    }
    const ok = isPlainObject(outcome) && isPlainObject(outcome.dispatch)
      ? outcome.dispatch.ok !== false && outcome.dispatch.skipped !== true
      : false
    const detail = isPlainObject(outcome) && isPlainObject(outcome.dispatch)
      ? outcome.dispatch.error ?? outcome.dispatch.reason ?? ''
      : ''
    if (ok) {
      const dispatchedRole = typeof outcome.dispatch.role === 'string' && outcome.dispatch.role !== '' ? outcome.dispatch.role : row.role
      result.dispatched.push({
        id: row.id,
        stage: row.stage,
        role: dispatchedRole,
        roleZh: ROLE_ZH[dispatchedRole] ?? dispatchedRole,
        order: typeof outcome.dispatch.order === 'string' ? outcome.dispatch.order : '',
      })
      attempts[row.id] = {
        at: formatIso(new Date(now)),
        stage: row.stage,
        role: dispatchedRole,
        result: 're-dispatch',
        ...(typeof outcome.dispatch.order === 'string' ? { order: outcome.dispatch.order } : {}),
      }
    } else {
      result.skipped.push({ id: row.id, reason: 'skip:dispatch-failed', stage: row.stage, detail: typeof detail === 'string' ? detail : '' })
      attempts[row.id] = { at: formatIso(new Date(now)), stage: row.stage, role: row.role, result: 'skip:dispatch-failed' }
    }
  }

  /* 缓存是诊断 + 冷却提示：只有真的派过工/回收过遗留物才写，避免纯 skip 的挂载也落盘。 */
  result.cacheWritten = changed || result.dispatched.length > 0 ? writeScanCache(cacheFile, attempts, now) : false
  return result
}

/** 本进程可服务的项目根（用活的 root 会话反查；无 agents 服务时退回 workingDirectory）。 */
export function projectTargetsOf(ctx) {
  const targets = []
  const agents = service(ctx, 'agents')
  if (agents !== undefined && agents !== null && typeof agents.roots === 'function') {
    let roots = []
    try {
      roots = agents.roots()
    } catch {
      roots = []
    }
    for (const candidate of Array.isArray(roots) ? roots : []) {
      if (isPlainObject(candidate) === false) continue
      if (usableSessionId(candidate.id) === '') continue
      if (rootSessionVerdict(ctx, candidate) === false) continue
      const root = agentRoot(ctx, candidate)
      if (typeof root !== 'string' || root === '') continue
      targets.push({ root, agent: candidate })
    }
  }
  if (targets.length === 0) {
    const workingDirectory = service(ctx, 'workingDirectory')
    if (workingDirectory !== undefined && workingDirectory !== null && typeof workingDirectory.get === 'function') {
      try {
        const root = workingDirectory.get()
        if (typeof root === 'string' && root !== '') targets.push({ root, agent: undefined })
      } catch {
        /* 没有工作目录服务：没有可扫描的根。 */
      }
    }
  }
  const seen = new Set()
  const unique = []
  for (const target of targets) {
    let key = target.root
    try {
      key = backendContract.resolveProjectRoot(target.root)
    } catch {
      /* 用原路径去重 */
    }
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(target)
  }
  return unique
}

/** 把一次扫描的结果收敛成 1–2 条 mount warning；逐条 skip 明细写在缓存 json 里。 */
function logScanResults(ctx, results) {
  const handled = Array.isArray(results) ? results.filter((item) => isPlainObject(item) && item.root !== '') : []
  if (handled.length === 0) return
  const dispatched = handled.flatMap((item) => item.dispatched.map((entry) => ({
    id: entry.id,
    role: entry.role,
    root: item.root,
  })))
  if (dispatched.length > 0) {
    const shown = dispatched.slice(0, 5).map((entry) => entry.id + '(' + entry.role + ')').join('、')
    const more = dispatched.length > 5 ? ' 等 ' + dispatched.length + ' 张' : ''
    warnMount('resume-scan: 已重新派工 ' + shown + more, ctx)
  }
  const cancelled = handled.flatMap((item) => item.skipped.filter((entry) => entry.reason === 'skip:cancelled'))
  if (cancelled.length > 0) {
    warnMount(
      'resume-scan: 撤销卡跳过 ' + cancelled.slice(0, 5).map((entry) => entry.id).join('、') +
        (cancelled.length > 5 ? ' 等 ' + cancelled.length + ' 张' : '') + '（未产生 failed 工单）',
      ctx,
    )
  }
  const failures = handled.filter((item) => typeof item.error === 'string' && item.error !== '')
  if (failures.length > 0) warnMount('resume-scan: 读取台账失败：' + failures[0].error, ctx)
}

/**
 * 扫描本进程所有项目根（每个根跑一次 `runResumeScan`）。永不抛。
 * @param options 透传 `runResumeScan`（`now` / `isSessionLive` / `dispatch` / `ledger`）。
 */
export async function scanProjectRoots(ctx, config, options = {}) {
  const results = []
  for (const target of projectTargetsOf(ctx)) {
    let loaded = null
    try {
      loaded = backendContract.loadContract(target.root)
    } catch {
      loaded = null
    }
    if (isPlainObject(loaded) === false || isPlainObject(loaded.contract) === false) continue
    try {
      results.push(await runResumeScan({
        ...options,
        ctx,
        root: target.root,
        agent: target.agent,
        contract: loaded.contract,
        config,
      }))
    } catch (error) {
      results.push({ root: target.root, error: messageOf(error), dispatched: [], skipped: [], candidates: [] })
    }
  }
  logScanResults(ctx, results)
  return results
}

/**
 * 挂载钩子：`ctx.effect` 里延时跑一次扫描（unref 定时器，宿主空闲时不会为它保活进程）。
 * 卸载/重新 apply 时清掉未触发的定时器。
 */
export function registerResumeScan(ctx, options = {}) {
  const config = isPlainObject(options) && Object.hasOwn(options, 'config') ? options.config : options
  if (resumeScanEnabled(config) === false) return false
  const delayMs = resumeDelayMs(config)
  const run = () => {
    void scanProjectRoots(ctx, config).catch((error) => warnMount('resume-scan: ' + messageOf(error), ctx))
  }
  try {
    if (typeof ctx.effect !== 'function') {
      const timer = setTimeout(run, delayMs)
      if (typeof timer.unref === 'function') timer.unref()
      return true
    }
    ctx.effect(() => {
      const timer = setTimeout(run, delayMs)
      if (typeof timer.unref === 'function') timer.unref()
      return () => {
        clearTimeout(timer)
      }
    }, 'project-flow: resume scan')
    return true
  } catch (error) {
    warnMount('resume scan: registration failed: ' + messageOf(error), ctx)
    return false
  }
}
