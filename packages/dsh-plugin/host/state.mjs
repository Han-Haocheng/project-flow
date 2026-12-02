// project-flow — Host state read path: the CLI read pool, the request-scoped
// snapshot call, the HTTP state route, the panel-state assembly and the TUI
// reader. Split out of index.js so the read seam has its own write region
// (docs/module-boundaries.md).
//
// D-20261202-01 = strict: this module imports **nothing** from `packages/core`
// — not even `core/entry/`. The store is read by a spawned CLI child
// (`node packages/cli/bin/flow.mjs state --json --root <root>`); the isolation
// section below states the deadline / error-code contract that child keeps.

import { execFile, spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  EMPTY_STORE_NOTE,
  hasStore,
  makeToolRoot,
  MAX_TOOL_ITEMS,
  pickFields,
  requireId,
  requireStore,
  ROOT_PROPERTY,
  toolOutput,
  WRITE_TIMEOUT_MS,
} from '../plugin/shared.mjs'
// The one mount implementation: service lookup, ctx.effect registration, the
// core-warning wrapper and the mount-warning channel are shared with the three
// module sub-plugins (tasks.js / gates.js / experiments.js).
import { buildDefinition as buildSubtaskDefinition } from '../tools/subtasks.mjs'

import { presetMeta } from './presets.mjs'
import {
  applyMountWarnings,
  drainCoreWarnings,
  mountWarnings,
  provide,
  registerToolDefinitions,
  service,
  toolDeps,
  warnMount,
} from '../plugin/mount.mjs'
import {
  GATE_ROUTE_PATH,
  HEARTBEAT_GATE_TOOLS,
  HEARTBEAT_SESSION_MAX,
  HEARTBEAT_SESSION_PATTERN,
  INIT_ROUTE_PATH,
  MAX_INIT_BODY_BYTES,
  MAX_INIT_CREATED,
  MAX_INIT_WARNINGS,
  PACKAGE_ROOT,
  ROUTE_PATH,
  SUBAGENT_ORIGIN,
  canonicalRoot,
  hasStoreAsync,
  isDirectory,
  listWorkspaces,
  originAllowed,
  readBody,
  rootAccepted,
  rootName,
  sendError,
  sendJson,
  toolRoot,
} from './shared.mjs'
import {
  agentRoot,
  applyAgentLiveness,
  applyHeartbeatVisibility,
  captureEnabled,
  describeHeartbeatSupply,
  heartbeatGateEnabled,
  heartbeatGuardReason,
  heartbeatRootOf,
  registerAgentCreated,
  registerAgentDisposed,
  registerDisciplineSection,
  registerHeartbeatKeepalive,
  liveSessionIds,
  registerTurnReminder,
  requireSession,
  rootSessionVerdict,
  sessionIdOf,
  usableSessionId,
  ROOT_SESSION_DECISION_ONLY,
  ROOT_SESSION_HEARTBEAT_ONLY,
} from './session.mjs'
import { handleGate, handleInit } from '../host/routes.mjs'
import { applyTeamBoard } from './team.mjs'

// --------------------------------------------------------- read-path primitives
//
// `brief` / `isPlainObject` / `isoLocal` came from `core/entry/state.mjs`. Under
// D-20261202-01 (strict) this module may import nothing from core — not even the
// public face — and these three are pure formatting/shape helpers with no store
// knowledge, so they live here. `isoLocal` is byte-for-byte the core formatter:
// the payload's `generatedAt` shape is part of the panel contract.

/** Locale-shaped ISO-8601 timestamp with the host offset, e.g. 2026-10-28T11:30:00+08:00. */
function isoLocal(date) {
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

/** Plain-object guard (`typeof === 'object'`, not null, not an array). */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One-line, bounded error text suitable for an error field or a warning. */
function brief(error, max = 200) {
  const text =
    error === undefined || error === null
      ? 'unknown error'
      : typeof error === 'string'
        ? error
        : typeof error.message === 'string' && error.message.length > 0
          ? error.message
          : String(error)
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max) : flat
}

// ------------------------------------------------------- state read isolation
//
// The blocking part of a state request is the store read: the readers behind the
// CLI are synchronous, `resolveHeartbeatWorkspace` shells out to git, and a root
// on a hung mount can park a process in a syscall for seconds. That work runs in
// a child process, never on the host event loop.
//
// D-20261202-01 (strict) makes the child the **CLI**:
//
//     node packages/cli/bin/flow.mjs state --json --root <root>
//
// not a forked `packages/core/lib/state-snapshot.mjs`. The plugin may not reach
// into core at all — not even `core/entry/` — so the CLI is the only reader of
// the ledger, and the panel/TUI get exactly what the backend contract returns.
// Three properties carry over unchanged from the fork worker:
//
//   * one child per request, never a shared pool member: the CLI is one-shot (one
//     `--json` envelope, then exit), so two requests cannot interleave inside one
//     child and a hung read cannot poison its neighbour. `spawn` (not
//     `worker_threads`): a blocked syscall ignores `terminate()`, while SIGKILL
//     reclaims the process in ~3ms — the deadline is the host's only hard
//     guarantee;
//   * the child cap (`STATE_MAX_CHILDREN`) is still enforced: a burst beyond it
//     answers `state-worker-unavailable` + retry instead of forking a K-th ~60MB
//     node process;
//   * the pool is per `apply()` (a WeakMap keyed by ctx), so a re-apply disposes
//     the previous children instead of leaking them.
//
// The one thing the CLI process cannot know is the *host* side of the payload —
// the live session registry, the mount config, the team board. Those stay here:
// `collectPanelState` applies them to the CLI's answer, exactly as the production
// route has done since T-20261112154725.

/** 默认读期限：一次 store 读最多花这么久，超时 SIGKILL 子进程（可按请求注入更短值）。 */
export const STATE_DEADLINE_MS = 1800
/**
 * How long an unavailable-but-dying pool waits for the pending `close` event
 * before it answers `state-worker-unavailable`. A SIGKILLed child closes in
 * milliseconds; the bound only exists so a child whose exit never arrives costs
 * a retry hint instead of a hung request.
 */
const STATE_EXIT_GRACE_MS = 250
const STATE_MAX_CHILDREN = 8
/** The `--json` envelope is ~40–60 KB today; the route uses the same 2 MB cap. */
const STATE_CLI_MAX_BYTES = 2 * 1024 * 1024
/** Bounded stderr kept for the failure message; never printed, never grown. */
const STATE_CLI_STDERR_BYTES = 8 * 1024

/**
 * Test seam: lowering the child cap requires an explicit opt-in pair, so a
 * production host can never be pushed below its real capacity by a stray env
 * var (`PF_STATE_MAX_CHILDREN` alone is ignored).
 */
export function stateMaxChildren() {
  if (process.env.PF_STATE_MAX_CHILDREN_ALLOW !== '1') return STATE_MAX_CHILDREN
  const raw = Number(process.env.PF_STATE_MAX_CHILDREN)
  return Number.isInteger(raw) && raw > 0 ? raw : STATE_MAX_CHILDREN
}

/**
 * The CLI entry this read path spawns.
 *
 * `PROJECT_FLOW_CLI_BIN` is the documented override — the same variable
 * `index.js`'s `cliStateEntry()` has always honoured, and the seam the
 * startup-failure case uses (`index.js` delegates here, so there is one source
 * of truth). The repo layout is the default.
 */
export function stateCliEntry() {
  const override = typeof process.env.PROJECT_FLOW_CLI_BIN === 'string' ? process.env.PROJECT_FLOW_CLI_BIN.trim() : ''
  return override !== '' ? override : join(PACKAGE_ROOT, 'packages', 'cli', 'bin', 'flow.mjs')
}

/**
 * Environment one read child needs: the interpreter, git resolution, the temp
 * directory, the locale and the clock. Nothing else is inherited — the child
 * only reads the store and has no use for the host's credentials or session
 * variables.
 */
export function stateCliEnv() {
  const env = {}
  const passthrough = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
    'TZ',
    'SystemRoot',
    'SYSTEMROOT',
    'APPDATA',
    'LOCALAPPDATA',
  ]
  for (const name of passthrough) {
    const value = process.env[name]
    if (typeof value === 'string' && value !== '') env[name] = value
  }
  return env
}

export const STATE_POOLS = new WeakMap()

/** The pool of the ctx that ran `apply`; undefined for a bare test double. */
export function statePoolOf(ctx) {
  try {
    return STATE_POOLS.get(ctx)
  } catch {
    return undefined
  }
}

/**
 * One CLI read child.
 *
 * A slot is `{ child, state }`; a request owns exactly one child until it
 * settles (answer, deadline, crash), so a hung read cannot poison its neighbour.
 *
 * `state` is the slot's lifecycle phase, and it is what the saturation logic
 * reads. A slot is *live* (spending the cap) while it is `busy`:
 *
 *   busy ──close──▶ dead
 *     │
 *     └──SIGKILL (deadline / dispose)──▶ awake ──close──▶ dead
 *
 * `awake` (the deadline fired: SIGKILL is in flight but the `close` event has not
 * landed yet) and `dead` do **not** spend the cap (`liveCount()`). Counting them
 * would refuse a request because of a child that cannot answer — the
 * "saturated" answer a crash used to get — which is exactly the
 * crash-vs-saturation discrimination the pool has always kept. The `close`
 * event reclaims them for good (retire()).
 */
export class StateWorkerPool {
  constructor() {
    this.children = new Set()
    this.disposed = false
    /** Child cap for this pool (production 8; the test seam may lower it). */
    this.maxChildren = stateMaxChildren()
    /**
     * Resolvers parked on the next child close (`nextExit()`). `snapshot()` uses
     * one when it has to give a dying slot a chance to be reclaimed before it
     * reports the pool as saturated.
     */
    this.exitWaiters = new Set()
  }

  /** How many slots the cap is spending: children that can still hold a request. */
  liveCount() {
    let count = 0
    for (const slot of this.children) {
      if (slot.state !== 'dead' && slot.state !== 'awake') count += 1
    }
    return count
  }

  /**
   * Slots that are dying (kept in `children` only until their `close` event
   * reclaims them). Undefined when every slot is live.
   */
  dyingSlots() {
    for (const slot of this.children) {
      if (slot.state === 'dead' || slot.state === 'awake') return slot
    }
    return undefined
  }

  /**
   * Resolve on the next child close. With `timeoutMs` it resolves anyway (never
   * rejects, never leaks a referenced timer), so a caller that only wants to
   * *give a dying slot a chance* cannot park forever on a child whose close never
   * arrives.
   */
  nextExit(timeoutMs) {
    return new Promise((settle) => {
      let timer
      const waiter = () => {
        if (timer !== undefined) clearTimeout(timer)
        this.exitWaiters.delete(waiter)
        settle()
      }
      this.exitWaiters.add(waiter)
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(waiter, timeoutMs)
        // The host must stay alive for a request, not for a timer nobody awaits.
        if (typeof timer.unref === 'function') timer.unref()
      }
    })
  }

  /** A child closed: wake whoever parks on `nextExit()`. */
  signalExit() {
    for (const waiter of [...this.exitWaiters]) waiter()
  }

  /** Whether one more request may spawn a child (the cap is counted in live slots). */
  capacityFree() {
    return this.disposed === false && this.liveCount() < this.maxChildren
  }

  /**
   * Give a dying slot one chance to be reclaimed before the pool is reported
   * saturated. A SIGKILLed child can still be in `children` with its `close`
   * event in flight; that event retires the slot and the retry spawns a
   * replacement. Bounded twice: one close (or `STATE_EXIT_GRACE_MS`) and one
   * retry — a genuinely full pool still answers `state-worker-unavailable` with a
   * retry hint.
   */
  async awaitExitGrace() {
    if (this.dyingSlots() === undefined) return
    await this.nextExit(STATE_EXIT_GRACE_MS)
  }

  /**
   * The public one-request call: enforce the cap, spawn the CLI child, then
   * enforce the deadline.
   *
   * `options.deadlineMs`（T-20261112202457，可选）：本次读的期限预算；不传 = 今天
   * 的 `STATE_DEADLINE_MS`，既有行为与错误码不变。
   */
  async snapshot(request, options = {}) {
    const input = isPlainObject(options) ? options : {}
    const deadlineMs =
      Number.isFinite(input.deadlineMs) && input.deadlineMs > 0 ? Math.floor(input.deadlineMs) : STATE_DEADLINE_MS
    if (this.disposed) return { ok: false, code: 'state-worker-unavailable', message: 'state worker pool is disposed' }
    if (this.capacityFree() === false) {
      // Saturated *while a worker is dying* is not saturation: wait for the close
      // event and retry once. The crash itself belongs to the request that owned
      // the child (`state-worker-crashed`); this retry only keeps the pool from
      // hiding it behind `state-worker-unavailable`.
      await this.awaitExitGrace()
      if (this.disposed) return { ok: false, code: 'state-worker-unavailable', message: 'state worker pool is disposed' }
      if (this.capacityFree() === false) {
        return {
          ok: false,
          code: 'state-worker-unavailable',
          message: `state worker pool saturated (max ${this.maxChildren} read children); retry`,
        }
      }
    }
    return await this.call(request, deadlineMs)
  }

  /**
   * Spawn one CLI child and drain it to a snapshot answer under `deadlineMs`.
   *
   * The deadline is the only hard stop: on expiry the child is SIGKILLed and the
   * request answers `state-timeout` — the same code, budget and kill behaviour as
   * the forked worker it replaces.
   */
  call(request, deadlineMs = STATE_DEADLINE_MS) {
    const budget = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Math.floor(deadlineMs) : STATE_DEADLINE_MS
    const root = isPlainObject(request) && typeof request.root === 'string' ? request.root : ''
    return new Promise((settle) => {
      let child
      try {
        child = spawn(process.execPath, [stateCliEntry(), 'state', '--json', '--root', root], {
          cwd: PACKAGE_ROOT,
          // stdio is drained here (bounded); the host never inherits it.
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: stateCliEnv(),
          // No inherited debugger/flag surface: the child is a plain `node <cli>`.
          execArgv: [],
        })
      } catch (error) {
        settle({ ok: false, code: 'state-worker-unavailable', message: brief(error, 300) })
        return
      }
      const slot = { child, state: 'busy', stdout: [], stderr: [], bytes: 0, stderrBytes: 0, finish: null }
      this.children.add(slot)
      let settled = false
      let timer
      const finish = (value) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        settle(value)
      }
      slot.finish = finish
      timer = setTimeout(() => {
        this.kill(slot)
        finish({ ok: false, code: 'state-timeout', message: `store read exceeded ${budget}ms` })
      }, budget)
      child.stdout.on('data', (chunk) => {
        slot.bytes += chunk.length
        if (slot.bytes > STATE_CLI_MAX_BYTES) {
          this.kill(slot)
          finish({
            ok: false,
            code: 'state-worker-unavailable',
            message: `flow state output exceeded ${STATE_CLI_MAX_BYTES} bytes`,
          })
          return
        }
        slot.stdout.push(chunk)
      })
      child.stderr.on('data', (chunk) => {
        if (slot.stderrBytes >= STATE_CLI_STDERR_BYTES) return
        slot.stderrBytes += chunk.length
        slot.stderr.push(chunk)
      })
      // A pipe error is the child dying: `close` carries the verdict, so only the
      // spawn-level `error` (nothing ran at all) gets its own answer.
      child.stdout.on('error', () => {})
      child.stderr.on('error', () => {})
      child.on('error', (error) => {
        this.retire(slot)
        finish({ ok: false, code: 'state-worker-unavailable', message: brief(error, 300) })
      })
      child.on('close', (code, signal) => {
        this.retire(slot)
        if (settled) return
        finish(
          classifyCliExit({
            code,
            signal,
            stdout: Buffer.concat(slot.stdout).toString('utf8'),
            stderr: Buffer.concat(slot.stderr).toString('utf8'),
          }),
        )
      })
    })
  }

  /**
   * Drop one slot and wake anything parked on `nextExit()`.
   *
   * Called from every exit path, including the close event of a child this pool
   * already abandoned (deadline kill, spawn failure): the slot then leaves
   * `children` for good. Nothing is warmed afterwards — the next request spawns
   * its own child — so a crashed worker can never take the endpoint down.
   */
  retire(slot) {
    slot.state = 'dead'
    this.children.delete(slot)
    this.signalExit()
  }

  /**
   * Abandon one slot and SIGKILL it. The slot stops being a child the cap spends
   * immediately (`awake`), but stays in `children` until `close`: a killed
   * process is only *guaranteed* gone once that event arrives, and the cap must
   * stay honest until then.
   */
  kill(slot) {
    if (slot.state !== 'dead') slot.state = 'awake'
    try {
      slot.child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }

  /** Kill every child and settle pending requests (apply disposal). */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const slot of this.children) {
      const finish = slot.finish
      this.kill(slot)
      if (typeof finish === 'function') {
        finish({ ok: false, code: 'state-worker-unavailable', message: 'state worker pool disposed' })
      }
    }
    this.children.clear()
    // Nobody may park on a close that can no longer matter.
    this.signalExit()
  }
}

/**
 * Turn one finished CLI read child into the seam's `{ok,...}` answer.
 *
 * The mapping keeps today's error codes and their meaning:
 *
 *   - `state-worker-unavailable`: nothing could run — the entry could not be
 *     loaded, the interpreter refused the spawn, or the child was killed for an
 *     oversize answer (the read path itself is unavailable, not slow);
 *   - `state-worker-crashed`: the child died while answering — a signal from
 *     outside, or a non-zero exit that is not a load failure;
 *   - a coded error envelope / error payload: passed through, because that is the
 *     child answering `{ok:false, code}` — the same shape the forked worker's
 *     IPC error carried (`not-initialized` is how `flow state` reports a
 *     store-less root), so the seam's error codes stay unchanged.
 */
function classifyCliExit({ code, signal, stdout, stderr }) {
  const body = stdout.trim()
  if (signal !== null && signal !== undefined) {
    return { ok: false, code: 'state-worker-crashed', message: `flow state worker exited (signal ${String(signal)})` }
  }
  if (body === '' && code !== 0) {
    const detail = brief(stderr, 300)
    // The CLI could not even load the read entry (missing file, unloadable
    // module, syntax error): the read path is unavailable, not a half answer.
    if (/Cannot find module|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_ESM_URL_SCHEME|SyntaxError/.test(detail)) {
      return { ok: false, code: 'state-worker-unavailable', message: detail }
    }
    return { ok: false, code: 'state-worker-crashed', message: detail }
  }
  let envelope
  try {
    envelope = JSON.parse(body)
  } catch (error) {
    return { ok: false, code: 'state-internal', message: `flow state returned non-JSON: ${brief(error, 300)}` }
  }
  if (isPlainObject(envelope) === false) {
    return { ok: false, code: 'state-internal', message: 'flow state returned a non-object envelope' }
  }
  if (envelope.ok !== true) {
    const error = isPlainObject(envelope.error) ? envelope.error : {}
    return {
      ok: false,
      code: typeof error.code === 'string' && error.code !== '' ? error.code : 'state-internal',
      message: typeof error.message === 'string' && error.message !== '' ? error.message : 'flow state failed',
    }
  }
  const data = envelope.data
  if (isPlainObject(data) === false) {
    return { ok: false, code: 'state-internal', message: 'flow state returned no payload' }
  }
  if (data.ok === false) {
    const error = isPlainObject(data.error) ? data.error : {}
    return {
      ok: false,
      code: typeof error.code === 'string' && error.code !== '' ? error.code : 'state-internal',
      message:
        typeof error.message === 'string' && error.message !== '' ? error.message : 'flow state returned an error payload',
    }
  }
  return { ok: true, payload: data }
}

/**
 * 默认读：一律走 CLI 子进程（D-20261202-01 = strict，插件不再有任何进程内读）。
 *
 * ctx 有 pool（宿主跑过 `apply`）就用它，池上限/期限/错误码都由池负责；没有 pool
 * 的 bare double（单测、注册失败的挂载）临时建一个一次性池，读完立刻 dispose ——
 * 语义仍是「一次请求一个 CLI 子进程」，不会退回进程内 import core。
 */
async function defaultStateSnapshot(ctx, request, deadlineMs) {
  const pool = statePoolOf(ctx)
  if (pool !== undefined) return await pool.snapshot(request, { deadlineMs })
  const transient = new StateWorkerPool()
  try {
    return await transient.snapshot(request, { deadlineMs })
  } finally {
    transient.dispose()
  }
}

/** 注入读的返回值规范化：`{ok,payload|code,message}` 原样；裸对象视为 payload。 */
function normalizeSnapshotResult(value) {
  if (isPlainObject(value) && (value.ok === true || value.ok === false)) return value
  if (isPlainObject(value)) return { ok: true, payload: value }
  return { ok: false, code: 'state-reader-invalid', message: 'injected state reader returned no payload' }
}

/** 注入读**抛错**时的兜底：走默认实现，并在成功 payload 上把降级标出来。 */
async function fallbackStateSnapshot(ctx, request, deadlineMs, reason) {
  const result = await defaultStateSnapshot(ctx, request, deadlineMs)
  if (result.ok === true && isPlainObject(result.payload)) {
    result.payload.readPath = 'direct'
    result.payload.degraded = true
    result.payload.degradedReason = String(reason).slice(0, 300)
  }
  return result
}

/**
 * One snapshot for the requested root — **the injectable read seam**
 * （T-20261112202457）.
 *
 * 默认实现 = CLI 子进程读（T-20261202151307：ctx 的 pool，无池时临时池；不再有进程内
 * 读），期限 `STATE_DEADLINE_MS`。两个可选参数：
 * - `options.deadlineMs`：本次读的期限预算（默认 1800）；默认路径把它交给
 *   `pool.snapshot`，时序/错误码（state-timeout / state-worker-crashed /
 *   saturated）逐字节不变；
 * - `options.readSnapshot(request, { deadlineMs })`：注入实现，**完全替代** worker
 *   路径（典型用法：前端 web 路由注入"先 `flow state --json`、失败再回落"的读法）。
 *   契约：返回 `{ok:true,payload}` 或 `{ok:false,code,message}`；自己按 deadlineMs
 *   限时；不写 store、不做宿主富化（富化仍归 `collectPanelState`）。
 *   若注入实现**抛错**，这里回退默认实现并给成功 payload 标 `degraded:true` /
 *   `degradedReason`（lead 要求：注入失败要可观测地降级，而不是把面板打成白屏）。
 *   返回 `ok:false` 则视为注入实现自己的结论（它已经做完自己的回落），原样透传。
 *
 * @returns {Promise<{ok:true, payload:object}|{ok:false, code:string, message:string}>}
 */
export async function stateSnapshot(ctx, request, options = {}) {
  const input = isPlainObject(options) ? options : {}
  const deadlineMs =
    Number.isFinite(input.deadlineMs) && input.deadlineMs > 0 ? Math.floor(input.deadlineMs) : STATE_DEADLINE_MS
  const reader = typeof input.readSnapshot === 'function' ? input.readSnapshot : null
  if (reader === null) return await defaultStateSnapshot(ctx, request, deadlineMs)
  let settled
  try {
    settled = normalizeSnapshotResult(await reader(request, { deadlineMs }))
  } catch (error) {
    return await fallbackStateSnapshot(ctx, request, deadlineMs, `state-reader-unavailable: ${brief(error, 300)}`)
  }
  if (settled.ok === true) {
    if (isPlainObject(settled.payload) === false) {
      return await fallbackStateSnapshot(ctx, request, deadlineMs, 'state-reader-invalid: payload is not an object')
    }
    return settled
  }
  // 注入实现明确回答失败：它自己已经做过回落，这里不再重跑默认路径（预算会被翻倍）。
  return settled
}

/**
 * HTTP `/state` handler. `options`（T-20261112202457，可选）原样透传给
 * `collectPanelState` → `stateSnapshot`：`{ deadlineMs, readSnapshot }`。不传 =
 * 默认的 CLI 子进程读法，时序与错误码不变。
 */
export async function handleState(host, request, response, options = {}) {
  let url
  try {
    url = new URL(String(request.url ?? ROUTE_PATH), 'http://localhost')
  } catch (error) {
    sendError(response, 400, 'bad-request', brief(error))
    return
  }

  const method = String(request.method ?? 'GET').toUpperCase()
  if (method !== 'GET') {
    try {
      response.setHeader('allow', 'GET')
    } catch {
      // ignore
    }
    sendError(response, 405, 'method-not-allowed')
    return
  }

  if (!originAllowed(host, request)) {
    sendError(response, 403, 'forbidden')
    return
  }

  const now = Date.now()

  // One registry enumeration per request: the projection below receives these
  // rows instead of listing the registry again.
  let workspaces
  try {
    workspaces = listWorkspaces(host)
  } catch (error) {
    sendError(response, 500, 'internal', brief(error))
    return
  }

  // Exactly one root: the workspace the panel asks for. There is no fallback to
  // another project — an uninitialized workspace reports its empty state.
  const requested = url.searchParams.get('root')
  let root
  if (requested !== null) {
    if (requested.trim().length === 0) {
      sendError(response, 400, 'bad-root', 'root must name the workspace directory')
      return
    }
    root = await canonicalRoot(requested)
    if ((await isDirectory(root)) === false) {
      sendError(response, 400, 'bad-root', `root is not an existing directory: ${root}`)
      return
    }
    if ((await rootAccepted(root, workspaces)) === false) {
      sendError(
        response,
        400,
        'unknown-root',
        'root is neither a registered workspace, inside one, nor a directory with a flow store',
      )
      return
    }
  } else {
    root = await canonicalRoot(process.cwd())
    // Without an explicit root there is no chosen workspace: it must both be
    // accepted and actually carry a ledger, otherwise nothing is scoped.
    if ((await rootAccepted(root, workspaces)) === false || (await hasStoreAsync(root)) === false) {
      sendJson(response, 200, {
        ok: false,
        generatedAt: isoLocal(new Date(now)),
        roots: [],
        root: null,
        error: { code: 'no-project', message: 'no workspace declares a flow store' },
      })
      return
    }
  }

  sendJson(response, 200, await collectPanelState(host, root, workspaces, options))
}

/**
 * The read-only payload for exactly one workspace: the `/api/project-flow/state`
 * response body and the TUI panel's read path are this one object.
 *
 * `workspaces` is required: the caller enumerates the registry exactly once and
 * passes the rows in, so no projection ever re-reads the registry inside the
 * same request. `ctx` is accepted for symmetry with the other handlers and is
 * not consulted for workspace discovery.
 *
 * The store read itself runs in a spawned CLI child (`stateSnapshot` →
 * `StateWorkerPool` → `node packages/cli/bin/flow.mjs state --json`). The host only
 * resolves the root asynchronously, computes the display name and applies the
 * deadline, so a slow or hung root costs this request alone. A timed out /
 * crashed / unavailable child becomes `ok:false` with a stable error code; the
 * endpoint still answers 200, exactly like `not-initialized`.
 */
/**
 * Run one git command asynchronously and return trimmed stdout, or '' on any
 * failure. The request path never blocks the host event loop on git.
 */
function gitQuiet(root, args) {
  return new Promise((settle) => {
    try {
      execFile(
        'git',
        ['-C', root, ...args],
        { timeout: 2000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => settle(error ? '' : String(stdout ?? '').trim()),
      )
    } catch {
      settle('')
    }
  })
}

/** Top-level directory of the git worktree containing `root`, or ''. */
function gitTopLevel(root) {
  return gitQuiet(root, ['rev-parse', '--show-toplevel'])
}

/**
 * The project's main worktree for `root`: the first entry of
 * `git worktree list --porcelain`, with `rev-parse --git-common-dir` as the
 * documented fallback. Returns '' when git cannot answer.
 */
async function gitMainWorktree(root) {
  const listed = await gitQuiet(root, ['worktree', 'list', '--porcelain'])
  for (const line of listed.split('\n')) {
    if (line.startsWith('worktree ')) return line.slice('worktree '.length).trim()
  }
  const common = await gitQuiet(root, ['rev-parse', '--git-common-dir'])
  if (common === '') return ''
  const resolved = resolve(root, common)
  return resolved.endsWith('/.git') || resolved.endsWith('\\.git') ? resolved.slice(0, -4) : ''
}

/** Whether `path` is a regular file (async: request path only). */
async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * The directory whose ledger answers this request. The ledger belongs to the
 * project, so a request coming from a **linked git worktree root** is
 * redirected to the project's main worktree (the same rule the heartbeat
 * ledger uses). Everything else keeps its own scope: a main worktree, an
 * ordinary folder, or a nested folder must not silently inherit the parent
 * repo's ledger.
 *
 * A linked worktree carries `.git` as a *file* (a main worktree has a `.git`
 * directory), so that stat is the cheap gate that keeps ordinary requests off
 * the git subprocess. It is also the reason the earlier "has a store → its own
 * scope" shortcut was wrong: the ledger is committed, so every linked worktree
 * has a store copy and the redirect would never happen.
 */
async function resolveLedgerRoot(root) {
  try {
    if ((await isFile(join(root, '.git'))) === false) return root
    const top = await gitTopLevel(root)
    if (top === '') return root
    if ((await canonicalRoot(top)) !== root) return root
    const mainRaw = await gitMainWorktree(root)
    if (mainRaw === '') return root
    const main = await canonicalRoot(mainRaw)
    if (main === root) return root
    if ((await hasStoreAsync(main)) === false) return root
    return main
  } catch {
    return root
  }
}

/**
 * Apply the host's mount-level auto-dispatch to a CLI payload (read-only).
 *
 * `flow state --json` resolves `settings.autoDispatch` from the contract only, so a
 * project whose `dispatch.auto` lives in the plugin config reports `source:'default'`
 * from the child. The host knows the mounted value, and the payload must resolve it
 * with the same rule the plugin uses — but only when the contract itself has no
 * opinion (`source:'project'` always wins). Kept idempotent: the production route
 * applies the same rule to the same payload.
 */
function applyMountAutoDispatch(payload, mountAutoDispatch) {
  if (typeof mountAutoDispatch !== 'boolean') return
  if (isPlainObject(payload) === false) return
  const settings = isPlainObject(payload.settings) ? payload.settings : undefined
  if (settings === undefined) return
  const current = isPlainObject(settings.autoDispatch) ? settings.autoDispatch : undefined
  if (current === undefined) return
  if (current.source === 'project') return
  settings.autoDispatch = { ...current, value: mountAutoDispatch, source: 'settings', writable: true, degraded: false }
}

/**
 * @param options（可选，T-20261112202457）`{ deadlineMs?, readSnapshot?, mountSettings? }`，
 *   透传给 `stateSnapshot`；不传 = CLI 子进程默认读，宿主富化仍在下面这一步做。
 */
export async function collectPanelState(ctx, root, workspaces, options = {}) {
  if (!Array.isArray(workspaces)) {
    throw new TypeError('collectPanelState requires the caller to enumerate the workspace registry')
  }
  const now = Date.now()
  const entry = { path: root, name: await rootName(root, workspaces) }
  // The ledger may live in the project's main worktree while this panel was
  // asked for a linked worktree; resolve it before answering, so a worktree
  // session reads the shared ledger instead of an empty store.
  const ledgerRoot = await resolveLedgerRoot(root)
  if ((await hasStoreAsync(ledgerRoot)) === false) {
    return {
      ok: false,
      generatedAt: isoLocal(new Date(now)),
      root,
      roots: [entry],
      error: { code: 'not-initialized', message: `no flow store in ${ledgerRoot}; run: node packages/cli/bin/flow.mjs init` },
    }
  }

  /* Warning channel, host side (T-20261202151307 保留原契约): the panel poll drains
     and **drops** this process's core warning buffer. The literal store read now runs
     in the CLI child, so the poll itself produces no store diagnostics here, but the
     host-side enrichment below (team board, manifest probes) still can — and a 2.5s
     poll must never leave diagnostics behind for the next tool call to copy into its
     result. The drain is borrowed from plugin/mount.mjs so this read path keeps its
     no-core-import boundary (D-20261202-01). */
  drainCoreWarnings()
  /* 面板判活与 claims 门禁同源（T-20261112202457）：把宿主注册表里的活会话与宿主 pid
     随读请求送进去，worker 用同一份 `livenessOf` 判据；拿不到 agents 服务时不传，
     payload 会显式标 `livenessEvidence:'ttl-only'`。数组/整数可过 IPC。 */
  /* Read-only mount config (T-20261114142801): the panel's settings projection must
     resolve auto-dispatch with the same second argument the plugin uses. Only the
     already-resolved boolean is forwarded (never the caller's config object); absent
     means "no mount evidence reached this snapshot", which the payload reports as
     degraded instead of silently claiming the contract is the whole story. */
  const mountAutoDispatch =
    isPlainObject(options) &&
    isPlainObject(options.mountSettings) &&
    typeof options.mountSettings.autoDispatch === 'boolean'
      ? options.mountSettings.autoDispatch
      : null
  const request = {
    root,
    realRoot: root,
    ledgerRoot,
    entry: { path: entry.path, name: entry.name },
    hostWarnings: mountWarnings.slice(),
    now,
    ...(mountAutoDispatch === null ? {} : { settings: { autoDispatch: mountAutoDispatch } }),
  }
  const live = liveSessionIds(ctx)
  if (live !== null) {
    request.liveSessions = [...live]
    request.hostPid = process.pid
  }
  const result = await stateSnapshot(ctx, request, isPlainObject(options) ? options : {})
  if (result.ok === true && result.payload !== null && typeof result.payload === 'object') {
    const payload = result.payload
    payload.root = root
    payload.roots = [{ path: entry.path, name: entry.name }]
    payload.presetSource = presetMeta.source
    payload.presetFile = presetMeta.file
    /* T-20261202151307: mount diagnostics no longer ride into the CLI child, but the
       panel's warnings channel must still show them (a failed skills registration is
       the classic case). Same prepend the forked worker used to do with
       `request.hostWarnings`: mount lines first, store lines after. */
    applyMountWarnings(payload)
    /* T-20261202151307: the CLI child cannot see the host's mount config (D-20261202-01
       = strict — nothing host-side rides along into the child any more), so this one
       settings field is filled in here. Same rule as the production route's
       `cliStateSnapshotReader`: when the contract (flow.json) carries
       `dispatch.auto` the CLI already answered `source:'project'` and wins; only an
       absent key takes the mount value (`source:'settings'`), with the remaining
       fields — revision included — kept verbatim. */
    applyMountAutoDispatch(payload, mountAutoDispatch)
    // Host agents 正向证据：live 会话打 liveness:'live'/reason:'agent-live'（dead 不覆盖）。
    // 顺序是「全量行 → agents 标注 → 宿主过滤」：快照层不做最终过滤，否则 stale 行
    // 在 agents 看到之前就消失了（task-143 修的语义缺口）。
    applyAgentLiveness(ctx, payload)
    // 2026-11-13：没有心跳时，面板要能解释"为什么没有"（缺哪种环境下文 + 活跃条数），
    // 而不是只渲染 active 0。只读投影，不写任何心跳文件。
    if (payload.heartbeatSupply === undefined) {
      try {
        payload.heartbeatSupply = describeHeartbeatSupply(ctx)
      } catch {
        // A diagnostic must never take the payload down.
      }
    }
    // P3a: read-only team-board summary for the panel's team line. A missing
    // caller/service yields available:false (the client then hides the line).
    await applyTeamBoard(ctx, payload)
    return applyHeartbeatVisibility(payload)
  }
  return {
    ok: false,
    generatedAt: isoLocal(new Date(now)),
    root,
    roots: [{ path: entry.path, name: entry.name }],
    warnings: mountWarnings.slice(),
    error: {
      code: typeof result.code === 'string' && result.code !== '' ? result.code : 'state-worker-unavailable',
      message: typeof result.message === 'string' && result.message !== '' ? result.message : 'state read failed',
    },
  }
}

/**
 * The TUI panel's read path: resolve the workspace, reuse the HTTP projection,
 * and never throw into the panel host.
 */
export function panelStateReader(ctx) {
  return async function readPanelState(cwd) {
    try {
      // The panel reads the registry once, like the HTTP route does.
      const workspaces = listWorkspaces(ctx)
      const root = await canonicalRoot(typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd())
      return await collectPanelState(ctx, root, workspaces)
    } catch (error) {
      return { ok: false, error: brief(error) }
    }
  }
}
