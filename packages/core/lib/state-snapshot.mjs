// lib/state-snapshot.mjs — 只读快照（宿主 state 读的 fork 隔离单元）。
//
// 这个模块有两种身份，靠 `PF_STATE_WORKER` 区分：
//   1. 被宿主 `child_process.fork()` 起来时，它是 worker：接 IPC 的 snapshot 请求、
//      组装 payload、回一条 JSON reply；stdout/stderr 全为 ignore，不写任何输出。
//   2. 被测试或没有 worker 池的宿主 import 时，它只是纯函数库（`buildSnapshot`）。
//
// 为什么是进程而不是 worker_threads：容器里实测 `worker.terminate()` 对阻塞在
// fs syscall 的线程无效（FIFO 上 >3s 未回收），而 fork + SIGKILL 3ms 回收。宿主
// 因此永远不阻塞：store 的同步读、git 子进程和 realpath 回溯都发生在子进程里。
//
// 快照必须自给自足：core 的读聚合入口、投影辅助函数、per-request realpath memo
// 都在这里创建。memo 绝不跨进程传递（结构化克隆会丢掉 fs Error 的 `code`，而
// 失败回溯依赖 `code === ENOENT/ENOTDIR`），所以每次 buildSnapshot 新建一个 Map。
//
// 宿主（index.js）仍保留：root 解析（async realpath/stat）、注册表枚举、写路径
// （init/gate 在同一进程里 withLock）、工具面。本模块不 import 宿主，也不做写操作。

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { STAGE_IDS, legacyStageFromStatus } from './stage.mjs'
import { listGlobalGates } from './gates/global.mjs'
import { readInbox } from './instructions.mjs'

/** Absolute directory of this module (`lib/`); core sits next to it. */
const LIB_ROOT = dirname(fileURLToPath(import.meta.url))
const CORE_URL = pathToFileURL(join(LIB_ROOT, 'core.mjs')).href

const GIT_TIMEOUT_MS = 4000
const GIT_MAX_BUFFER = 16 * 1024 * 1024
const MAX_STRING = 400
const MAX_PAYLOAD_BYTES = 900 * 1000
const MAX_STORE_ITEMS = 400
const MAX_DRAFT_TASKS = 50
/** Task rows per panel group; the panel itself renders at most 25 per list. */
const MAX_TASK_ROWS = 50
/** Visual tree depth cap for task rows (T-13 A2); deeper chains report 3. */
const MAX_TASK_DEPTH = 3
/** One bounded detail entry (file claim, acceptance command, commit sha). */
const MAX_TASK_ITEM = 200
/** Experiment states the panel/TUI project; `counts` carries all six plus total. */
const EXPERIMENT_STATUS_SIX = ['open', 'confirmed', 'refuted', 'abandoned', 'inconclusive', 'pivoted']
/** Trend window cap: 60 local days keeps the payload under ~720 B. */
const MAX_TREND_DAYS = 60
const TREND_DEFAULT_DAYS = 14
const DAY_MS = 86_400_000
/** Roots this worker process already pointed at the opt-in flag (one-shot). */
const LEGACY_EXPERIMENTS_WARNED = new Set()
/** Detail list length per task (`scope.allow`/`scope.deny`/`acceptance`/`commits`). */
const MAX_TASK_LIST = 10
/** Agent auto-dispatch proposals read from card notes (T-20261114140210). */
const AUTO_DISPATCH_PROPOSAL_MARKER = '[auto-dispatch-proposal]'
const MAX_AUTO_DISPATCH_PROPOSALS = 20
/** Semantic-change plan files read per snapshot (task ids sort newest-first). */
const MAX_DESCRIPTION_PLANS = 200
/** Implemented plans the framework view shows: task id + title + time, newest first. */
const RECENT_DESCRIPTION_PLANS = 5
/** One plan row's task id / title / timestamp, bounded for the payload. */
const MAX_DESCRIPTION_PLAN_TEXT = 160

const STORE_CONTRACT = join('.agents', 'flow', 'flow.json')

// --------------------------------------------------------------- core module
//
// The store writer lives in lib/core.mjs and is shared with packages/cli/bin/flow.mjs. It is
// optional: a broken or absent module makes the state endpoint report an empty
// store payload with a `core-unavailable` warning and the tools report an
// actionable error, instead of failing the whole plugin load.

let core = null
let coreFailure = ''
try {
  core = await import(CORE_URL)
} catch (error) {
  coreFailure = brief(error, 200)
}

/* Task-record read projections (dispatch work orders, T-20261113155234 阶段 3): the
   same module lib/core.mjs already loads, so this is a cache hit in the real tree.
   Dynamic and optional on purpose -- a stripped harness (the degradation probe only
   copies this file plus util/stage) must still load; without it rows simply omit the
   dispatch key instead of failing the whole payload. */
let taskRecordsApi = null
try {
  taskRecordsApi = await import(pathToFileURL(join(LIB_ROOT, 'tasks', 'records.mjs')).href)
} catch {
  taskRecordsApi = null
}

/**
 * Derived-stage projection (T-20261118130000 面板状态真源): ledger-records owns the
 * git + dispatch + timestamp reconciliation; the panel only consumes its result.
 *
 * Interface point (ledger-records, not landed yet): `reconcileTaskStages(records,
 * { now })` returns `{ [taskId]: { stage, source: 'derived'|'dispatch', evidence? } }`
 * where `stage` is one of STAGE_IDS. Until it exists this returns null and every row
 * reports `derivedStage:null / stageSource:'manual'` -- the panel never guesses a stage.
 */
function reconcileTaskStagesOf(records, context) {
  if (taskRecordsApi === null || typeof taskRecordsApi.reconcileTaskStages !== 'function') return null
  try {
    const map = taskRecordsApi.reconcileTaskStages(records, context)
    return isPlainObject(map) ? map : null
  } catch {
    return null
  }
}

/**
 * One row's derived-stage fields (additive keys, never a rename of `stage`):
 * - `derivedStage`: reconciled stage, null when ledger-records has no answer;
 * - `stageConflict`: derived exists and differs from the ledger stage (panel shows red);
 * - `stageSource`: 'manual' (ledger only) | 'derived' | 'dispatch';
 * - `stageEvidence`: short evidence text for the row tooltip.
 * Exported so the panel-row contract tests can assert the mapping directly.
 */
export function stageProjectionOf(record, reconcile) {
  const stage = taskStageOf(record)
  const id = isPlainObject(record) && typeof record.id === 'string' ? record.id : ''
  const entry = isPlainObject(reconcile) && id !== '' ? reconcile[id] : null
  const raw = isPlainObject(entry) && typeof entry.stage === 'string' ? entry.stage.trim() : ''
  const derivedStage = STAGE_IDS.includes(raw) ? raw : null
  const sourceRaw = isPlainObject(entry) && typeof entry.source === 'string' ? entry.source.trim() : ''
  const stageSource = derivedStage === null ? 'manual' : sourceRaw === 'dispatch' ? 'dispatch' : 'derived'
  const evidence =
    derivedStage !== null && typeof entry.evidence === 'string' && entry.evidence.trim() !== ''
      ? clip(entry.evidence, 160)
      : null
  return {
    derivedStage,
    stageConflict: derivedStage !== null && derivedStage !== stage,
    stageSource,
    stageEvidence: evidence,
  }
}

/**
 * Cheapest change signal for the panel poll (T-20261118130000): newest mtime across the
 * ledger directories (flow/tasks/aspect-locks). A directory mtime moves on add/remove,
 * which is exactly when a row set can change; this is far cheaper than git status per
 * tick. null when none is readable (degraded shape keeps the key).
 */
function ledgerMtimeOf(root) {
  let newest = null
  for (const dir of [
    join(root, '.agents', 'flow'),
    join(root, '.agents', 'tasks'),
    join(root, '.agents', 'aspect-locks'),
  ]) {
    try {
      const stat = statSync(dir)
      if (newest === null || stat.mtimeMs > newest) newest = stat.mtimeMs
    } catch {
      // missing/unreadable directory: skip
    }
  }
  return newest
}

/* Auto-dispatch resolver (T-20261114105732): lib/dispatch.mjs owns the single priority
   table (dispatch.auto > config.autoDispatch > settings.autoDispatch > default); this
   module only calls it. Lazy + optional: a stripped harness (the degradation probe)
   may not ship it, and the read path must still answer with the documented defaults
   instead of failing. */
let dispatchApiPromise = null
function loadDispatchApi() {
  if (dispatchApiPromise === null) {
    dispatchApiPromise = import(pathToFileURL(join(LIB_ROOT, 'dispatch.mjs')).href).catch(() => null)
  }
  return dispatchApiPromise
}

/** Drain core's global diagnostic log (never throws; keeps only usable strings). */
function takeCoreWarnings() {
  if (coreAvailable() === false || typeof core.drainWarnings !== 'function') return []
  try {
    const items = core.drainWarnings()
    return Array.isArray(items) ? items.filter((item) => typeof item === 'string' && item !== '') : []
  } catch {
    return []
  }
}

/**
 * The loaded lib/core.mjs module, or null when it could not be loaded.
 *
 * The host half imports this instead of holding its own copy: one module
 * instance serves both the request tools and the snapshot worker (in-process),
 * so warning draining and store state stay single-sourced.
 */
export function coreModule() {
  return core
}

/** The single message for an unloadable core; both `apply` and the payload add it. */
function coreUnavailableMessage() {
  return `core-unavailable: lib/core.mjs could not be loaded (${coreFailure || 'unknown error'}); the store, flow_* tools and skills are unavailable`
}

function coreAvailable() {
  return core !== null && typeof core === 'object'
}

function requireCore() {
  if (coreAvailable() === false) {
    throw new Error(
      'project flow core is not installed (lib/core.mjs could not be loaded); reinstall the project-flow plugin or use the CLI: node packages/cli/bin/flow.mjs',
    )
  }
  return core
}

// ---------------------------------------------------------------- primitives

/** Locale-shaped ISO-8601 timestamp with the host offset, e.g. 2026-10-28T11:30:00+08:00. */
export function isoLocal(date) {
  const pad = (n) => String(n).padStart(2, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const hours = pad(Math.floor(Math.abs(offset) / 60))
  const minutes = pad(Math.abs(offset) % 60)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${hours}:${minutes}`
  )
}

/** Truncate a value to at most `max` characters without throwing on non-strings. */
function clip(value, max = MAX_STRING) {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) : value
}

function errorText(error) {
  if (error === undefined || error === null) return 'unknown error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message.length > 0) return error.message
  return String(error)
}

/** One-line, bounded error text suitable for a warnings entry. */
function brief(error, max = 200) {
  return clip(errorText(error).replace(/\s+/g, ' ').trim(), max)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Split into lines, dropping only a trailing empty line, keeping indentation. */
function splitLines(text) {
  const lines = String(text).split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function toPosix(path) {
  return sep === '/' ? path : path.split(sep).join('/')
}

// --------------------------------------------------------- path containment
//
// Same algorithm as `containedPath` in lib/paths.mjs (task-49 split it out of
// lib/core.mjs), used by the state payload to re-validate a root-relative path
// echoed by the store reader (`tasks.current`): absolute input is rejected, `..`
// escapes are rejected, and existing/ancestor targets are re-checked through
// realpath so a symlink cannot lead outside the project root. Unsafe values never
// throw: the caller hides the value and one warning names the key and raw value
// (never file content).
//
// The duplication of the algorithm is deliberate, and only the warning sink
// differs: this mirror collects rejects into the request's `warnings[]` array so
// a panel poll can never steal core's process-global diagnostics, while
// lib/paths.mjs writes to the util.mjs global channel. test/warnings.test.mjs:526
// asserts that isolation. Do not "de-duplicate" by importing lib/paths.mjs
// without keeping a caller-owned sink.

function rejectManifestPath(warnings, label, value, reason) {
  const preview = clip(String(value ?? '').replace(/\s+/g, ' ').trim(), 200)
  warnings.push(`manifest-path-rejected: ${label}: ${preview}: ${reason}`)
}

function pathWithin(parent, child) {
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const base = fold(parent)
  const target = fold(child)
  if (target === base) return true
  return target.startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * `realpathSync` through an optional per-request memo.
 *
 * The memo is a plain `Map` created by the request entry (`collectPanelState`)
 * and passed down explicitly — never a module-level cache, because a mount can
 * appear or disappear between requests. Failures are memoized too (the error is
 * rethrown): within one read-only request the same missing path is walked once,
 * and only request entries that cannot create directories pass a memo.
 */
function memoizedRealpath(path, pathMemo) {
  if (pathMemo === undefined) return realpathSync(path)
  const cached = pathMemo.get(path)
  if (cached instanceof Error) throw cached
  if (cached !== undefined) return cached
  try {
    const real = realpathSync(path)
    pathMemo.set(path, real)
    return real
  } catch (error) {
    const stored = error instanceof Error ? error : Object.assign(new Error(String(error)), { code: error?.code })
    pathMemo.set(path, stored)
    throw stored
  }
}

/**
 * Containment check for one path. `options.realRoot` is the already-canonical
 * root (`canonicalRoot` output): passing it removes the per-check root realpath,
 * exactly what `realpathSync(absRoot)` would have returned. `options.pathMemo`
 * shares target resolutions across the whole request (and with lib/paths.mjs).
 */
function realPathStaysInside(absRoot, target, options = {}) {
  const pathMemo = options !== null && typeof options === 'object' && options.pathMemo instanceof Map ? options.pathMemo : undefined
  const provided = options !== null && typeof options === 'object' ? options.realRoot : undefined
  let realRoot
  if (typeof provided === 'string' && provided.length > 0) {
    realRoot = provided
  } else {
    try {
      realRoot = memoizedRealpath(absRoot, pathMemo)
    } catch {
      // The project root does not exist yet: only the lexical check is meaningful.
      return pathWithin(absRoot, target)
    }
  }
  let current = target
  for (;;) {
    try {
      return pathWithin(realRoot, memoizedRealpath(current, pathMemo))
    } catch (error) {
      const code = error !== null && error !== undefined ? error.code : undefined
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return false
      try {
        if (lstatSync(current).isSymbolicLink()) return false
      } catch {
        // The component is absent: keep walking up toward the root.
      }
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

/**
 * Absolute in-root path for one manifest value, or `undefined` after pushing a
 * warning when the value is absolute (unless `options.allowAbsolute`), escapes
 * the root lexically, or resolves outside it through a symlink.
 */
function containedPath(root, value, label, warnings, options = {}) {
  const absRoot = resolve(root)
  const allowAbsolute = options !== null && typeof options === 'object' && options.allowAbsolute === true
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const raw = value.trim()
  const target = isAbsolute(raw) ? resolve(raw) : resolve(absRoot, raw)
  if (isAbsolute(raw) && allowAbsolute !== true) {
    rejectManifestPath(warnings, label, raw, 'absolute paths are not allowed')
    return undefined
  }
  if (pathWithin(absRoot, target) !== true && realPathStaysInside(absRoot, target, options) !== true) {
    rejectManifestPath(warnings, label, raw, 'escapes the project root')
    return undefined
  }
  if (realPathStaysInside(absRoot, target, options) !== true) {
    rejectManifestPath(warnings, label, raw, 'a symlink resolves outside the project root')
    return undefined
  }
  return target
}

/** Run git with a hard timeout. Never rejects: failures are reported in the result. */
function git(cwd, args, timeout = GIT_TIMEOUT_MS) {
  return new Promise((settle) => {
    try {
      execFile(
        'git',
        ['-C', cwd, ...args],
        { timeout, maxBuffer: GIT_MAX_BUFFER, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => {
          if (error) settle({ ok: false, stdout: String(stdout ?? ''), error })
          else settle({ ok: true, stdout: String(stdout ?? '') })
        },
      )
    } catch (error) {
      settle({ ok: false, stdout: '', error })
    }
  })
}

// ------------------------------------------------------------------ contract

function pickInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || Number.isFinite(value) === false) return fallback
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

/** Manifest display name; async so a slow root cannot block the request loop. */
async function readManifestName(root) {
  try {
    const parsed = JSON.parse(await readFile(storeContractPath(root), 'utf8'))
    if (isPlainObject(parsed) && typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
      return parsed.name.trim()
    }
  } catch {
    // Fall through to the directory name.
  }
  return basename(root)
}

function storeContractPath(root) {
  return join(root, STORE_CONTRACT)
}

/** The documented source vocabulary of the auto-dispatch switch. */
const AUTO_DISPATCH_SOURCES = ['project', 'legacy-config', 'settings', 'default']

/**
 * flow.json CAS revision (T-20261114190334): sha256 of the raw bytes, first 16 hex --
 * byte-identical to `contractRevision` in lib/store/contract.mjs / `flow config get`.
 * null when the file is unreadable (callers omit the key rather than fake a value).
 */
async function contractRevisionOf(root) {
  try {
    const bytes = await readFile(storeContractPath(root))
    return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

/**
 * settings.autoDispatch (T-20261114105732 / T-20261114142801): the effective
 * auto-dispatch switch, where it comes from, whether the panel may offer a toggle, and
 * whether the answer is complete.
 *
 * value + source come from lib/dispatch.mjs (resolveAutoDispatch / autoDispatchSource)
 * with the read-only mount settings as the second argument -- the single priority table
 * (contract.dispatch.auto > contract.autoDispatch > settings.autoDispatch > default);
 * nothing is re-derived here. writable = "the project is initialized and its flow.json
 * can be written": checked with access(), never written.
 *
 * `degraded` is honest about the host side: when no mount settings reached the snapshot
 * (e.g. the CLI read path) and the contract itself says nothing, the plugin may still be
 * enabled outside this projection -- so the answer is marked degraded instead of
 * pretending "default" is the whole truth. A contract answer needs no mount config
 * (its precedence wins), so it stays non-degraded. A missing/throwing resolver is
 * always degraded; the caller adds writable:false on the fully degraded path.
 */
async function projectAutoDispatch(root, contract, mountSettings) {
  let writable = false
  try {
    accessSync(storeContractPath(root), constants.W_OK)
    writable = true
  } catch {
    writable = false
  }
  /* CAS token for the config write route (T-20261114190334): same value as
     `flow config get`. Read-only; unreadable file omits the key instead of faking one. */
  const revision = await contractRevisionOf(root)
  const settings = isPlainObject(mountSettings) ? mountSettings : null
  const withRevision = (row) => (revision === null ? row : { ...row, revision })
  const api = await loadDispatchApi()
  if (api === null || typeof api.resolveAutoDispatch !== 'function') {
    return withRevision({ value: false, source: 'default', writable, degraded: true })
  }
  try {
    const optionalSettings = settings === null ? undefined : settings
    const value = api.resolveAutoDispatch(contract, optionalSettings) === true
    const source =
      typeof api.autoDispatchSource === 'function'
        ? api.autoDispatchSource(contract, optionalSettings)
        : 'default'
    const normalized = AUTO_DISPATCH_SOURCES.includes(source) ? source : 'default'
    /* Contract answers cannot change with the mount config (higher precedence); only a
       "default" answer is incomplete while the mount settings are unknown. */
    const degraded = settings === null && normalized === 'default'
    return withRevision({ value, source: normalized, writable, degraded })
  } catch {
    return withRevision({ value: false, source: 'default', writable, degraded: true })
  }
}

/**
 * Agent auto-dispatch proposals (T-20261114140210): scan open cards' notes for lines
 * that START with `[auto-dispatch-proposal]` and project one read-only row each.
 * Agents can only propose this way; enabling stays a user action (`flow config set`).
 *
 * Row shape: { taskId, title, by, reason, raw, updated_at } -- exactly one name per
 * fact (no `task`/`agent` aliases; the panel reads taskId/by, with a compatibility
 * fallback). The signature is parsed from the line itself: `by=<id>` right after the
 * marker (`[auto-dispatch-proposal] by=analyzer:child 原因`). A line without a valid
 * `by=` keeps `by:''` and the whole line in `raw` -- the card owner is never reused as
 * the proposer. `raw` also backs `reason` when the tail is empty. Terminal cards
 * (done/archived/cancelled) contribute nothing; rows sort by `updated_at` descending
 * and stop at MAX_AUTO_DISPATCH_PROPOSALS. Never throws.
 */
function autoDispatchProposalsOf(records) {
  const rows = []
  for (const record of Array.isArray(records) ? records : []) {
    if (isPlainObject(record) === false) continue
    const stage = taskStageOf(record)
    if (stage === 'done' || stage === 'archived' || stage === 'cancelled') continue
    const notes = typeof record.notes === 'string' ? record.notes : ''
    if (notes.includes(AUTO_DISPATCH_PROPOSAL_MARKER) === false) continue
    const taskId = typeof record.id === 'string' ? record.id.trim() : ''
    if (taskId === '') continue
    const title = clip(record.title)
    for (const line of notes.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith(AUTO_DISPATCH_PROPOSAL_MARKER) === false) continue
      const remainder = trimmed.slice(AUTO_DISPATCH_PROPOSAL_MARKER.length).trim()
      const signature = /^by=([^\s]+)\s*/.exec(remainder)
      const by = signature === null ? '' : clip(signature[1], 120)
      const reasonText = signature === null ? remainder : remainder.slice(signature[0].length).trim()
      const raw = clip(trimmed)
      rows.push({
        taskId: clip(taskId, 80),
        title,
        by,
        reason: reasonText === '' ? raw : clip(reasonText),
        raw,
        updated_at: clip(record.updated_at, 40),
        ms: timeValue(record.updated_at),
      })
    }
  }
  rows.sort((left, right) => {
    if (left.ms !== right.ms) return right.ms - left.ms
    return left.taskId < right.taskId ? 1 : left.taskId > right.taskId ? -1 : 0
  })
  return rows.slice(0, MAX_AUTO_DISPATCH_PROPOSALS).map((row) => ({
    taskId: row.taskId,
    title: row.title,
    by: row.by,
    reason: row.reason,
    raw: row.raw,
    updated_at: row.updated_at,
  }))
}

// ----------------------------------------------------------------------- head

async function readHead(root, warnings) {
  const head = { sha: null, subject: null, branch: null, dirty: null }
  const failures = []

  const sha = await git(root, ['rev-parse', '--short', 'HEAD'])
  if (sha.ok) {
    const value = sha.stdout.trim()
    if (value.length > 0) head.sha = value
  } else {
    failures.push(['rev-parse', sha.error])
  }

  const subject = await git(root, ['log', '-1', '--pretty=%s'])
  if (subject.ok) {
    head.subject = subject.stdout.replace(/\n$/, '')
  } else {
    failures.push(['log -1', subject.error])
  }

  const branch = await git(root, ['branch', '--show-current'])
  if (branch.ok) {
    const value = branch.stdout.trim()
    head.branch = value.length > 0 ? value : null
  } else {
    failures.push(['branch', branch.error])
  }

  const status = await git(root, ['status', '--porcelain=v1'])
  if (status.ok) {
    head.dirty = splitLines(status.stdout).length
  } else {
    failures.push(['status', status.error])
  }

  if (failures.length === 4) {
    // Not a git checkout: expected for non-git projects, reported once.
    warnings.push(`not a git repository: ${brief(failures[0][1])}`)
  } else {
    for (const [command, error] of failures) {
      warnings.push(`git ${command} failed: ${brief(error)}`)
    }
  }
  return head
}

// ---------------------------------------------------------------------- tasks


function timeValue(value) {
  const stamp = Date.parse(typeof value === 'string' ? value : '')
  return Number.isFinite(stamp) ? stamp : Number.NEGATIVE_INFINITY
}

function lastCheckpointGate(task) {
  const checkpoints = Array.isArray(task.checkpoints) ? task.checkpoints : []
  if (checkpoints.length === 0) return null
  const last = checkpoints[checkpoints.length - 1]
  if (!isPlainObject(last)) return null
  return typeof last.gate === 'string' ? last.gate : null
}

/** Bounded string list for one task row: entries are clipped, non-strings dropped. */
function clipTaskList(value, limit = MAX_TASK_LIST) {
  if (Array.isArray(value) === false) return []
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const text = clip(entry, MAX_TASK_ITEM)
    if (text !== '') out.push(text)
    if (out.length >= limit) break
  }
  return out
}

/**
 * Acceptance entries are strings or legacy `{cmd, expect}` objects. The panel
 * renders one bounded line per entry, so both shapes flatten to text here.
 */
function clipTaskAcceptance(value) {
  if (Array.isArray(value) === false) return []
  const out = []
  for (const entry of value) {
    let text = ''
    if (typeof entry === 'string') text = clip(entry, MAX_TASK_ITEM)
    else if (isPlainObject(entry)) {
      const cmd = typeof entry.cmd === 'string' ? entry.cmd.trim() : ''
      const expect = typeof entry.expect === 'string' ? entry.expect.trim() : ''
      text = clip(cmd !== '' && expect !== '' ? `${cmd} => ${expect}` : cmd || expect, MAX_TASK_ITEM)
    }
    if (text !== '') out.push(text)
    if (out.length >= MAX_TASK_LIST) break
  }
  return out
}

/** `scope` is `{allow, deny}`; both lists are bounded and never carried raw. */
function clipTaskScope(value) {
  const scope = isPlainObject(value) ? value : {}
  return { allow: clipTaskList(scope.allow), deny: clipTaskList(scope.deny) }
}

/**
 * The stage a row shows (task-71). Modern records carry `stage`; a legacy record
 * derives it from `status` through `lib/stage.mjs` — the single source, never a
 * second mapping in this file or in the client.
 */
function taskStageOf(record) {
  if (isPlainObject(record) === false) return legacyStageFromStatus(undefined)
  const stage = typeof record.stage === 'string' ? record.stage.trim() : ''
  if (STAGE_IDS.includes(stage)) return stage
  return legacyStageFromStatus(record.status)
}

/**
 * One card's dispatch summary: the persisted work order plus the read-only state the
 * tasks module itself derives (T-20261113155234 阶段 3).
 *
 * The stale/orphan rules are NOT recomputed here -- `dispatchStateOf` owns them and
 * reuses `openClaimOf` plus the injected liveness (`options.isSessionLive`), which is
 * the same source the claims gate reads. `status` is the panel's three-state view:
 * `closed` when a `closedAt` exists, `acked` when `ackedAt` exists, else `pending`;
 * the order's own `outcome`/`closedAt` ride along so a closed card needs no reread.
 */
function panelDispatchOf(record, context) {
  if (taskRecordsApi === null || typeof taskRecordsApi.dispatchStateOf !== 'function') return null
  const input = isPlainObject(context) ? context : {}
  let state = null
  try {
    state = taskRecordsApi.dispatchStateOf(record, {
      ...(Number.isFinite(input.now) ? { now: input.now } : {}),
      ...(typeof input.isSessionLive === 'function' ? { isSessionLive: input.isSessionLive } : {}),
    })
  } catch {
    return null
  }
  if (isPlainObject(state) === false) return null
  const closedAt = typeof state.closedAt === 'string' && state.closedAt.trim() !== '' ? clip(state.closedAt) : null
  const status =
    closedAt !== null
      ? 'closed'
      : typeof state.ackedAt === 'string' && state.ackedAt.trim() !== ''
        ? 'acked'
        : 'pending'
  return {
    id: clip(state.id),
    round: Number.isInteger(state.round) && state.round > 0 ? state.round : 1,
    attempt: Number.isInteger(state.attempt) && state.attempt > 0 ? state.attempt : 1,
    agent: clip(state.agent),
    role: clip(state.role),
    status,
    expiresAt: clip(state.expiresAt),
    stale: state.stale === true,
    orphan: state.orphan === true,
    outcome: typeof state.outcome === 'string' && state.outcome !== '' ? clip(state.outcome) : null,
    closedAt,
  }
}

/**
 * One task row for the panel. `type` + `title` drive the first visible line and
 * `notes` the second; the signature line is the `id`; `stage` is the nine-stage
 * badge. The remaining fields feed the expanded detail block, so every value
 * stays bounded (single strings clipped, arrays limited) regardless of what the
 * store holds.
 *
 * Key order is the contract: the client, `.selftest/host2-tools.mjs` and
 * `CONTRACT.md` §9.1.4 all list it literally — change one, change all three.
 */
/** 任务卡的分支来源（capture 写的 `source.branch`）；缺失/非法一律投影为 null。 */
function taskBranchOf(record) {
  const source = isPlainObject(record) && isPlainObject(record.source) ? record.source : null
  const branch = source !== null && typeof source.branch === 'string' ? source.branch.trim() : ''
  return branch === '' ? null : clip(branch)
}

function panelTaskRow(record, status, depthOf, dispatchContext = null) {
  const parent = taskParentOf(record)
  const dispatch = panelDispatchOf(record, dispatchContext)
  const stageTruth = stageProjectionOf(record, dispatchContext === null ? null : dispatchContext.stageReconcile)
  return {
    id: clip(record.id),
    type: clip(record.type),
    title: clip(record.title),
    status,
    owner: clip(record.owner),
    notes: clip(record.notes),
    scope: clipTaskScope(record.scope),
    acceptance: clipTaskAcceptance(record.acceptance),
    commits: clipTaskList(record.commits),
    created_at: clip(record.created_at),
    updated_at: clip(record.updated_at),
    /* T-13 A2: tree information rides on the row only; the arrays keep their
       FIFO / recency order so the client can nest without reordering. */
    parent: parent === '' ? null : clip(parent),
    depth: typeof depthOf === 'function' ? depthOf(record) : 0,
    /* 14th key (task-71): a projection, so legacy records need no disk write. */
    stage: taskStageOf(record),
    /* 15th key (2026-11-09, 审计项 11): the branch a captured task came from.
       `null` for hand-written / legacy records — the panel then renders no badge. */
    branch: taskBranchOf(record),
    /* Derived-stage keys (T-20261118130000): `stage` above stays the ledger value, so a
       conflict shows both. Explicit keys (not a spread) keep the order literal contract. */
    derivedStage: stageTruth.derivedStage,
    stageConflict: stageTruth.stageConflict,
    stageSource: stageTruth.stageSource,
    stageEvidence: stageTruth.stageEvidence,
    /* 16th key (T-20261113155234 阶段 3): the card's dispatch work order summary.
       Absent (not null) when the card has none, so old readers see the same row. */
    ...(dispatch === null ? {} : { dispatch }),
  }
}



// ----------------------------------------------------------------- heartbeats


/**
 * Project one rich heartbeat item (`{file, title?, session, goal, status,
 * last_action, …}`) onto the row the panel renders. The panel reads `title` and
 * `statusLine`; the richer core projection carries `goal` and the unsplit
 * `status` / `last_action`, so those are derived here instead of leaving the row
 * blank. Unknown fields pass through untouched.
 */
function panelHeartbeat(item) {
  if (!isPlainObject(item)) return null
  const file = typeof item.file === 'string' ? item.file : ''
  const status = typeof item.status === 'string' ? item.status.trim() : ''
  const action = typeof item.last_action === 'string' ? item.last_action.trim() : ''
  const statusLine =
    typeof item.statusLine === 'string' && item.statusLine.trim().length > 0
      ? item.statusLine.trim()
      : [status, action].filter((part) => part.length > 0).join(' · ')
  const goal = typeof item.goal === 'string' ? item.goal.trim() : ''
  const session = typeof item.session === 'string' ? item.session.trim() : ''
  const title =
    typeof item.title === 'string' && item.title.trim().length > 0
      ? item.title.trim()
      : goal.length > 0
        ? goal
        : session.length > 0
          ? session
          : file.replace(/\.[^.]+$/, '')
  return { ...item, title: clip(title, 160), statusLine: clip(statusLine, 200) }
}

/** Panel rows from the richer core section; empty when the section is unusable. */
function panelHeartbeats(section) {
  const items = isPlainObject(section) && Array.isArray(section.items) ? section.items : []
  const rows = []
  for (const item of items) {
    const row = panelHeartbeat(item)
    if (row !== null) rows.push(row)
  }
  return rows
}

/**
 * Whether one heartbeat row still belongs to a session that may exist: `live`
 * rows and fresh `unknown`/`foreign` rows are visible; `dead`/`stale` (and rows
 * without a usable age) are hidden.
 *
 * Exported because the host applies the same rule AFTER `applyAgentLiveness`:
 * the forked snapshot cannot know about the host's `agents` service, which is
 * the only thing that may revive a merely-stale row. Never writes anything.
 */
export function heartbeatRowVisible(item) {
  if (isPlainObject(item) === false) return false
  if (item.liveness === 'live') return true
  if (item.liveness === 'dead' || item.liveness === 'stale') return false
  if (Number.isFinite(item.ageSeconds) === false) return false
  return item.ageSeconds <= 6 * 60 * 60
}


// ----------------------------------------------------------------- decisions
//
// The decisions section is shared cross-domain: index.js, client.js and both
// self-tests carry the same literal key list, so the projection below is built
// from it and never grows a field by accident.

/** Key set and order of one panel decision row (cross-domain literal). */
const DECISION_ITEM_KEYS = [
  'id',
  'kind',
  'status',
  'question',
  'blocks',
  'options',
  'recommendation',
  'default',
  'escalated',
  'ageSeconds',
  'asked_at',
]

/** One decision option: only the three display fields, bounded. */
function panelDecisionOption(option) {
  if (isPlainObject(option) === false) return null
  return { id: clip(option.id, 40), label: clip(option.label, 80), impact: clip(option.impact, 120) }
}

/**
 * Project one open decision onto the row the panel renders. The row is built
 * from DECISION_ITEM_KEYS, so fields that must not reach the browser (`turnAge`,
 * `rationale`, `affects`, `fingerprint`) are dropped rather than filtered later.
 */
function panelDecision(item) {
  if (isPlainObject(item) === false) return null
  const options = []
  if (Array.isArray(item.options)) {
    for (const option of item.options) {
      const row = panelDecisionOption(option)
      if (row !== null) options.push(row)
    }
  }
  const blocks = Array.isArray(item.blocks)
    ? item.blocks.filter((id) => typeof id === 'string' && id !== '').map((id) => clip(id, 40))
    : []
  const values = {
    id: clip(item.id, 40),
    kind: clip(item.kind, 20),
    status: clip(item.status, 20),
    question: clip(item.question, 200),
    blocks,
    options,
    recommendation: clip(item.recommendation, 60),
    default: clip(item.default, 60),
    escalated: item.escalated === true,
    ageSeconds:
      typeof item.ageSeconds === 'number' && Number.isFinite(item.ageSeconds)
        ? Math.max(0, Math.trunc(item.ageSeconds))
        : null,
    asked_at: clip(item.asked_at, 64),
  }
  const row = {}
  for (const key of DECISION_ITEM_KEYS) row[key] = values[key]
  return row
}

/**
 * Panel decisions section: bounded rows plus the seven counts. A missing or
 * unusable section degrades to the empty one instead of failing the payload.
 */
function decisionOpenRows(section, limit = 10, contract = null) {
  const items = isPlainObject(section) && Array.isArray(section.items) ? section.items : []
  const rows = []
  for (const item of items) {
    if (isPlainObject(item) === false) continue
    if (typeof item.status === 'string' && item.status !== 'open') continue
    const options = []
    if (Array.isArray(item.options)) {
      for (const option of item.options) {
        const row = panelDecisionOption(option)
        if (row !== null) options.push(row)
      }
    }
    /* T-20261118-03：records 只在 cancelable 的开放 choice 上物化 withdraw 退路；
       面板据这个标记决定是否显示专用出口（显式选项/veto 不会被追加）。 */
    const cancelable =
      item.kind === 'choice' && options.some((option) => option.id === 'withdraw')
    /* T-20261115105613：全局决策缺 gate 时面板要能选门禁（选项来自 global gates）。 */
    const scope = item.scope === undefined || item.scope === null ? 'task' : item.scope
    const gate = typeof item.gate === 'string' ? item.gate.trim() : ''
    const gateOptions =
      scope === 'global' && gate === '' && contract !== null
        ? listGlobalGates(contract).filter((entry) => entry.enabled !== false).map((entry) => entry.id)
        : []
    rows.push({
      id: clip(item.id, 40),
      kind: clip(item.kind, 20),
      question: clip(item.question, 200),
      rationale: clip(item.rationale, 400),
      options,
      cancelable,
      askedAt: clip(item.asked_at ?? item.askedAt ?? item.created_at, 64),
      askedSession: clip(item.asked_session ?? item.askedSession, 80),
      recommendation: clip(item.recommendation, 60),
      scope: clip(scope, 20),
      gate: gate === '' ? null : clip(gate, 60),
      gateOptions,
    })
  }
  rows.sort((left, right) => String(right.askedAt).localeCompare(String(left.askedAt)))
  return rows.slice(0, limit)
}

/** POSIX 单引号转义：让 suggestedCommand 里的 id 含空格/引号也能安全复制执行。 */
function shellQuoteArg(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

function panelInbox(root) {
  try {
    // 与 `flow instruction list` 同一次读取；pending 的前 3 条就是「最近 3 条未读
    // 摘要」（按 at 倒序），不另造一份重复数组。`suggestedCommand` 给面板/Lead
    // 一条可直接执行的归档命令（T-20261115110334）。
    const items = readInbox(root)
    const pending = items.slice(0, 20).map((item) => ({
      id: clip(item.id, 80),
      at: item.at,
      text: clip(item.text, 1000),
      ...(item.cardId === undefined ? {} : { cardId: clip(item.cardId, 40) }),
    }))
    const first = items[0]
    return {
      pending,
      unreadCount: items.length,
      suggestedCommand: first === undefined ? null : `flow instruction ack --id ${shellQuoteArg(first.id)}`,
    }
  } catch {
    return { pending: [], unreadCount: 0, suggestedCommand: null }
  }
}

function panelDecisions(section, limit = decisionRemindMax(), contract = null) {
  const items = isPlainObject(section) && Array.isArray(section.items) ? section.items : []
  const rows = []
  for (const item of items) {
    if (rows.length >= limit) break
    const row = panelDecision(item)
    if (row !== null) rows.push(row)
  }
  return {
    items: rows,
    counts: decisionCountsOf(isPlainObject(section) ? section.counts : null),
    open: decisionOpenRows(section, 10, contract),
    answeredRecently: [],
  }
}

/**
 * The decisions section of one store payload. A newer lib/core.mjs already
 * returns it from `readStoreState`; otherwise the same projection is rebuilt with
 * `summarizeDecisions`, so the payload shape does not depend on which side of the
 * Host/core split landed first.
 */
function decisionSection(state, root, contract) {
  const supplied = isPlainObject(state) ? state.decisions : undefined
  if (isPlainObject(supplied)) return supplied
  const c = requireCore()
  if (typeof c.summarizeDecisions !== 'function') return null
  return c.summarizeDecisions(root, contract, { limit: decisionRemindMax() })
}


// -------------------------------------------------------------------- payload

/** Drop tree nodes whose id is no longer in `items`, recursively. */
function pruneTree(nodes, ids) {
  if (Array.isArray(nodes) === false) return []
  const kept = []
  for (const node of nodes) {
    if (node === null || typeof node !== 'object') continue
    if (typeof node.id === 'string' && ids.has(node.id) === false) continue
    kept.push({ ...node, children: pruneTree(node.children, ids) })
  }
  return kept
}

/** Keep the response well under 1 MB without throwing: drop the least important tail first. */
function capPayload(payload) {
  let body = JSON.stringify(payload)
  if (Buffer.byteLength(body) <= MAX_PAYLOAD_BYTES) return body

  payload.warnings.push('payload-truncated')

  const items = Array.isArray(payload.experiments.items) ? payload.experiments.items : []
  let truncated = false
  while (items.length > 0) {
    items.pop()
    truncated = true
    const ids = new Set(items.map((item) => (isPlainObject(item) ? item.id : undefined)))
    payload.experiments.tree = pruneTree(payload.experiments.tree, ids)
    body = JSON.stringify(payload)
    if (Buffer.byteLength(body) <= MAX_PAYLOAD_BYTES) return body
  }
  if (truncated) payload.warnings.push('items-truncated')

  payload.warnings = payload.warnings.slice(0, 20)
  return JSON.stringify(payload)
}

function taskCountsOf(records) {
  const counts = { draft: 0, active: 0, done: 0, archived: 0, cancelled: 0, other: 0 }
  for (const record of records) {
    const status = isPlainObject(record) && typeof record.status === 'string' ? record.status : ''
    if (Object.hasOwn(counts, status) && status !== 'other') counts[status] += 1
    else counts.other += 1
  }
  return counts
}

/**
 * Oldest-created first: the task queue is FIFO, so a row keeps its place when the
 * task is patched. A record without a parseable `created_at` sorts last (an
 * unknown age must not jump the queue), and the id breaks ties deterministically.
 */
function createdOrder(records) {
  const createdAt = (record) => {
    const raw = isPlainObject(record) && typeof record.created_at === 'string' ? record.created_at : ''
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
  return records.sort((left, right) => {
    const a = createdAt(left)
    const b = createdAt(right)
    if (a !== null && b !== null) {
      if (a !== b) return a - b
    } else if (a === null && b !== null) return 1
    else if (a !== null && b === null) return -1
    return String(left?.id ?? '').localeCompare(String(right?.id ?? ''))
  })
}

/** Parent id stored on a task row; '' means root/absent (T-13). */
function taskParentOf(record) {
  return isPlainObject(record) && typeof record.parent === 'string' ? record.parent.trim() : ''
}

/**
 * Depth of every task along its parent chain, capped at MAX_TASK_DEPTH.
 *
 * A missing/unreadable parent and a cycle both collapse to a root (`0`), so a
 * deleted parent or historical bad data never throws or hides a row (T-13 A2).
 * Core already nulls those parents on the read path; this stays defensive for
 * direct projections and keeps the depth consistent with the visible row.
 */
function taskDepthIndex(records) {
  const list = Array.isArray(records) ? records.filter(isPlainObject) : []
  const byId = new Map()
  for (const record of list) {
    if (typeof record.id === 'string') byId.set(record.id, record)
  }
  return (record) => {
    if (isPlainObject(record) === false) return 0
    let depth = 0
    let cursor = record
    const seen = new Set()
    while (true) {
      const id = typeof cursor.id === 'string' ? cursor.id : ''
      if (id !== '') {
        if (seen.has(id)) return 0
        seen.add(id)
      }
      const parentId = taskParentOf(cursor)
      if (parentId === '') return Math.min(depth, MAX_TASK_DEPTH)
      const parent = byId.get(parentId)
      if (parent === undefined) return Math.min(depth, MAX_TASK_DEPTH)
      depth += 1
      if (depth >= MAX_TASK_DEPTH) return MAX_TASK_DEPTH
      cursor = parent
    }
  }
}

/** The queue head: the oldest **root** active task on the FIFO queue (T-13 A2). */
function queueHeadId(records) {
  if (Array.isArray(records) === false) return null
  const active = records.filter((record) => isPlainObject(record) && record.status === 'active')
  if (active.length === 0) return null
  const activeIds = new Set(active.map((record) => record.id).filter((id) => typeof id === 'string'))
  const roots = active.filter((record) => {
    const parent = taskParentOf(record)
    return parent === '' || activeIds.has(parent) === false
  })
  /* No root means every active row points at another active row (a cycle); the
     read path normalizes those away, but fall back to plain FIFO if it happens. */
  const pool = roots.length > 0 ? roots : active
  const id = createdOrder(pool)[0]?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/** Active tasks in FIFO queue order (oldest `created_at` first), panel-projected. */
function activeTasksOf(records, limit = MAX_TASK_ROWS, depthOf, dispatchContext = null) {
  const active = records.filter((record) => isPlainObject(record) && record.status === 'active')
  return createdOrder(active)
    .slice(0, limit)
    .map((record) => panelTaskRow(record, 'active', depthOf, dispatchContext))
}

/**
 * Draft tasks in FIFO order (oldest `created_at` first), projected for the panel's
 * 待办 block.
 *
 * A non-array `records` or a non-object record degrades to "no row" rather than
 * throwing, and every projected field is bounded, so an odd `owner`/`updated_at`
 * type becomes an empty string.
 */
function draftTasksOf(records, limit = MAX_DRAFT_TASKS, depthOf, dispatchContext = null) {
  if (Array.isArray(records) === false) return []
  const drafts = []
  for (const record of records) {
    if (isPlainObject(record) === false) continue
    if (record.status !== 'draft') continue
    drafts.push(record)
  }
  return createdOrder(drafts)
    .slice(0, limit)
    .map((record) => panelTaskRow(record, 'draft', depthOf, dispatchContext))
}

function recentDoneOf(records, limit, depthOf, dispatchContext = null) {
  return records
    .filter((record) => isPlainObject(record) && record.status === 'done')
    .sort((a, b) => timeValue(b.updated_at) - timeValue(a.updated_at))
    .slice(0, limit)
    .map((record) => ({ ...panelTaskRow(record, 'done', depthOf, dispatchContext), gate: lastCheckpointGate(record) }))
}

/**
 * Ledger→board links for the panel (P3a). Computed in the forked snapshot so the
 * host's main thread never reads the store for the team line (CONTRACT §9.1.1).
 */
function teamLinksOf(records) {
  const links = []
  for (const record of records) {
    if (isPlainObject(record) === false) continue
    const team = record.team
    if (isPlainObject(team) === false || typeof team.taskId !== 'string') continue
    const taskId = team.taskId.trim()
    if (taskId === '') continue
    links.push({
      id: typeof record.id === 'string' ? record.id : '',
      teamTaskId: taskId,
      revision: Number.isInteger(team.revision) && team.revision >= 0 ? team.revision : 0,
    })
  }
  return links
}

/**
 * Legacy control-word captures (D-20261108-01 = degrade, superseded by 02):
 * they stay in old ledgers, so they must not occupy a stage bucket or the queue.
 * **Nothing writes `kind:'control'` any more** — the projection is read-only
 * compatibility. One predicate for both the counts and the bucket rows.
 */
function isControlTask(record) {
  return isPlainObject(record) && isPlainObject(record.source) && record.source.kind === 'control'
}

/** Lean projection for the panel's collapsed control line (no row keys change). */
function controlOf(records) {
  const ids = []
  for (const record of records) {
    if (isControlTask(record) === false) continue
    ids.push(typeof record.id === 'string' ? record.id : '')
  }
  return { count: ids.length, ids }
}

/** The nine stage buckets, every non-control readable record in exactly one (task-71). */
function stageCountsOf(records) {
  const counts = {}
  for (const stage of STAGE_IDS) counts[stage] = 0
  for (const record of records) {
    if (isPlainObject(record) === false) continue
    if (isControlTask(record)) continue
    counts[taskStageOf(record)] += 1
  }
  return counts
}

/**
 * Rows grouped by stage for the panel's stage buckets. Pipeline buckets keep
 * FIFO order (oldest `created_at` first); `done`/`archived` are recency-ordered
 * so the latest finished work is on top. Per-bucket caps keep the payload bound;
 * `stageCounts` carries the true totals (the client renders `+N` from them).
 */
function stageRowsOf(records, limit, depthOf, dispatchContext = null) {
  const buckets = {}
  for (const stage of STAGE_IDS) buckets[stage] = []
  for (const record of records) {
    if (isPlainObject(record) === false) continue
    if (isControlTask(record)) continue
    buckets[taskStageOf(record)].push(record)
  }
  const out = {}
  for (const stage of STAGE_IDS) {
    const rows = stage === 'done' || stage === 'archived' || stage === 'cancelled'
      ? buckets[stage].sort((a, b) => timeValue(b.updated_at) - timeValue(a.updated_at))
      : createdOrder(buckets[stage])
    out[stage] = rows
      .slice(0, limit)
      .map((record) => panelTaskRow(record, typeof record.status === 'string' ? record.status : 'active', depthOf, dispatchContext))
  }
  return out
}

/** Nine zero stage counts (generated from the single table, never hand-written). */
function emptyStageCounts() {
  const counts = {}
  for (const stage of STAGE_IDS) counts[stage] = 0
  return counts
}

/** Nine empty stage buckets. */
function emptyStages() {
  const stages = {}
  for (const stage of STAGE_IDS) stages[stage] = []
  return stages
}

/** Panel payload with no readable store: every section empty. */
async function emptyStoreState(root, entry, now, warnings) {
  entry.name = await readManifestName(root)
  /* Same shape as the healthy payload (CONTRACT §9.1.3: counts = total + the six
     EXPERIMENT_STATUS_SIX states + core's `unreadable`). Built from the constant,
     never hand-written keys, so this skeleton cannot drift from buildStoreState's.
     The degraded panel must lose data, not fields. */
  const experimentCounts = {}
  for (const status of EXPERIMENT_STATUS_SIX) experimentCounts[status] = 0
  experimentCounts.total = 0
  experimentCounts.unreadable = 0
  return {
    ok: true,
    generatedAt: isoLocal(new Date(now)),
    contract: { source: 'defaults', schema: 2, name: entry.name },
    roots: [],
    root,
    head: await readHead(root, warnings),
    experiments: {
      source: 'store',
      total: 0,
      counts: experimentCounts,
      items: [],
      tree: [],
      groups: [],
    },
    tasks: {
      total: 0,
      empty: true,
      counts: { draft: 0, active: 0, done: 0, archived: 0, cancelled: 0, other: 0 },
      // Degraded payloads lose data, not fields (same nine-stage skeleton).
      stageCounts: emptyStageCounts(),
      stages: emptyStages(),
      teamLinks: [],
      control: { count: 0, ids: [] },
      current: null,
      active: [],
      recentDone: [],
      draft: [],
    },
    gates: [],
    heartbeats: [],
    heartbeatsHidden: 0,
    decisions: { items: [], counts: emptyDecisionCounts(), open: [], answeredRecently: [] },
    inbox: { pending: [], unreadCount: 0, suggestedCommand: null },
    /* Same shape as the healthy projection: a degraded panel loses data, not fields. */
    description: emptyDescriptionState(),
    framework: await readFrameworkState(root, null),
    /* Config surface (T-20261114105732): a degraded panel loses data, not fields.
       The contract is unreadable here, so the documented default triple applies and the
       CAS token is explicitly null (no store to hash). */
    configRevision: null,
    /* No readable ledger dirs: the key stays, the value is honestly null. */
    ledgerMtime: null,
    settings: {
      autoDispatch: { value: false, source: 'default', writable: false, degraded: true },
      proposals: [],
    },
    warnings,
  }
}

/**
 * Store payload: contract + collections read through lib/core.mjs.
 *
 * `options.realRoot` / `options.pathMemo` are the request-scoped containment
 * context built by `collectPanelState`: the root is already canonical and every
 * `realpath` shared with lib/core.mjs is resolved once per request.
 */
async function buildStoreState(root, entry, now, warnings, options = {}) {
  const c = requireCore()
  const pathMemo = options !== null && typeof options === 'object' && options.pathMemo instanceof Map ? options.pathMemo : undefined
  let loaded
  try {
    loaded = c.loadContract(root)
  } catch (error) {
    warnings.push(`store contract unreadable: ${brief(error)}`)
    return emptyStoreState(root, entry, now, warnings)
  }
  for (const warning of Array.isArray(loaded.warnings) ? loaded.warnings : []) {
    warnings.push(`contract: ${warning}`)
  }
  const contract = loaded.contract
  entry.name = contract.name

  let state
  try {
    state = c.readStoreState(root, contract, { pathMemo })
  } catch (error) {
    warnings.push(`store unreadable: ${brief(error)}`)
    return emptyStoreState(root, entry, now, warnings)
  }

  const head = await readHead(root, warnings)

  const records = Array.isArray(state.experiments.items) ? state.experiments.items : []
  let items = records
  if (records.length > MAX_STORE_ITEMS) {
    items = records.slice(0, MAX_STORE_ITEMS)
    warnings.push(`items-truncated: ${records.length - MAX_STORE_ITEMS} experiments beyond ${MAX_STORE_ITEMS}`)
  }
  let tree = []
  try {
    tree = c.experimentTree(items)
  } catch (error) {
    warnings.push(`experiment tree unbuildable: ${brief(error)}`)
  }

  /* Six states unconditionally: the core tally may still be four-wide, so the
     projection owns the full skeleton the panel/TUI read. */
  const counted = experimentCountsOf(records)
  const counts = isPlainObject(state.experiments.counts) ? { ...counted, ...state.experiments.counts } : { ...counted }
  counts.total = records.length
  for (const status of EXPERIMENT_STATUS_SIX) {
    if (typeof counts[status] !== 'number') counts[status] = records.filter((item) => item.status === status).length
  }

  const taskRecords = Array.isArray(state.tasks.items) ? state.tasks.items : []
  const taskCounts = taskCountsOf(taskRecords)
  const recentLimit = pickInteger(contract.tasks && contract.tasks.recentLimit, 6, 0, 500)
  // `tasks.current` is a manifest-declared path even though the store reader
  // only echoes it; an unsafe value is hidden and warned about like everywhere else.
  // When the manifest declares nothing, the payload reports the queue head (oldest
  // active task id) so the panel always has a current card. This is a projection:
  // the manifest stays `null` and nothing is written.
  const currentValue = typeof contract.tasks.current === 'string' ? contract.tasks.current : null
  const currentSafe =
    currentValue !== null &&
    containedPath(root, currentValue, 'tasks.current', warnings, { realRoot: options.realRoot, pathMemo }) !== undefined
  const current = currentSafe ? currentValue : currentValue === null ? queueHeadId(taskRecords) : null
  const taskDepth = taskDepthIndex(taskRecords)
  /* Dispatch rows are read through the tasks module's own projection: stale/orphan
     use its rules and the same liveness evidence the claims gate sees. */
  const taskDispatchContext = {
    now,
    ...(typeof options.sessionLive === 'function' ? { isSessionLive: options.sessionLive } : {}),
    /* One reconcile pass per snapshot, shared by every row builder. */
    stageReconcile: reconcileTaskStagesOf(taskRecords, { now }),
  }
  const tasks = {
    total: taskRecords.length,
    /* Explicit empty marker (T-20261118130000): the panel renders 无卡 for an empty
       domain instead of leaving blank space or a stale row behind. */
    empty: taskRecords.length === 0,
    counts: taskCounts,
    /* Nine-stage view (task-71): counts + per-stage rows. `counts` above stays
       the four-state compatibility view — `done`/`archived` collide with the
       stage ids, so stage counts live in their own field, never merged. */
    stageCounts: stageCountsOf(taskRecords),
    stages: stageRowsOf(taskRecords, MAX_TASK_ROWS, taskDepth, taskDispatchContext),
    /* Lean link rows (id + board id + revision), for the panel's team line. */
    teamLinks: teamLinksOf(taskRecords),
    /* Control-word captures: counted separately, never in a stage bucket. */
    control: controlOf(taskRecords),
    current,
    active: activeTasksOf(taskRecords, MAX_TASK_ROWS, taskDepth, taskDispatchContext),
    recentDone: recentDoneOf(taskRecords, recentLimit, taskDepth, taskDispatchContext),
    draft: draftTasksOf(taskRecords, MAX_DRAFT_TASKS, taskDepth, taskDispatchContext),
    /* Optional for readers: the panel draws a sparkline, an older client just
       ignores the key. Derived on demand, nothing is stored. */
    trend: deriveTrend(taskRecords, { now }),
  }
  const activeTotal = taskRecords.filter((record) => isPlainObject(record) && record.status === 'active').length
  if (activeTotal > MAX_TASK_ROWS) {
    warnings.push(`active-tasks-truncated: ${activeTotal - MAX_TASK_ROWS} active tasks beyond ${MAX_TASK_ROWS}`)
  }

  const gates = (Array.isArray(state.gates.items) ? state.gates.items : []).map((gate) => ({
    ...gate,
    lastRun: gate.lastRun === undefined ? null : gate.lastRun,
  }))

  let heartbeats = []
  let heartbeatsHidden = 0
  try {
    // T-13（task-143）：take the FULL row set here and let the host decide what to
    // hide. Only the host has the optional `agents` service, whose positive
    // evidence can turn a stale row live; filtering in this forked snapshot would
    // remove the row before that annotation can happen.
    // `taskRecords` 已在上面读好（含 stage 读投影）：交回给心跳投影做 join，
    // 避免为 taskStage 再扫一遍任务库。
    const section = c.readHeartbeatSection(root, contract, {
      pathMemo,
      visibility: 'all',
      taskRecords,
      // T-20261112202457：宿主把注册表证据随请求送进来（worker 自己拿不到 agents 服务），
      // 让面板行与 claims 门禁走 `livenessOf` 的同一条判据（registry → boot → pid → ttl）。
      ...(typeof options.sessionLive === 'function' ? { sessionLive: options.sessionLive } : {}),
      ...(Number.isInteger(options.ownerPid) && options.ownerPid > 0 ? { ownerPid: options.ownerPid } : {}),
    })
    // The section reads the project main worktree; a degraded resolution names
    // the reason once so the panel shows why the ledger is local to the cwd.
    if (isPlainObject(section) && section.degraded === true) {
      warnings.push(`heartbeat-root-degraded: ${typeof section.reason === 'string' && section.reason !== '' ? section.reason : root}`)
    }
    heartbeats = panelHeartbeats(section)
    heartbeatsHidden = heartbeats.filter((row) => heartbeatRowVisible(row) === false).length
  } catch (error) {
    warnings.push(`heartbeats unreadable: ${brief(error)}`)
  }

  const inbox = panelInbox(root)

  let decisions
  try {
    decisions = panelDecisions(decisionSection(state, root, contract), decisionRemindMax(), contract)
  } catch (error) {
    warnings.push(`decisions unreadable: ${brief(error)}`)
    decisions = panelDecisions(null)
  }

  if (!experimentsEnabled(contract)) {
    const legacy = legacyExperimentsWarning(contract, records, root)
    if (legacy !== null) warnings.push(legacy)
  }

  /* Framework view (read-only): the description ledger summary and the latest
     implemented semantic-change plans. A broken ledger must not fail the whole
     payload — it degrades to an empty projection plus one warning. */
  let description
  try {
    description = await readDescriptionState(root, contract, taskRecords, options, warnings)
  } catch (error) {
    warnings.push(`description unreadable: ${brief(error)}`)
    description = emptyDescriptionState()
  }
  /* Framework structure projection (read-only): the packaged module map -- modules
     with their write areas, the cross-module aspects (slices), roles and unmanaged
     files. Independent of the store, so both the healthy and the degraded path
     project it (degraded != dropped). */
  const framework = await readFrameworkState(root, isPlainObject(description) ? description.counts : null)
  /* Config surface (T-20261114105732): value/source via lib/dispatch.mjs; writable =
     this project's flow.json can be written (read-only check, nothing is written). */
  const configRevision = await contractRevisionOf(root)
  const settings = {
    autoDispatch: await projectAutoDispatch(root, contract, options.mountSettings),
    /* Agent proposals read from open cards' notes (T-20261114140210): always an
       array, so the panel's proposal block has one shape with or without markers. */
    proposals: autoDispatchProposalsOf(taskRecords),
  }

  const ledgerMtime = ledgerMtimeOf(root)

  return {
    ok: true,
    generatedAt: isoLocal(new Date(now)),
    /* Cheap poll signal (T-20261118130000): ms epoch of the newest ledger-dir mtime. */
    ledgerMtime,
    contract: { source: loaded.source, schema: contract.schema, name: contract.name },
    roots: [],
    root,
    head,
    experiments: experimentsEnabled(contract)
      ? { enabled: true, source: 'store', total: records.length, counts, items, tree, groups: [] }
      /* Keep the top-level `total` even when the area is closed: older readers
         (the memo/worker regression tests included) read `experiments.total`,
         and `counts` already carries the real tallies — reporting `total: 0`
         next to a non-zero `counts.total` would contradict itself. The `enabled`
         flag is the signal; items/tree are what a closed area withholds. */
      : { enabled: false, total: records.length, counts },
    /* Programmable CAS token for the panel's config write (T-20261114190334): the host
       CLI enrichment may rewrite settings.autoDispatch (mount config wins), so the same
       revision also rides at the top level where it cannot be lost. null when the
       flow.json is unreadable; the key itself is stable so degraded shapes do not drift. */
    configRevision,
    tasks,
    gates,
    heartbeats,
    /* Pre-agents count: rows this snapshot would hide. The host recomputes it
       after `applyAgentLiveness` and writes the final number back. */
    heartbeatsHidden,
    decisions,
    inbox,
    description,
    framework,
    settings,
    warnings,
  }
}

/**
 * Local calendar day number (DST-safe: derived from the local Y/M/D components,
 * never from elapsed milliseconds, so a 23/25-hour day still maps to one bucket).
 */
function localDayNumber(ms) {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return Number.NaN
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS)
}

/** Local calendar `YYYY-MM-DD` for a day number produced by {@link localDayNumber}. */
function localDayKey(dayNumber) {
  const date = new Date(dayNumber * DAY_MS)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/**
 * First usable timestamp of a record, and whether it is the exact one.
 * `keys` is ordered: the exact field first (`created_at`, `done_at`,
 * `archived_at`), the fallback last (`updated_at`).
 */
function trendTimestamp(record, keys) {
  for (const key of keys) {
    const raw = record[key]
    if (typeof raw !== 'string' || raw === '') continue
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return { ms, exact: key !== 'updated_at' }
  }
  return null
}

/**
 * Daily task-progress series derived from the ledger — no new storage.
 *
 * The ledger only keeps the *current* state, so this is an approximation and
 * says so: `created` is exact (`created_at` never changes), while `done` and
 * `archived` are exact only when the record carries `done_at` / `archived_at`
 * and otherwise fall back to `updated_at` (any later patch resets it). The read
 * projection marks such fallbacks (`doneAtEstimated` / `archivedAtEstimated`);
 * the first day that leaned on one becomes `estimatedFrom`, and the panel marks
 * that segment with `≈`.
 *
 * @param {Array<object>} tasks raw task records (`created_at` / `updated_at` /
 *   optional `done_at` / `archived_at` / `status`)
 * @param {{now?:number, days?:number, estimatedFrom?:string}} [options]
 * @returns {{from:string,to:string,days:number,estimatedFrom:string|null,
 *   created:number[],done:number[],archived:number[]}}
 */
export function deriveTrend(tasks, options = {}) {
  const input = isPlainObject(options) ? options : {}
  const now = Number.isFinite(input.now) ? input.now : Date.now()
  const requested = Number.isFinite(input.days) ? Math.floor(input.days) : TREND_DEFAULT_DAYS
  const days = Math.min(MAX_TREND_DAYS, Math.max(1, requested))
  const toDay = localDayNumber(now)
  const fromDay = toDay - (days - 1)
  const created = new Array(days).fill(0)
  const done = new Array(days).fill(0)
  const archived = new Array(days).fill(0)
  const records = Array.isArray(tasks) ? tasks.filter((record) => isPlainObject(record)) : []
  let estimatedDay = null

  const bucketOf = (ms) => {
    const day = localDayNumber(ms)
    if (Number.isFinite(day) === false) return -1
    const index = day - fromDay
    return index < 0 || index >= days ? -1 : index
  }

  for (const record of records) {
    const createdAt = trendTimestamp(record, ['created_at'])
    if (createdAt !== null) {
      const index = bucketOf(createdAt.ms)
      if (index >= 0) created[index] += 1
    }
    if (record.status === 'done') {
      const doneAt = trendTimestamp(record, ['done_at', 'updated_at'])
      if (doneAt !== null) {
        const index = bucketOf(doneAt.ms)
        if (index >= 0) {
          done[index] += 1
          // The read projection materializes `done_at` from `updated_at` for old
          // records; `doneAtEstimated` is the flag that keeps that fact alive.
          const approximated = doneAt.exact === false || record.doneAtEstimated === true
          if (approximated && (estimatedDay === null || index < estimatedDay)) estimatedDay = index
        }
      }
    } else if (record.status === 'archived') {
      const archivedAt = trendTimestamp(record, ['archived_at', 'updated_at'])
      if (archivedAt !== null) {
        const index = bucketOf(archivedAt.ms)
        if (index >= 0) {
          archived[index] += 1
          const approximated = archivedAt.exact === false || record.archivedAtEstimated === true
          if (approximated && (estimatedDay === null || index < estimatedDay)) estimatedDay = index
        }
      }
    }
  }

  /* A caller may already know the approximation starts earlier (a contract-level
     "history before this date is estimated"); keep the earlier of the two. */
  if (typeof input.estimatedFrom === 'string' && input.estimatedFrom !== '') {
    const given = localDayNumber(Date.parse(input.estimatedFrom))
    if (Number.isFinite(given)) {
      const index = given - fromDay
      if (index >= 0 && index < days && (estimatedDay === null || index < estimatedDay)) estimatedDay = index
    }
  }

  return {
    from: localDayKey(fromDay),
    to: localDayKey(toDay),
    days,
    estimatedFrom: estimatedDay === null ? null : localDayKey(fromDay + estimatedDay),
    created,
    done,
    archived,
  }
}

/**
 * Whether the contract opts the experiment area in. Strict `true` on purpose:
 * a missing or malformed flag closes the area (the panel then renders a single
 * column and the TUI drops the section), so older manifests keep the old
 * "experiments are a feature of this project" behaviour only when they say so.
 */
function experimentsEnabled(contract) {
  const section = isPlainObject(contract) && isPlainObject(contract.experiments) ? contract.experiments : null
  return section !== null && section.enabled === true
}

/**
 * Guidance for a manifest that predates `experiments.enabled`: the records stay
 * hidden until the project opts in, and nothing is flipped automatically.
 *
 * Pure on purpose (the selftest pins the contract); `key` scopes the one-shot
 * dedupe below, so a 2.5 s poll never turns this into a warning storm. A `null`
 * means "nothing to report": the area is open, there are no records, or this
 * process already said it for this root.
 */
export function legacyExperimentsWarning(contract, records, key) {
  const count = Array.isArray(records) ? records.length : 0
  if (count === 0) return null
  if (experimentsEnabled(contract)) return null
  const scope = typeof key === 'string' && key !== '' ? key : ''
  if (scope !== '') {
    if (LEGACY_EXPERIMENTS_WARNED.has(scope)) return null
    LEGACY_EXPERIMENTS_WARNED.add(scope)
  }
  return `experiments-disabled-legacy: ${count} experiment(s) are hidden because this project has not enabled the experiment area; set experiments.enabled=true in ${STORE_CONTRACT} to show them (nothing is enabled automatically)`
}

/** Six-state experiment counts plus `total`; unknown statuses stay uncounted. */
function experimentCountsOf(records) {
  const list = Array.isArray(records) ? records : []
  const counts = { open: 0, confirmed: 0, refuted: 0, abandoned: 0, inconclusive: 0, pivoted: 0 }
  for (const record of list) {
    const status = isPlainObject(record) && typeof record.status === 'string' ? record.status : ''
    if (Object.hasOwn(counts, status)) counts[status] += 1
  }
  counts.total = list.length
  return counts
}

async function buildState(root, entry, now, options = {}, hostWarnings = []) {
  // The panel polls every ~2.5s and core's warning log is a module singleton:
  // draining here (and dropping) keeps poll-driven reads from stealing the
  // diagnostics the next tool call should surface. The panel computes its own
  // diagnostics locally, so nothing visible is lost.
  takeCoreWarnings()
  const warnings = hostWarnings.slice()
  if (coreAvailable()) return buildStoreState(root, entry, now, warnings, options)
  const message = coreUnavailableMessage()
  if (warnings.includes(message) === false) warnings.push(message)
  return emptyStoreState(root, entry, now, warnings)
}

/** Open-decision rows the reminder and the panel carry: core's DECISION_REMIND_MAX. */
function decisionRemindMax() {
  const value = coreAvailable() ? core.DECISION_REMIND_MAX : undefined
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 3
}

/** Count keys of one decisions section; the tool, the panel and both self-tests share them. */
const DECISION_COUNT_KEYS = ['open', 'blocking', 'escalated', 'answered', 'withdrawn', 'superseded', 'total']

/** Project arbitrary counts onto the seven fixed keys; missing or broken values become 0. */
function decisionCountsOf(counts) {
  const source = isPlainObject(counts) ? counts : {}
  const out = {}
  for (const key of DECISION_COUNT_KEYS) {
    const value = source[key]
    out[key] = typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  return out
}

/** Every count zero, in the canonical key order. */
function emptyDecisionCounts() {
  return decisionCountsOf(null)
}

// --------------------------------------------------------------- description
//
// The description ledger (`.agents/description/`) is the project's semantic
// source of truth; the panel's framework view is a *projection* of it. Everything
// here is read-only: `storePaths` only resolves the configured directory and
// `descriptionStatus` recomputes the summary from the file records (the
// `project.json` counts are a display cache, not the truth). A missing or
// never-built ledger yields `available:false`, so the client hides the card
// instead of drawing zeros.

/** The empty framework projection: same keys as the healthy one (degraded ≠ dropped). */
function emptyDescriptionState() {
  return { available: false, counts: null, recentPlans: [] }
}

/** Four tallies the framework view shows; a non-object status degrades to null. */
function descriptionCountsOf(status) {
  if (isPlainObject(status) === false) return null
  const countOf = (value) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null
  return {
    files: countOf(status.files),
    modules: countOf(status.modules),
    missingSemantics: countOf(status.missingSemantics),
    plans: countOf(status.plans),
  }
}

/** id → title, so a plan row reuses the task card's title (plan records have none). */
function taskTitlesOf(records) {
  const titles = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    if (isPlainObject(record) === false) continue
    const id = typeof record.id === 'string' ? record.id : ''
    const title = typeof record.title === 'string' ? record.title.trim() : ''
    if (id !== '' && title !== '') titles.set(id, title)
  }
  return titles
}

/**
 * Plan row title: the linked task's own title, else the plan's `reason`, else its
 * file list (`path +N`). A plan record carries no title field; this joins the one
 * title the project already states instead of inventing a second source.
 */
function descriptionPlanTitle(plan, titles) {
  const linked = typeof plan.task === 'string' ? titles.get(plan.task) : undefined
  if (typeof linked === 'string' && linked !== '') return clip(linked, MAX_DESCRIPTION_PLAN_TEXT)
  const reason = typeof plan.reason === 'string' ? plan.reason.trim() : ''
  if (reason !== '') return clip(reason, MAX_DESCRIPTION_PLAN_TEXT)
  const paths = []
  for (const entry of Array.isArray(plan.files) ? plan.files : []) {
    if (isPlainObject(entry) === false) continue
    const path = typeof entry.path === 'string' ? entry.path.trim() : ''
    if (path !== '') paths.push(path)
  }
  if (paths.length === 0) return ''
  return clip(paths.length === 1 ? paths[0] : `${paths[0]} +${paths.length - 1}`, MAX_DESCRIPTION_PLAN_TEXT)
}

/** The time a plan became implemented; falls back to the record's last touch. */
function descriptionPlanTime(plan) {
  for (const key of ['implemented_at', 'updated_at', 'created_at']) {
    const raw = typeof plan[key] === 'string' ? plan[key].trim() : ''
    if (raw === '') continue
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return { at: clip(raw, 40), ms }
  }
  return { at: '', ms: Number.NEGATIVE_INFINITY }
}

/**
 * Newest implemented plans first; unreadable files are skipped, never fatal.
 * Ascending file names are timestamped task ids, so reversing reads the newest
 * plans first when a large ledger hits the per-snapshot cap.
 */
async function readRecentDescriptionPlans(dir, titles) {
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    return { rows: [], total: 0, truncated: false, unreadable: error?.code === 'ENOENT' ? null : error }
  }
  const files = names.filter((name) => name.toLowerCase().endsWith('.json')).sort()
  const selected = (files.length > MAX_DESCRIPTION_PLANS ? files.slice(files.length - MAX_DESCRIPTION_PLANS) : files).reverse()
  const rows = []
  for (const name of selected) {
    let record = null
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf8'))
      record = isPlainObject(parsed) ? parsed : null
    } catch {
      record = null
    }
    if (record === null || record.status !== 'implemented') continue
    const task = typeof record.task === 'string' && record.task !== '' ? clip(record.task, 64) : ''
    if (task === '') continue
    const time = descriptionPlanTime(record)
    rows.push({ task, title: descriptionPlanTitle(record, titles), at: time.at, ms: time.ms })
  }
  rows.sort((left, right) => {
    if (left.ms !== right.ms) return right.ms - left.ms
    return left.task < right.task ? 1 : left.task > right.task ? -1 : 0
  })
  return {
    rows: rows.slice(0, RECENT_DESCRIPTION_PLANS).map(({ task, title, at }) => ({ task, title, at })),
    total: rows.length,
    truncated: files.length > selected.length,
    unreadable: null,
  }
}

/**
 * Read-only projection of the description ledger for the panel's framework view.
 *
 * `available:false` means "nothing to show" (no ledger / never built), so the
 * client hides the card. `counts:null` with `available:true` means the ledger is
 * there but a counter could not be computed — the client renders "—" rather than
 * a fake 0. Never throws: a broken ledger degrades to a warning plus whatever
 * bounded rows were readable.
 */
async function readDescriptionState(root, contract, taskRecords, options = {}, warnings = []) {
  const empty = emptyDescriptionState()
  let c = null
  try {
    c = requireCore()
  } catch {
    return empty
  }
  if (typeof c.storePaths !== 'function' || typeof c.descriptionStatus !== 'function') return empty

  let descriptionDir = ''
  try {
    const memo = isPlainObject(options) && options.pathMemo instanceof Map ? options.pathMemo : undefined
    const paths = c.storePaths(root, contract, { pathMemo: memo })
    descriptionDir = isPlainObject(paths) && typeof paths.description === 'string' ? paths.description : ''
  } catch (error) {
    warnings.push(`description paths unreadable: ${brief(error)}`)
    return empty
  }
  if (descriptionDir === '' || existsSync(descriptionDir) === false) return empty

  let status = null
  try {
    status = c.descriptionStatus(root, contract)
  } catch (error) {
    warnings.push(`description unreadable: ${brief(error)}`)
  }
  const counts = descriptionCountsOf(status)
  const plans = await readRecentDescriptionPlans(join(descriptionDir, 'tasks'), taskTitlesOf(taskRecords))
  if (plans.unreadable !== null) warnings.push(`description plans unreadable: ${brief(plans.unreadable)}`)
  if (plans.truncated) {
    warnings.push(`description-plans-truncated: only the newest ${MAX_DESCRIPTION_PLANS} plan files were read`)
  }

  // `flow init` creates the directory before anything is built; an empty ledger
  // is treated as absent so zero counts cannot read as "0 missing semantics".
  const hasProject = existsSync(join(descriptionDir, 'project.json'))
  const available =
    hasProject ||
    (counts !== null && (counts.files > 0 || counts.plans > 0)) ||
    (counts === null && (existsSync(join(descriptionDir, 'files')) || plans.total > 0))
  if (available === false) return empty
  return { available: true, counts, recentPlans: plans.rows }
}

// ------------------------------------------------------- framework structure
//
// docs/module-domain.json is the repo's hand-maintained module map: modules
// (owns + in-file sections), the cross-module slices (the file's "aspects"), the
// roles that own them, and the files no module owns. The panel's framework view
// needs that *structure* next to the description summary, so this section projects
// it read-only. It is read from the *requested workspace root* (<root>/docs/...),
// never from this plugin's install directory: a workspace without a map degrades to
// a summary instead of showing another project's tree. Bounded by design: every list
// is capped and flags its cut, so a bad map cannot blow the payload.

/** The module map is workspace-relative: <root>/docs/module-domain.json. */
const FRAMEWORK_DOMAIN_FILE = join('docs', 'module-domain.json')
/** Map rows kept per payload, and per-module section lists. */
const MAX_FRAMEWORK_MODULES = 200
const MAX_FRAMEWORK_SLICES = 200
const MAX_FRAMEWORK_ROLES = 200
const MAX_FRAMEWORK_SECTIONS = 100
const MAX_FRAMEWORK_MEMBERS = 50
/** Declared files kept per slice, and unmanaged rows kept per payload. */
const MAX_FRAMEWORK_FILES = 200
const MAX_FRAMEWORK_UNMANAGED = 200
/** Dangling-reference diagnostics kept in the section. */
const MAX_FRAMEWORK_WARNINGS = 20

/** Declared path -> 'dir' (trailing separator) or 'file' (everything else). */
function frameworkOwnsOf(module) {
  const owns = []
  for (const raw of Array.isArray(module.owns) ? module.owns : []) {
    if (typeof raw !== 'string') continue
    const path = raw.trim()
    if (path === '') continue
    owns.push({ path, kind: path.endsWith('/') || path.endsWith(sep) ? 'dir' : 'file' })
  }
  return owns
}

/** sections is a { filePath: [sectionKey] } object; project bounded rows. */
function frameworkSectionsOf(module) {
  const sections = isPlainObject(module.sections) ? module.sections : {}
  const keys = Object.keys(sections).sort()
  const rows = []
  for (const key of keys.slice(0, MAX_FRAMEWORK_SECTIONS)) {
    const raw = sections[key]
    const members = []
    let memberTotal = 0
    for (const item of Array.isArray(raw) ? raw : []) {
      if (typeof item !== 'string') continue
      const member = item.trim()
      if (member === '') continue
      memberTotal += 1
      if (members.length < MAX_FRAMEWORK_MEMBERS) members.push(member)
    }
    rows.push({ key, members, membersTruncated: memberTotal > members.length })
  }
  return rows
}

/** Does one module's owns list cover filePath (exact file or a declared dir)? */
function frameworkOwnsPath(owns, filePath) {
  const target = filePath.split('\\').join('/').replace(/\/+$/, '')
  for (const entry of owns) {
    const owned = entry.path.split('\\').join('/')
    if (entry.kind === 'file') {
      if (owned === target) return true
      continue
    }
    const dir = owned.replace(/\/+$/, '')
    if (dir !== '' && (target === dir || target.startsWith(dir + '/'))) return true
  }
  return false
}

/** Declared paths of one slice, trimmed and de-duplicated in declaration order. */
function frameworkSliceFilesOf(slice) {
  const files = []
  const seen = new Set()
  for (const raw of Array.isArray(slice.files) ? slice.files : []) {
    if (typeof raw !== 'string') continue
    const path = raw.trim()
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    files.push(path)
  }
  return files
}

/** Workspace-relative existence check; anything escaping the root is "missing". */
function frameworkFileExists(root, declared) {
  const rel = declared.split('\\').join('/').replace(/\/+$/, '')
  if (rel === '' || isAbsolute(rel)) return false
  const full = resolve(root, rel)
  if (full !== root && full.startsWith(root + sep) === false) return false
  return existsSync(full)
}

/**
 * The summary counters, with no name reused for two artifacts:
 *   files / missingSemantics / plans -- description-ledger counters;
 *   describedModules                 -- description ledger's described-module count;
 *   graphModules / graphSlices / graphRoles / graphUnmanaged -- module-map totals.
 * null means "not computable" (no ledger for the description ones, an unreadable map
 * for the graph ones), so the client renders a dash instead of a fake 0. Graph
 * counters are real map totals, not the capped row counts.
 */
function frameworkSummary(descriptionCounts, totals) {
  const countOf = (value) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null
  const counts = isPlainObject(descriptionCounts) ? descriptionCounts : {}
  const map = isPlainObject(totals) ? totals : null
  return {
    files: countOf(counts.files),
    describedModules: countOf(counts.modules),
    missingSemantics: countOf(counts.missingSemantics),
    plans: countOf(counts.plans),
    graphModules: map === null ? null : countOf(map.modules),
    graphSlices: map === null ? null : countOf(map.slices),
    graphRoles: map === null ? null : countOf(map.roles),
    graphUnmanaged: map === null ? null : countOf(map.unmanaged),
  }
}

/**
 * Read-only projection of the viewed workspace's module map for the framework view.
 *
 * Shape (stable, additive only): { summary, modules, slices, roles, unmanaged,
 * warnings, degraded, modulesTruncated, slicesTruncated, rolesTruncated,
 * unmanagedTruncated }, where degraded:true means <root>/docs/module-domain.json
 * was missing or unparsable and therefore only summary is returned. Never throws:
 * a broken map is a degraded summary, not a failed payload. Rows are sorted by id;
 * unmanaged rows keep the map's declaration order.
 *
 * Extra fields (additive, never a rename): modules[].sectionsTruncated,
 * sections[].membersTruncated, slices[].filesTruncated /
 * slices[].missingFilesTruncated and unmanaged[].reason echo the map's reason.
 *
 * @param {string} root requested workspace root (the map is root-relative)
 * @param {object|null} [descriptionCounts] the description summary (its four counters)
 * @returns {Promise<object>} the framework section of the panel payload
 */
export async function projectFrameworkState(root, descriptionCounts) {
  let parsed = null
  try {
    parsed = JSON.parse(await readFile(join(root, FRAMEWORK_DOMAIN_FILE), 'utf8'))
  } catch {
    parsed = null
  }
  const domain = isPlainObject(parsed) ? parsed : null
  if (domain === null) {
    /* Degraded: the map is absent or unparsable. Keep the summary (the description
       counters are still readable) and drop the structure rather than guessing it. */
    return { summary: frameworkSummary(descriptionCounts, null), degraded: true }
  }

  const warnings = []
  const rawModules = isPlainObject(domain.modules) ? domain.modules : {}
  const allModuleNames = Object.keys(rawModules).filter((name) => isPlainObject(rawModules[name])).sort()
  const moduleNames = allModuleNames.slice(0, MAX_FRAMEWORK_MODULES)
  const ownsByName = new Map()
  for (const name of moduleNames) ownsByName.set(name, frameworkOwnsOf(rawModules[name]))

  const rawSlices = isPlainObject(domain.aspects) ? domain.aspects : {}
  const allSliceIds = Object.keys(rawSlices).filter((id) => isPlainObject(rawSlices[id])).sort()
  const sliceIds = allSliceIds.slice(0, MAX_FRAMEWORK_SLICES)

  const slices = sliceIds.map((id) => {
    const slice = rawSlices[id]
    const declared = frameworkSliceFilesOf(slice)
    const files = []
    const missingFiles = []
    let missingTotal = 0
    for (const path of declared) {
      const exists = frameworkFileExists(root, path)
      if (exists === false) {
        missingTotal += 1
        if (missingFiles.length < MAX_FRAMEWORK_FILES) missingFiles.push(path)
      }
      if (files.length >= MAX_FRAMEWORK_FILES) continue
      /* First owning module in sorted order; null = an unowned file. The client
         must render that as "not owned by a module", never pick a row for it. */
      let moduleName = null
      for (const name of moduleNames) {
        if (frameworkOwnsPath(ownsByName.get(name), path)) {
          moduleName = name
          break
        }
      }
      files.push({ path, moduleName, exists })
    }
    return {
      id,
      title: typeof slice.title === 'string' ? slice.title : '',
      semantics: typeof slice.semantics === 'string' ? slice.semantics : '',
      ownerRole: typeof slice.ownerRole === 'string' ? slice.ownerRole : '',
      rationale: typeof slice.rationale === 'string' ? slice.rationale : '',
      files,
      modules: moduleNames.filter((name) =>
        declared.some((path) => frameworkOwnsPath(ownsByName.get(name), path))
      ),
      missingFiles,
      filesTruncated: declared.length > files.length,
      missingFilesTruncated: missingTotal > missingFiles.length,
    }
  })

  const modules = moduleNames.map((name) => {
    const module = rawModules[name]
    const sectionKeys = Object.keys(isPlainObject(module.sections) ? module.sections : {})
    const sections = frameworkSectionsOf(module)
    return {
      name,
      title: typeof module.title === 'string' ? module.title : '',
      owns: ownsByName.get(name),
      sections,
      sectionsTruncated: sectionKeys.length > sections.length,
      /* Derived, not declared: the map only states files on the slice side. */
      slices: slices.filter((slice) => slice.modules.includes(name)).map((slice) => slice.id),
    }
  })

  const rawRoles = isPlainObject(domain.roles) ? domain.roles : {}
  const allRoleIds = Object.keys(rawRoles).filter((id) => isPlainObject(rawRoles[id])).sort()
  const roles = allRoleIds.slice(0, MAX_FRAMEWORK_ROLES).map((id) => {
    const role = rawRoles[id]
    const moduleList = []
    for (const raw of Array.isArray(role.modules) ? role.modules : []) {
      if (typeof raw !== 'string') continue
      const moduleName = raw.trim()
      if (moduleName === '') continue
      /* Existence check against the whole map: a role may name a module that the
         row cap dropped from the tree, but a name the map never declares is a
         dangling reference -- dropped and reported instead of projected. */
      if (isPlainObject(rawModules[moduleName]) === false) {
        if (warnings.length < MAX_FRAMEWORK_WARNINGS) {
          warnings.push('role-module-dangling: ' + id + ' -> ' + moduleName)
        }
        continue
      }
      if (moduleList.includes(moduleName) === false) moduleList.push(moduleName)
    }
    return {
      id,
      title: typeof role.title === 'string' ? role.title : '',
      semantics: typeof role.semantics === 'string' ? role.semantics : '',
      modules: moduleList,
    }
  })

  const rawUnmanaged = Array.isArray(domain.unmanaged) ? domain.unmanaged : []
  const unmanagedRows = []
  for (const item of rawUnmanaged) {
    const path =
      typeof item === 'string'
        ? item.trim()
        : isPlainObject(item) && typeof item.path === 'string'
          ? item.path.trim()
          : ''
    if (path === '') continue
    unmanagedRows.push({
      path,
      reason: isPlainObject(item) && typeof item.reason === 'string' ? item.reason.trim() : '',
    })
  }
  const unmanaged = unmanagedRows.slice(0, MAX_FRAMEWORK_UNMANAGED)

  return {
    summary: frameworkSummary(descriptionCounts, {
      modules: allModuleNames.length,
      slices: allSliceIds.length,
      roles: allRoleIds.length,
      unmanaged: unmanagedRows.length,
    }),
    modules,
    slices,
    roles,
    unmanaged,
    modulesTruncated: allModuleNames.length > modules.length,
    slicesTruncated: allSliceIds.length > slices.length,
    rolesTruncated: allRoleIds.length > roles.length,
    unmanagedTruncated: unmanagedRows.length > unmanaged.length,
    warnings,
    degraded: false,
  }
}

/** buildStoreState / emptyStoreState seam: never throws, degrades to the summary. */
async function readFrameworkState(root, descriptionCounts) {
  try {
    return await projectFrameworkState(root, descriptionCounts)
  } catch {
    return { summary: frameworkSummary(descriptionCounts, null), degraded: true }
  }
}
// ------------------------------------------------------------- snapshot API

/**
 * One read-only panel snapshot for the requested workspace.
 *
 * @param {{root:string, realRoot?:string, entry?:{path:string,name:string},
 *          hostWarnings?:string[], now?:number}} request
 * @returns {Promise<object>} the capped payload (without `roots`/`root` patches:
 *   the host adds the registry row it already enumerated)
 */
/**
 * Resolve the directory whose ledger answers a panel request.
 *
 * The ledger belongs to the project, not to one checkout, so a request coming
 * from a **linked git worktree** must read the main worktree's store. The walk
 * is deliberately narrower than the heartbeat resolver: only a real worktree
 * root is redirected — an ordinary nested folder keeps its own scope, because
 * "read the parent repo's ledger" for any subdirectory would silently mix
 * projects. A main worktree without a store is not a redirect either.
 */
async function resolveLedgerRoot(root) {
  try {
    const c = requireCore()
    if (c === null || typeof c.resolveHeartbeatWorkspace !== 'function') return root
    const resolved = c.resolveHeartbeatWorkspace(root)
    if (resolved === null || typeof resolved !== 'object') return root
    const ledger = typeof resolved.root === 'string' ? resolved.root : ''
    if (ledger === '' || ledger === root) return root
    const top = await git(root, ['rev-parse', '--show-toplevel'])
    if (top.ok === false) return root
    const topPath = top.stdout.trim()
    if (topPath === '') return root
    const real = (value) => {
      try {
        return realpathSync(value)
      } catch {
        return value
      }
    }
    if (real(topPath) !== real(root)) return root
    if (existsSync(storeContractPath(ledger)) === false) return root
    return ledger
  } catch {
    return root
  }
}

export async function buildSnapshot(request) {
  const input = isPlainObject(request) ? request : {}
  const requestRoot = typeof input.root === 'string' ? input.root : ''
  const now = Number.isFinite(input.now) ? input.now : Date.now()
  const entry = isPlainObject(input.entry) ? { ...input.entry } : { path: requestRoot, name: '' }
  const hostWarnings = Array.isArray(input.hostWarnings)
    ? input.hostWarnings.filter((line) => typeof line === 'string' && line !== '')
    : []
  const requestRealRoot =
    typeof input.realRoot === 'string' && input.realRoot.length > 0 ? input.realRoot : requestRoot
  // The ledger belongs to the *project*, not to one checkout: a session whose
  // cwd is a linked git worktree reads the store of the project's main worktree
  // (same resolution the heartbeat ledger uses). Without this, a worktree
  // session's panel would answer "not initialized" although the project has a
  // ledger. Resolution happens here (in the forked worker) so the host request
  // path never runs a git subprocess.
  const providedLedger = typeof input.ledgerRoot === 'string' && input.ledgerRoot.length > 0 ? input.ledgerRoot : ''
  const ledgerRoot = providedLedger !== '' ? providedLedger : await resolveLedgerRoot(requestRoot)
  const worktree = ledgerRoot !== requestRoot
  let ledgerRealRoot = requestRealRoot
  if (worktree) {
    try {
      ledgerRealRoot = realpathSync(ledgerRoot)
    } catch {
      ledgerRealRoot = ledgerRoot
    }
  }
  // Per-request only: created here, dies with this call, never crosses IPC.
  const options = { realRoot: ledgerRealRoot, pathMemo: new Map([[ledgerRoot, ledgerRealRoot]]) }
  /* Read-only mount config (T-20261114142801): the host may pass the mount settings it
     already resolved (at least `autoDispatch`). The projection feeds them to
     resolveAutoDispatch as the second argument; absent = the switch may live outside
     this snapshot, which the settings projection then reports as degraded. */
  if (isPlainObject(input.settings)) options.mountSettings = input.settings
  /* 宿主会话注册表证据（T-20261112202457）：宿主把活会话 id 列表与自己的 pid 传进来，
     worker 只把它翻译成探针函数 —— 判定逻辑仍是 heartbeats 里那一份，不在 worker 里
     复制第二套。没有这两个字段（CLI 直读 / 旧宿主）就降级为 ttl-only。 */
  const liveSessions = Array.isArray(input.liveSessions)
    ? input.liveSessions.filter((id) => typeof id === 'string' && id !== '')
    : null
  if (liveSessions !== null) {
    const liveSet = new Set(liveSessions)
    options.sessionLive = (session) => liveSet.has(session)
  }
  if (Number.isInteger(input.hostPid) && input.hostPid > 0) options.ownerPid = input.hostPid
  const payload = await buildState(ledgerRoot, entry, now, options, hostWarnings)
  // The panel speaks about the workspace it was asked for, while the data came
  // from the project ledger. Keep both facts in the payload so the client can
  // show "current branch vs ledger branch" instead of silently mixing them.
  payload.root = requestRoot
  payload.ledgerRoot = ledgerRoot
  payload.worktree = worktree
  /* 存活证据档位（T-20261112202457）：'registry' = 宿主注册表参与判定；'ttl-only' =
     没有注册表，只有 pid + TTL 租约。面板据此显式标注可靠性降了一档。 */
  payload.livenessEvidence = typeof options.sessionLive === 'function' ? 'registry' : 'ttl-only'
  if (worktree) {
    const head = await readHead(requestRoot, [])
    payload.currentHead = { sha: head.sha, subject: head.subject, branch: head.branch, dirty: head.dirty }
  }
  // Cap by serializing once, then hand back the exact object the host sends.
  return JSON.parse(capPayload(payload))
}

// --------------------------------------------------------------- worker entry

const IS_WORKER = process.env.PF_STATE_WORKER === '1' && typeof process.send === 'function'

/** IPC reply helper: one JSON message per request; a broken channel ends the worker. */
function workerReply(message) {
  try {
    process.send(message)
  } catch {
    process.exit(1)
  }
}

/** Worker loop: one request at a time (the host marks a child busy until it replies). */
function startWorker() {
  process.on('disconnect', () => process.exit(0))
  process.on('uncaughtException', () => process.exit(1))
  process.on('unhandledRejection', () => process.exit(1))
  process.on('message', (message) => {
    if (isPlainObject(message) === false) return
    if (message.type === 'ping') {
      workerReply({ type: 'pong', id: message.id })
      return
    }
    if (message.type !== 'snapshot') return
    buildSnapshot(message).then(
      (payload) => workerReply({ id: message.id, ok: true, payload }),
      (error) => workerReply({ id: message.id, ok: false, error: { code: 'state-internal', message: brief(error, 300) } }),
    )
  })
  workerReply({ type: 'ready' })
}

if (IS_WORKER) startWorker()

export {
  STORE_CONTRACT,
  brief,
  clip,
  coreAvailable,
  coreUnavailableMessage,
  decisionCountsOf,
  decisionRemindMax,
  emptyDecisionCounts,
  isPlainObject,
  pickInteger,
  readManifestName,
  requireCore,
  storeContractPath,
  takeCoreWarnings,
  taskCountsOf,
  timeValue,
  toPosix,
}
