// project-flow — Host half.
//
// Registers three JSON endpoints, all same-origin gated: one read endpoint,
// /api/project-flow/state, and two write endpoints, /api/project-flow/init
// (create the store of the requested workspace) and /api/project-flow/gate
// (toggle one gate's `enabled` flag). The read endpoint reports the store of
// exactly one workspace: the directory the panel passes as `?root=<dir>` (the
// current session workspace), or the process working directory when the
// parameter is omitted. A workspace with no `.agents/flow` store is reported as a
// "not initialized" empty state — the endpoint never substitutes, scans or
// lists another project, and there is no legacy ledger mode.
// Neither write endpoint touches the store directly: after the same root
// scoping they hand the directory to lib/core.mjs, the one writer shared with
// the CLI, so the same validation and atomic write apply. Three agent tools
// (flow_status / flow_heartbeat / flow_decision) plus three skills expose the
// store to the model; the module tools flow_exp / flow_task / flow_gate live in
// their own mountable entries (experiments.js / tasks.js / gates.js) over the
// same lib/core.mjs writer and the same shared plumbing (lib/plugin/). A
// system-prompt section, a per-turn pre-step reminder and an optional edit/write
// guard keep the heartbeat discipline visible. The heartbeat discipline serves
// *main* sessions only:
// subagent sessions neither create heartbeats nor face the reminder or the write
// guard, and the ledger lives in the project's main worktree so linked-worktree
// sessions share one ledger. Root resolution happens per request; there are no
// watchers and no dependencies beyond node built-ins.
//
// Only the root the caller names is touched on disk. Registered workspace rows
// are normalized with pure path arithmetic (`resolve` plus separator handling),
// never with a filesystem call: a registered workspace on a missing mount must
// not cost a request anything. Root resolution in this module is asynchronous
// (`realpath`/`stat`/`readFile` from node:fs/promises), so a slow root blocks
// its own request rather than the host event loop.
//
// The store read itself — core's synchronous readers, the git subprocess and the
// `containedPath` realpath guard — runs in a forked worker (lib/state-snapshot.mjs)
// with an 1800ms deadline, so even a root parked in a syscall only costs that one
// request. The host assembles no payload and performs no store filesystem call.

import { execFile, fork } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  brief,
  buildSnapshot,
  clip,
  coreAvailable,
  coreUnavailableMessage,
  decisionCountsOf,
  decisionRemindMax,
  emptyDecisionCounts,
  heartbeatRowVisible,
  isPlainObject,
  isoLocal,
  readManifestName,
  storeContractPath,
  takeCoreWarnings,
  timeValue,
  toPosix,
} from './lib/state-snapshot.mjs'
// 入口不再声明静态 `inject`：所有服务都经 `provide` / `ctx.inject` 可选装配，
// 没有 `webServer` 的宿主（TUI/headless）同样能注册工具/技能/守卫（2026-11-09）。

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
} from './lib/plugin/shared.mjs'
// The one mount implementation: service lookup, ctx.effect registration, the
// core-warning wrapper and the mount-warning channel are shared with the three
// module sub-plugins (tasks.js / gates.js / experiments.js).
import { STAGE_ZH, actorForEdge, edgeOf, nextStages } from './lib/stage.mjs'
import { autoDispatchEnabled, dispatchProvider } from './lib/dispatch.mjs'
import { allowMainDispatchOf } from './lib/host/enforce.mjs'
import { readTeamBoard, reconcileLinks, teamStatusOf } from './lib/team-sync.mjs'
import { buildDefinition as buildSubtaskDefinition } from './lib/tools/subtasks.mjs'
import { buildGitReadTool, buildRunTestsTool } from './lib/tools/testing.mjs'
import { buildEditUnitTool } from './lib/tools/edit_unit.mjs'
import { buildFlowDoneTool, buildFlowListTool, buildFlowNewTool } from './lib/tools/simple.mjs'
import { buildMemoryRecallTool, buildMemoryRememberTool } from './lib/tools/memory.mjs'
import { answerDecisionAndApply, applyVetoAnswer, vetoSubtask, vetoTask } from './lib/veto.mjs'
import { commandNameOf, parseCommand } from './lib/commands.mjs'
import {
  buildStatusBlock,
  createCaptureState,
  flushCapture,
  noteCaptureGate,
  recordPreStep,
  stackTop,
  textOfContent,
} from './lib/capture.mjs'
import {
  mountWarnings,
  provide,
  registerToolDefinitions,
  service,
  toolDeps,
  warnMount,
} from './lib/plugin/mount.mjs'
import {
  CONFIG_ROUTE_PATH,
  DECISION_ANSWER_ROUTE_PATH,
  INSTRUCTION_ACK_ROUTE_PATH,
  INSTRUCTION_ROUTE_PATH,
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
} from './lib/host/shared.mjs'
import {
  agentRoot,
  applyAgentLiveness,
  applyHeartbeatVisibility,
  backupReminderEnabled,
  captureEnabled,
  claimsGateEnabled,
  heartbeatGateEnabled,
  heartbeatGuardReason,
  heartbeatRootOf,
  liveSessionIds,
  registerAgentCreated,
  autoSweepHoursOf,
  registerAgentDisposed,
  registerDisciplineSection,
  registerHeartbeatKeepalive,
  registerHeartbeatSessionHooks,
  registerTurnReminder,
  requireSession,
  rootSessionVerdict,
  sessionIdOf,
  usableSessionId,
  ROOT_SESSION_DECISION_ONLY,
  ROOT_SESSION_HEARTBEAT_ONLY,
} from './lib/host/session.mjs'
import { registerToolTrace } from './lib/host/tool-trace.mjs'
import { buildRolePresets, resolvePresetRowsAsync } from './lib/host/presets.mjs'
import { resolvePluginMode } from './lib/modes/index.mjs'
import { filterToolsBySurface, surfaceOf } from './lib/host/surface.mjs'
import { registerResumeScan } from './lib/host/resume.mjs'
import { handleConfig, handleDecisionAnswer, handleGate, handleInit, handleInstruction, handleInstructionAck } from './lib/host/routes.mjs'
import { applyTeamBoard, rememberTeamCaller, teamStatusFor } from './lib/host/team.mjs'
import {
  DISPATCH_TOOL_DENY,
  TEAM_TOOL_DENY,
  enforceEnabled,
  enforceGuardReason,
  resolveActorMode,
  resolveBoardMode,
  restrictMainSessionTools,
} from './lib/host/enforce.mjs'
import { registerTools } from './lib/host/tools.mjs'
import { registerSkills } from './lib/host/skills.mjs'
import {
  STATE_DEADLINE_MS,
  STATE_POOLS,
  StateWorkerPool,
  handleState,
  panelStateReader,
  statePoolOf,
  stateSnapshot,
} from './lib/host/state.mjs'

export { panelStateReader }

// -------------------------------------- 前端读路径：CLI 契约 + 只读降级（T-20261112154725）
//
// 前端（Web 面板与 TUI）不再由宿主进程直接读 `.agents/`。主读路径是：
//
//     node bin/flow.mjs state --json --root <dir>
//
// 后端 CLI 是唯一真源，前端只解析 `--json` 信封；进程内的 `panelStateReader`
// （fork worker + core）降级为**兜底**：CLI 起不来 / 超时 / 信封坏了时，前端退回
// 只读直连，并在 payload 上标 `degraded:true` + `degradedReason`，界面显式显示
// 「降级模式」，绝不白屏。
//
// 宿主侧富化（agent 存活标注 / 团队板摘要 / 心跳可见性）仍留在本进程：它们需要
// 宿主服务而不是 store，CLI 进程拿不到。这三项不读台账，不算「直连」。
const CLI_STATE_TIMEOUT_MS = 5000
const CLI_STATE_MAX_BYTES = 2 * 1024 * 1024
/** `flow aspect list` 的富化预算：只读展示，超时就整块隐藏（绝不拖垮 state 读）。 */
const ASPECT_LIST_TIMEOUT_MS = 900
const ASPECT_LIST_MAX_BYTES = 1024 * 1024
const ASPECT_MAX_ITEMS = 50

/** The CLI entry this package ships (same package root as the `bin` map). */
function cliStateEntry() {
  return join(PACKAGE_ROOT, 'bin', 'flow.mjs')
}

/**
 * Run `flow state --json` and return its payload.
 *
 * `run` is injectable for tests only: the degradation path (CLI missing or
 * failing) has to be exercised without breaking the real bin. Production always
 * spawns `process.execPath`, so the plugin needs neither a shell nor a PATH.
 */
function runCliState(root, deadlineMs = CLI_STATE_TIMEOUT_MS) {
  const timeout = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Math.floor(deadlineMs) : CLI_STATE_TIMEOUT_MS
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [cliStateEntry(), 'state', '--json', '--root', root],
      { cwd: PACKAGE_ROOT, timeout, maxBuffer: CLI_STATE_MAX_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null && error !== undefined) {
          const detail = String(stderr || '').trim() || brief(error)
          rejectPromise(new Error(`flow state failed: ${detail}`))
          return
        }
        let envelope
        try {
          envelope = JSON.parse(String(stdout))
        } catch (parseError) {
          rejectPromise(new Error(`flow state returned non-JSON: ${brief(parseError)}`))
          return
        }
        if (envelope === null || typeof envelope !== 'object' || envelope.ok !== true || envelope.data === null || typeof envelope.data !== 'object') {
          rejectPromise(new Error(`flow state returned an error envelope: ${brief(envelope && envelope.error)}`))
          return
        }
        resolvePromise(envelope.data)
      },
    )
  })
}

/** Host-side enrichment the CLI cannot compute (needs host services, not the store). */
/**
 * Spawn `flow aspect list --json` for the panel's aspect-lock card (T-20261112211817).
 *
 * The panel must never read `.agents/aspect-locks/` itself (the boundary
 * T-20261112154725 established): the backend CLI is the only reader. `run` is
 * injectable for tests; a failure is never thrown at the panel, it hides the block.
 */
function runAspectList(root, deadlineMs = ASPECT_LIST_TIMEOUT_MS) {
  const timeout = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Math.floor(deadlineMs) : ASPECT_LIST_TIMEOUT_MS
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [cliStateEntry(), 'aspect', 'list', '--json', '--root', root],
      { cwd: PACKAGE_ROOT, timeout, maxBuffer: ASPECT_LIST_MAX_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null && error !== undefined) {
          rejectPromise(new Error(`flow aspect list failed: ${String(stderr || '').trim() || brief(error)}`))
          return
        }
        let envelope
        try {
          envelope = JSON.parse(String(stdout))
        } catch (parseError) {
          rejectPromise(new Error(`flow aspect list returned non-JSON: ${brief(parseError)}`))
          return
        }
        if (envelope === null || typeof envelope !== 'object' || envelope.ok !== true || envelope.data === null || typeof envelope.data !== 'object') {
          rejectPromise(new Error(`flow aspect list returned an error envelope: ${brief(envelope && envelope.error)}`))
          return
        }
        resolvePromise(envelope.data)
      },
    )
  })
}

/**
 * Normalise `flow aspect list --json` into the panel's `aspects` section, or
 * `undefined` when the CLI is unavailable — the caller then omits the key and
 * every panel hides the whole block (never an error card).
 */
export async function readAspectSection(root, run = runAspectList) {
  let data
  try {
    data = await run(root, ASPECT_LIST_TIMEOUT_MS)
  } catch {
    return undefined
  }
  if (data === null || typeof data !== 'object') return undefined
  const definitions = Array.isArray(data.aspects) ? data.aspects : []
  const titles = new Map()
  for (const definition of definitions) {
    if (definition !== null && typeof definition === 'object' && typeof definition.id === 'string' && typeof definition.title === 'string') {
      titles.set(definition.id, definition.title)
    }
  }
  const locks = Array.isArray(data.locks) ? data.locks : []
  const items = locks
    .filter((lock) => lock !== null && typeof lock === 'object')
    .slice(0, ASPECT_MAX_ITEMS)
    .map((lock) => {
      const owner = lock.owner !== null && typeof lock.owner === 'object' ? lock.owner : {}
      const waiters = Array.isArray(lock.waiters) ? lock.waiters : []
      return {
        aspect: typeof lock.aspect === 'string' ? lock.aspect : '',
        // CLI 的 locks[] 将来可能自带 title（契约已登记）；没有时用 definitions 回填。
        title:
          typeof lock.title === 'string' && lock.title !== ''
            ? lock.title
            : typeof lock.aspect === 'string'
              ? titles.get(lock.aspect) ?? ''
              : '',
        state: typeof lock.state === 'string' ? lock.state : '',
        releasable: lock.releasable === true,
        evidence: typeof lock.evidence === 'string' ? lock.evidence : '',
        reason: typeof lock.reason === 'string' ? lock.reason : '',
        leaseExpiresAt: typeof lock.leaseExpiresAt === 'string' ? lock.leaseExpiresAt : null,
        ttlSeconds: Number.isFinite(lock.ttlSeconds) ? lock.ttlSeconds : null,
        owner: {
          session: typeof owner.session === 'string' ? owner.session : '',
          pid: Number.isFinite(owner.pid) ? owner.pid : null,
          acquired_at: typeof owner.acquired_at === 'string' ? owner.acquired_at : null,
          renewed_at: typeof owner.renewed_at === 'string' ? owner.renewed_at : null,
        },
        files: Array.isArray(lock.files) ? lock.files.filter((file) => typeof file === 'string').slice(0, 10) : [],
        waiters: waiters
          .filter((waiter) => waiter !== null && typeof waiter === 'object' && typeof waiter.session === 'string')
          .slice(0, 10)
          .map((waiter) => ({ session: waiter.session, since: typeof waiter.since === 'string' ? waiter.since : null })),
      }
    })
  const rawCounts = data.counts !== null && typeof data.counts === 'object' ? data.counts : {}
  const countOf = (value, fallback) => (Number.isFinite(value) ? value : fallback)
  // 宿主没有注册表能力时，每条锁自己会带 evidence:'ttl-only'；整段只有全 ttl-only
  // 才标 'ttl-only'，否则至少有一条走注册表判活。
  const livenessEvidence = items.length > 0 && items.every((item) => item.evidence === 'ttl-only') ? 'ttl-only' : 'registry'
  return {
    available: true,
    livenessEvidence,
    source: typeof data.source === 'string' ? data.source : null,
    counts: {
      total: countOf(rawCounts.total, items.length),
      held: countOf(rawCounts.held, items.filter((item) => item.state === 'held').length),
      releasable: countOf(rawCounts.releasable, items.filter((item) => item.releasable === true).length),
      aspects: countOf(rawCounts.aspects, definitions.length),
    },
    items,
  }
}
/**
 * 宿主侧纠正 CLI 的 ttl-only 判定（T-20261112211817）：
 *
 * `flow aspect list` 是独立 CLI 进程，拿不到宿主 `agents` 注册表，所以它的
 * `locks[].evidence` 恒为 `ttl-only`（诚实但会让面板徽标常亮）。宿主有注册表时
 * 可以做一次真实判活：owner 是活会话 → evidence 升级为 `registry`；CLI 因为看到
 * 的是**已退出的 CLI 进程 pid** 而误判 dead/foreign 的，纠正回 held（租约真过期
 * 仍然 expired）。注册表不可用（`liveSessionIds` 返回 null）时保持 CLI 结论。
 */
function reconcileAspectLiveness(ctx, section) {
  if (section === undefined || section === null || typeof section !== 'object') return section
  const live = liveSessionIds(ctx)
  if (live === null || live instanceof Set === false) return section
  const now = Date.now()
  for (const item of section.items) {
    // `foreign` 是**另一台机器**写的锁：本机注册表即使有同名活会话也只说明 id 撞了，
    // 不能证明那台机器的占用方还在。保留 CLI 的 foreign/ttl-only 结论（concurrency 提醒）。
    if (item.state === 'foreign') continue
    const session = item.owner !== null && typeof item.owner === 'object' ? item.owner.session : ''
    if (typeof session !== 'string' || session === '' || live.has(session) === false) continue
    item.evidence = 'registry'
    const leaseMs = item.leaseExpiresAt === null ? NaN : Date.parse(item.leaseExpiresAt)
    if (Number.isFinite(leaseMs) && leaseMs <= now) {
      item.state = 'expired'
      item.releasable = true
    } else if (item.state === 'dead') {
      item.state = 'held'
      item.releasable = false
    }
  }
  if (section.items.length === 0) return section
  section.livenessEvidence = section.items.every((item) => item.evidence === 'ttl-only') ? 'ttl-only' : 'registry'
  return section
}

async function enrichHostState(ctx, payload, root, aspectRun) {
  if (payload === null || typeof payload !== 'object') return payload
  try {
    applyAgentLiveness(ctx, payload)
  } catch {
    // Enrichment must never fail a read.
  }
  try {
    await applyTeamBoard(ctx, payload)
  } catch {
    // Idem.
  }
  try {
    applyHeartbeatVisibility(payload)
  } catch {
    // Idem.
  }
  // aspect 锁状态（T-20261112211817）：数据只能来自 `flow aspect list --json`，
  // 拿不到就**不写这个键**——面板据此整块隐藏，而不是报错/白屏。
  const aspects = reconcileAspectLiveness(ctx, await readAspectSection(root, aspectRun))
  if (aspects !== undefined) payload.aspects = aspects
  return payload
}

/** CLI payload + host enrichment; throws when the CLI is unavailable. */
export async function readStateViaCliEnriched(ctx, root, run = runCliState, aspectRun = runAspectList) {
  const payload = await run(root)
  // A runner that answers with a non-object is as unusable as a failed spawn:
  // the caller must fall back to the in-process read instead of handing the
  // panel an empty payload.
  if (payload === null || typeof payload !== 'object') {
    throw new Error('flow state returned a non-object payload')
  }
  payload.readPath = 'cli'
  return await enrichHostState(ctx, payload, root, aspectRun)
}

/** Mark one in-process payload as the degraded path (never mutates a null). */
export function markDegraded(payload, error) {
  if (payload === null || typeof payload !== 'object') return payload
  payload.readPath = 'direct'
  payload.degraded = true
  payload.degradedReason = `cli-unavailable: ${brief(error)}`.slice(0, 300)
  return payload
}

/**
 * The TUI panel's read path: CLI contract first, in-process read-only fallback.
 *
 * A CLI failure is not an error for the panel — it is a *degraded* state the
 * panel labels. Only when the fallback fails too does the legacy error shape
 * come back, still flagged `degraded` so the panel can say `直连失败`.
 */
export function cliPanelStateReader(ctx, options = {}) {
  const run = typeof options.runCliState === 'function' ? options.runCliState : runCliState
  return async function readPanelState(cwd) {
    let root
    try {
      root = await canonicalRoot(typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd())
      return await readStateViaCliEnriched(ctx, root, run)
    } catch (cliError) {
      try {
        return markDegraded(await panelStateReader(ctx)(cwd), cliError)
      } catch (fallbackError) {
        return {
          ok: false,
          error: brief(fallbackError),
          readPath: 'direct',
          degraded: true,
          degradedReason: `cli-unavailable: ${brief(cliError)}`.slice(0, 300),
        }
      }
    }
  }
}


/**
 * Seam-shaped reader for the HTTP route: `(request, {deadlineMs}) => Promise<result>`,
 * where `result` is the `{ok:true,payload}` | `{ok:false,code,message}` union
 * `collectPanelState` already understands.
 *
 * Wired through the read seam of lib/host/state.mjs (T-20261112202457) by
 * `makeStateRoute`; the production mount passes no injection, route-level tests
 * inject a failing runner to exercise the degraded path.
 *
 * Budget: the CLI gets at most 45% of `deadlineMs` (capped at 900 ms); the fallback
 * gets the remaining budget (`stateSnapshot` honours it), so the route's total stays
 * inside the unchanged 1800 ms contract.
 * Without an injected `fallbackSnapshot` the fallback is the legacy in-process
 * `panelStateReader` (its own worker deadline applies); production wiring must pass
 * `stateSnapshot` so the fallback honours the remaining budget.
 */
export function cliStateSnapshotReader(ctx, options = {}) {
  const run = typeof options.runCliState === 'function' ? options.runCliState : runCliState
  const aspectRun = typeof options.runAspectList === 'function' ? options.runAspectList : runAspectList
  const fallbackSnapshot = typeof options.fallbackSnapshot === 'function'
    ? options.fallbackSnapshot
    : async (request) => {
        const direct = await panelStateReader(ctx)(request.root)
        if (direct === null || typeof direct !== 'object') return null
        return { ok: true, payload: direct }
      }
  return async function readSnapshot(request, context = {}) {
    const root = request !== null && typeof request === 'object' && typeof request.root === 'string' ? request.root : ''
    const deadlineMs =
      Number.isFinite(context.deadlineMs) && context.deadlineMs > 0 ? context.deadlineMs : CLI_STATE_TIMEOUT_MS
    const started = Date.now()
    const cliBudget = Math.max(250, Math.min(900, Math.floor(deadlineMs * 0.45)))
    try {
      const payload = await run(root, cliBudget)
      if (payload === null || typeof payload !== 'object') {
        throw new Error('flow state returned a non-object payload')
      }
      payload.readPath = 'cli'
      const enriched = await enrichHostState(ctx, payload, root, aspectRun)
      /* T-20261114143805：CLI 口径拿不到 mount config；契约没写 dispatch.auto 时，
         用宿主 mount 的实际 auto 值补齐，避免 settings 恒 degraded。契约有键时
         CLI 已给出 source='project'，保持 project 优先。 */
      const mountAuto = request !== null && request !== undefined && request.settings !== undefined
        ? request.settings.autoDispatch
        : undefined
      const current = enriched !== null && typeof enriched === 'object' && enriched.settings !== undefined
        ? enriched.settings.autoDispatch
        : undefined
      if (typeof mountAuto === 'boolean' && current !== undefined && current !== null && current.source !== 'project') {
        enriched.settings.autoDispatch = { ...current, value: mountAuto, source: 'settings', writable: true, degraded: false }
      }
      return { ok: true, payload: enriched }
    } catch (error) {
      const remaining = Math.max(200, deadlineMs - (Date.now() - started))
      const fallback = await fallbackSnapshot(request, { deadlineMs: remaining })
      if (fallback === null || typeof fallback !== 'object') {
        return { ok: false, code: 'state-cli-unavailable', message: `cli-unavailable: ${brief(error)}` }
      }
      if (fallback.ok === true && fallback.payload !== null && typeof fallback.payload === 'object') {
        markDegraded(fallback.payload, error)
      }
      return fallback
    }
  }
}
/**
 * The production `/api/project-flow/state` handler: CLI contract first, in-process
 * fallback on failure, all inside the unchanged worker deadline.
 *
 * Exported (rather than inlined in `apply`) so route-level tests can inject a
 * failing CLI runner without stubbing the filesystem or the process:
 *
 *   const handler = makeStateRoute(ctx, { runCliState: async () => { throw ... } })
 *
 * Production calls `makeStateRoute(ctx)` — no injection, real `flow state --json`.
 */
export function makeStateRoute(ctx, options = {}) {
  const input = options !== null && typeof options === 'object' ? options : {}
  const readSnapshot = cliStateSnapshotReader(ctx, {
    ...(typeof input.runCliState === 'function' ? { runCliState: input.runCliState } : {}),
    // The fallback is the seam's own default read, so it honours the *remaining*
    // budget instead of starting another full 1800 ms worker deadline.
    fallbackSnapshot: (request, context) => stateSnapshot(ctx, request, context),
  })
  return function stateRouteHandler(scope, request, response) {
    return handleState(scope, request, response, {
      readSnapshot,
      deadlineMs: STATE_DEADLINE_MS,
      ...(input.mountSettings === undefined ? {} : { mountSettings: input.mountSettings }),
    })
  }
}
// ------------------------------------------------------------------- tools
//
// Three model-facing tools over the same lib/core.mjs writer the CLI uses. They
// are declared as plain objects (this package has no node_modules resolution
// for @deepseek-ai/dsh-tools); the registry accepts
// {name, description, parameters:<JSON Schema>, output:{schema, render},
//  isConcurrencySafe, timeoutMs, execute}. Root resolution is shared with the
// endpoint: explicit arg, then the session working directory, then session.cwd.
//
// The module tools (flow_exp / flow_task / flow_gate) are defined once — in
// lib/tools/{experiments,tasks,gates}.mjs — and mounted by the sub-plugin
// entries (experiments.js / tasks.js / gates.js), so this file neither imports
// nor redefines them.

// Tool plumbing lives in lib/plugin/shared.mjs (root/id resolution, the store
// probe, field whitelists, caps and timeouts) and lib/plugin/mount.mjs (service
// lookup, effect registration, core-warning wrapper); the sub-plugins import
// the same two modules, so the rules exist once.

function mountJsonRoute(ctx, path, label, handler) {
  const route = {
    kind: 'exact',
    path,
    handler: (request, response) => {
      Promise.resolve()
        .then(() => handler(ctx, request, response))
        .catch((error) => {
          try {
            if (response.headersSent) {
              response.destroy()
              return
            }
            sendError(response, 500, 'internal', brief(error))
          } catch {
            // The socket is already gone; nothing left to report to.
          }
        })
    },
  }

  /* Routes mount through the optional-service plumbing, not a static entry
     dependency: the web/desktop host provides `webServer`, the TUI host never
     does. Before 2026-11-09 this file declared `inject = ['webServer']`, so the
     whole entry (tools, skills, guards, capture, heartbeat) was dead in the
     TUI. `provide` defers until the service appears and stays a no-op when it
     never does — the two hosts now share one entry with one behaviour. */
  provide(ctx, 'webServer', label, (scoped) => {
    const webServer = service(scoped, 'webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') return () => {}
    let dispose
    try {
      dispose = webServer.register(route)
    } catch (error) {
      warnMount('route "' + label + '" 注册失败：' + brief(error), scoped)
      return () => {}
    }
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // Disposal must never throw into the host.
      }
    }
  })
}

function safeResolve(label, fn, fallback) {
  try {
    return fn()
  } catch (error) {
    warnMount(label + ': resolution failed: ' + brief(error))
    return fallback
  }
}

export function apply(ctx, config) {
  // `apply` may run again in a long-lived host: drop diagnostics from the
  // previous mount so a successful re-apply never reports stale failures. A
  // still-broken core re-adds its message every time.
  mountWarnings.length = 0
  // 唯一的网关用途：启动时探测 core 是否可加载并给出可读降级文案。
  // 正常读写路径全部经 lib/backend/api.mjs；coreModule / requireCore 已无消费者。
  if (coreAvailable() === false) warnMount(coreUnavailableMessage(), ctx)
  // 2026-11-11 用户口径：**取消"每句话都是任务"**。捕获改为显式 opt-in
  // （`config.capture: true` 才开），默认不建卡、不做捕获——任务由主会话分析后
  // 用 flow_task add 主动创建，插件只负责派工与流转。
  const captureEnabled = isPlainObject(config) === true && config.capture === true
  const settings = {
    heartbeatGate: heartbeatGateEnabled(config),
    claims: claimsGateEnabled(config),
    backupReminder: backupReminderEnabled(config),
    // 消息卡自动收口窗口（小时；0=关闭）：config.tasks.autoSweepHours
    autoSweepHours: autoSweepHoursOf(config),
    capture: captureEnabled,
    enforce: enforceEnabled(config),
    // `single` today (one role); P3 flips the default to `team` once the plugin
    // actually dispatches analyzer/implementer/reviewer work.
    actorMode: safeResolve('actor mode', () => resolveActorMode(config, ctx), 'single'),
    boardMode: safeResolve('board mode', () => resolveBoardMode(config, ctx), 'local'),
    // 捕获即派工（2026-11-11；T-20261113160505 起默认关）：只有 mount config 显式
    // `dispatch.auto: true` 才开，宿主没有 subagents 服务时自动跳过。注意
    // `.agents/flow/flow.json` 的 dispatch 段对插件无效（那里没有消费点）。
    allowMainDispatch: allowMainDispatchOf(config),
    autoDispatch: autoDispatchEnabled(config),
    dispatchProvider: dispatchProvider(config),
    // Per-mount dedupe for §5.2 ① (a re-apply restores the team tools until the
    // new mount restricts again; a module-level set would skip that).
    restrictedAgents: new WeakSet(),
  }
  /* T-20261118：三态模式唯一真源（lib/modes/index.mjs）→ 工具面清单。 */
  const modeRoot = safeResolve('mode root', () => {
    const withStore = (candidate) => {
      if (typeof candidate !== 'string' || candidate === '') return false
      let dir = candidate
      for (let i = 0; i < 6; i += 1) {
        if (fs.existsSync(dir + '/.agents/flow') || fs.existsSync(dir + '/.agents/tasks')) return true
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
      }
      return false
    }
    const candidates = []
    // 2) workingDirectory (may need a session argument; only accept a string)
    try {
      const dir = ctx.get('workingDirectory')
      const value = typeof dir?.get === 'function' ? dir.get() : undefined
      if (typeof value === 'string' && value !== '') candidates.push({ root: value, from: 'workingDirectory' })
    } catch { /* needs session argument */ }
    // 1) session cwd from live agents (host get() without a session argument throws)
    try {
      const agents = ctx.get('agents')
      const list = typeof agents?.list === 'function' ? agents.list() : []
      for (const agent of Array.isArray(list) ? list : []) {
        if (typeof agent?.session?.cwd === 'string' && agent.session.cwd !== '') candidates.push({ root: agent.session.cwd, from: 'agents.list' })
      }
    } catch { /* no agents */ }
    const hit = candidates.find((item) => withStore(item.root)) ?? candidates[0]
    if (hit !== undefined) return hit.root
    return process.cwd()
  }, process.cwd())
  const modeRootFrom = (() => {
    try {
      const agents = ctx.get('agents')
      const list = typeof agents?.list === 'function' ? agents.list() : []
      if (Array.isArray(list) && list.some((agent) => agent?.session?.cwd === modeRoot)) return 'agents.list'
      const dir = ctx.get('workingDirectory')
      if (typeof dir?.get === 'function' && dir.get() === modeRoot) return 'workingDirectory'
    } catch { /* ignore */ }
    return 'process.cwd'
  })()
  settings.pluginMode = safeResolve('plugin mode', () => resolvePluginMode({ root: modeRoot }), { mode: 'multi', source: 'fallback', capabilities: { canWrite: true, canGate: true, canDispatch: true, toolSurface: 'full' } })
  settings.toolSurface = surfaceOf(settings.pluginMode)
  /* 诊断不依赖目标 root：插件目录 + 宿主日志 + tmpdir 三路，任一路可用。 */
  const inTest = process.env.NODE_TEST_CONTEXT !== undefined || String(process.env.NODE_OPTIONS ?? '').includes('--test')
  const debugEnabled = process.env.PF_MODE_DEBUG === '1' || inTest === false
  const debugPayload = { version: 'mode-debug-v2', root: modeRoot, rootFrom: modeRootFrom, mode: settings.pluginMode?.mode, source: settings.pluginMode?.source, capabilities: settings.pluginMode?.capabilities, at: new Date().toISOString() }
  const debugLine = '[project-flow] mode-debug ' + JSON.stringify(debugPayload)
  if (debugEnabled) { try { if (typeof ctx.logger?.info === 'function') ctx.logger.info(debugLine) } catch { /* logging is best-effort */ } }
  if (debugEnabled && inTest === false) {
    try {
      const pluginRoot = path.dirname(fileURLToPath(import.meta.url))
      const dir = path.join(pluginRoot, '.agents/flow')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'mode-debug.json'), JSON.stringify(debugPayload, null, 2) + '\n')
    } catch { /* diagnostic only */ }
  }
  if (debugEnabled) {
    try {
      fs.writeFileSync(path.join(os.tmpdir(), 'project-flow-mode-debug.json'), JSON.stringify(debugPayload, null, 2) + '\n')
    } catch { /* diagnostic only */ }
  }
  const captureState = captureEnabled ? createCaptureState() : null
  /* The tool handlers need the same state for `capture` diagnostics; null when
     capture is off (the status block then reports capture:null). */
  settings.captureState = captureState

  // The state read pool: one per apply, disposed with the effect that owns it.
  // A re-apply therefore kills the previous children instead of leaking them,
  // and the first poll finds a pre-warmed child (~fork cost off the request).
  const previousPool = statePoolOf(ctx)
  const pool = new StateWorkerPool()
  STATE_POOLS.set(ctx, pool)
  try {
    if (previousPool !== undefined) previousPool.dispose()
  } catch {
    // A broken previous pool must not block the new mount.
  }
  try {
    ctx.effect(() => {
      pool.ensureWarm()
      return () => {
        pool.dispose()
        if (statePoolOf(ctx) === pool) STATE_POOLS.delete(ctx)
      }
    }, 'project-flow: state worker')
  } catch (error) {
    warnMount(`state worker: registration failed: ${brief(error)}`, ctx)
  }

  // Hooks the session surface needs but must not import (cycle-free split):
  // P2 tool restriction and the Team-board caller cache stay in this entry.
  const sessionHooks = { restrict: restrictMainSessionTools, rememberCaller: rememberTeamCaller }
  // T-20261112154725：web 路由先读后端 CLI 契约（`flow state --json`），CLI 不可用时用
  // 剩余预算做进程内只读兜底并标 degraded；总预算仍是 STATE_DEADLINE_MS。
  mountJsonRoute(
    ctx,
    ROUTE_PATH,
    'state route',
    makeStateRoute(ctx, { mountSettings: { autoDispatch: settings.autoDispatch } }),
  )
  mountJsonRoute(ctx, INIT_ROUTE_PATH, 'init route', handleInit)
  mountJsonRoute(ctx, GATE_ROUTE_PATH, 'gate route', handleGate)
  mountJsonRoute(ctx, CONFIG_ROUTE_PATH, 'config route', handleConfig)
  mountJsonRoute(ctx, DECISION_ANSWER_ROUTE_PATH, 'decision answer route', handleDecisionAnswer)
  mountJsonRoute(ctx, INSTRUCTION_ROUTE_PATH, 'instruction route', handleInstruction)
  mountJsonRoute(ctx, INSTRUCTION_ACK_ROUTE_PATH, 'instruction ack route', handleInstructionAck)

  /* T-20261114144117 / 2026-11-18：pf-worker/pf-lead 程序化注册。
     根因：入口刻意不声明静态 inject，apply 时 agentPresets 往往尚未就绪；
     旧代码 ctx.get('agentPresets') 为 undefined 就**静默整块跳过**，于是注册从未发生、
     preset-source.json 永不落盘，会话恢复时 preset 解析不到 →「当前插件对应的 Agent 不可用」。
     修法：用 ctx.inject(['agentPresets']) 延迟到服务就绪再注册；拿不到也写证据文件。 */
  const writePresetEvidence = (payload, presetCtx = ctx) => {
    try {
      const dir = presetCtx.get('workingDirectory')
      const root = typeof dir?.get === 'function' ? dir.get() : process.cwd()
      if (typeof root !== 'string' || root === '') return
      fs.mkdirSync(root + '/.agents/flow', { recursive: true })
      fs.writeFileSync(root + '/.agents/flow/preset-source.json', JSON.stringify({ ...payload, at: new Date().toISOString() }, null, 2) + '\n')
    } catch { /* evidence file is best-effort */ }
  }
  const registerPresets = (presetCtx) => {
    const presetRegistry = presetCtx !== null && typeof presetCtx.get === 'function' ? presetCtx.get('agentPresets') : undefined
    if (presetRegistry === null || presetRegistry === undefined || typeof presetRegistry.register !== 'function') {
      /* 可选服务缺失（纯测试宿主 / 无预设宿主）不是故障：不 warn、不写证据，避免污染心跳等正常路径。 */
      return
    }
    presetCtx.effect(() => {
      let dispose
      ;(async () => {
        try {
          const resolved = await resolvePresetRowsAsync(presetCtx, presetRegistry)
          const skillsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills')
          const rolePresets = buildRolePresets(resolved === null ? null : resolved.rows, skillsDir)
          if (rolePresets === null) {
            warnMount('pf-* presets skipped: 未找到标准预设定义（loader/registry/disk 均不可用），已跳过注册', presetCtx)
            writePresetEvidence({ source: null, file: null, reason: 'standard preset rows unavailable' }, presetCtx)
            return
          }
          const line = resolved.source === 'disk'
            ? 'preset source=disk file=' + resolved.file
            : resolved.source === 'registry'
              ? 'preset source=registry document=standard'
              : 'preset source=loader'
          try { if (typeof presetCtx.logger?.info === 'function') presetCtx.logger.info(line) } catch { /* best-effort */ }
          for (const warning of resolved.warnings ?? []) warnMount(warning, presetCtx)
          writePresetEvidence({ source: resolved.source, file: resolved.file ?? null, warnings: resolved.warnings?.length ? resolved.warnings : undefined }, presetCtx)
          const ROLE_META = {
            'pf-lead': ['Project Flow Lead', 90, 'lead: 建卡/派工/裁决/收口；无 bash/run_code/写'],
            'pf-analyzer': ['Project Flow Analyzer', 91, 'analyzer: 只读分析；无写/无 shell/无 gate'],
            'pf-implementer': ['Project Flow Implementer', 92, 'implementer: 读写+测试；禁 push、禁 flow_decision'],
            'pf-reviewer': ['Project Flow Reviewer', 93, 'reviewer: 只读审查；无写/无 shell/无 gate'],
            'pf-worker': ['Project Flow Worker (alias)', 94, 'pf-implementer 的别名，保留一个版本周期'],
          }
          const disposers = []
          for (const [id, [name, order, description]] of Object.entries(ROLE_META)) {
            try {
              const disposeOne = await presetRegistry.register({ id, name, description, order, plugins: rolePresets[id] })
              if (typeof disposeOne === 'function') disposers.push(disposeOne)
            } catch (error) {
              warnMount(id + ' preset registration failed: ' + brief(error), presetCtx)
            }
          }
          dispose = () => { for (const item of disposers) { try { if (typeof item === 'function') Promise.resolve(item()).catch(() => {}) } catch { /* unload-safe */ } } }

          dispose = () => {
            if (typeof workerDispose === 'function') Promise.resolve(workerDispose()).catch(() => {})
            if (typeof leadDispose === 'function') Promise.resolve(leadDispose()).catch(() => {})
          }
        } catch (error) {
          warnMount('pf-worker preset registration failed: ' + brief(error), presetCtx)
          writePresetEvidence({ source: null, file: null, reason: 'registration failed: ' + brief(error) }, presetCtx)
        }
      })()
      return () => {
        if (typeof dispose === 'function') Promise.resolve(dispose()).catch(() => {})
      }
    })
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['agentPresets'], (scopeCtx) => registerPresets(scopeCtx))
    else registerPresets(ctx)
  } catch (error) {
    warnMount('pf-worker/pf-lead skipped: ctx.inject failed: ' + brief(error), ctx)
  }

  // Optional services: a host without tools/skills/systemPrompt (or a plain
  // test double) must still get the endpoints. Never let one of these take the
  // plugin down.
  try {
    registerTools(ctx, settings)
  registerToolDefinitions(ctx, {
    label: 'project-flow: testing tools',
    build: () => filterToolsBySurface(settings.toolSurface, [buildRunTestsTool(), buildGitReadTool(), buildEditUnitTool(), buildFlowNewTool(), buildFlowDoneTool(), buildFlowListTool(), buildMemoryRecallTool(ctx), buildMemoryRememberTool(ctx)]),
  })
  } catch (error) {
    warnMount(`tools: registration failed: ${brief(error)}`, ctx)
  }
  try {
    registerSkills(ctx)
  } catch (error) {
    warnMount(`skills: registration failed: ${brief(error)}`, ctx)
  }
  try {
    registerDisciplineSection(ctx)
  } catch (error) {
    warnMount(`system prompt: registration failed: ${brief(error)}`, ctx)
  }
  try {
    registerTurnReminder(ctx, captureState, settings, sessionHooks)
  } catch (error) {
    warnMount(`turn reminder: registration failed: ${brief(error)}`, ctx)
  }
  try {
    registerHeartbeatKeepalive(ctx, captureState, settings)
  } catch (error) {
    warnMount(`heartbeat keepalive: registration failed: ${brief(error)}`, ctx)
  }
  try {
    registerAgentCreated(ctx, captureState, settings, sessionHooks)
  } catch (error) {
    warnMount(`capture/enforce: registration failed: ${brief(error)}`, ctx)
  }
  // 重启补偿扫描（T-20261115102534-02）：宿主重启后卡在 working 阶段的卡不会再有
  // `subagent/end` 收口事件，挂载后延时跑一次，把「没人还在干」的卡重新派工。
  // 默认 5 秒（config.dispatch.resumeDelaySeconds / PROJECT_FLOW_RESUME_SCAN_DELAY_MS 可调）；
  // 关自动派工的项目只做诊断、不写台账；失败只记 mount warning，绝不挡挂载。
  try {
    registerResumeScan(ctx, { config })
  } catch (error) {
    warnMount(`resume scan: registration failed: ${brief(error)}`, ctx)
  }
  // Lifecycle close is independent of `capture`: see registerAgentDisposed.
  try {
    registerAgentDisposed(ctx)
  } catch (error) {
    warnMount(`agent disposed: registration failed: ${brief(error)}`, ctx)
  }
  try {
    registerToolTrace(ctx)
  } catch (error) {
    warnMount(`tool trace 注册失败：${error && error.message}`)
  }
  // Session identity/status observers (agent status, subagent runs, title
  // events, workspace archive set): independent of `capture` as well.
  try {
    registerHeartbeatSessionHooks(ctx)
  } catch (error) {
    warnMount(`heartbeat session hooks: registration failed: ${brief(error)}`, ctx)
  }
}