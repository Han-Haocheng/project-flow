// T-20261118：宿主内派工链路（fake subagents）——角色 → preset → startActivation。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as core from '../packages/core/lib/core.mjs'
import { addTask, getTask, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { dispatchTaskRecord, resetBuilderAgentsForTests } from '../packages/core/lib/dispatch.mjs'
import { writeContractConfig } from '../packages/core/lib/store/contract.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

const PRESETS = { analyzer: 'pf-analyzer', implementer: 'pf-implementer', reviewer: 'pf-reviewer' }
const ROWS = { 'pf-analyzer': [{ moduleName: 'dsh-tool-fs' }], 'pf-implementer': [{ moduleName: 'dsh-tool-fs' }, { moduleName: 'dsh-tool-bash' }], 'pf-reviewer': [{ moduleName: 'dsh-tool-fs' }] }

function fresh(label) {
  resetBuilderAgentsForTests()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-spawn-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'spawn-' + label, noGates: true })
  writeContractConfig(root, { key: 'dispatch.presets', value: PRESETS })
  return { root, contract: loadContract(root).contract }
}

function host(root, capabilities = { agentPreset: true, agentOptions: true }) {
  const calls = []
  const service = { capabilities, calls, async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } } }
  const inventory = Object.entries(ROWS).map(([id, rows]) => ({ id, isDefault: false, rows }))
  const mainAgent = { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } }
  const ctx = {
    get(name) {
      if (name === 'subagents') return service
      if (name === 'agents') return { get: (id) => (id === mainAgent.id ? mainAgent : undefined), list: () => [mainAgent], roots: () => [mainAgent] }
      if (name === 'agentPresets') return { async compositionInventory() { return inventory } }
      if (name === 'workingDirectory') return { get: () => root }
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      return undefined
    },
    effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d() } },
    logger: { warn() {} },
  }
  return { ctx, service, agent: mainAgent, calls }
}

async function dispatchAs(stage, label) {
  const { root, contract } = fresh(label)
  const task = addTask(root, contract, { type: 'feat', title: label, stage, mount: { kind: 'module', id: 'dispatch' }, scope: { allow: ['lib/dispatch.mjs'] } })
  const h = host(root)
  return { root, task, ...h, out: await dispatchTaskRecord({ c: core, ctx: h.ctx, agent: h.agent, root, contract, task: getTask(root, contract, task.id), config: { dispatch: { auto: false } }, provider: 'spawn' }) }
}

for (const [label, stage, preset] of [['analyzer', 'queued-analysis', 'pf-analyzer'], ['implementer', 'queued-implementation', 'pf-implementer'], ['reviewer', 'queued-review', 'pf-reviewer']]) {
  test('role=' + label + ' → spawn agentPreset=' + preset, async () => {
    const run = await dispatchAs(stage, label)
    assert.equal(run.calls.length, 1, '必须调用 startActivation 一次')
    assert.equal(run.calls[0].agentPreset, preset)
    assert.equal(Object.prototype.hasOwnProperty.call(run.calls[0], 'preset'), false, '不得再传旧字段 preset')
    assert.equal(Object.keys(run.calls[0]).some((key) => /inherit/i.test(key)), false, '请求不得声明继承父上下文')
    const receipt = [...(getTask(run.root, loadContract(run.root).contract, run.task.id).checkpoints ?? [])].reverse().find((point) => point.kind === 'dispatch')
    assert.equal(receipt?.preset, preset, '卡上必须记录 preset')
    assert.equal(receipt?.role, label === 'implementer' ? 'implementer' : label, '卡上必须记录 role')
    assert.equal(typeof receipt?.childId, 'string', '卡上必须记录 childId/owner')
    assert.equal(typeof receipt?.surfaceSource, 'string', '卡上必须记录工具面来源')
  })
}


test('反向：capabilities.agentPreset=false → PRESET_UNAVAILABLE，不静默回退', async () => {
  const { root, contract } = fresh('denied')
  const task = addTask(root, contract, { type: 'feat', title: 'denied', stage: 'queued-implementation', mount: { kind: 'module', id: 'dispatch' }, scope: { allow: ['lib/dispatch.mjs'] } })
  const h = host(root, { agentPreset: false })
  await assert.rejects(
    () => dispatchTaskRecord({ c: core, ctx: h.ctx, agent: h.agent, root, contract, task: getTask(root, contract, task.id), config: { dispatch: { auto: false } }, provider: 'spawn' }),
    /PRESET_UNAVAILABLE/,
  )
  assert.equal(h.calls.length, 0, '拒绝时不得 spawn')
})
