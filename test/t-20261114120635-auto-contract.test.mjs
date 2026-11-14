// T-20261114120635：auto 解析以项目契约 dispatch.auto 为第一真源，改 flow.json 无需重启。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getTask, initProject, loadContract } from '../lib/core.mjs'
import { writeContractConfig } from '../lib/store/contract.mjs'
import { apply as applyTasks } from '../tasks.js'
import { dispatchTask } from '../lib/dispatch.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-contract-auto-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'contract-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function makeHost(root, pluginConfig, agentsOption = true) {
  const calls = []
  const service = { calls, async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } } }
  const registered = new Map()
  const tools = { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) }, guard() { return () => {} }, get(name) { return registered.has(name) ? { name } : undefined } }
  const mainAgent = { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } }
  const defaultAgents = { get: (id) => (id === mainAgent.id ? mainAgent : undefined), list: () => [mainAgent], roots: () => [mainAgent] }
  const agents = agentsOption === false ? undefined : (agentsOption !== null && typeof agentsOption === 'object' ? agentsOption : defaultAgents)
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'subagents') return service
      if (name === 'agents') return agents
      if (name === 'workingDirectory') return { get: () => root }
      return undefined
    },
    effect(fn) { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
    logger: { warn() {} },
  }
  applyTasks(ctx, pluginConfig)
  const exec = { agent: mainAgent }
  return { tool: registered.get('flow_task'), exec, calls, service }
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

test('无 exec.agent 的 auto add 仍能派工：parent 回退 agents.roots()[0]，不传 undefined', async () => {
  const { root } = fresh('no-exec')
  setContractAuto(root, true)
  const host = makeHost(root, { dispatch: { auto: true } })
  // 模拟「捕获建卡/无会话上下文」：工具调用没有 exec.agent。
  const added = await host.tool.execute({ action: 'add', title: '无调用会话', type: 'feat', root, stage: 'queued-analysis' }, {})
  assert.equal(host.calls.length, 1, '无 exec.agent 也必须派出 analyzer')
  const request = host.service.calls[0].request
  assert.ok(request.parent, 'request.parent 不得是 undefined')
  assert.equal(request.parent.id, 'session-main', 'parent 必须从 agents.roots()[0] 解析')
  const task = getTask(root, loadContract(root).contract, added.task.id)
  assert.equal(task.stage, 'analyzing')
  assert.equal(String(task.dispatch?.requester), 'session-main', '工单 requester 应回填解析出的父会话')
})

test('无 exec.agent 且无 agents 注册表 → spawn 不传 parent 字段（而不是 parent: undefined）', async () => {
  const { root } = fresh('no-parent')
  setContractAuto(root, true)
  const host = makeHost(root, { dispatch: { auto: true } }, false)
  const added = await host.tool.execute({ action: 'add', title: '无父可解析', type: 'feat', root, stage: 'queued-analysis' }, {})
  assert.equal(host.calls.length, 1, '仍应派工，只是不带 parent')
  assert.equal(Object.prototype.hasOwnProperty.call(host.service.calls[0].request, 'parent'), false, '不得出现 parent: undefined')
  assert.equal(getTask(root, loadContract(root).contract, added.task.id).stage, 'analyzing')
})

test('parent 候选校验：不可解析 requester → 不带 parent；可解析 requester/roots → 用活 agent', async () => {
  const { root, contract } = fresh('parent-validate')
  const mainAgent = { id: 'session-main', session: { cwd: root } }
  const ghostTask = { ...getTask(root, contract, (await import('../lib/core.mjs')).addTask(root, contract, { type: 'feat', title: '候选', stage: 'queued-analysis' }).id), dispatch: { requester: 'session-ghost' } }

  const mk = (agents) => {
    const calls = []
    const service = { calls, async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } } }
    const ctx = { get: (name) => (name === 'agents' ? agents : name === 'subagents' ? service : undefined) }
    return { ctx, calls }
  }

  // 1) requester 与 roots 都不可解析 → 完全不带 parent。
  const none = mk({ get: () => undefined, roots: () => [] })
  await dispatchTask({ ctx: none.ctx, agent: { id: 'session-dead' }, task: ghostTask, root, provider: 'spawn' })
  assert.equal(Object.prototype.hasOwnProperty.call(none.calls[0].request, 'parent'), false, '全部不可解析时不得带 parent')

  // 2) requester 可解析 → parent 为该 id（exec.agent 不可解析也不影响）。
  const live = { id: 'session-live', session: { cwd: root } }
  const fromRequester = mk({ get: (id) => (id === 'session-live' ? live : undefined), roots: () => [] })
  const liveTask = { ...ghostTask, dispatch: { requester: 'session-live' } }
  await dispatchTask({ ctx: fromRequester.ctx, agent: { id: 'session-dead' }, task: liveTask, root, provider: 'spawn' })
  assert.equal(fromRequester.calls[0].request.parent.id, 'session-live')

  // 3) roots()[0] 可解析 → 用它（requester 仍是 ghost）。
  const fromRoots = mk({ get: (id) => (id === mainAgent.id ? mainAgent : undefined), roots: () => [mainAgent.id] })
  await dispatchTask({ ctx: fromRoots.ctx, agent: undefined, task: ghostTask, root, provider: 'spawn' })
  assert.equal(fromRoots.calls[0].request.parent.id, 'session-main')
})

test('插件 config.auto=true 但契约 false → 契约优先，不派工', async () => {
  const { root } = fresh('conflict')
  setContractAuto(root, false)
  const host = makeHost(root, { dispatch: { auto: true } })
  const added = await host.tool.execute({ action: 'add', title: '冲突', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(host.calls.length, 0, '契约 false 必须压过插件 config true')
  assert.equal(getTask(root, loadContract(root).contract, added.task.id).stage, 'queued-analysis')
})
