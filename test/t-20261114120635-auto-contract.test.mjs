// T-20261114120635：auto 解析以项目契约 dispatch.auto 为第一真源，改 flow.json 无需重启。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getTask, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { writeContractConfig } from '../packages/core/lib/store/contract.mjs'
import { apply as applyTasks } from '../packages/dsh-plugin/tasks.js'
import { dispatchTask } from '../packages/core/lib/dispatch.mjs'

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
  const spec = host.service.calls[0]
  assert.ok(spec.parent, 'spec.parent 不得是 undefined（顶层）')
  assert.equal(spec.parent.id, 'session-main', 'parent 必须从 agents.roots()[0] 解析')
  const task = getTask(root, loadContract(root).contract, added.task.id)
  assert.equal(task.stage, 'analyzing')
  assert.equal(String(task.dispatch?.requester), 'session-main', '工单 requester 应回填解析出的父会话')
})

test('无 exec.agent 且无 agents 注册表 → 不发非法参数，给可读错误', async () => {
  const { root } = fresh('no-parent')
  setContractAuto(root, true)
  const host = makeHost(root, { dispatch: { auto: true } }, false)
  const added = await host.tool.execute({ action: 'add', title: '无父可解析', type: 'feat', root, stage: 'queued-analysis' }, {})
  assert.equal(host.calls.length, 0, '不能把非法参数交给宿主')
  assert.match(String(added.dispatch?.error), /自动派工需要活父会话/)
  assert.equal(getTask(root, loadContract(root).contract, added.task.id).stage, 'queued-analysis')
})

test('parent 候选校验：不可解析 requester → 不带 parent；可解析 requester/roots → 用活 agent', async () => {
  const { root, contract } = fresh('parent-validate')
  const mainAgent = { id: 'session-main', session: { cwd: root } }
  const ghostTask = { ...getTask(root, contract, (await import('../packages/core/lib/core.mjs')).addTask(root, contract, { type: 'feat', title: '候选', stage: 'queued-analysis' }).id), dispatch: { requester: 'session-ghost' } }

  const mk = (agents) => {
    const calls = []
    const service = { calls, async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } } }
    const ctx = { get: (name) => (name === 'agents' ? agents : name === 'subagents' ? service : undefined) }
    return { ctx, calls }
  }

  // 1) requester 与 roots 都不可解析 → 直接可读错误，不发非法参数。
  const none = mk({ get: () => undefined, roots: () => [] })
  const rejected = await dispatchTask({ ctx: none.ctx, agent: { id: 'session-dead' }, task: ghostTask, root, provider: 'spawn' }).then(() => null, (error) => error)
  assert.ok(rejected !== null, '不可解析必须拒绝')
  assert.match(String(rejected.message), /自动派工需要活父会话/)
  assert.equal(none.calls.length, 0, '不得调用 startActivation')

  // 2) requester 可解析 → parent 为该 id（exec.agent 不可解析也不影响）。
  const live = { id: 'session-live', session: { cwd: root } }
  const fromRequester = mk({ get: (id) => (id === 'session-live' ? live : undefined), roots: () => [] })
  const liveTask = { ...ghostTask, dispatch: { requester: 'session-live' } }
  await dispatchTask({ ctx: fromRequester.ctx, agent: { id: 'session-dead' }, task: liveTask, root, provider: 'spawn' })
  assert.equal(fromRequester.calls[0].parent.id, 'session-live')

  // 3) roots()[0] 可解析 → 用它（requester 仍是 ghost）。
  const fromRoots = mk({ get: (id) => (id === mainAgent.id ? mainAgent : undefined), roots: () => [mainAgent.id] })
  await dispatchTask({ ctx: fromRoots.ctx, agent: undefined, task: ghostTask, root, provider: 'spawn' })
  assert.equal(fromRoots.calls[0].parent.id, 'session-main')
})

test('fake 宿主身份校验：parent 缺失→TypeError、非同一实例→UNAUTHORIZED、同一实例→成功', async () => {
  const { root, contract } = fresh('identity')
  const mainAgent = { id: 'session-main', session: { cwd: root } }
  const agents = { get: (id) => (id === mainAgent.id ? mainAgent : undefined), roots: () => [mainAgent.id] }
  const service = {
    calls: [],
    async startActivation(spec) {
      this.calls.push(spec)
      if (spec.parent === undefined) throw new TypeError("Cannot read properties of undefined (reading 'id')")
      if (agents.get(spec.parent.id) !== spec.parent) throw new Error('UNAUTHORIZED: exact live parent agent')
      return { childId: 'child-' + this.calls.length }
    },
  }
  const ctx = { get: (name) => (name === 'agents' ? agents : name === 'subagents' ? service : undefined) }
  const task = (await import('../packages/core/lib/core.mjs')).addTask(root, contract, { type: 'feat', title: '身份', stage: 'queued-analysis' })

  await assert.rejects(() => service.startActivation({ prompt: [], parent: { ...mainAgent } }), /UNAUTHORIZED/)
  await assert.rejects(() => service.startActivation({ prompt: [] }), /reading 'id'/)

  const ok = await dispatchTask({ ctx, agent: mainAgent, task, root, provider: 'spawn' })
  assert.match(String(ok.childId), /^child-\d+$/, '同一实例应成功返回 childId')
  assert.equal(service.calls.at(-1).parent, mainAgent, '必须传同一 Agent 引用')
})

test('preset：默认不传（等工具落地后再切默认）；config 显式配置才启用，空值拒绝', async () => {
  const { root, contract } = fresh('preset')
  const main = { id: 'session-main', session: { cwd: root } }
  const agents = { get: (id) => (id === main.id ? main : undefined), roots: () => [main] }
  const calls = []
  const service = { calls, async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } } }
  /* T-20261115195451：工具面必须能读已注册定义——fake 提供 registry，断言 runCodeDeclared 的真实推导。 */
  const agentPresets = {
    async compositionInventory() {
      return [{ id: 'pf-worker', rows: [{ moduleName: 'dsh-agent-core' }, { moduleName: 'dsh-tool-fs' }] }]
    },
  }
  const ctx = { get: (name) => (name === 'agents' ? agents : name === 'subagents' ? service : name === 'agentPresets' ? agentPresets : undefined) }
  const impl = (await import('../packages/core/lib/core.mjs')).addTask(root, contract, { type: 'feat', title: '实现', stage: 'queued-implementation' })
  const ana = (await import('../packages/core/lib/core.mjs')).addTask(root, contract, { type: 'feat', title: '分析', stage: 'queued-analysis' })
  await dispatchTask({ ctx, agent: main, task: impl, root, provider: 'spawn' })
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'agentPreset'), false, '默认不配置时不得传 agentPreset')
  assert.equal(typeof calls[0].signal?.throwIfAborted, 'function', '未传 signal 时也必须给宿主一个 AbortSignal（T-20261115103404）')
  await dispatchTask({ ctx, agent: main, task: ana, root, provider: 'spawn' })
  assert.equal(Object.prototype.hasOwnProperty.call(calls[1], 'agentPreset'), false, 'analyzer 不带 preset')
  await dispatchTask({ ctx, agent: main, task: impl, root, provider: 'spawn', config: { dispatch: { presets: { implementer: 'custom-worker' } } } })
  assert.equal(calls[2].agentPreset, 'custom-worker', 'config.dispatch.presets 显式配置才启用')
  assert.equal(Object.prototype.hasOwnProperty.call(calls[2], 'preset'), false, '宿主要 agentPreset，不能传 preset（T-20261115195451）')
  const rejected = await dispatchTask({ ctx, agent: main, task: impl, root, provider: 'spawn', config: { dispatch: { presets: { implementer: '' } } } }).then(() => null, (error) => error)
  assert.match(String(rejected?.message), /拒绝静默回退/)
  assert.equal(calls.length, 3, '空 preset 不得调用宿主')

  // T-20261114210721：项目契约 dispatch.presets 优先于插件 mount config。
  const contractWithPreset = { ...contract, dispatch: { ...contract.dispatch, presets: { implementer: 'pf-worker' } } }
  const manual = await dispatchTask({
    ctx, agent: main, task: impl, root, provider: 'spawn', contract: contractWithPreset,
    config: { dispatch: { presets: { implementer: 'custom-worker' } } },
  })
  assert.equal(calls[3].agentPreset, 'pf-worker', '契约 presets 必须覆盖插件 config')
  assert.equal(Object.prototype.hasOwnProperty.call(calls[3], 'preset'), false, '宿主要 agentPreset，不能传 preset（T-20261115195451）')
  assert.equal(manual.runCodeDeclared, false, '手工路径：pf-worker 声明无 run_code')
  assert.equal(manual.sdkHasWriteShellDeclared, false, '手工路径：声明 SDK 无 bash/write')
  const emptyContract = { ...contract, dispatch: { ...contract.dispatch, presets: { implementer: '' } } }
  const rejectedContract = await dispatchTask({
    ctx, agent: main, task: impl, root, provider: 'spawn', contract: emptyContract,
    config: { dispatch: { presets: { implementer: 'custom-worker' } } },
  }).then(() => null, (error) => error)
  assert.match(String(rejectedContract?.message), /拒绝静默回退/)
  assert.equal(calls.length, 4, '契约显式空 preset 不得回退到 config')
})

test('插件 config.auto=true 但契约 false → 契约优先，不派工', async () => {
  const { root } = fresh('conflict')
  setContractAuto(root, false)
  const host = makeHost(root, { dispatch: { auto: true } })
  const added = await host.tool.execute({ action: 'add', title: '冲突', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(host.calls.length, 0, '契约 false 必须压过插件 config true')
  assert.equal(getTask(root, loadContract(root).contract, added.task.id).stage, 'queued-analysis')
})
