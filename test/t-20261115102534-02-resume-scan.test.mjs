// T-20261115102534-02：重启/中断后的队列自动续派（补偿扫描）定向测试。
//
// 覆盖卡上的三条验收：
// ① 重启后停在 analyzing 的卡被自动重新派 analyzer；
// ② 撤销（cancelled）卡明确 skip，遗留工单以 expired（不是 failed）收尾；
// ③ 没有 open claim 的 implementing 卡被重新派 implementer。
// 外加：幂等（活 claim 不重复派 / 冷却窗口内不重复派）与挂载钩子的定时/卸载行为。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../packages/dsh-plugin/index.js'
import {
  ackDispatch,
  addTask,
  getTask,
  initProject,
  listDispatches,
  loadContract,
  queueDispatch,
  releaseTask,
  updateTask,
} from '../packages/core/lib/core.mjs'
import {
  SCAN_CACHE_FILE,
  classifyResumeCandidates,
  registerResumeScan,
  runResumeScan,
} from '../packages/dsh-plugin/host/resume.mjs'

const TEMP_ROOTS = []
after(() => {
  for (const root of TEMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-resume-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: 'resume-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 最小宿主：agents 注册表 + subagents 服务 + workingDirectory。
 * `startActivation` 把子会话登记进注册表，`sessionIsLive` 才能判活。
 */
function makeHost(root) {
  const registry = new Map()
  const calls = []
  const warns = []
  const disposers = []
  const mainAgent = { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } }
  registry.set(mainAgent.id, mainAgent)
  const subagents = {
    calls,
    async startActivation(spec) {
      calls.push(spec)
      const childId = 'child-' + calls.length
      registry.set(childId, { id: childId })
      return { childId }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          get: (id) => registry.get(id),
          list: () => [...registry.values()],
          roots: () => [mainAgent],
        }
      }
      if (name === 'subagents') return subagents
      if (name === 'workingDirectory') return { get: () => root }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    on() {
      return () => {}
    },
    logger: {
      warn(message) {
        warns.push(String(message))
      },
    },
  }
  return {
    ctx,
    registry,
    calls,
    warns,
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          /* best effort */
        }
      }
    },
  }
}

/** 造一张「上一进程派过、子会话已死」的卡：open 工单 + open claim + working 阶段。 */
function seedStaleCard(root, contract, { role = 'analyzer', stages = ['analyzing'], session = 'child-old' } = {}) {
  const task = addTask(root, contract, { title: '卡-' + role, type: 'feat', stage: 'queued-analysis' })
  const agent = role + ':' + task.id
  queueDispatch(root, contract, task.id, { agent, role, requester: 'session-main' })
  ackDispatch(root, contract, task.id, { agent, session, requester: 'session-main' })
  for (const stage of stages) updateTask(root, contract, task.id, { stage }, { source: 'internal' })
  return task.id
}

const AUTO = { dispatch: { auto: true } }

test('候选分类：撤销卡 skip、活 claim skip、死 claim/无 claim 进入重派', () => {
  const live = () => true
  const dead = () => false
  const cancelled = {
    id: 'T-cancel',
    stage: 'cancelled',
    status: 'cancelled',
    dispatch: { id: 'D-cancel', role: 'analyzer', ackedAt: '2026-11-15T00:00:00.000Z' },
    checkpoints: [{ kind: 'claim', agent: 'analyzer:T-cancel', session: 'child-c' }],
  }
  const analyzing = {
    id: 'T-analyzing',
    stage: 'analyzing',
    checkpoints: [{ kind: 'claim', agent: 'analyzer:T-analyzing', session: 'child-a' }],
  }
  const implementing = { id: 'T-implementing', stage: 'implementing', checkpoints: [] }
  const reviewing = { id: 'T-review', stage: 'queued-review', checkpoints: [] }
  const done = { id: 'T-done', stage: 'done', checkpoints: [], dispatch: { id: 'D-done' } }

  const rows = classifyResumeCandidates({
    tasks: [cancelled, analyzing, implementing, reviewing, done],
    isSessionLive: live,
    auto: true,
    canDispatch: true,
  })
  const byId = new Map(rows.map((row) => [row.id, row]))
  assert.equal(byId.get('T-cancel').reason, 'skip:cancelled')
  assert.equal(byId.get('T-analyzing').reason, 'skip:claim-live')
  assert.equal(byId.get('T-implementing').role, 'implementer')
  assert.equal(byId.get('T-implementing').action, 'dispatch')
  assert.equal(byId.get('T-review').role, 'reviewer')
  assert.equal(byId.get('T-done').reason, 'skip:stage:done', '遗留工单要报出来，但终态不重派')

  const reaped = classifyResumeCandidates({
    tasks: [analyzing],
    isSessionLive: dead,
    auto: true,
    canDispatch: true,
  })
  assert.equal(reaped[0].action, 'dispatch')
  assert.equal(reaped[0].role, 'analyzer')

  const autoOff = classifyResumeCandidates({
    tasks: [implementing],
    isSessionLive: dead,
    auto: false,
    canDispatch: false,
  })
  assert.equal(autoOff[0].reason, 'skip:auto-off', '关自动派工时只诊断不派工')
})

test('重启后停在 analyzing 的卡被重新派 analyzer（遗留工单以 expired 回收）', async () => {
  const { root, contract } = freshProject('analyzing')
  const host = makeHost(root)
  const id = seedStaleCard(root, contract)
  const before = getTask(root, contract, id)
  assert.equal(before.dispatch.attempt, 1)

  const scan = await runResumeScan({ ctx: host.ctx, root, contract, config: AUTO })
  assert.equal(scan.dispatched.length, 1, '必须重派一张卡')
  assert.equal(scan.dispatched[0].role, 'analyzer')
  assert.equal(host.calls.length, 1, '只起一个 analyzer 子代理')
  assert.equal(host.calls[0].prompt[0].text.length > 0, true, '派工提示词不能为空')

  const fresh = getTask(root, contract, id)
  assert.equal(fresh.stage, 'analyzing')
  assert.equal(fresh.dispatch.attempt, 2, '重启补偿沿用同一轮 attempt+1')
  const claim = fresh.checkpoints.filter((entry) => entry.kind === 'claim' && unclosed(entry)).pop()
  assert.equal(claim.session, 'child-1', '新工单由新子会话持有')
  assert.equal(host.registry.get('child-1') !== undefined, true, '新子会话在注册表里是活的')

  const cacheFile = path.join(root, '.agents', 'flow', SCAN_CACHE_FILE)
  assert.equal(fs.existsSync(cacheFile), true, '冷却/诊断缓存要落盘')
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  assert.equal(cache.attempts[id].result, 're-dispatch')
  host.dispose()
})

test('没有 open claim 的 implementing 卡被重新派 implementer', async () => {
  const { root, contract } = freshProject('implementing')
  const host = makeHost(root)
  const task = addTask(root, contract, { title: '实现卡', type: 'feat', stage: 'queued-analysis' })
  for (const stage of ['analyzing', 'queued-implementation', 'implementing']) {
    updateTask(root, contract, task.id, { stage }, { source: 'internal' })
  }
  const scan = await runResumeScan({ ctx: host.ctx, root, contract, config: AUTO })
  assert.equal(scan.dispatched.length, 1)
  assert.equal(scan.dispatched[0].role, 'implementer')
  assert.equal(host.calls.length, 1)
  assert.equal(getTask(root, contract, task.id).stage, 'implementing')
  host.dispose()
})

test('撤销卡明确 skip：遗留工单以 expired 收尾，绝不产生 failed 工单', async () => {
  const { root, contract } = freshProject('cancelled')
  const host = makeHost(root)
  const id = seedStaleCard(root, contract, { stages: [] })
  updateTask(root, contract, id, { stage: 'cancelled' }, { cancelReason: '测试撤销', source: 'session' })

  const scan = await runResumeScan({ ctx: host.ctx, root, contract, config: AUTO })
  assert.equal(host.calls.length, 0, '撤销卡不得起子代理')
  assert.equal(scan.dispatched.length, 0)
  const skipped = scan.skipped.find((entry) => entry.id === id)
  assert.equal(skipped.reason, 'skip:cancelled')
  assert.equal(skipped.cleaned, true, '遗留工单应在本次扫描回收')

  const fresh = getTask(root, contract, id)
  assert.equal(fresh.stage, 'cancelled')
  assert.equal(fresh.dispatch.outcome, 'expired', '回收用 expired，不用 failed')
  assert.notEqual(fresh.dispatch.outcome, 'failed')
  const rows = listDispatches(root, contract)
  assert.equal(rows.some((row) => row.status === 'failed'), false, '台账里不得出现 failed 工单')
  const claims = fresh.checkpoints.filter((entry) => entry.kind === 'claim')
  assert.equal(claims.length, 1)
  assert.equal(claims[0].closedAt !== undefined, true)

  /* 没有遗留工单/claim 的撤销卡：纯 skip，不写缓存也不写台账。 */
  const bare = freshProject('cancelled-bare')
  addTask(bare.root, bare.contract, { title: '空撤销卡', type: 'feat', stage: 'cancelled', cancelReason: '无事可做' })
  const bareScan = await runResumeScan({ ctx: makeHost(bare.root).ctx, root: bare.root, contract: bare.contract, config: AUTO })
  assert.equal(bareScan.dispatched.length, 0)
  assert.equal(fs.existsSync(path.join(bare.root, '.agents', 'flow', SCAN_CACHE_FILE)), false, '纯 skip 不落盘')
  host.dispose()
})

test('幂等：活 claim 不重复派；冷却窗口内不重复派，窗口过后才重派', async () => {
  const { root, contract } = freshProject('idempotent')
  const host = makeHost(root)
  const id = seedStaleCard(root, contract)
  const firstAt = Date.parse('2026-11-15T12:00:00.000Z')

  const first = await runResumeScan({ ctx: host.ctx, root, contract, config: AUTO, now: firstAt })
  assert.equal(first.dispatched.length, 1)
  assert.equal(host.calls.length, 1)

  /* 第一次扫描后新 claim 是活的：立刻再扫必须 skip。 */
  const second = await runResumeScan({ ctx: host.ctx, root, contract, config: AUTO, now: firstAt + 1000 })
  assert.equal(second.dispatched.length, 0)
  assert.equal(host.calls.length, 1)
  assert.equal(second.skipped.some((entry) => entry.id === id && entry.reason === 'skip:claim-live'), true)

  /* 把新 claim 正常收口（模拟子代理结束但还没 settle），冷却窗口内仍不重复派。 */
  releaseTask(root, contract, id, { agent: 'analyzer:' + id, outcome: 'ok' })
  const third = await runResumeScan({ ctx: host.ctx, root, contract, config: AUTO, now: firstAt + 5000 })
  assert.equal(host.calls.length, 1, '冷却窗口内不得第二次 spawn')
  assert.equal(third.skipped.some((entry) => entry.id === id && entry.reason === 'skip:cooldown'), true)

  /* 窗口过后（默认 60 秒）才允许重派。 */
  const fourth = await runResumeScan({ ctx: host.ctx, root, contract, config: AUTO, now: firstAt + 120_000 })
  assert.equal(host.calls.length, 2, '冷却过后恢复重派')
  assert.equal(fourth.dispatched.length, 1)
  host.dispose()
})

test('registerResumeScan：挂载后延时触发一次，卸载可取消未触发的定时器', async () => {
  const { root, contract } = freshProject('register')
  const task = addTask(root, contract, { title: '待派卡', type: 'feat', stage: 'queued-analysis' })
  updateTask(root, contract, task.id, { stage: 'analyzing' }, { source: 'internal' })
  const host = makeHost(root)
  assert.equal(registerResumeScan(host.ctx, { config: { dispatch: { auto: true, resumeDelaySeconds: 0 } } }), true)
  await sleep(80)
  assert.equal(host.calls.length, 1, '延时到点必须真的派工')
  assert.equal(host.warns.some((line) => line.includes('resume-scan: 已重新派工')), true)
  host.dispose()

  /* 卸载先于到点：定时器被清掉，不发生派工。 */
  const { root: root2, contract: contract2 } = freshProject('unregister')
  const task2 = addTask(root2, contract2, { title: '待派卡2', type: 'feat', stage: 'queued-analysis' })
  updateTask(root2, contract2, task2.id, { stage: 'analyzing' }, { source: 'internal' })
  const host2 = makeHost(root2)
  assert.equal(registerResumeScan(host2.ctx, { config: { dispatch: { auto: true, resumeDelaySeconds: 0.05 } } }), true)
  host2.dispose()
  await sleep(120)
  assert.equal(host2.calls.length, 0, '卸载后定时器必须失效')
})

test('index apply 接线：插件挂载即注册补偿扫描（auto 打开时到点派工）', async () => {
  const { root, contract } = freshProject('apply')
  const task = addTask(root, contract, { title: '挂载即扫描', type: 'feat', stage: 'queued-analysis' })
  updateTask(root, contract, task.id, { stage: 'analyzing' }, { source: 'internal' })
  const host = makeHost(root)
  apply(host.ctx, { dispatch: { auto: true, resumeDelaySeconds: 0 } })
  await sleep(100)
  assert.equal(host.calls.length, 1, 'apply 挂载后延时扫描应重新派工')
  assert.equal(getTask(root, contract, task.id).dispatch.attempt, 1)
  host.dispose()
})

function unclosed(entry) {
  return typeof entry.closedAt !== 'string' || entry.closedAt === ''
}
