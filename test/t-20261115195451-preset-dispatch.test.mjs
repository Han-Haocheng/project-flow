// T-20261115195451：派工 preset 走宿主契约字段 agentPreset；回执工具面由已注册定义推导；
// 手工 dispatchTaskRecord / auto 两条路径都用「stale contract + flow.json 新 presets」回归。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as core from '../packages/core/lib/core.mjs'
import { addTask, getTask, initProject, loadContract, updateTask } from '../packages/core/lib/core.mjs'
import { dispatchTask, dispatchTaskRecord, resetBuilderAgentsForTests } from '../packages/core/lib/dispatch.mjs'
import { writeContractConfig } from '../packages/core/lib/store/contract.mjs'
import { apply as applyTasks } from '../packages/dsh-plugin/tasks.js'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

/* pf-worker 的真实工具面（registration 过滤后）：无 bash/PTC/ops。 */
const PF_WORKER_ROWS = [
  { moduleName: 'dsh-agent-core' },
  { moduleName: 'dsh-plugin-project-flow' },
  { moduleName: 'dsh-tool-fs' },
  { moduleName: 'dsh-tool-fs-search' },
]

function fresh(label) {
  resetBuilderAgentsForTests()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-preset-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'preset-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

/** capability + preset registry 都按宿主真形态可配：inventory 传 null 表示宿主没有 preset 服务。 */
function makeHost(root, options = {}) {
  const calls = []
  const delivered = []
  const service = {
    calls,
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    async startActivation(spec) { calls.push(spec); return { childId: 'child-' + calls.length } },
    async deliverPrompt(id, blocks) { delivered.push({ id, text: blocks?.[0]?.text }); return true },
  }
  const inventory = options.inventory === undefined ? [{ id: 'pf-worker', isDefault: false, rows: PF_WORKER_ROWS }] : options.inventory
  const presets = {
    async compositionInventory() { return inventory ?? [] },
  }
  const mainAgent = { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } }
  const agents = { get: (id) => (id === mainAgent.id ? mainAgent : undefined), list: () => [mainAgent], roots: () => [mainAgent] }
  const registered = new Map()
  const tools = { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) }, guard() { return () => {} }, get(name) { return registered.has(name) ? { name } : undefined } }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'subagents') return service
      if (name === 'agents') return agents
      if (name === 'agentPresets') return options.presets === false ? undefined : presets
      if (name === 'workingDirectory') return { get: () => root }
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      return undefined
    },
    effect(fn) { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
    logger: { warn() {} },
  }
  return { ctx, calls, delivered, service, agent: mainAgent, registered }
}

function lastReceipt(root, taskId, role) {
  const contract = loadContract(root).contract
  const task = getTask(root, contract, taskId)
  return [...(task.checkpoints ?? [])].reverse().find((point) => point.kind === 'dispatch' && point.role === role)
}

test('手工 dispatchTaskRecord：stale contract + flow.json 新 presets → spawn 带 agentPreset，回执工具面可读', async () => {
  const { root, contract: stale } = fresh('manual')
  writeContractConfig(root, { key: 'dispatch.presets', value: { implementer: 'pf-worker' } })
  const task = addTask(root, loadContract(root).contract, {
    type: 'feat', title: '手工实现', stage: 'queued-implementation',
    mount: { kind: 'module', id: 'dispatch' }, scope: { allow: ['lib/dispatch.mjs'] },
  })
  const host = makeHost(root)
  const out = await dispatchTaskRecord({
    c: core, ctx: host.ctx, agent: host.agent, root, contract: stale,
    task: getTask(root, loadContract(root).contract, task.id),
    config: { dispatch: { auto: false } }, provider: 'spawn',
  })
  assert.equal(host.calls.length, 1, '手工派工必须起实现者')
  assert.equal(host.calls[0].agentPreset, 'pf-worker', 'spawn 必须收到宿主契约字段 agentPreset')
  assert.equal(Object.prototype.hasOwnProperty.call(host.calls[0], 'preset'), false, '不能再传宿主不认识的 preset')
  assert.equal(out.dispatch?.preset, 'pf-worker', '派工结果必须回显 preset')
  const receipt = lastReceipt(root, task.id, 'implementer')
  assert.equal(receipt.preset, 'pf-worker')
  assert.equal(receipt.surfaceSource, 'registry', '工具面必须来自已注册 preset 定义')
  assert.equal(receipt.runCodeDeclared, false)
  assert.equal(receipt.sdkHasWriteShellDeclared, false)
  assert.ok(Array.isArray(receipt.tools) && receipt.tools.includes('dsh-tool-fs'), '回执必须留工具清单摘要')
  assert.equal(receipt.tools.some((name) => /dsh-tool-bash|dsh-tool-executor-ptc|dsh-ops/.test(name)), false)
})

test('auto 入口：add 进 queued-implementation，契约 presets 立即生效（无需重启）', async () => {
  const { root } = fresh('auto')
  writeContractConfig(root, { key: 'dispatch.auto', value: true })
  writeContractConfig(root, { key: 'dispatch.presets', value: { implementer: 'pf-worker' } })
  const host = makeHost(root)
  applyTasks(host.ctx, { dispatch: { auto: true } })
  const tool = host.registered.get('flow_task')
  assert.ok(tool, 'flow_task 必须注册：' + [...host.registered.keys()].join(','))
  const added = await tool.execute({
    action: 'add', title: '自动实现', type: 'feat', root, stage: 'queued-implementation',
  }, { agent: host.agent })
  assert.equal(host.calls.length, 1, 'auto 必须派 implementer')
  assert.equal(host.calls[0].agentPreset, 'pf-worker')
  const receipt = lastReceipt(root, added.task.id, 'implementer')
  assert.equal(receipt.preset, 'pf-worker')
  assert.equal(receipt.surfaceSource, 'registry')
  assert.equal(receipt.runCodeDeclared, false)
  assert.equal(receipt.sdkHasWriteShellDeclared, false)
})

test('merge=true × preset：builder 工具面不符 → 不复用，按 preset 新 spawn', async () => {
  const { root, contract } = fresh('merge-guard')
  const merged = { ...contract, dispatch: { ...contract.dispatch, mergeAnalysisImplementation: true, presets: { implementer: 'pf-worker' } } }
  const host = makeHost(root)
  const task = addTask(root, contract, { type: 'feat', title: '合并卡', stage: 'queued-analysis', scope: { allow: ['lib/dispatch.mjs'] } })
  await dispatchTask({ ctx: host.ctx, agent: host.agent, task, root, provider: 'spawn', contract: merged })
  assert.equal(host.calls.length, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(host.calls[0], 'agentPreset'), false, 'analyzer 无 preset')
  updateTask(root, contract, task.id, { stage: 'analyzing' })
  updateTask(root, contract, task.id, { stage: 'queued-implementation' })
  const impl = await dispatchTask({ ctx: host.ctx, agent: host.agent, task: getTask(root, contract, task.id), root, provider: 'spawn', contract: merged })
  assert.equal(host.calls.length, 2, 'builder 是父组合（无 preset），命中 preset 时必须放弃复用')
  assert.equal(host.calls[1].agentPreset, 'pf-worker', '新 spawn 必须带目标 preset')
  assert.equal(impl.reused, undefined, '不得复用不符 preset 的 builder')
  assert.equal(impl.preset, 'pf-worker')
})

test('merge=true 且 builder 与目标 preset 相同 → 允许复用，回执仍记录 preset 与工具面', async () => {
  const { root, contract } = fresh('merge-reuse')
  const merged = { ...contract, dispatch: { ...contract.dispatch, mergeAnalysisImplementation: true, presets: { analyzer: 'pf-worker', implementer: 'pf-worker' } } }
  const host = makeHost(root)
  const task = addTask(root, contract, { type: 'feat', title: '同 preset 合并', stage: 'queued-analysis', scope: { allow: ['lib/dispatch.mjs'] } })
  await dispatchTask({ ctx: host.ctx, agent: host.agent, task, root, provider: 'spawn', contract: merged })
  assert.equal(host.calls[0].agentPreset, 'pf-worker')
  updateTask(root, contract, task.id, { stage: 'analyzing' })
  updateTask(root, contract, task.id, { stage: 'queued-implementation' })
  const impl = await dispatchTask({ ctx: host.ctx, agent: host.agent, task: getTask(root, contract, task.id), root, provider: 'spawn', contract: merged })
  assert.equal(host.calls.length, 1, '同 preset 才允许复用 builder')
  assert.equal(impl.reused, true)
  assert.equal(impl.merged, true)
  assert.equal(impl.preset, 'pf-worker')
  assert.equal(impl.runCodeDeclared, false)
})

test('后端声明 agentPreset:false → 拒绝派工，不起无隔离子代理', async () => {
  const { root, contract } = fresh('capability')
  const host = makeHost(root, { capabilities: { agentOptions: true, agentPreset: false } })
  const task = addTask(root, contract, { type: 'feat', title: '能力不足', stage: 'queued-implementation' })
  const rejected = await dispatchTask({
    ctx: host.ctx, agent: host.agent, task, root, provider: 'spawn',
    config: { dispatch: { presets: { implementer: 'pf-worker' } } },
  }).then(() => null, (error) => error)
  assert.ok(rejected !== null, '不支持独立 preset 时必须拒绝')
  assert.match(String(rejected.message), /不支持独立 preset/)
  assert.equal(host.calls.length, 0, '不得在没有工具隔离的情况下起子代理')
})

test('preset registry 读不到 → 回执不写 runCode/sdkHasWriteShell（不谎报）', async () => {
  const { root, contract } = fresh('no-registry')
  const host = makeHost(root, { presets: false })
  const task = addTask(root, contract, { type: 'feat', title: '无 registry', stage: 'queued-implementation' })
  const out = await dispatchTask({
    ctx: host.ctx, agent: host.agent, task, root, provider: 'spawn',
    config: { dispatch: { presets: { implementer: 'pf-worker' } } },
  })
  assert.equal(host.calls[0].agentPreset, 'pf-worker')
  assert.equal(out.preset, 'pf-worker')
  assert.equal(out.surfaceSource, 'unknown', '读不到组合时必须标 unknown')
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'runCodeDeclared'), false, '旧实现会在这里谎报 false')
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'sdkHasWriteShellDeclared'), false)
})

test('preset 定义 broken → 回执只标 broken，不猜工具面', async () => {
  const { root, contract } = fresh('broken')
  const host = makeHost(root, { inventory: [{ id: 'pf-worker', isDefault: false, broken: 'row mount failed', rows: [] }] })
  const task = addTask(root, contract, { type: 'feat', title: '坏 preset', stage: 'queued-implementation' })
  const out = await dispatchTask({
    ctx: host.ctx, agent: host.agent, task, root, provider: 'spawn',
    config: { dispatch: { presets: { implementer: 'pf-worker' } } },
  })
  assert.equal(out.surfaceSource, 'broken')
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'runCodeDeclared'), false)
})