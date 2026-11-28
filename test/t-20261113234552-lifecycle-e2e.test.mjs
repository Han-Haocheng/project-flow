// T-20261113234552：E2E 生命周期加固——fake 服务发真实 subagent/end，走插件真实挂载点。
// 断言看台账事实（工单/checkpoint/阶段），不看内部函数调用次数。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../packages/dsh-plugin/index.js'
import { apply as applyTasks } from '../packages/dsh-plugin/tasks.js'
import { getTask, initProject, listTasks, loadContract } from '../packages/core/lib/core.mjs'
import { writeContractConfig } from '../packages/core/lib/store/contract.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function makeHarness(root) {
  const handlers = new Map()
  const registered = new Map()
  const calls = []
  const service = {
    calls,
    /* T-20261115195451：真机 spawn 声明 agentPreset；fake 也声明，证明派工走的是宿主契约字段。 */
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
    async startActivation(spec) {
      calls.push(spec)
      return { childId: 'child-' + calls.length }
    },
  }
  /* preset registry 的假替身：roster 是宿主组合（故意带 bash/ptc，验证 pf-worker 注册时
     被过滤）；register 存定义，compositionInventory 把已注册定义一并回读。 */
  const rosterRows = [
    { moduleName: 'dsh-agent-core' },
    { moduleName: 'dsh-tool-bash' },
    { moduleName: 'dsh-tool-executor-ptc' },
    { moduleName: 'dsh-tool-fs' },
  ]
  const presetLoader = { tree: { entries: () => [{ options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: [...rosterRows.map((row, index) => ({ id: 'r' + index, name: row.moduleName }))] } } }] } }
  const presetDefs = new Map()
  const agentPresets = {
    async compositionInventory() {
      return [
        { id: 'default', isDefault: true, rows: rosterRows },
        ...[...presetDefs.entries()].map(([id, def]) => ({
          id,
          rows: def.plugins.map((plugin) => ({ moduleName: plugin.name, enabled: true })),
        })),
      ]
    },
    async register(definition) {
      presetDefs.set(definition.id, definition)
      return async () => { presetDefs.delete(definition.id) }
    },
  }
  const tools = { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) }, guard() { return () => {} }, get(name) { return registered.has(name) ? { name } : undefined } }
  const mainAgent = { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } }
  const agents = { get: (id) => (id === mainAgent.id ? mainAgent : undefined), list: () => [mainAgent], roots: () => [mainAgent] }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'subagents') return service
      if (name === 'agents') return agents
      if (name === 'agentPresets') return agentPresets
      if (name === 'loader') return presetLoader
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      if (name === 'workingDirectory') return { get: () => root }
      if (name === 'webServer') return { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:0' }
      return undefined
    },
    effect(fn) { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
    on(name, handler) { const set = handlers.get(name) ?? new Set(); set.add(handler); handlers.set(name, set); return () => set.delete(handler) },
    logger: { warn() {} },
  }
  apply(ctx, { dispatch: { auto: true } })
  applyTasks(ctx, { dispatch: { auto: true } })
  const exec = { agent: mainAgent }
  const emit = (name, payload) => { for (const handler of handlers.get(name) ?? []) handler(payload) }
  return { registered, ctx, exec, service, emit, handlers }
}

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-life-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'life-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

test('生命周期：真实 subagent/end → close(ok)；异常结束 → close(failed) → attempt+1', async (t) => {
  const { root, contract } = fresh('cycle')
  const host = makeHarness(root)
  const taskTool = host.registered.get('flow_task')
  assert.ok(taskTool, '注册工具：' + [...host.registered.keys()].join(','))
  const subtaskTool = host.registered.get('flow_subtask')

  const main = await taskTool.execute({ action: 'add', title: '父卡', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  const parentId = main.task.id
  // analyzer 拆一张合格子卡（noDispatch），然后发真实 subagent/end。
  await subtaskTool.execute({
    action: 'add', parent: parentId, title: '子卡', type: 'feat',
    mountKind: 'module', mount: 'dispatch', scope: { allow: ['lib/dispatch.mjs'] }, noDispatch: true,
  }, host.exec)
  const childId = getTask(root, contract, parentId).checkpoints.filter((x) => x.kind === 'claim' && !x.closedAt).at(-1)?.session
  assert.equal(typeof childId, 'string', 'analyzer 必须有真实 claim session')
  /* T-20261115195451：settle 路径必须把契约 preset 带到 startActivation。 */
  writeContractConfig(root, { key: 'dispatch.presets', value: { implementer: 'pf-worker' } })
  host.emit('subagent/end', { local: true, id: childId, provider: 'spawn', stopReason: 'completed' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const after = getTask(root, contract, parentId)
  assert.equal(after.stage, 'analyzing', '父卡仍在分析中（不新增回退边）')
  const children = listTasks(root, contract).filter((t) => t.parent === parentId)
  assert.equal(children.length, 1)
  const child = getTask(root, contract, children[0].id)
  // 真实 subagent/end 已走 closeDispatchedChild：工单 ok、claim 关闭。
  assert.equal(after.dispatch?.outcome, 'ok', 'analyzer 工单必须由真实 end 收口为 ok')
  assert.equal(after.checkpoints.some((x) => x.kind === 'claim' && !x.closedAt), false, 'analyzer claim 必须释放')
  // T-20261114000100：settle 复用派工回执里的 auto 决议，真实 end 必须派实现者。
  assert.equal(child.stage, 'implementing', '真实 end → settle 必须派实现者')
  assert.equal(typeof child.dispatch?.id, 'string', '实现者工单必须落台账')
  assert.ok(
    host.service.calls.some((spec) => spec.agentPreset === 'pf-worker'),
    'settle 派出的 implementer 必须带 agentPreset=pf-worker（宿主契约字段，T-20261115195451）',
  )
  assert.equal(
    host.service.calls.some((spec) => Object.prototype.hasOwnProperty.call(spec, 'preset')),
    false,
    '不能再用宿主不认识的 preset 字段',
  )
  const implReceipt = [...(child.checkpoints ?? [])].reverse().find((point) => point.kind === 'dispatch' && point.role === 'implementer')
  assert.equal(implReceipt?.preset, 'pf-worker', 'dispatch checkpoint 必须记录 preset')
  assert.equal(implReceipt?.surfaceSource, 'registry', '工具面必须来自已注册 preset 定义')
  assert.equal(implReceipt?.runCodeDeclared, false, 'pf-worker 声明无 run_code（由已注册组合推导）')
  assert.equal(implReceipt?.sdkHasWriteShellDeclared, true, 'pf-worker=implementer 别名应声明 bash（由已注册组合推导）')
  assert.ok(Array.isArray(implReceipt?.tools) && implReceipt.tools.includes('dsh-tool-fs'), '回执要记录工具清单摘要')
  assert.equal(implReceipt.tools.some((name) => /dsh-tool-executor-ptc|dsh-ops/.test(name)), false, '实现者工具清单不得含 PTC/ops（bash 按四角色契约允许）')
  // T-20261114160213：settle 子卡分支必须留下持久化诊断（真机可据此定位差异）。
  assert.ok(after.checkpoints.some((x) => x.kind === 'settle' && x.phase === 'called'), '缺 settle called 诊断（hook 未调用）')
  assert.ok(after.checkpoints.some((x) => x.kind === 'settle' && x.phase === 'invoked'), '缺 settle invoked 诊断（settle 早退）')
  assert.ok(after.checkpoints.some((x) => x.kind === 'settle' && x.phase === 'entered'), '缺 settle entered 诊断')
  assert.ok(
    after.checkpoints.some((x) => x.kind === 'settle' && x.phase === 'dispatch' && x.child === child.id),
    '缺 settle dispatch 诊断：' + JSON.stringify(after.checkpoints.filter((x) => x.kind === 'settle')),
  )

  // 异常结束：reviewer 子会话在没有推进阶段时结束 → close(failed) + claim 释放 + attempt+1。
  const reviewTask = await taskTool.execute({ action: 'add', title: '审查卡', type: 'feat', root, stage: 'queued-review' }, host.exec)
  const reviewId = reviewTask.task.id
  const reviewSession = getTask(root, contract, reviewId).checkpoints.filter((x) => x.kind === 'claim' && !x.closedAt).at(-1)?.session
  host.emit('subagent/end', { local: true, id: reviewSession, provider: 'spawn', stopReason: 'aborted' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const failed = getTask(root, contract, reviewId)
  assert.equal(failed.dispatch.outcome, 'failed', '异常结束必须 close(failed)')
  assert.equal(failed.dispatch.attempt, 1)
  assert.equal(failed.checkpoints.some((x) => x.kind === 'claim' && !x.closedAt), false, 'claim 必须释放')
  assert.equal(failed.stage, 'reviewing', '阶段停在 working，等下一轮')
})

test('agent/disposed 路径也接 settle：无 subagent/end 时仍派实现者', async () => {
  const { root, contract } = fresh('disposed')
  const host = makeHarness(root)
  const taskTool = host.registered.get('flow_task')
  const subtaskTool = host.registered.get('flow_subtask')
  const main = await taskTool.execute({ action: 'add', title: 'disposed 父卡', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  const parentId = main.task.id
  await subtaskTool.execute({ action: 'add', parent: parentId, title: 'disposed 子卡', type: 'feat', mountKind: 'module', mount: 'dispatch', scope: { allow: ['lib/dispatch.mjs'] }, noDispatch: true }, host.exec)
  const childSession = getTask(root, contract, parentId).checkpoints.filter((x) => x.kind === 'claim' && !x.closedAt).at(-1)?.session
  assert.equal(typeof childSession, 'string')
  host.emit('agent/disposed', { agent: { id: childSession, session: { cwd: root, header: { origin: 'subagent', delegationDepth: 1, parentSession: host.exec.agent.id } } } })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const after = getTask(root, contract, parentId)
  assert.ok(after.checkpoints.some((x) => x.kind === 'settle' && x.phase === 'called'), 'disposed 路径缺 settle/called：' + JSON.stringify(after.checkpoints.filter((x) => x.kind === 'settle')))
  const child = listTasks(root, contract).find((t) => t.parent === parentId)
  assert.equal(child.stage, 'implementing', 'disposed 收口后必须派实现者')
})

test('可续聊子代理 agent/status=idle 也接 settle：不依赖 disposed/subagent-end', async () => {
  const { root, contract } = fresh('idle')
  const host = makeHarness(root)
  const taskTool = host.registered.get('flow_task')
  const subtaskTool = host.registered.get('flow_subtask')
  const main = await taskTool.execute({ action: 'add', title: 'idle 父卡', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  const parentId = main.task.id
  await subtaskTool.execute({ action: 'add', parent: parentId, title: 'idle 子卡', type: 'feat', mountKind: 'module', mount: 'dispatch', scope: { allow: ['lib/dispatch.mjs'] }, noDispatch: true }, host.exec)
  const childSession = getTask(root, contract, parentId).checkpoints.filter((x) => x.kind === 'claim' && !x.closedAt).at(-1)?.session
  assert.equal(typeof childSession, 'string')
  host.emit('agent/status', { status: 'idle', agent: { id: childSession, session: { cwd: root, header: { origin: 'subagent', delegationDepth: 1, parentSession: host.exec.agent.id } } } })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const after = getTask(root, contract, parentId)
  assert.ok(after.checkpoints.some((x) => x.kind === 'settle' && x.phase === 'called'), 'idle 路径缺 settle/called')
  const child = listTasks(root, contract).find((t) => t.parent === parentId)
  assert.equal(child.stage, 'implementing', 'idle 收口后必须派实现者')
})

test('子会话心跳双证据（E2E 侧限制记录）', { skip: 'fake agents 注册表不提供 live child sessions（sessions.get 恒 undefined），真实 subagent/start 心跳注册路径无法在本夹具触发；双证据已由 test/t-20261108-heartbeat-session.test.mjs 覆盖，不伪造绿。' }, () => {})
