// T-20261114120635：auto 解析以项目契约 dispatch.auto 为第一真源，改 flow.json 无需重启。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getTask, initProject, loadContract } from '../lib/core.mjs'
import { writeContractConfig } from '../lib/store/contract.mjs'
import { apply as applyTasks } from '../tasks.js'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-contract-auto-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'contract-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function makeHost(root, pluginConfig) {
  const calls = []
  const service = { calls, async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } } }
  const registered = new Map()
  const tools = { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) }, guard() { return () => {} }, get(name) { return registered.has(name) ? { name } : undefined } }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'subagents') return service
      if (name === 'workingDirectory') return { get: () => root }
      return undefined
    },
    effect(fn) { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
    logger: { warn() {} },
  }
  applyTasks(ctx, pluginConfig)
  const exec = { agent: { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } } }
  return { tool: registered.get('flow_task'), exec, calls }
}

function setContractAuto(root, value) {
  const current = loadContract(root).contract
  const revision = writeContractConfig(root, { key: 'dispatch.auto', value, actor: 'test' }).revision
  return revision
}

test('契约 dispatch.auto=true 优先于插件 config.auto=false，无需重启即派 analyzer', async () => {
  const { root } = fresh('on')
  setContractAuto(root, true)
  const host = makeHost(root, { dispatch: { auto: false } })
  const added = await host.tool.execute({ action: 'add', title: '契约开启', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(host.calls.length, 1, '契约 true 必须派 analyzer')
  assert.equal(getTask(root, loadContract(root).contract, added.task.id).stage, 'analyzing')
})

test('契约改回 false 后同一宿主不再派工（无需重启）', async () => {
  const { root } = fresh('off')
  setContractAuto(root, true)
  const host = makeHost(root, { dispatch: { auto: true } })
  const first = await host.tool.execute({ action: 'add', title: '先开', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(host.calls.length, 1)
  assert.equal(getTask(root, loadContract(root).contract, first.task.id).stage, 'analyzing')
  setContractAuto(root, false)
  const second = await host.tool.execute({ action: 'add', title: '后关', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(host.calls.length, 1, '契约 false 不得再派')
  assert.equal(getTask(root, loadContract(root).contract, second.task.id).stage, 'queued-analysis')
})

test('插件 config.auto=true 但契约 false → 契约优先，不派工', async () => {
  const { root } = fresh('conflict')
  setContractAuto(root, false)
  const host = makeHost(root, { dispatch: { auto: true } })
  const added = await host.tool.execute({ action: 'add', title: '冲突', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(host.calls.length, 0, '契约 false 必须压过插件 config true')
  assert.equal(getTask(root, loadContract(root).contract, added.task.id).stage, 'queued-analysis')
})
