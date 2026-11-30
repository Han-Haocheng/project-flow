// project-flow — Host P2 permission surface: the tool restriction applied on
// agent creation and the guards that deny a call which bypasses the visible
// surface. Split out of index.js so the permission seam has its own write region
// (docs/module-boundaries.md). Stage facts come from lib/stage.mjs only.

import { brief, isPlainObject } from '../../core/entry/state.mjs'
import { contract as backendContract, tasks } from '../../core/entry/backend.mjs'
import { service, warnMount } from '../plugin/mount.mjs'
import { STAGE_ZH, actorForEdge, aggregateGateReason, edgeOf, nextStages } from '../../core/entry/state.mjs'
import { agentRoot, rootSessionVerdict } from './session.mjs'
import { commandClass, commandKey, mappingOf, readOnlyAllowedFlags, readOnlyFlagVerdict } from './parity.mjs'

// ------------------------------------------------------- P2 permission surface
//
// Plan §5.2: a main session may do four things — advance a stage it owns, manage
// subtasks in the implementation stages, read status and update its heartbeat.
// Everything else is denied, and every denial says how to proceed correctly.
//
// `restrict` (per-agent scope, applied on agent creation) hides the team tools;
// `guard` denies them again if a call bypasses the visible surface (PTC / nested
// scheduling). Subagents are exempt from rules 1-2: they exist to dispatch work
// and to create tasks.

/**
 * The team surface has two different meanings, and conflating them froze the
 * board in the real Host (regression 1, handoff 2026-11-07):
 *
 * - **dispatch** = spawning/deriving agents (`spawn_teammate` / `subagent*`).
 *   The user's rule "a session must not dispatch the team" is about this.
 * - **bookkeeping** = maintaining the shared task board (`team_task_*`).
 *   Marking a card done or creating one is bookkeeping, not dispatch; blocking
 *   it while P3b does not exist means nobody can run the team at all.
 *
 * `boardMode` decides the bookkeeping half: `lead` (default) lets the main
 * session keep the board; `plugin` hides it too (P3b flips the default).
 * Unknown names are filtered before `restrict`.
 */
const DISPATCH_TOOL_NAMES = Object.freeze(['spawn_teammate', 'subagent', 'subagent_fork'])

/**
 * `config.enforce.allowMainDispatch: true`（2026-11-11）：lead 模式下主会话**允许**
 * 自己派队友。默认仍是隐藏（主会话只该调度主任务）；显式打开后，插件派工与主会话
 * 派队友两条路并存，其它守卫（claims / 跳级 / 子任务阶段）不变。
 */
export function allowMainDispatchOf(config) {
  if (isPlainObject(config) === false) return false
  const enforce = config.enforce
  if (isPlainObject(enforce) === false) return false
  return enforce.allowMainDispatch === true
}

const BOARD_TOOL_NAMES = Object.freeze([
  'team_task_create',
  'team_task_update',
  'team_task_list',
  'team_task_get',
  'team_task_delete',
])

const TEAM_TOOL_NAMES = Object.freeze([...DISPATCH_TOOL_NAMES, ...BOARD_TOOL_NAMES])

export const DISPATCH_TOOL_DENY = new Set(DISPATCH_TOOL_NAMES)
export const TEAM_TOOL_DENY = new Set(TEAM_TOOL_NAMES)

const MAIN_SESSION_TEAM_DENY =
  '项目流：主会话不得直接调度团队。用 flow_task_update（即 flow_task 的 update 动作）推进阶段，插件会派工。'

/* 2026-11-11 新流程：主会话负责"分析 + 建主任务 + 调度主任务"，子任务由分析者拆分。
   因此主会话必须能 flow_task add；只禁止主会话直接建子任务（parent 非空）。 */
const MAIN_SESSION_SUBTASK_ADD_DENY =
  '项目流：主会话只建主任务；子任务由分析者拆分创建（flow_subtask add），实现/审查自动流转。'

/** Stages in which subtasks may be added/removed (plan §5.1). */
const SUBTASK_STAGES = Object.freeze(['analyzing', 'queued-implementation', 'implementing'])

/** The stage record of one task, or `null` when it cannot be read (then allow). */
export function guardTaskOf(ctx, agent, id) {
  try {
    if (typeof id !== 'string' || id.trim() === '') return null
    const root = agentRoot(ctx, agent)
    if (root === undefined) return null
    if (typeof tasks.getTask !== 'function') return null
    const loaded = backendContract.loadContract(root)
    return tasks.getTask(root, loaded.contract, id.trim())
  } catch {
    return null
  }
}

/** The subtask rows of one parent (`{id, stage}`), or `null` when they cannot be read. */
function guardChildrenOf(ctx, agent, parentId) {
  try {
    if (typeof parentId !== 'string' || parentId.trim() === '') return null
    const root = agentRoot(ctx, agent)
    if (root === undefined) return null
    if (typeof tasks.listTasks !== 'function') return null
    const loaded = backendContract.loadContract(root)
    return tasks
      .listTasks(root, loaded.contract)
      .filter((item) => item !== null && typeof item === 'object' && item.parent === parentId.trim())
      .map((item) => ({ id: item.id, stage: item.stage }))
  } catch {
    return null
  }
}

/**
 * Rules 3 and 4: a `flow_task update` that names a stage must walk a real edge,
 * and that edge must belong to the session. Both facts come from `lib/stage.mjs`
 * (`edgeOf` / `actorForEdge` / `nextStages`) — a second stage table here would
 * drift from the machine.
 */
export function stageGuardReason(ctx, agent, args, actorMode) {
  const to = typeof args.stage === 'string' ? args.stage.trim() : ''
  if (to === '') return undefined
  const task = guardTaskOf(ctx, agent, args.id)
  if (task === null) return undefined
  const from = typeof task.stage === 'string' ? task.stage.trim() : ''
  if (from === '') return undefined
  if (from === to) return undefined // idempotent rewrite, same semantics as canTransition
  const edge = edgeOf(from, to)
  if (edge === null) {
    const legal = nextStages(from)
    return `项目流：${from} 只能到 ${legal.length === 0 ? '（无后继）' : legal.join('、')}，你给了 ${to}。`
  }
  /* 汇总回边（T-20261112151356）的判定。为什么必须在守卫里而不是只靠边表：`single`
     （默认）模式下规则 4 是关的，一条 actor:'plugin' 的新边会被**任何会话**穿越，
     于是任何会话都能把 implementing 父卡直接退回待分析、跳过实现收口与验收。
     这里对 `key==='aggregateRound'` 的边强制「子卡全终态」，两种 actorMode 都生效；
     判据与文案来自 lib/stage.mjs 的 aggregateGateReason（唯一真源）。 */
  if (edge.key === 'aggregateRound') {
    const children = guardChildrenOf(ctx, agent, task.id)
    if (children !== null) {
      const reason = aggregateGateReason({ parentStage: from, childStages: children })
      if (typeof reason === 'string' && reason !== '') return reason
    }
  }
  // Rule 4 is the `team`-mode implementation. `single` (the default today) still
  // enforces the structure (rule 3 above) but not the role split: there is one
  // role, so "who may walk this edge" would deadlock the pipeline until P3.
  if (actorMode === 'team' && edge.actor !== 'session') {
    const mine = nextStages(from).filter((next) => actorForEdge(from, next) === 'session')
    return `项目流：${from} → ${to} 由 ${String(edge.actor)} 推进，不是你。你只能推进：${mine.length === 0 ? '（无）' : mine.join('、')}。`
  }
  return undefined
}

/** Rule 5: subtasks may only be touched in the implementation stages. */
export function subtaskGuardReason(ctx, agent, args) {
  const action = typeof args.action === 'string' ? args.action : ''
  if (action !== 'add' && action !== 'remove') return undefined
  let parentId = typeof args.parent === 'string' ? args.parent.trim() : ''
  if (parentId === '' && typeof args.parentId === 'string') parentId = args.parentId.trim()
  let parent = parentId === '' ? null : guardTaskOf(ctx, agent, parentId)
  if (parent === null && action === 'remove') {
    const record = guardTaskOf(ctx, agent, args.id)
    if (record !== null && typeof record.parent === 'string' && record.parent.trim() !== '') {
      parent = guardTaskOf(ctx, agent, record.parent.trim())
    }
  }
  if (parent === null) return undefined
  const stage = typeof parent.stage === 'string' ? parent.stage.trim() : ''
  if (SUBTASK_STAGES.includes(stage)) return undefined
  return `项目流：只有实现阶段可以改子任务（当前 ${STAGE_ZH[stage] ?? stage}）。`
}

/**
 * The P2 guard predicate: `undefined` allows, a string denies. It never throws
 * (a guard failure must not turn into a denied tool call) and it only inspects
 * the tool names/shapes it knows; everything else is the normal tool layer.
 */
const TERMINAL_ROLES = new Set(['pf-lead', 'pf-analyzer', 'pf-reviewer'])
const EFFECTIVE_PRESET = new Map()

/** agent-preset/selected 是真实生效选择；header.agentPreset 可能只是建会话默认值。 */
export function notePresetSelected(sessionId, preset) {
  if (typeof sessionId === 'string' && sessionId !== '' && typeof preset === 'string' && preset !== '') EFFECTIVE_PRESET.set(sessionId, preset)
}

function effectivePreset(agent) {
  const sessionId = typeof agent?.session?.id === 'string' ? agent.session.id : ''
  if (sessionId !== '' && EFFECTIVE_PRESET.has(sessionId)) return EFFECTIVE_PRESET.get(sessionId)
  return typeof agent?.session?.header?.agentPreset === 'string' ? agent.session.header.agentPreset : ''
}

/** 角色最小权限：lead/analyzer/reviewer 不得有 terminal 家族（host-plane 工具无法靠 preset 行排除）。 */
export function roleSurfaceReason(execution) {
  try {
    const name = typeof execution?.name === 'string' ? execution.name : ''
    if (/^terminal_/.test(name) === false && name !== 'bash') return undefined
    const agent = execution?.agent
    const preset = effectivePreset(agent)
    if (TERMINAL_ROLES.has(preset)) return '角色 ' + preset + ' 不提供终端/shell（最小权限）；改用 read/grep/flow 工具'
    return undefined
  } catch { return undefined }
}

// ------------------------------------------------------- flow_cli 判权（长尾透传）
//
// 透传（D-20261130-01 hybrid）最大的风险是「变后门」：CLI 有 104 条命令，写命令能改台账、
// 开/合 worktree、装 hook。所以判权放在守卫里，**在 spawn 之前**完成：
//   1) 命令必须在 parity 表登记；未登记 = 拒绝（fail-closed，绝不猜一个近似命令去执行）；
//   2) {absent} 明确不在工具面提供、{tool} 由结构化工具承载 —— 两条都拒并指名出口，
//      否则 flow_cli 就成了绕过阶段守卫 / 字段白名单 / CAS 的旁路；
//   3) 只读白名单（host/parity.mjs 的 READ_ONLY_COMMANDS，精确到命令键）任何角色可用；
//   4) 其余一律按写类：只读角色（pf-lead/pf-analyzer/pf-reviewer）拒；要求实现者角色
//      pf-implementer/pf-worker（未知或空角色拒）；主会话拒（主会话只调度，长尾写要派工）。
// 「判不出来就拒绝」是刻意的：读不到角色/会话关系时，绝不能退化成放行。
export const CLI_PROXY_TOOL = 'flow_cli'
const WRITER_PRESETS = new Set(['pf-implementer', 'pf-worker'])

/** flow_cli 的守卫谓词：undefined 放行，字符串拒绝。永不抛异常（守卫失败 = 拒绝）。 */
export function cliProxyDenyReason(ctx, agent, args) {
  try {
    const command = isPlainObject(args) && typeof args.command === 'string' ? args.command : ''
    const key = commandKey(command)
    if (key === '') {
      return '项目流 flow_cli：命令 ' + JSON.stringify(command) + ' 没有在 parity 表登记（fail-closed）；长尾只放行已登记命令。'
    }
    const entry = mappingOf(key)
    if (entry === undefined || entry === null || typeof entry !== 'object') {
      return '项目流 flow_cli：' + key + ' 没有 parity 登记（fail-closed）。'
    }
    if (typeof entry.absent === 'string') {
      return '项目流 flow_cli：' + key + ' 不在工具面提供 —— ' + entry.absent
    }
    if (typeof entry.tool === 'string') {
      const target = entry.action === undefined ? entry.tool : entry.tool + ' action=' + entry.action
      return '项目流 flow_cli：' + key + ' 由结构化工具承载（' + target + '）；核心动作必须走结构化工具，透传只给长尾。'
    }
    /* 只读命令还必须过 flag 白名单（红-1）：同一个命令的只读形态与写形态常常只差一个 flag，
       e.g. `desc plan --show` 只读、`desc plan --accept-current` 写计划文件。只按命令键放行
       等于给透传开后门，所以这里逐个 flag 判、默认拒，并把是哪个 flag 点名写进理由。 */
    if (commandClass(key) === 'read') {
      const verdict = readOnlyFlagVerdict(key, isPlainObject(args) ? args.flags : undefined)
      if (verdict.ok === true) return undefined
      const allowed = readOnlyAllowedFlags(key)
      const allowText = allowed.length === 0 ? '不允许任何 flag' : '只放行 ' + allowed.map((name) => '--' + name).join(' ')
      if (verdict.shape === true) {
        return '项目流 flow_cli：只读命令 ' + key + ' 的 flags 必须是对象（' + allowText + '）。'
      }
      return (
        '项目流 flow_cli：只读命令 ' + key + ' 不放行 flag --' + String(verdict.flag) + '（' + allowText +
        '）；该 flag 可能写台账/计划文件，写动作请走结构化工具或派工给实现者。'
      )
    }
    const preset = effectivePreset(agent)
    if (TERMINAL_ROLES.has(preset)) {
      return '项目流 flow_cli：角色 ' + preset + ' 只读，不能执行写类命令 ' + key + '；读用只读白名单命令，写派给实现者。'
    }
    if (WRITER_PRESETS.has(preset) === false) {
      return (
        '项目流 flow_cli：写类命令 ' + key + ' 要求实现者角色（pf-implementer/pf-worker），当前角色 ' +
        (preset === '' ? '未识别' : preset) + '（fail-closed）。'
      )
    }
    if (rootSessionVerdict(ctx, agent) === true) {
      return '项目流 flow_cli：主会话不执行长尾写命令 ' + key + '；核心写动作走结构化工具，其余派工给实现者。'
    }
    return undefined
  } catch {
    return '项目流 flow_cli：判权失败（fail-closed）。'
  }
}

export function enforceGuardReason(ctx, execution, actorMode, deniedTools) {
  try {
    if (execution === null || execution === undefined) return undefined
    const name = typeof execution.name === 'string' ? execution.name : ''
    if (name === '') return undefined
    const args = isPlainObject(execution.arguments) ? execution.arguments : {}
    const agent = execution.agent
    /* flow_cli（长尾透传）：命令分类 + 角色/会话判定；与 execute 内的兜底同一条谓词。 */
    if (name === CLI_PROXY_TOOL) return cliProxyDenyReason(ctx, agent, args)
    const main = rootSessionVerdict(ctx, agent) === true
    if (main && deniedTools instanceof Set && deniedTools.has(name)) return MAIN_SESSION_TEAM_DENY
    if (name === 'flow_task') {
      const action = typeof args.action === 'string' ? args.action : ''
      if (action === 'add') {
        const parent = typeof args.parent === 'string' ? args.parent.trim() : ''
        if (main && parent !== '') return MAIN_SESSION_SUBTASK_ADD_DENY
        return undefined
      }
      if (action === 'update') return stageGuardReason(ctx, agent, args, actorMode)
      return undefined
    }
    if (name === 'flow_subtask') return subtaskGuardReason(ctx, agent, args)
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Rule ① of §5.2: hide the team tools from a main session's scope. `restrict`
 * refuses a context-global filter, so it is applied per agent on creation and
 * only to main sessions; names the host does not provide are dropped first
 * (`restrict` throws on unknown names).
 */
export function restrictMainSessionTools(ctx, agent, restrictedAgents, boardMode, allowMainDispatch = false) {
  try {
    // 显式允许主会话派队友时不做任何隐藏（guard 里也不再拦 dispatch 工具）。
    if (allowMainDispatch === true) return
    if (rootSessionVerdict(ctx, agent) !== true) return
    if (isPlainObject(agent) === false) return
    // One restriction per agent per mount: the pre-step fallback runs on every
    // step, and stacking identical restrictions would accumulate layers.
    const restricted = restrictedAgents instanceof WeakSet ? restrictedAgents : null
    if (restricted !== null && restricted.has(agent)) return
    const scope = agent.ctx
    if (scope === undefined || scope === null) return
    const tools = service(scope, 'tools')
    if (tools === undefined || tools === null || typeof tools.restrict !== 'function') return
    if (restricted !== null) restricted.add(agent)
    let deny = (boardMode === 'plugin' ? TEAM_TOOL_NAMES : DISPATCH_TOOL_NAMES).slice()
    if (typeof tools.get === 'function') {
      deny = deny.filter((name) => {
        try {
          return tools.get(name) !== undefined
        } catch {
          return false
        }
      })
    }
    if (deny.length === 0) return
    tools.restrict({ deny })
  } catch (error) {
    warnMount(`enforce: restrict failed: ${brief(error)}`, ctx)
  }
}

/** Whether the P2 permission surface is on (`config.enforce !== false`). */
export function enforceEnabled(config) {
  return isPlainObject(config) === false || config.enforce !== false
}

/**
 * `enforce.actorMode`: `single` (default) or `team`.
 *
 * `single` = one role does everything today: rule 4 (actor) is off, rule 3
 * (structure) stays on, so skipping stages is still denied. `team` = the target
 * design once P3 dispatches work and the analyzer/implementer/reviewer split
 * exists. An invalid value is `single` plus one mount warning (never a crash).
 */
export function resolveActorMode(config, ctx) {
  const enforce = isPlainObject(config) ? config.enforce : undefined
  if (isPlainObject(enforce) === false) return 'single'
  const requested = enforce.actorMode
  if (requested === undefined || requested === null) return 'single'
  const mode = typeof requested === 'string' ? requested.trim() : ''
  if (mode === 'single' || mode === 'team') return mode
  warnMount(
    `enforce.actorMode 非法（${JSON.stringify(requested)}）：按 single 处理（可选 single|team）`,
    ctx,
  )
  return 'single'
}

/**
 * `enforce.boardMode`: `lead` (default) or `plugin`.
 *
 * `lead` = the main session keeps the shared task board (`team_task_*` allowed)
 * but still may not dispatch (`spawn_teammate` / `subagent*` denied). `plugin`
 * hides the whole team surface (P3b, once the plugin maintains the board).
 * Invalid values are `lead` + one mount warning.
 */
export function resolveBoardMode(config, ctx) {
  const enforce = isPlainObject(config) ? config.enforce : undefined
  if (isPlainObject(enforce) === false) return 'lead'
  const requested = enforce.boardMode
  if (requested === undefined || requested === null) return 'lead'
  const mode = typeof requested === 'string' ? requested.trim() : ''
  if (mode === 'lead' || mode === 'plugin') return mode
  warnMount(`enforce.boardMode 非法（${JSON.stringify(requested)}）：按 lead 处理（可选 lead|plugin）`, ctx)
  return 'lead'
}

/** Whether the P1 capture/status behaviour is on (`config.capture !== false`). */

/** 角色面裁剪（agent/created 时执行）：把 terminal/bash 真正从只读角色的工具面移除。
 *  与 roleSurfaceReason 双保险：面里没有，运行期再拒一次。 */
export function restrictRoleSurface(ctx, agent) {
  try {
    const preset = effectivePreset(agent)
    if (TERMINAL_ROLES.has(preset) === false) return
    const scope = agent?.ctx
    if (scope === undefined || scope === null) return
    const tools = service(scope, 'tools')
    if (tools === undefined || tools === null || typeof tools.restrict !== 'function') return
    const want = ['bash', 'bash_persistent', 'terminal_open', 'terminal_send', 'terminal_read', 'terminal_list', 'terminal_signal', 'terminal_close']
    const existing = typeof tools.get === 'function' ? want.filter((name) => { try { return tools.get(name) !== undefined } catch { return false } }) : want
    if (existing.length > 0) { try { tools.restrict({ deny: existing }) } catch { /* best-effort */ } }
  } catch { /* surface restriction is best-effort */ }
}

export function roleDenyNames(agent) {
  const preset = effectivePreset(agent)
  return TERMINAL_ROLES.has(preset) ? ['bash', 'bash_persistent', 'terminal_open', 'terminal_send', 'terminal_read', 'terminal_list', 'terminal_signal', 'terminal_close'] : []
}
