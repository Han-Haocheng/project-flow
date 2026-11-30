import { filterToolsBySurface } from './surface.mjs'
// project-flow — Host model-facing tools: the status/heartbeat/decision tool
// definitions and their registration (the same mount plumbing the module
// sub-plugins use). Split out of index.js so the tool surface has its own write
// region (docs/module-boundaries.md).

import { fork } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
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
} from '../../core/entry/state.mjs'
import { contract as backendContract, decisions, heartbeats, tasks as taskApi } from '../../core/entry/backend.mjs'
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
import { STAGE_ZH, actorForEdge, edgeOf, nextStages } from '../../core/entry/state.mjs'
import { readTeamBoard, reconcileLinks, teamStatusOf } from '../../core/entry/state.mjs'
import { buildDefinition as buildSubtaskDefinition } from '../tools/subtasks.mjs'
import { answerDecisionAndApply, applyVetoAnswer, vetoSubtask, vetoTask } from '../../core/entry/state.mjs'
import { commandNameOf, parseCommand } from '../../core/entry/dispatch.mjs'
import {
  buildStatusBlock,
  createCaptureState,
  flushCapture,
  noteCaptureGate,
  recordPreStep,
  stackTop,
  textOfContent,
} from '../../core/entry/state.mjs'
import {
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
  claimsGuardReason,
  heartbeatGateEnabled,
  heartbeatGuardReason,
  heartbeatRootOf,
  registerAgentCreated,
  registerAgentDisposed,
  registerDisciplineSection,
  registerHeartbeatKeepalive,
  registerTurnReminder,
  requireSession,
  rootSessionVerdict,
  sessionLiveProbe,
  sessionIdOf,
  usableSessionId,
  ROOT_SESSION_DECISION_ONLY,
  ROOT_SESSION_HEARTBEAT_ONLY,
} from './session.mjs'
import { handleGate, handleInit } from './routes.mjs'
import { rememberTeamCaller, teamStatusFor } from './team.mjs'
import {
  DISPATCH_TOOL_DENY,
  TEAM_TOOL_DENY,
  enforceEnabled,
  enforceGuardReason,
  resolveActorMode,
  resolveBoardMode,
  restrictMainSessionTools,
  roleSurfaceReason,
} from './enforce.mjs'
import { guardToolCall } from './mode-runtime.mjs'
import { listIntents } from '../../core/entry/records.mjs'
import {
  STATE_POOLS,
  StateWorkerPool,
  handleState,
  panelStateReader,
  statePoolOf,
} from './state.mjs'


// ---------------------------------------------------------------- decisions
//
// One decision record stays `open` until the user answers it. The tool below is
// the model-side writer; packages/cli/bin/flow.mjs drives the same lib/core.mjs API, and the
// per-turn reminder only reads it.


/** The turn of this session's heartbeat record; `null` when it cannot be read. */
export function decisionTurnOf(root, contract, session) {
  if (typeof session !== 'string' || session === '') return null
  try {
    if (typeof heartbeats.heartbeatStatus !== 'function') return null
    const status = heartbeats.heartbeatStatus(root, contract, session)
    const record = isPlainObject(status) ? status.record : null
    return isPlainObject(record) && Number.isInteger(record.turn) ? record.turn : null
  } catch {
    return null
  }
}

/** One `choice` option, restricted to the three fields the tool schema accepts. */
export function decisionOptionInput(option) {
  if (isPlainObject(option) === false) throw new Error('flow_decision ask: every option needs id, label and impact')
  if (typeof option.id !== 'string' || typeof option.label !== 'string' || typeof option.impact !== 'string') {
    throw new Error('flow_decision ask: every option needs id, label and impact')
  }
  return { id: option.id, label: option.label, impact: option.impact }
}

/**
 * The lib/core.mjs `addDecision` input of one ask. `asked_session` (this session)
 * and `asked_turn` (its heartbeat turn) are the ledger's provenance: they let the
 * reminder say how many turns an item has been waiting. The turn is written only
 * when it is a real integer; the session is written regardless.
 */
export function decisionAskInput(args, root, contract, session) {
  const kind = typeof args.kind === 'string' ? args.kind.trim() : ''
  if (kind === '') throw new Error('flow_decision ask requires kind: choice, approval or input')
  if (typeof args.rationale !== 'string' || args.rationale.trim() === '') {
    throw new Error('flow_decision ask requires rationale: say why the user must decide now')
  }
  const input = { question: args.question, kind, rationale: args.rationale }
  if (Array.isArray(args.options)) input.options = args.options.map(decisionOptionInput)
  const recommendation =
    typeof args.recommendation === 'string' && args.recommendation.trim() !== '' ? args.recommendation.trim() : ''
  if (recommendation !== '') input.recommendation = recommendation
  // An approval asked without a recommendation recommends approve; a session that
  // wants the user to reject passes recommendation: 'reject' explicitly.
  else if (kind === 'approval') input.recommendation = 'approve'
  if (args.default !== undefined && args.default !== null) input.default = args.default
  for (const name of ['blocks', 'affects']) {
    if (Array.isArray(args[name])) input[name] = args[name]
  }
  if (typeof args.supersedes === 'string' && args.supersedes.trim() !== '') input.supersedes = args.supersedes.trim()
  if (typeof args.scope === 'string' && args.scope.trim() !== '') input.scope = args.scope.trim()
  if (typeof args.gate === 'string' && args.gate.trim() !== '') input.gate = args.gate.trim()
  input.asked_session = session
  const turn = decisionTurnOf(root, contract, session)
  if (turn !== null) input.asked_turn = turn
  return input
}

export function buildToolDefinitions(deps, settings) {
  const { ctx, toolRoot } = deps
  const definitions = [
    /* P4: the subtask tool lives in lib/tools/subtasks.mjs (same definition
       shape as the sub-plugin tools) and is mounted with this entry so guard
       rule 5 (parent in an implementation stage) becomes reachable. */
    buildSubtaskDefinition(deps, settings),
    {
      name: 'flow_veto',
      description:
        'Record an analysis-phase veto. `action:"veto"` + `target:"task"` (default) keeps the task in analyzing but creates a flow_decision with exactly two choices — modify (re-queue to queued-analysis) or delete (complete it, then the normal 7-day archive rule applies) — and points the task\'s `decision` at it. `target:"subtask"` is self-decided by the session: the child is completed (never deleted), `[removed] <reason>` is appended to its notes, and the parent gets one notes line. `action:"answer"` applies the user\'s `choice` (modify|delete), closes the decision, and keeps the veto history.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['veto', 'answer'] },
          target: { type: 'string', enum: ['task', 'subtask'], description: 'veto: which kind of task is vetoed (default task).' },
          root: ROOT_PROPERTY,
          id: { type: 'string', description: 'The task id (main task or subtask).' },
          reason: { type: 'string', description: 'veto: why analysis rejects it (required).' },
          choice: { type: 'string', enum: ['modify', 'delete'], description: 'answer: the user\'s choice.' },
        },
        required: ['action', 'id'],
        additionalProperties: false,
      },
      output: toolOutput('flow_veto'),
      isConcurrencySafe: false,
      timeoutMs: WRITE_TIMEOUT_MS,
      async execute(args, exec) {
        const root = toolRoot(ctx, args, exec)
        requireStore(root)
        const { contract } = backendContract.loadContract(root)
        const action = typeof args.action === 'string' ? args.action : ''
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (id === '') throw new Error('flow_veto requires id')
        if (action === 'veto') {
          const target = typeof args.target === 'string' ? args.target : 'task'
          if (target === 'subtask') return { root, ...vetoSubtask(root, contract, { taskId: id, reason: args.reason }) }
          // The veto decision belongs to this session: only its own reminder
          // shows it, and session archival removes it.
          const session = usableSessionId(sessionIdOf(exec) ?? '')
          return { root, ...vetoTask(root, contract, { taskId: id, reason: args.reason, asked_session: session }) }
        }
        if (action === 'answer') return { root, ...applyVetoAnswer(root, contract, { taskId: id, choice: args.choice }) }
        throw new Error(`unknown flow_veto action: ${String(action)}`)
      },
    },
    {
      name: 'flow_status',
      description:
        'Report the project flow ledger: contract source, experiment and task totals, and gate definitions with their last result. Read-only. Works with the .agents/flow store; an uninitialized workspace reports empty totals.',
      parameters: { type: 'object', properties: { root: ROOT_PROPERTY }, required: [], additionalProperties: false },
      output: toolOutput('flow_status'),
      isConcurrencySafe: true,
      timeoutMs: 15_000,
      async execute(args, exec) {
        const root = toolRoot(ctx, args, exec)
        const mode = settings !== null && typeof settings === 'object' ? settings.pluginMode : undefined
        /* 未初始化：只保留 flow_status，返回可读下一步，且不读/不写任何记录。 */
        if (mode !== null && typeof mode === 'object' && mode.mode === 'uninitialized') {
          return { ok: true, mode: 'uninitialized', root, next: typeof mode.reason === 'string' ? mode.reason : '先运行 node packages/cli/bin/flow.mjs init' }
        }
        const loaded = backendContract.loadContract(root)
        const state = backendContract.readStoreState(root, loaded.contract)
        const experiments = state.experiments
        const tasks = state.tasks
        const result = {
          root,
          store: hasStore(root),
          contract: { source: loaded.source, schema: loaded.contract.schema, name: loaded.contract.name },
          experiments: { total: experiments.counts.total, counts: experiments.counts },
          tasks: { total: tasks.counts.total, counts: tasks.counts },
          gates: (Array.isArray(state.gates.items) ? state.gates.items : []).map((gate) => ({
            id: gate.id,
            ok: gate.lastRun === null || gate.lastRun === undefined ? null : gate.lastRun.ok === true,
            at: gate.lastRun === null || gate.lastRun === undefined ? null : gate.lastRun.started_at,
          })),
        }
        /* 未完成的 saga intent（T-20261112183138-02）：多步写崩在中间的唯一线索。
           只报 open（收口的没有"待处理"含义），读失败不影响状态本身。 */
        try {
          const intents = listIntents(root, loaded.contract, { state: 'open', limit: 5 })
          result.intents = {
            open: intents.counts.open,
            items: intents.items.map((item) => ({
              id: item.id,
              kind: item.kind,
              target: item.target,
              missing: item.missing,
              updated_at: item.updated_at,
            })),
          }
        } catch (error) {
          warnMount(`intents unavailable: ${brief(error)}`, ctx)
        }
        // §9 status block (P1). Same shape the CLI `--json` envelope carries:
        // stack / counts / team / unfinished + the §6.3 recentCaptured escape hatch.
        if (captureEnabled(settings)) {
          try {
            const team = await teamStatusFor(ctx, exec.agent, root)
            Object.assign(result, buildStatusBlock({ listTasks: taskApi.listTasks }, root, loaded.contract, team, settings.captureState))
          } catch (error) {
            warnMount(`status block unavailable: ${brief(error)}`, ctx)
          }
        }
        return result
      },
    },
    {
      name: 'flow_heartbeat',
      description:
        'Main-session work heartbeat for the project ledger. The plugin owns the lifecycle: it opens the heartbeat automatically on `agent/created` (goal/default task/claims come from the task stack top) and closes it on `agent/disposed`, so a session cannot start or end one. A session only refreshes what it knows: update goal/task/claims/last_action/status. list and status read the section. `update` writes this session\'s record and is served to main sessions only (a delegated child reports progress in its final message); list/status/gc/rm work in any session. gc reclaims legacy/ended records (dryRun/olderThanHours) and rm deletes one session\'s record outright; both are ledger maintenance and never touch this session\'s lifecycle. A human can still open or close one by hand with the CLI (`flow heartbeat start|end`) as an escape hatch. The ledger lives in the project main worktree, even when the current session runs in a linked worktree. Writes require a .agents/flow store.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['update', 'list', 'status', 'gc', 'rm'],
            description: 'update refreshes this session\'s heartbeat; list/status read the section; gc reclaims legacy/ended records, rm deletes one session\'s record. The lifecycle (start/end) belongs to the plugin.',
          },
          root: ROOT_PROPERTY,
          goal: { type: 'string', description: 'What this turn works on. start defaults it to the current task title.' },
          task: {
            type: 'string',
            description: 'Task id this session works on; defaults to the session active/draft task.',
          },
          claims: {
            type: 'array',
            items: { type: 'string' },
            description: 'Files or directories this session writes exclusively; other sessions stay out of them.',
          },
          last_action: { type: 'string', description: 'Latest action, shown on the panel heartbeat line.' },
          note: { type: 'string', description: 'Free note; folded into last_action on start/end.' },
          status: {
            type: 'string',
            enum: ['working', 'idle', 'waiting'],
            description: 'update only: working keeps the turn open, idle parks the heartbeat, waiting marks a turn-closed session whose subagents still run.',
          },
          session: {
            type: 'string',
            description: 'rm only: heartbeat session id to delete outright (defaults to this session; matches CLI flow heartbeat rm <session>).',
          },
          dryRun: {
            type: 'boolean',
            description: 'gc only: report what would be removed without deleting it (matches CLI --dry-run).',
          },
          olderThanHours: {
            type: 'integer',
            description: 'gc only: also reclaim records that ended more than N hours ago (matches CLI --older-than-hours).',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput('flow_heartbeat'),
      isConcurrencySafe: false,
      timeoutMs: WRITE_TIMEOUT_MS,
      async execute(args, exec) {
        const workspace = toolRoot(ctx, args, exec)
        const action = args.action
        // The heartbeat ledger belongs to the project's main worktree, so a
        // session running in a linked worktree reads and writes the same files.
        const heartbeat = heartbeatRootOf(workspace)
        const root = heartbeat.root

        if (action === 'list') {
          const warnings = []
          if (heartbeat.degraded === true) {
            warnings.push(`heartbeat-root-degraded: ${heartbeat.reason || root}`)
          }
          const store = hasStore(root)
          if (coreAvailable() === false || store === false) {
            if (coreAvailable() === false) warnings.push(coreUnavailableMessage())
            return {
              root,
              workspace,
              store,
              dir: '.agents/heartbeat',
              items: [],
              counts: { total: 0, active: 0, stale: 0, hidden: 0 },
              warnings,
            }
          }
          const { contract } = backendContract.loadContract(root)
          // 宿主能看见 `agents` 注册表时把它交给投影：宿主活着但会话已停止的心跳
          // 才会被判 dead 而不是"pid 还在所以 live"（T-20261112184401）。
          const probe = sessionLiveProbe(ctx)
          const section = heartbeats.readHeartbeatSection(
            root,
            contract,
            probe === undefined ? {} : { sessionLive: probe },
          )
          const items = isPlainObject(section) && Array.isArray(section.items) ? section.items : []
          const counts = isPlainObject(section) && isPlainObject(section.counts)
            ? section.counts
            : { total: items.length, active: 0, stale: 0, hidden: 0 }
          return {
            root,
            workspace,
            store,
            dir: isPlainObject(section) && typeof section.dir === 'string' ? section.dir : '.agents/heartbeat',
            items: items.slice(0, MAX_TOOL_ITEMS),
            counts,
            /* 'ttl-only' = 本宿主没有会话注册表，存活只靠 pid + TTL 租约兜底。 */
            ...(isPlainObject(section) && typeof section.livenessEvidence === 'string'
              ? { livenessEvidence: section.livenessEvidence }
              : { livenessEvidence: 'ttl-only' }),
            ...(items.length > MAX_TOOL_ITEMS ? { truncated: true } : {}),
            warnings,
          }
        }

        if (action === 'status') {
          const session = requireSession(exec)
          if (typeof heartbeats.heartbeatStatus !== 'function') {
            throw new Error('flow_heartbeat status needs a newer lib/core.mjs: heartbeat support is missing')
          }
          const warnings = []
          const { contract } = backendContract.loadContract(root)
          const probe = sessionLiveProbe(ctx)
          const result = heartbeats.heartbeatStatus(
            root,
            contract,
            session,
            probe === undefined ? {} : { sessionLive: probe },
          )
          return {
            root,
            workspace,
            store: hasStore(root),
            session,
            active: isPlainObject(result) && result.active === true,
            record: isPlainObject(result) && isPlainObject(result.record) ? result.record : null,
            ...(isPlainObject(result)
              ? {
                  liveness: typeof result.liveness === 'string' ? result.liveness : 'unknown',
                  reason: typeof result.reason === 'string' ? result.reason : 'unknown',
                  livenessEvidence:
                    typeof result.livenessEvidence === 'string' ? result.livenessEvidence : 'ttl-only',
                }
              : {}),
            warnings,
          }
        }

        // Lifecycle is the plugin's: it is the only party that sees
        // `agent/created` / `agent/disposed`. A session that could start one
        // could fabricate a heartbeat, and one that could end one could close a
        // heartbeat that is still alive. The message must give a way forward.
        if (action === 'start' || action === 'end') {
          throw new Error(
            `flow_heartbeat ${action} is not a session action: the plugin opens the heartbeat on session creation and closes it on disposal, so this call was refused. Session scope is update (goal/task/claims/last_action/status) plus list/status. If you really need to ${action === 'start' ? 'open' : 'close'} one by hand, use the CLI: flow heartbeat ${action}`,
          )
        }

        requireStore(root)
        const { contract } = backendContract.loadContract(root)
        const session = requireSession(exec)

        // 台账维护（任意会话可调用，对齐 CLI）：gc 回收遗留/已结束的记录；rm 精确删一条，
        // 但子会话只能删**自己**的记录 —— 显式删他人仅主会话允许（session 入参由调用方
        // 决定，不比对本会话 id 就等于把心跳台账的删除权交给任何子会话）。
        if (action === 'gc') {
          if (typeof heartbeats.gcLegacyHeartbeats !== 'function') {
            throw new Error('flow_heartbeat gc needs a newer lib/core.mjs: heartbeat support is missing')
          }
          const options = { dryRun: args.dryRun === true }
          if (args.olderThanHours !== undefined) {
            const hours = Number(args.olderThanHours)
            if (!Number.isInteger(hours) || hours < 0) {
              throw new Error('flow_heartbeat gc: olderThanHours must be a non-negative integer')
            }
            options.olderThanHours = hours
          }
          const result = heartbeats.gcLegacyHeartbeats(root, contract, options)
          return {
            root,
            workspace,
            store: true,
            dir: result.dir,
            dryRun: result.dryRun,
            olderThanHours: result.olderThanHours ?? null,
            removed: result.removed,
            kept: result.kept,
          }
        }

        if (action === 'rm') {
          if (typeof heartbeats.removeHeartbeat !== 'function') {
            throw new Error('flow_heartbeat rm needs a newer lib/core.mjs: heartbeat support is missing')
          }
          // 显式 session 优先，缺省删本会话的那条（与 CLI 的 session 参数一致）。
          const explicit = typeof args.session === 'string' ? args.session.trim() : ''
          const target = explicit !== '' ? explicit : session
          if (target !== session && rootSessionVerdict(ctx, exec.agent) === false) {
            throw new Error(
              'flow_heartbeat rm from a delegated child only deletes its own heartbeat (session=' +
                session +
                '); ask the main session to remove another record',
            )
          }
          const result = heartbeats.removeHeartbeat(root, contract, target)
          return { root, workspace, store: true, session: result.session, removed: result.removed }
        }

        // Delegated child sessions never keep a heartbeat: refuse loudly with an
        // actionable hint instead of silently writing a hidden ledger file.
        if (rootSessionVerdict(ctx, exec.agent) === false) {
          throw new Error(ROOT_SESSION_HEARTBEAT_ONLY)
        }

        if (action === 'update') {
          if (typeof heartbeats.updateHeartbeat !== 'function') {
            throw new Error('flow_heartbeat update needs a newer lib/core.mjs: heartbeat support is missing')
          }
          const patch = pickFields(args, ['status', 'last_action', 'goal', 'task', 'claims'])
          if (Object.keys(patch).length === 0) throw new Error('flow_heartbeat update requires at least one field to change')
          const heartbeat = heartbeats.updateHeartbeat(root, contract, session, patch)
          const result = { root, workspace, store: true, session, heartbeat }
          if (captureEnabled(settings)) {
            try {
              const team = await teamStatusFor(ctx, exec.agent, root)
              Object.assign(result, buildStatusBlock({ listTasks: taskApi.listTasks }, root, contract, team, settings.captureState))
            } catch (error) {
              warnMount(`status block unavailable: ${brief(error)}`, ctx)
            }
          }
          return result
        }
        throw new Error(`unknown flow_heartbeat action: ${String(action)}`)
      },
    },
    {
      name: 'flow_decision',
      description:
        'Decision ledger for questions only the user can settle: `ask` records one open item (choice/approval/input), `list` and `show` read it, `answer` closes it with the user\'s choice, `withdraw` drops it with a reason, `update` re-binds an existing global decision to a different global gate (gateHistory keeps the trail; it never answers one), `gc` removes closed records past the retention window. R1: call ask BEFORE you pose the question, then put the returned id in the question text as [D-<id>]. R2: in the same turn the user answers, call answer with their choice. R5: recommendation and default are proposals, not the answer - never adopt one on the user\'s behalf. An approval asked without a recommendation recommends approve (pass recommendation reject to recommend rejection). Write actions serve main sessions only: a subagent reports the pending decision in its final message, and only the parent (main) session creates and closes a D record. list/show work in any session; ask is allowed from subagents as a proposal (answer/withdraw/gc remain main-session only); writes require a .agents/flow store.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['ask', 'list', 'show', 'answer', 'withdraw', 'update', 'gc'],
            description: 'ask creates, list/show read, answer/withdraw close one, update re-binds a global decision to another global gate, gc prunes closed records.',
          },
          root: ROOT_PROPERTY,
          id: { type: 'string', description: 'Decision id, e.g. D-20261031-01.' },
          question: { type: 'string', description: 'ask: the one-sentence question the user must settle.' },
          kind: {
            type: 'string',
            enum: ['choice', 'approval', 'input'],
            description: 'ask: choice needs 2+ options, approval uses the fixed approve|reject pair, input takes free text.',
          },
          options: {
            type: 'array',
            description: 'ask + kind=choice: the mutually exclusive options.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Short option id the answer names, e.g. adopt.' },
                label: { type: 'string', description: 'What the user picks.' },
                impact: { type: 'string', description: 'What changes when this option is chosen.' },
              },
              required: ['id', 'label', 'impact'],
              additionalProperties: false,
            },
          },
          default: { type: 'string', description: 'ask: option id used when the user never answers; not an answer.' },
          recommendation: {
            type: 'string',
            description: 'ask: option id this session proposes; not an answer. Omitted on kind=approval means approve.',
          },
          rationale: { type: 'string', description: 'ask: why the user must decide now; required.' },
          scope: {
            type: 'string',
            enum: ['task', 'global'],
            description: 'ask: task (blocks two close points of --blocks tasks) or global (must reference a global gate before close).',
          },
          gate: {
            type: 'string',
            description: 'global decisions: global gate id (e.g. global-runtime); may be set at ask or at answer/withdraw.',
          },
          blocks: {
            type: 'array',
            items: { type: 'string' },
            description: 'ask: task ids that cannot proceed until the user answers.',
          },
          affects: {
            type: 'array',
            items: { type: 'string' },
            description: 'ask: repo-relative files or directories the answer changes.',
          },
          supersedes: {
            type: 'string',
            description: 'ask: closed decision id this one replaces; required to re-ask the same question.',
          },
          choice: { type: 'string', description: 'answer: the option id (kind=input: free text) the user picked.' },
          note: { type: 'string', description: 'answer: the user\'s wording or a short note.' },
          by: { type: 'string', enum: ['user', 'agent'], description: 'Who confirmed it; defaults to user.' },
          reason: { type: 'string', description: 'withdraw: why the question no longer applies; required.' },
          task: { type: 'string', description: 'list: only decisions blocking/affecting this task id (matches CLI --task).' },
          days: { type: 'integer', description: 'gc: closed-record retention window in days (default 90).' },
          dryRun: { type: 'boolean', description: 'gc: report what would be removed without deleting it.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput('flow_decision'),
      isConcurrencySafe: false,
      timeoutMs: WRITE_TIMEOUT_MS,
      async execute(args, exec) {
        const root = toolRoot(ctx, args, exec)
        const action = args.action

        // Read actions are open to every session: a subagent may want to know
        // which decision already blocks its task.
        if (action === 'list') {
          if (hasStore(root) === false) {
            return { root, items: [], counts: emptyDecisionCounts(), note: EMPTY_STORE_NOTE }
          }
          if (typeof decisions.summarizeDecisions !== 'function' || typeof decisions.listDecisions !== 'function') {
            throw new Error('flow_decision list needs a newer lib/core.mjs: decision support is missing')
          }
          const { contract } = backendContract.loadContract(root)
          const session = usableSessionId(sessionIdOf(exec) ?? '')
          const turn = decisionTurnOf(root, contract, session)
          const info = { session, turn }
          const summary = decisions.summarizeDecisions(root, contract, info)
          let items = decisions.listDecisions(root, contract, info)
          if (typeof args.task === 'string' && args.task.trim() !== '') {
            const taskId = args.task.trim()
            items = items.filter((item) => (Array.isArray(item.blocks) && item.blocks.includes(taskId)) || (Array.isArray(item.affects) && item.affects.includes(taskId)))
          }
          return { root, items, counts: decisionCountsOf(summary.counts) }
        }

        if (action === 'show') {
          if (typeof decisions.getDecision !== 'function') {
            throw new Error('flow_decision show needs a newer lib/core.mjs: decision support is missing')
          }
          const id = requireId('flow_decision', action, args.id)
          const { contract } = backendContract.loadContract(root)
          return { root, decision: decisions.getDecision(root, contract, id) }
        }

        // T-20261114161037：子会话可以 propose（只 ask，不能 answer/withdraw/gc）。
        // 决策仍由主会话/用户关闭；无法确认是子会话时按主会话处理（历史行为）。
        if (rootSessionVerdict(ctx, exec.agent) === false && action !== 'ask') {
          throw new Error(ROOT_SESSION_DECISION_ONLY)
        }
        requireStore(root)
        const { contract } = backendContract.loadContract(root)

        if (action === 'update') {
          if (typeof decisions.updateDecisionGate !== 'function') {
            throw new Error('flow_decision update needs a newer lib/core.mjs: decision support is missing')
          }
          const id = requireId('flow_decision', action, args.id)
          // 只补绑/改绑全局门禁（CLI `flow decision update <id> --gate <g>` 的同一实现）；
          // core 只允许 scope=global 的决策，并写 gateHistory 留痕。
          if (typeof args.gate !== 'string' || args.gate.trim() === '') {
            throw new Error('flow_decision update requires gate (the global gate id)')
          }
          const input = { gate: args.gate.trim() }
          if (args.by !== undefined) input.by = args.by
          return { root, decision: decisions.updateDecisionGate(root, contract, id, input) }
        }
        if (action === 'ask') {
          if (typeof decisions.addDecision !== 'function') {
            throw new Error('flow_decision ask needs a newer lib/core.mjs: decision support is missing')
          }
          const session = requireSession(exec)
          const result = decisions.addDecision(root, contract, decisionAskInput(args, root, contract, session))
          return { root, decision: result.decision, created: result.created === true }
        }
        if (action === 'answer') {
          if (typeof decisions.answerDecision !== 'function') {
            throw new Error('flow_decision answer needs a newer lib/core.mjs: decision support is missing')
          }
          const id = requireId('flow_decision', action, args.id)
          /* Record the answer first, then try to apply a veto automatically. The
             helper guarantees the order and turns an apply failure into
             `vetoApplied:false` + `vetoWarning` instead of failing the answer. */
          const applied = answerDecisionAndApply(root, contract, id, pickFields(args, ['choice', 'note', 'by']))
          return { root, ...applied }
        }
        if (action === 'withdraw') {
          if (typeof decisions.withdrawDecision !== 'function') {
            throw new Error('flow_decision withdraw needs a newer lib/core.mjs: decision support is missing')
          }
          const id = requireId('flow_decision', action, args.id)
          return { root, decision: decisions.withdrawDecision(root, contract, id, pickFields(args, ['reason', 'by'])) }
        }
        if (action === 'gc') {
          if (typeof decisions.gcDecisions !== 'function') {
            throw new Error('flow_decision gc needs a newer lib/core.mjs: decision support is missing')
          }
          const options = {}
          if (args.days !== undefined) options.days = args.days
          if (args.dryRun !== undefined) options.dryRun = args.dryRun === true
          const result = decisions.gcDecisions(root, contract, options)
          return { root, removed: result.removed, kept: result.kept, dryRun: result.dryRun }
        }
        throw new Error(`unknown flow_decision action: ${String(action)}`)
      },
    },
  ]
  return filterToolsBySurface(settings?.toolSurface === undefined ? 'full' : settings.toolSurface, definitions)
}

/**
 * Mount this plugin's three tools. The registration semantics (optional
 * service, one effect, core-warning wrapper, unload) are the shared ones in
 * lib/plugin/mount.mjs, so the sub-plugins mount theirs the same way.
 */
export function registerTools(ctx, settings) {
  const heartbeatGate = settings !== null && typeof settings === 'object' && settings.heartbeatGate === true
  const enforce = settings !== null && typeof settings === 'object' && settings.enforce === true
  const claims = settings !== null && typeof settings === 'object' && settings.claims === true
  const actorMode = settings !== null && typeof settings === 'object' && settings.actorMode === 'team' ? 'team' : 'single'
  const boardMode = settings !== null && typeof settings === 'object' && settings.boardMode === 'plugin' ? 'plugin' : 'lead'
  // Dispatch is always denied; bookkeeping only in `plugin` mode.
  const allowMainDispatch = settings !== null && typeof settings === 'object' && settings.allowMainDispatch === true
  const deniedTools = boardMode === 'plugin' ? TEAM_TOOL_DENY : allowMainDispatch ? new Set() : DISPATCH_TOOL_DENY
  // Three independent guards, one predicate: the heartbeat write gate (a session
  // without a working heartbeat may not edit/write), the claims write domain
  // (edit/write must stay inside the session's heartbeat claims) and the P2
  // permission surface (plan §5.2). Each failure inside a guard allows the call.
  const roleGuard = (execution) => guardToolCall(execution)
  const guard =
    heartbeatGate === false && enforce === false && claims === false
      ? roleGuard
      : (scoped) => (execution) => {
          const roleDeny = roleGuard(execution)
          if (roleDeny !== undefined) return roleDeny
          if (heartbeatGate) {
            const reason = heartbeatGuardReason(scoped, execution)
            if (reason !== undefined) return reason
          }
          if (claims) {
            const reason = claimsGuardReason(scoped, execution)
            if (reason !== undefined) return reason
          }
          if (enforce) {
            const reason = enforceGuardReason(scoped, execution, actorMode, deniedTools)
            if (reason !== undefined) return reason
          }
          return undefined
        }
  registerToolDefinitions(ctx, {
    label: 'tools',
    build: (scoped) => buildToolDefinitions(toolDeps(scoped), settings),
    guard,
  })
}
