// T-20261114105243：dispatch.auto 临时项目浸泡（20 轮混合场景 + 四条不变量）。
// 只写测试；发现 lib 缺陷只在信封上报，不改产品。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as core from '../packages/core/lib/core.mjs'
import { addTask, getTask, initProject, listTasks, loadContract } from '../packages/core/lib/core.mjs'
import { closeDispatchedChild, settleDispatchAfterClose } from '../packages/core/lib/dispatch.mjs'

const ROUNDS = 20
const WINDOW_MS = 5 * 60 * 1000
const MAX_DISPATCH_PER_WINDOW = 6

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-soak-' + label + '-'))
  initProject(root, { name: 'soak-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function fakeService() {
  const calls = []
  const active = new Set()
  return {
    calls,
    active,
    async startActivation(spec) {
      calls.push(spec)
      const id = 'child-' + calls.length
      active.add(id)
      return { childId: id }
    },
    end(id) { active.delete(id) },
    async interruptActivation(id) { active.delete(id) },
  }
}

function makeCtx(root, service) {
  const agent = { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } }
  const ctx = {
    get(name) {
      if (name === 'subagents') return service
      if (name === 'workingDirectory') return { get: () => root }
      if (name === 'agents') return { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent], roots: () => [agent] }
      return undefined
    },
    logger: { warn() {} },
  }
  return { ctx, agent }
}

/** 最近一条本角色 open claim 的 session。 */
function openClaimSession(task, role) {
  const list = Array.isArray(task.checkpoints) ? task.checkpoints : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i]
    if (item.kind === 'claim' && item.role === role && !item.closedAt) return item.session
  }
  return undefined
}

function invariant(root, contract, service, round) {
  const tasks = listTasks(root, contract)
  const issues = []
  const claimsByAgent = new Map()
  for (const task of tasks) {
    const checkpoints = Array.isArray(task.checkpoints) ? task.checkpoints : []
    const openOrders = task.dispatch && !task.dispatch.closedAt ? 1 : 0
    if (openOrders > 1) issues.push(task.id + ' 同卡多个 open 工单')
    const recent = checkpoints.filter((x) => x.kind === 'dispatch' && Date.parse(x.at) >= Date.now() - WINDOW_MS).length
    if (recent > MAX_DISPATCH_PER_WINDOW) issues.push(task.id + ' 5 分钟内派工 ' + recent + ' 次')
    for (const item of checkpoints) {
      if (item.kind !== 'claim' || item.closedAt) continue
      claimsByAgent.set(item.agent, (claimsByAgent.get(item.agent) ?? 0) + 1)
    }
  }
  for (const [agent, count] of claimsByAgent) if (count > 1) issues.push('agent ' + agent + ' 有 ' + count + ' 个 open claim')
  // 存活子会话必须有 open claim。
  const openSessions = new Set()
  for (const task of tasks) for (const item of task.checkpoints ?? []) if (item.kind === 'claim' && !item.closedAt) openSessions.add(item.session)
  for (const id of service.active) if (!openSessions.has(id)) issues.push('存活子会话 ' + id + ' 无 open claim')
  if (issues.length > 0) {
    assert.fail('第 ' + round + ' 轮不变量失败：' + issues.join('；') + '\n台账快照：' + JSON.stringify(tasks.map((t) => ({ id: t.id, stage: t.stage, dispatch: t.dispatch, checkpoints: (t.checkpoints ?? []).map((c) => ({ kind: c.kind, role: c.role, outcome: c.outcome, closedAt: c.closedAt })) })), null, 2).slice(0, 4000))
  }
}

test('dispatch.auto 浸泡 20 轮：混合场景 + 四条不变量', async () => {
  const { root, contract } = fresh('main')
  const service = fakeService()
  const { ctx, agent } = makeCtx(root, service)
  const config = { dispatch: { auto: true } }
  // 无 mount 场景用独立临时项目，避免污染主项目的 docs/module-domain.json。
  const nm = fresh('nomount')
  const nmService = fakeService()
  const nmHost = makeCtx(nm.root, nmService)
  const nmDocs = path.join(nm.root, 'docs')
  fs.mkdirSync(nmDocs, { recursive: true })

  for (let round = 1; round <= ROUNDS; round += 1) {
    // ① 正常链：analyzer → 合格子卡 → settle 派实现者 → reviewer 批准 done。
    const normal = addTask(root, contract, { type: 'feat', title: '正常 ' + round, stage: 'queued-analysis' })
    const a = await import('../packages/core/lib/dispatch.mjs')
    await a.autoDispatchTask({ c: core, ctx, agent, root, contract, task: getTask(root, contract, normal.id), config })
    const aSession = openClaimSession(getTask(root, contract, normal.id), 'analyzer')
    const childTask = addTask(root, contract, { type: 'feat', title: '实现 ' + round, parent: normal.id, stage: 'queued-implementation', mount: { kind: 'module', id: 'dispatch' }, scope: { allow: ['lib/dispatch.mjs'] } })
    const closedA = closeDispatchedChild(ctx, aSession)
    service.end(aSession)
    assert.equal(closedA.outcome, 'ok')
    const settled = await settleDispatchAfterClose({ ctx, agent, root, contract, task: getTask(root, contract, normal.id), result: closedA, config })
    assert.equal(settled.length, 1)
    const implSession = openClaimSession(getTask(root, contract, childTask.id), 'implementer')
    assert.equal(typeof implSession, 'string')
    core.closeDispatch(root, contract, childTask.id, { outcome: 'ok', reason: '实现完成' })
    service.end(implSession)
    core.updateTask(root, contract, childTask.id, { stage: 'queued-review' }, { source: 'internal' })
    await a.autoDispatchTask({ c: core, ctx, agent, root, contract, task: getTask(root, contract, childTask.id), config })
    const revSession = openClaimSession(getTask(root, contract, childTask.id), 'reviewer')
    core.closeDispatch(root, contract, childTask.id, { outcome: 'ok', reason: '批准' })
    service.end(revSession)
    core.updateTask(root, contract, childTask.id, { stage: 'done' }, { source: 'internal' })
    closeDispatchedChild(ctx, revSession)

    // ② reject ×1/×2/×3：第 3 次 needs-human 后不得再有新工单。
    for (const rejects of [1, 2, 3]) {
      const task = addTask(root, contract, { type: 'fix', title: 'reject' + rejects + '-' + round, stage: 'queued-implementation' })
      for (let cycle = 1; cycle <= rejects; cycle += 1) {
        core.queueDispatch(root, contract, task.id, { agent: 'reviewer:' + task.id, role: 'reviewer' })
        core.ackDispatch(root, contract, task.id, { agent: 'reviewer:' + task.id, session: 'rv-' + task.id + '-' + cycle })
        core.releaseTask(root, contract, task.id, { agent: 'reviewer:' + task.id, outcome: 'ok' })
        core.updateTask(root, contract, task.id, { stage: 'queued-implementation' }, { source: 'internal' })
        const closed = closeDispatchedChild(ctx, 'rv-' + task.id + '-' + cycle, { reason: '打回' })
        assert.equal(closed.decision, 'reject')
        const before = getTask(root, contract, task.id)
        await settleDispatchAfterClose({ ctx, agent, root, contract, task: before, result: closed, config })
        if (cycle < rejects) {
          const implSession = openClaimSession(getTask(root, contract, task.id), 'implementer')
          if (implSession !== undefined) {
            core.closeDispatch(root, contract, task.id, { outcome: 'ok', reason: '实现完成' })
            service.end(implSession)
          }
        }
        if (cycle === rejects && rejects === 3) {
          assert.equal(closed.needsHuman, true)
          const beforeOrder = getTask(root, contract, task.id).dispatch?.id
          await settleDispatchAfterClose({ ctx, agent, root, contract, task: getTask(root, contract, task.id), result: { ...closed, needsHuman: true }, config })
          assert.equal(getTask(root, contract, task.id).dispatch?.id, beforeOrder, 'needs-human 后不得产生新工单')
        }
      }
    }

    // ③ 无 mount 主卡（独立项目）：ack/阶段写入失败 → 终止子代理、无 open claim。
    fs.writeFileSync(path.join(nmDocs, 'module-domain.json'), JSON.stringify({ schema: 1, modules: { missing: { title: '临时', owns: [] } }, aspects: {} }))
    const bad = addTask(nm.root, nm.contract, { type: 'feat', title: '无 mount ' + round, stage: 'queued-implementation', mount: { kind: 'module', id: 'missing' } })
    fs.writeFileSync(path.join(nmDocs, 'module-domain.json'), JSON.stringify({ schema: 1, modules: {}, aspects: {} }))
    const spawnedBefore = nmService.calls.length
    try {
      await a.dispatchTaskRecord({ c: core, ctx: nmHost.ctx, agent: nmHost.agent, root: nm.root, contract: nm.contract, task: getTask(nm.root, nm.contract, bad.id), provider: 'spawn', config })
      assert.fail('无 mount 主卡应被拒')
    } catch {
      // 预期
    }
    assert.equal(nmService.calls.length, spawnedBefore + 1, 'spawn 后阶段写入被拒，必须留下一次 spawn 事实')
    const badAfter = getTask(nm.root, nm.contract, bad.id)
    assert.equal(badAfter.stage, 'queued-implementation', '阶段不推进')
    assert.equal(badAfter.checkpoints.some((x) => (x.kind === 'claim' || x.kind === 'dispatch') && !x.closedAt), false, '不得留 open 回执')
    for (const id of nmService.active) assert.notEqual(id, 'child-' + (spawnedBefore + 1), '被拒的子代理必须终止')

    // ④ 过期工单回收。
    const expired = addTask(root, contract, { type: 'chore', title: '过期 ' + round, stage: 'queued-analysis' })
    core.queueDispatch(root, contract, expired.id, { agent: 'analyzer:' + expired.id, role: 'analyzer', ttl: 1 })
    const stale = getTask(root, contract, expired.id).dispatch
    core.updateTask(root, contract, expired.id, { dispatch: { ...stale, expiresAt: '2020-01-01T00:00:00.000Z' } }, { source: 'internal' })
    const requeued = core.queueDispatch(root, contract, expired.id, { agent: 'analyzer:' + expired.id, role: 'analyzer' })
    assert.match(String(requeued.dispatch.id), /-r1-a2$/)

    // ⑤ 崩溃重启不重复派工：同一收口结果二次 settle 幂等。
    const replayTask = addTask(root, contract, { type: 'docs', title: '重放 ' + round, stage: 'queued-analysis' })
    await a.autoDispatchTask({ c: core, ctx, agent, root, contract, task: getTask(root, contract, replayTask.id), config })
    const replaySession = openClaimSession(getTask(root, contract, replayTask.id), 'analyzer')
    const replayClosed = closeDispatchedChild(ctx, replaySession)
    service.end(replaySession)
    await settleDispatchAfterClose({ ctx, agent, root, contract, task: getTask(root, contract, replayTask.id), result: replayClosed, config })
    const beforeReplay = getTask(root, contract, replayTask.id).dispatch?.id
    await settleDispatchAfterClose({ ctx, agent, root, contract, task: getTask(root, contract, replayTask.id), result: replayClosed, config })
    assert.equal(getTask(root, contract, replayTask.id).dispatch?.id, beforeReplay, '重放 settle 不得重复派工')

    invariant(root, contract, service, round)
  }
})
