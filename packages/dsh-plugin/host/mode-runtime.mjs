// T-20261121：模式解析从 mount 期移到会话期（agent/created + 每次工具调用）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolvePluginMode } from '../../core/entry/dispatch.mjs'
import { SURFACE_TOOLS } from './surface.mjs'
import { roleSurfaceReason, roleDenyNames } from './enforce.mjs'

const CACHE = new WeakMap()
const CTX_CACHE = new WeakMap()
let FALLBACK_ROOT = ''

/** 插件自身所在项目根：向上最多 6 层找同时含 .agents/flow 与 package.json 的目录。 */
export function findPluginRoot(startDir) {
  try {
    let dir = path.resolve(startDir ?? path.dirname(fileURLToPath(import.meta.url)))
    for (let i = 0; i < 7; i += 1) {
      if (fs.existsSync(path.join(dir, '.agents/flow')) && fs.existsSync(path.join(dir, 'package.json'))) return dir
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch { /* best-effort */ }
  return null
}

export function setFallbackRoot(root) {
  if (typeof root === 'string' && root.trim() !== '') FALLBACK_ROOT = root.trim()
}

function headerCwd(session) {
  if (session === null || typeof session !== 'object') return ''
  const cwd = session.cwd ?? session.header?.cwd
  return typeof cwd === 'string' ? cwd : ''
}

/** 会话 cwd 多路解析：workingDirectory(agent) → agents/sessions → 配置 root → sessions 目录兜底。 */
function cwdOf(agent, ctx) {
  const tried = []
  const hit = (cwd, from) => { tried.push({ from, hit: cwd }); return { cwd, from, candidates: tried } }
  const miss = (from, value) => { tried.push({ from, hit: value ?? null }) }
  const id = typeof agent?.id === 'string' ? agent.id : ''
  const direct = headerCwd(agent?.session)
  if (direct !== '') return { cwd: direct, from: 'session.cwd' }
  try {
    const dir = ctx?.get?.('workingDirectory')
    if (dir !== undefined && dir !== null && typeof dir.get === 'function') {
      for (const arg of [agent, agent?.session, id || undefined]) {
        try {
          const value = arg === undefined ? dir.get() : dir.get(arg)
          const cwd = typeof value === 'string' ? value : headerCwd(value)
          if (cwd !== '') return hit(cwd, 'workingDirectory(agent)')
        } catch { /* try next arg shape */ }
      }
    }
  } catch { /* no workingDirectory */ }
  miss('workingDirectory(agent)')
  try {
    const agents = ctx?.get?.('agents')
    const direct = id !== '' && typeof agents?.get === 'function' ? agents.get(id) : undefined
    const fromAgent = headerCwd(direct?.session)
    if (fromAgent !== '') return hit(fromAgent, 'agents.get')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    for (const item of Array.isArray(list) ? list : []) {
      const cwd = headerCwd(item?.session)
      if (cwd !== '') return hit(cwd, 'agents.list')
    }
  } catch { /* no agents */ }
  miss('agents/sessions-list')
  try {
    const sessions = ctx?.get?.('sessions')
    const direct = id !== '' && typeof sessions?.get === 'function' ? sessions.get(id) : undefined
    const cwd = headerCwd(direct) || headerCwd(direct?.session)
    if (cwd !== '') return hit(cwd, 'sessions.get')
  } catch { /* no sessions */ }
  miss('sessions.get')
  if (FALLBACK_ROOT !== '') return hit(FALLBACK_ROOT, 'plugin-config.root')
  miss('plugin-config.root')
  const pluginRoot = findPluginRoot()
  if (pluginRoot !== null) return hit(pluginRoot, 'plugin-dir')
  miss('plugin-dir')
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const base = path.join(home, 'sessions')
    if (fs.existsSync(base)) {
      for (const entry of fs.readdirSync(base)) {
        const guess = entry.replace(/^-/, '/').replace(/-/g, '/')
        if (fs.existsSync(path.join(guess, '.agents/flow'))) return hit(guess, 'sessions-dir(decode, risk)')
      }
    }
  } catch { /* best-effort */ }
  return { cwd: '', from: 'missing-session-cwd', candidates: tried }
}
const ALL_NAMES = [
  'flow_status', 'flow_task', 'flow_subtask', 'flow_gate', 'flow_exp', 'flow_decision', 'flow_heartbeat', 'flow_veto',
  'flow_new', 'flow_list', 'flow_done', 'flow_memory_recall', 'flow_memory_remember',
  // D-20261130-01：长尾透传工具同属 full 面；不登记会被 restrictFor 静默摘掉。
  'flow_cli',
  'run_tests', 'git_read', 'edit_unit',
]

export function allowedNamesFor(surface) {
  if (surface === 'full') return ALL_NAMES
  const base = SURFACE_TOOLS[surface] ?? SURFACE_TOOLS.minimal
  return ALL_NAMES.filter((name) => base.includes(name))
}

function inTest() {
  return process.env.NODE_TEST_CONTEXT !== undefined || String(process.env.NODE_OPTIONS ?? '').includes('--test')
}

export function writeModeDebug(payload) {
  const record = { version: 'mode-debug-v3', ...payload, at: new Date().toISOString() }
  const enabled = process.env.PF_MODE_DEBUG === '1' || inTest() === false
  if (enabled) {
    try {
      const root = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))))
      const dir = path.join(root, '.agents/flow/mode-debug')
      if (inTest() === false) {
        fs.mkdirSync(dir, { recursive: true })
        const safeId = String(record.agentId ?? 'mount').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
        fs.writeFileSync(path.join(dir, safeId + '.json'), JSON.stringify(record, null, 2) + '\n')
      }
    } catch { /* best-effort */ }
    try { fs.writeFileSync(path.join(os.tmpdir(), 'project-flow-mode-debug.json'), JSON.stringify(record, null, 2) + '\n') } catch { /* best-effort */ }
  }
  try { globalThis.__pfModeDebugLogger?.(JSON.stringify(record)) } catch { /* best-effort */ }
  return record
}

export function resolveForAgent(agent, phase = 'agent-created', ctx) {
  const picked = cwdOf(agent, ctx)
  const cwd = picked.cwd
  if (cwd === '') {
    /* 取不到 session.cwd 不是“模式是 uninitialized”：沿用上次成功结果；
       没有缓存时按最宽松 full 处理，绝不因一次缺 cwd 关掉整批工具。 */
    const cached = CACHE.get(agent)
    if (cached !== undefined) return cached
    const permissive = { mode: 'unknown', source: 'no-session-cwd', capabilities: { canWrite: true, canGate: true, canDispatch: true, toolSurface: 'full' }, root: null, rootFrom: 'missing-session-cwd' }
    CACHE.set(agent, permissive)
    writeModeDebug({ phase, agentId: agent?.id ?? null, root: null, rootFrom: permissive.rootFrom, mode: permissive.mode, source: permissive.source, capabilities: permissive.capabilities, candidatesTried: picked.candidates })
    return permissive
  }
  const result = resolvePluginMode({ root: cwd })
  const value = { mode: result.mode, source: result.source, capabilities: result.capabilities, root: cwd, rootFrom: picked.from, candidatesTried: picked.candidates }
  CACHE.set(agent, value)
  writeModeDebug({ phase, agentId: agent?.id ?? null, root: cwd, rootFrom: value.rootFrom, mode: value.mode, source: value.source, capabilities: value.capabilities })
  return value
}

function restrictFor(agent, mode) {
  const scope = agent?.ctx
  const tools = scope !== undefined && scope !== null && typeof scope.get === 'function' ? scope.get('tools') : undefined
  if (tools === undefined || tools === null || typeof tools.restrict !== 'function') return
  const allowed = new Set(allowedNamesFor(mode.capabilities.toolSurface))
  const deny = ALL_NAMES.filter((name) => allowed.has(name) === false)
  /* 宿主 restrict 对未知名字抛错会打断会话：只传该会话已注册的工具名。 */
  const known = typeof tools.get === 'function' ? deny.filter((name) => { try { return tools.get(name) !== undefined } catch { return false } }) : deny
  if (known.length > 0) { try { tools.restrict({ deny: known }) } catch { /* best-effort */ } }
}

/** agent/created：解析一次并按 surface 收紧；terminal/bash 另由 roleDenyNames 收紧。 */
export function ensureAgentMode(ctx, agent) {
  try { if (agent !== null && typeof agent === 'object') CTX_CACHE.set(agent, ctx) } catch { /* best-effort */ }
  const mode = resolveForAgent(agent, 'agent-created', ctx)
  restrictFor(agent, mode)
  const roleDeny = roleDenyNames(agent)
  if (roleDeny.length > 0) {
    try {
      const scope = agent?.ctx
      const tools = scope !== undefined && scope !== null ? scope.get('tools') : undefined
      if (tools?.restrict) tools.restrict({ deny: roleDeny })
    } catch { /* best-effort */ }
  }
  return mode
}

/** 每次工具调用：cwd 变化才重解析；工具不在当前 surface 内直接拒（严格）。 */
export function guardToolCall(execution) {
  const agent = execution?.agent
  if (agent === undefined || agent === null) return undefined
  const ctx = CTX_CACHE.get(agent) ?? execution?.ctx
  const cached = CACHE.get(agent)
  const cwd = typeof agent?.session?.cwd === 'string' ? agent.session.cwd : ''
  let mode = cached
  /* 只有拿到【非空且与缓存不同】的 cwd 才重解析；cwd 缺失沿用缓存/宽松结果。 */
  if (cwd !== '' && (cached === undefined || cached.root !== cwd)) {
    mode = resolveForAgent(agent, 'tool-call', ctx)
    restrictFor(agent, mode)
  }
  if (mode === undefined) {
    /* 会话连 cwd 都拿不到、也没有缓存：这是解析能力缺失，不是 uninitialized。放行，不关工具。 */
    if (cwd === '') return undefined
    mode = resolveForAgent(agent, 'tool-call', ctx)
  }
  if (mode === undefined) return undefined
  const name = typeof execution?.name === 'string' ? execution.name : ''
  const allowed = new Set(allowedNamesFor(mode.capabilities.toolSurface))
  if (name !== '' && allowed.has(name) === false && (name.startsWith('flow_') || ALL_NAMES.includes(name))) {
    return '当前模式 ' + mode.mode + ' 不提供 ' + name + '；先运行 flow init / flow mode set multi'
  }
  return roleSurfaceReason(execution)
}
