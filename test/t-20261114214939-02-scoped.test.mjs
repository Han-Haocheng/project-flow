// T-20261114214939-02：role+scope 复用/隔离/排队/关闭回退。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { addTask, initProject, loadContract, updateTask } from '../packages/core/lib/core.mjs'
import { dispatchTask, resetScopedAgentsForTests } from '../packages/core/lib/dispatch.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fixture(label) {
  resetScopedAgentsForTests()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-scoped-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'scoped-' + label, noGates: true })
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'module-domain.json'), JSON.stringify({
    schema: 1,
    layers: {
      foundation: { modules: ['framework'] },
      ledger: { modules: ['tasks', 'heartbeats', 'decisions'] },
      services: { modules: ['store', 'backend'] },
      domain: { modules: ['gates', 'experiments', 'description'] },
      surface: { modules: ['panel', 'cli'] },
      support: { modules: ['backup', 'docs'] },
    },
    modules: { framework: {}, tasks: {}, heartbeats: {}, decisions: {}, store: {}, backend: {}, gates: {}, experiments: {}, description: {}, panel: {}, cli: {}, backup: {}, docs: {} },
  }, null, 2))
  const { contract } = loadContract(root)
  const main = { id: 'session-main', session: { cwd: root } }
  const agents = { get: (id) => (id === main.id ? main : undefined), roots: () => [main] }
  const calls = []
  const sent = []
  const service = {
    calls,
    async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } },
    async sendMessage(agentId, text) { sent.push({ agentId, text }); return true },
  }
  const ctx = { get: (name) => (name === 'agents' ? agents : name === 'subagents' ? service : undefined) }
  const make = (title, mount) => addTask(root, contract, { type: 'feat', title, stage: 'queued-implementation', mount })
  return { root, contract, main, ctx, calls, sent, service, make }
}

const scopedContract = (contract) => ({ ...contract, dispatch: { ...contract.dispatch, scoped: true } })

test('scoped=false：同 scope 两张卡仍各自 spawn，per-task 行为不变', async () => {
  const f = fixture('off')
  const a = f.make('A', { kind: 'module', id: 'tasks' })
  const b = f.make('B', { kind: 'module', id: 'tasks' })
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: a, root: f.root, provider: 'spawn', contract: f.contract })
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: b, root: f.root, provider: 'spawn', contract: f.contract })
  assert.equal(f.calls.length, 2, '关闭 scoped 时不得复用')
  assert.equal(f.calls[0].label.includes('@'), false, '关闭时保持 per-task 命名')
})

test('scoped=true：同 (role,scope) 复用同一代理，不新 spawn，并重述当前卡', async () => {
  const f = fixture('reuse')
  const a = f.make('A', { kind: 'module', id: 'tasks' })
  const b = f.make('B', { kind: 'module', id: 'tasks' })
  const contract = scopedContract(f.contract)
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: a, root: f.root, provider: 'spawn', contract })
  assert.equal(f.calls[0].label, 'implementer@layer:ledger', '命名必须是 role@scope')
  const second = await dispatchTask({ ctx: f.ctx, agent: f.main, task: b, root: f.root, provider: 'spawn', contract })
  assert.equal(second.reused, true)
  assert.equal(second.childId, 'child-1')
  assert.equal(f.calls.length, 1, '第二张卡不得再 spawn')
  assert.equal(f.sent.length, 1)
  assert.match(f.sent[0].text, /B/)
})

test('scoped=true：跨 scope 隔离，各自 spawn', async () => {
  const f = fixture('cross')
  const a = f.make('A', { kind: 'module', id: 'tasks' })
  const b = f.make('B', { kind: 'module', id: 'panel' })
  const contract = scopedContract(f.contract)
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: a, root: f.root, provider: 'spawn', contract })
  const second = await dispatchTask({ ctx: f.ctx, agent: f.main, task: b, root: f.root, provider: 'spawn', contract })
  assert.equal(second.queued ?? false, false, 'second=' + JSON.stringify(second))
  assert.equal(f.calls.length, 2, 'second=' + JSON.stringify(second) + ' labels=' + JSON.stringify(f.calls.map((call) => call.label)))
  assert.deepEqual(f.calls.map((call) => call.label).sort(), ['implementer@layer:ledger', 'implementer@layer:surface'])
})

test('scoped=true：同 scope 已有 open claim 时排队，不 spawn 第二个', async () => {
  const f = fixture('queue')
  const a = f.make('A', { kind: 'module', id: 'tasks' })
  const b = f.make('B', { kind: 'module', id: 'tasks' })
  const contract = scopedContract(f.contract)
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: a, root: f.root, provider: 'spawn', contract })
  updateTask(f.root, f.contract, a.id, { checkpoints: [{ kind: 'claim', agent: 'implementer@layer:ledger', role: 'implementer', session: 'child-1', at: new Date().toISOString() }] })
  const second = await dispatchTask({ ctx: f.ctx, agent: f.main, task: b, root: f.root, provider: 'spawn', contract })
  assert.equal(second.queued, true)
  assert.equal(f.calls.length, 1, '同 scope 已有在跑时不得 spawn 第二个')
})
