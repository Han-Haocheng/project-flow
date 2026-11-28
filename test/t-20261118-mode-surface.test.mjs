// T-20261118/21：模式解析在会话期（agent/created + 工具调用），mount 只登记 pending。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../packages/dsh-plugin/index.js'
import { apply as applyTasks } from '../packages/dsh-plugin/tasks.js'
import { allowedNamesFor, ensureAgentMode, findPluginRoot, guardToolCall, resolveForAgent } from '../packages/dsh-plugin/host/mode-runtime.mjs'
import { notePresetSelected, restrictRoleSurface, roleDenyNames, roleSurfaceReason } from '../packages/dsh-plugin/host/enforce.mjs'

process.env.PF_MODE_DEBUG = '1'

function rootWith(flowMode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mode-' + (flowMode ?? 'none') + '-'))
  if (flowMode !== null) {
    fs.mkdirSync(path.join(root, '.agents/flow'), { recursive: true })
    fs.writeFileSync(path.join(root, '.agents/flow/flow.json'), JSON.stringify({ schema: 2, name: 'x', ...(flowMode === 'unset' ? {} : { flowMode }) }))
  }
  return root
}

function agentFor(root) {
  const denyCalls = []
  const scope = { get: (name) => (name === 'tools' ? { restrict(spec) { denyCalls.push(spec) }, get() { return {} } } : undefined) }
  return { id: 'a1', session: { cwd: root, header: { agentPreset: 'pf-lead' } }, ctx: scope, denyCalls }
}

test('surface 清单：minimal 仅 flow_status，simple 四件套，full 含 flow_task/memory', () => {
  assert.deepEqual(allowedNamesFor('minimal'), ['flow_status'])
  assert.deepEqual(allowedNamesFor('simple'), ['flow_status', 'flow_new', 'flow_list', 'flow_done'])
  const full = allowedNamesFor('full')
  for (const name of ['flow_task', 'flow_gate', 'flow_memory_recall', 'flow_memory_remember']) assert.ok(full.includes(name), name)
})

test('mount 期 root 不可得：只登记 pending，不落 minimal 决定', () => {
  const names = []
  const tools = { register(d) { if (d?.name) names.push(d.name); return () => {} }, guard() { return () => {} }, get() { return undefined } }
  const ctx = {
    get(n) {
      if (n === 'tools') return tools
      if (n === 'agentPresets') return { async register() { return () => {} }, async compositionInventory() { return [] } }
      if (n === 'workingDirectory') return { get() { throw new Error('needs session') } }
      if (n === 'agents') return { list() { return [] } }
      return undefined
    },
    effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d() } },
    on() { return () => {} }, logger: { warn() {}, info() {} },
    inject(deps, cb) { if (deps.includes('tools') || deps.includes('agentPresets')) cb(ctx); return () => {} },
  }
  apply(ctx, {})
  async function wait(pred) { for (let i = 0; i < 100 && pred() === false; i++) await new Promise((r) => setTimeout(r, 5)) }
  return wait(() => names.includes('flow_memory_recall')).then(() => {
    assert.equal(names.includes('flow_memory_recall'), true, 'mount 期应按 full 注册，不提前裁成 minimal')
    const debug = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'project-flow-mode-debug.json'), 'utf8'))
    assert.equal(debug.phase, 'mount')
    assert.equal(debug.root, null)
    assert.equal(debug.rootFrom, 'pending')
  })
})

test('agent/created：session.cwd 有 store → multi/full，无 store → minimal', () => {
  const multi = agentFor(rootWith('multi'))
  const m = ensureAgentMode({}, multi)
  assert.equal(m.mode, 'multi')
  assert.equal(m.capabilities.toolSurface, 'full')
  const minimal = agentFor(rootWith(null))
  const n = ensureAgentMode({}, minimal)
  assert.equal(n.mode, 'uninitialized')
  assert.equal(n.capabilities.toolSurface, 'minimal')
  assert.ok(minimal.denyCalls.some((spec) => spec.deny.includes('flow_task')), 'minimal 必须 restrict 掉 flow_task')
})

test('tool-call：cwd 变化重新判定；minimal 下 flow_task 被拒', () => {
  const agent = agentFor(rootWith(null))
  assert.match(String(guardToolCall({ name: 'flow_task', agent })), /不提供 flow_task/)
  assert.equal(guardToolCall({ name: 'flow_status', agent }), undefined)
  agent.session.cwd = rootWith('multi')
  assert.equal(guardToolCall({ name: 'flow_task', agent }), undefined, '切到项目后应重新判定为 multi')
})

test('restrictRoleSurface：lead 的工具面直接 deny terminal/bash，implementer 不动', () => {
  const denyCalls = []
  const tools = { restrict(spec) { denyCalls.push(spec); return () => {} }, get: () => ({}) }
  const makeAgent = (preset) => ({ session: { header: { agentPreset: preset } }, ctx: { get: (name) => (name === 'tools' ? tools : undefined) } })
  restrictRoleSurface({}, makeAgent('pf-lead'))
  assert.equal(denyCalls.length, 1)
  assert.ok(denyCalls[0].deny.includes('terminal_open') && denyCalls[0].deny.includes('bash'))
  restrictRoleSurface({}, makeAgent('pf-implementer'))
  assert.equal(denyCalls.length, 1)
})

test('roleSurfaceReason 双保险仍然拦截 terminal/bash', () => {
  const exec = (preset, name) => ({ name, agent: { session: { header: { agentPreset: preset } } } })
  assert.match(String(roleSurfaceReason(exec('pf-lead', 'terminal_open'))), /不提供终端/)
  assert.equal(roleSurfaceReason(exec('pf-implementer', 'terminal_open')), undefined)
})

test('restrict 容错：未知工具名被过滤，不得因名单多一个名字抛错', () => {
  const registered = new Set(['flow_status', 'flow_new', 'flow_memory_recall'])
  const restricted = []
  const tools = {
    get(name) { return registered.has(name) ? { name } : undefined },
    restrict(spec) {
      for (const name of spec.deny) if (!registered.has(name)) throw new Error('unknown ' + name)
      restricted.push(spec)
    },
  }
  const agent = { id: 'a2', session: { cwd: rootWith(null), header: { agentPreset: 'ops-ptc' } }, ctx: { get: (n) => (n === 'tools' ? tools : undefined) } }
  assert.doesNotThrow(() => ensureAgentMode({}, agent))
  for (const spec of restricted) for (const name of spec.deny) assert.ok(registered.has(name), name)
})

test('cwd 缺失不得关工具：沿用缓存；无缓存时 full 宽松', () => {
  const agent = { id: 'a3', session: {}, ctx: { get: () => undefined } }
  assert.equal(guardToolCall({ name: 'flow_decision', agent }), undefined, '无缓存无 cwd 必须放行（full）')
  const multi = agentFor(rootWith('multi'))
  ensureAgentMode({}, multi)
  multi.session.cwd = undefined
  assert.equal(guardToolCall({ name: 'flow_decision', agent: multi }), undefined, 'cwd 丢失必须沿用上次 multi')
})

test('cwd 多路解析：workingDirectory(agent) / sessions.get 均能拿到 root', () => {
  const root = rootWith('multi')
  const withDir = { id: 'a4', session: {}, ctx: { get: (n) => (n === 'workingDirectory' ? { get: (arg) => (arg?.id === 'a4' ? root : undefined) } : undefined) } }
  const one = resolveForAgent(withDir, 'tool-call', withDir.ctx)
  assert.equal(one.root, root)
  assert.equal(one.rootFrom, 'workingDirectory(agent)')
  const withSessions = { id: 'a5', session: {}, ctx: { get: (n) => (n === 'sessions' ? { get: (id) => (id === 'a5' ? { header: { cwd: root } } : undefined) } : undefined) } }
  const two = resolveForAgent(withSessions, 'tool-call', withSessions.ctx)
  assert.equal(two.root, root)
  assert.equal(two.rootFrom, 'sessions.get')
  assert.equal(two.mode, 'multi')
})

test('plugin-dir 兜底：同时有 .agents/flow 与 package.json 才命中，否则 null', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-plugin-root-'))
  fs.mkdirSync(path.join(base, '.agents/flow'), { recursive: true })
  fs.writeFileSync(path.join(base, 'package.json'), '{}')
  fs.mkdirSync(path.join(base, 'lib/host'), { recursive: true })
  assert.equal(findPluginRoot(path.join(base, 'lib/host')), base)
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-plugin-empty-'))
  assert.equal(findPluginRoot(empty), null)
  const result = resolveForAgent({ id: 'a6', session: {}, ctx: { get: () => undefined } }, 'tool-call', undefined)
  assert.ok(Array.isArray(result.candidatesTried) && result.candidatesTried.some((item) => item.from === 'plugin-dir'), 'candidatesTried 必须记录每一路')
})

test('A：mount 期 tasks 子插件不按 mode 裁剪，flow_task 必注册；收紧留给 agent-created', async () => {
  const root = rootWith(null)
  const names = []
  const tools = { register(d) { if (d?.name) names.push(d.name); return () => {} }, guard() { return () => {} }, get() { return undefined } }
  const ctx = {
    get(n) { if (n === 'tools') return tools; if (n === 'workingDirectory') return { get() { throw new Error('needs session') } }; if (n === 'agents') return { list: () => [] }; return undefined },
    effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d() } }, on() { return () => {} }, logger: { warn() {}, info() {} },
    inject(deps, cb) { if (deps.includes('tools')) cb(ctx); return () => {} },
  }
  applyTasks(ctx, {})
  for (let i = 0; i < 100 && names.includes('flow_task') === false; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(names.includes('flow_task'), true, 'mount 期必须注册 flow_task，实际=' + names.join(','))
})
