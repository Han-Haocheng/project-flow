// T-20261115104803-02：分析+实现同一 builder，审查独立。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { addTask, getTask, initProject, loadContract, updateTask } from '../packages/core/lib/core.mjs'
import { dispatchTask, resetBuilderAgentsForTests } from '../packages/core/lib/dispatch.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fixture(label) {
  resetBuilderAgentsForTests()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-merge-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'merge-' + label, noGates: true })
  const { contract } = loadContract(root)
  const main = { id: 'session-main', session: { cwd: root } }
  const agents = { get: (id) => (id === main.id ? main : undefined), roots: () => [main] }
  const calls = []
  const delivered = []
  const service = {
    calls,
    async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } },
    async deliverPrompt(id, blocks, options) { delivered.push({ id, text: blocks?.[0]?.text, hasSignal: typeof options?.signal?.throwIfAborted === 'function' }); return true },
  }
  const ctx = { get: (name) => (name === 'agents' ? agents : name === 'subagents' ? service : undefined) }
  const merged = { ...contract, dispatch: { ...contract.dispatch, mergeAnalysisImplementation: true } }
  const off = { ...contract, dispatch: { ...contract.dispatch, mergeAnalysisImplementation: false } }
  return { root, contract, main, ctx, calls, delivered, merged, off }
}

function advance(root, contract, id, stages) {
  for (const stage of stages) updateTask(root, contract, id, { stage })
}

test('merge=true 但 implementer preset 与 builder 不一致：放弃复用，按 preset 重新 spawn（裁决 1）', async () => {
  const f = fixture('preset-guard')
  const task = addTask(f.root, f.contract, { type: 'feat', title: '受限实现者', stage: 'queued-analysis', scope: { allow: ['lib/dispatch.mjs'] } })
  const withPreset = { ...f.merged, dispatch: { ...f.merged.dispatch, presets: { ...(f.merged.dispatch?.presets ?? {}), implementer: 'pf-worker' } } }
  await dispatchTask({ ctx: f.ctx, agent: f.main, task, root: f.root, provider: 'spawn', contract: withPreset })
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].agentPreset, undefined, 'analyzer 未配 preset')
  advance(f.root, f.contract, task.id, ['analyzing', 'queued-implementation'])
  const implTask = getTask(f.root, f.contract, task.id)
  const impl = await dispatchTask({ ctx: f.ctx, agent: f.main, task: implTask, root: f.root, provider: 'spawn', contract: withPreset })
  assert.equal(f.calls.length, 2, 'preset 不一致必须新 spawn，不能复用全量 builder')
  assert.equal(f.calls[1].agentPreset, 'pf-worker', '新 spawn 必须带 implementer preset')
  assert.notEqual(impl.merged, true, '不再标记为复用')
})

test('merge=true：同卡 analyzer/implementer 复用同一 builder，reviewer 独立', async () => {
  const f = fixture('on')
  const task = addTask(f.root, f.contract, { type: 'feat', title: '合并卡', stage: 'queued-analysis', scope: { allow: ['lib/dispatch.mjs'] } })
  await dispatchTask({ ctx: f.ctx, agent: f.main, task, root: f.root, provider: 'spawn', contract: f.merged })
  assert.equal(f.calls.length, 1)
  assert.match(f.calls[0].label, /builder/)
  advance(f.root, f.contract, task.id, ['analyzing', 'queued-implementation'])
  const implTask = getTask(f.root, f.contract, task.id)
  const impl = await dispatchTask({ ctx: f.ctx, agent: f.main, task: implTask, root: f.root, provider: 'spawn', contract: f.merged })
  assert.equal(f.calls.length, 1, 'implementer 不得新 spawn')
  assert.equal(impl.merged, true)
  assert.equal(f.delivered.length, 1)
  assert.equal(f.delivered[0].id, 'child-1')

  const beforeReview = getTask(f.root, f.contract, task.id)
  updateTask(f.root, f.contract, task.id, {
    checkpoints: [...(beforeReview.checkpoints ?? []), { kind: 'claim', agent: 'builder', role: 'implementer', session: 'child-1', at: new Date().toISOString() }],
    stage: 'implementing',
  })
  const implDone = getTask(f.root, f.contract, task.id)
  updateTask(f.root, f.contract, task.id, {
    checkpoints: (implDone.checkpoints ?? []).map((point) => point.kind === 'claim' && point.session === 'child-1'
      ? { ...point, closedAt: new Date().toISOString(), outcome: 'ok' }
      : point),
    stage: 'queued-review',
  })
  const reviewTask = getTask(f.root, f.contract, task.id)
  const review = await dispatchTask({ ctx: f.ctx, agent: f.main, task: reviewTask, root: f.root, provider: 'spawn', contract: f.merged })
  assert.equal(f.calls.length, 2, 'reviewer 必须独立 spawn')
  assert.equal(review.childId, 'child-2')
  assert.match(f.calls[1].label, /审查/) 
})

test('merge=false：分析/实现仍各自 spawn', async () => {
  const f = fixture('off')
  const task = addTask(f.root, f.contract, { type: 'feat', title: '分开卡', stage: 'queued-analysis', scope: { allow: ['lib/dispatch.mjs'] } })
  await dispatchTask({ ctx: f.ctx, agent: f.main, task, root: f.root, provider: 'spawn', contract: f.off })
  advance(f.root, f.contract, task.id, ['analyzing', 'queued-implementation'])
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: getTask(f.root, f.contract, task.id), root: f.root, provider: 'spawn', contract: f.off })
  assert.equal(f.calls.length, 2, '关闭时行为不变')
})
