// 决策按会话隔离 + 会话归档自动移除（2026-11-08 用户要求）。
//
// 规则：
//   - 一条 `D-` 只属于提问的会话（`asked_session`）。agent 侧读面（每轮提醒、
//     `flow_decision` 列表/计数）只返回本会话的记录；面板/人工 CLI 仍是全局视图。
//   - `asked_session` 为空的旧记录不属于任何会话，因此对任何会话都不可见。
//   - 会话被归档后（Host workspace registry 的 `archivedSessionIds`），它在
//     台账里的决策全部删除（open 与已关闭都删），并清空指向它们的任务
//     `decision` 指针——不遗留。
//
// 这些用例守的是失败方向：串会话泄漏提醒、归档后留下幽灵决策、以及清理把
// 别人的记录一并删掉。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../packages/dsh-plugin/index.js'
import {
  addDecision,
  addTask,
  answerDecision,
  initProject,
  listDecisions,
  loadContract,
  purgeArchivedDecisions,
  storePaths,
  summarizeDecisions,
  updateDecisionGate,
  updateTask,
  withdrawDecision,
} from '../packages/core/lib/core.mjs'
import { composeTurnReminder } from '../packages/dsh-plugin/host/session.mjs'
import { vetoTask } from '../packages/core/lib/veto.mjs'


/* 历史用例验的是决策会话隔离而不是派工门：进程级把 claim 门降为 warn。 */
process.env.PROJECT_FLOW_CLAIM_GATE = 'warn'

const TEMP_ROOTS = []
const harness = makeHarness()

before(() => {
  apply(harness.ctx, {})
  assert.equal(harness.preStepHandlers().length, 1, 'apply must register exactly one agent/pre-step listener')
})

after(() => {
  harness.disposeAll()
  for (const root of TEMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
})

// ---------------------------------------------------------------- fixtures

/** Minimal host double: agents + webServer + a workspace registry archive set. */
function makeHarness() {
  const handlers = new Map()
  const effects = []
  const live = new Map()
  const rootIds = new Set()
  const archived = { ids: [] }
  const agents = {
    list: () => [...live.values()],
    roots: () => [...live.entries()].filter(([id]) => rootIds.has(id)).map(([, agent]) => agent),
    get: (id) => live.get(id),
  }
  const webServer = {
    register() {
      return () => {}
    },
    getOrigin() {
      return 'http://127.0.0.1:0'
    },
  }
  const workspaceRegistry = {
    get archivedSessionIds() {
      return archived.ids
    },
  }
  const toolDefs = new Map()
  const tools = {
    register(definition) {
      toolDefs.set(definition.name, definition)
      return () => toolDefs.delete(definition.name)
    },
    guard() {
      return () => {}
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'agents') return agents
      if (name === 'workspaceRegistry') return workspaceRegistry
      if (name === 'tools') return tools
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    on(name, handler) {
      const set = handlers.get(name) ?? new Set()
      set.add(handler)
      handlers.set(name, set)
      return () => {
        set.delete(handler)
      }
    },
    logger: {
      warn() {},
    },
  }
  return {
    ctx,
    archived,
    toolDefs,
    addRoot(id, root) {
      const agent = { id, session: { cwd: root, header: { origin: 'main' } } }
      live.set(id, agent)
      rootIds.add(id)
      return agent
    },
    preStepHandlers: () => {
      const set = handlers.get('agent/pre-step')
      return set === undefined ? [] : [...set]
    },
    disposeAll() {
      for (const dispose of effects.splice(0)) {
        try {
          dispose()
        } catch {
          // best effort
        }
      }
    },
  }
}

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pf-decision-scope-${label}-`))
  TEMP_ROOTS.push(root)
  initProject(root, { name: `scope-${label}`, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function seedDecision(root, contract, question, extra = {}) {
  return addDecision(root, contract, {
    kind: 'input',
    question,
    rationale: '会话隔离测试',
    ...extra,
  }).decision
}

/** Records on disk, so "removed" is checked against the store, not a projection. */
function decisionFiles(root, contract) {
  const dir = storePaths(root, contract).decisions
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : []
}

function seedUnfinishedTask(root, contract, title = '待处理任务') {
  // 阶段边由 core 校验（T-20261112151328）：夹具按合法链从 created 走到 implementing。
  let task = addTask(root, contract, { type: 'feat', title })
  for (const stage of ['queued-analysis', 'analyzing', 'queued-implementation', 'implementing']) {
    task = updateTask(root, contract, task.id, { stage })
  }
  return task
}

// ---------------------------------------------------------------- core read model

test('flow_decision：子会话只能 ask（propose），answer 仍被拒；主会话全通', async () => {
  const { root, contract } = freshProject('tool-role')
  const decisionTool = harness.toolDefs.get('flow_decision')
  assert.ok(decisionTool, 'flow_decision 必须注册')
  assert.ok(decisionTool.parameters.properties.task, 'flow_decision list 必须暴露 task 过滤参数（与 CLI --task 对齐）')
  const mainAgent = harness.addRoot('session-main', root)
  const subAgent = { id: 'session-child', session: { cwd: root, header: { origin: 'subagent', delegationDepth: 1, parentSession: 'session-main' } } }
  const subExec = { agent: subAgent }
  const mainExec = { agent: mainAgent }

  const asked = await decisionTool.execute({
    action: 'ask', root, question: '子会话提议：选哪个？', kind: 'input', rationale: '子会话需要用户裁决',
  }, subExec)
  assert.equal(typeof asked.decision?.id, 'string', '子会话 ask 必须成功')
  assert.equal(asked.decision.asked_session, 'session-child')

  const refused = await decisionTool.execute({ action: 'answer', root, id: asked.decision.id, choice: 'a' }, subExec).then(() => null, (error) => error)
  assert.ok(refused !== null, '子会话 answer 必须拒绝')
  assert.match(String(refused.message), /only serve main sessions/)
  assert.match(String(refused.message), /flow_decision ask/, '失败信息给可执行下一步')

  const own = await decisionTool.execute({
    action: 'ask', root, question: '主会话的问题？', kind: 'input', rationale: '主会话问用户',
  }, mainExec)
  const answered = await decisionTool.execute({ action: 'answer', root, id: own.decision.id, choice: 'yes' }, mainExec)
  assert.equal(answered.decision?.status, 'answered')
})

test('读模型按会话过滤：全局视图不变，本会话视图只含自己的记录', () => {
  const { root, contract } = freshProject('filter')
  const own = seedDecision(root, contract, 'A 的问题', { asked_session: 'session-A' })
  const other = seedDecision(root, contract, 'B 的问题', { asked_session: 'session-B' })
  const orphan = seedDecision(root, contract, '没有会话的旧问题')

  assert.deepEqual(
    listDecisions(root, contract).map((item) => item.id),
    [own.id, other.id, orphan.id].sort(),
    'no session keeps the global view',
  )
  assert.deepEqual(listDecisions(root, contract, { session: 'session-A' }).map((item) => item.id), [own.id])
  assert.deepEqual(
    listDecisions(root, contract, { session: 'session-A', all: true }).map((item) => item.id),
    [own.id],
    '--all must not widen a session view',
  )
  assert.equal(listDecisions(root, contract, { session: '' }).length, 3, 'empty session is the global view')

  const scoped = summarizeDecisions(root, contract, { session: 'session-A' })
  assert.equal(scoped.counts.open, 1)
  assert.equal(scoped.counts.total, 1)
  assert.equal(summarizeDecisions(root, contract).counts.total, 3)
  assert.equal(summarizeDecisions(root, contract).counts.open, 3)
  assert.equal(summarizeDecisions(root, contract, { session: 'session-Z' }).counts.open, 0)
})

// ---------------------------------------------------------------- archive purge

test('归档清理：只删归档会话的记录（含已关闭），幂等，dry-run 不写盘', () => {
  const { root, contract } = freshProject('purge')
  const aOpen = seedDecision(root, contract, 'A 的 open', { asked_session: 'session-A' })
  const aClosed = seedDecision(root, contract, 'A 的已答', { asked_session: 'session-A' })
  answerDecision(root, contract, aClosed.id, { choice: '好' })
  const bOpen = seedDecision(root, contract, 'B 的 open', { asked_session: 'session-B' })
  const orphan = seedDecision(root, contract, '没有会话的旧问题')
  assert.equal(decisionFiles(root, contract).length, 4)

  const dry = purgeArchivedDecisions(root, contract, ['session-A'], { dryRun: true })
  assert.deepEqual(dry.removed, [aOpen.id, aClosed.id].sort())
  assert.equal(decisionFiles(root, contract).length, 4, 'dry-run must not delete')

  const real = purgeArchivedDecisions(root, contract, ['session-A'])
  assert.deepEqual(real.removed, [aOpen.id, aClosed.id].sort())
  assert.deepEqual(decisionFiles(root, contract), [`${bOpen.id}.json`, `${orphan.id}.json`].sort())
  assert.deepEqual(purgeArchivedDecisions(root, contract, ['session-A']).removed, [], 'second purge is a no-op')
  assert.deepEqual(purgeArchivedDecisions(root, contract, ['session-unknown']).removed, [])
})

test('归档清理清空指向被删决策的任务指针（否决不遗留）', () => {
  const { root, contract } = freshProject('veto-pointer')
  /* 建在 analyzing（主任务否决只允许该阶段；add 不校验起点，created → analyzing 不是合约边）。 */
  const task = addTask(root, contract, { type: 'feat', title: '被否决的任务', stage: 'analyzing' })
  const veto = vetoTask(root, contract, {
    taskId: task.id,
    reason: '方案不成立',
    asked_session: 'session-veto',
  })
  assert.equal(veto.decision.asked_session, 'session-veto', 'veto decisions carry the session too')
  assert.equal(updateTask(root, contract, task.id, {}).decision, veto.decision.id)

  const purged = purgeArchivedDecisions(root, contract, ['session-veto'])
  assert.deepEqual(purged.removed, [veto.decision.id])
  assert.deepEqual(purged.clearedTasks, [task.id])
  assert.equal(updateTask(root, contract, task.id, {}).decision, null, 'dangling pointer is cleared')
})

// ---------------------------------------------------------------- reminder surface

test('提醒只显示本会话的决策：别的会话与无主记录既不显示也不计数', () => {
  const { root, contract } = freshProject('reminder')
  seedUnfinishedTask(root, contract)
  const own = seedDecision(root, contract, '我自己的问题', { asked_session: 'session-own' })
  seedDecision(root, contract, '别的会话的问题', { asked_session: 'session-other' })
  seedDecision(root, contract, '没有会话的旧问题')

  const mine = composeTurnReminder(root, contract, 'session-own', 2, '')
  assert.ok(mine.includes(own.id), mine)
  assert.ok(mine.includes('我自己的问题'), mine)
  assert.equal(mine.includes('别的会话的问题'), false, mine)
  assert.equal(mine.includes('没有会话的旧问题'), false, mine)
  assert.ok(mine.includes('待决策 1 条'), mine)

  const none = composeTurnReminder(root, contract, 'session-nobody', 2, '')
  assert.ok(none.includes('无待决策'), none)
  assert.equal(none.includes('别的会话的问题'), false, none)
})

test('pre-step：会话归档后，它的决策在提醒生成前被移除', async () => {
  const { root, contract } = freshProject('pre-step')
  const agent = harness.addRoot('session-scope-root', root)
  seedUnfinishedTask(root, contract)
  const mine = seedDecision(root, contract, '我的问题', { asked_session: agent.id })
  const stale = seedDecision(root, contract, '已归档会话的问题', { asked_session: 'session-archived' })
  harness.archived.ids = ['session-archived']

  const listeners = harness.preStepHandlers()
  assert.equal(listeners.length, 1)
  const result = await listeners[0]({ agent, turn: 1, step: 1, messages: [] }, async () => ({
    kind: 'enter',
    messages: [],
  }))
  const text = result.messages[0].content[0].text
  assert.equal(decisionFiles(root, contract).includes(`${stale.id}.json`), false, 'archived decision is gone')
  assert.ok(decisionFiles(root, contract).includes(`${mine.id}.json`), 'own decision stays')
  assert.ok(text.includes(mine.id), text)
  assert.equal(text.includes('已归档会话的问题'), false, text)
})

// ------------------------------- T-20261114161527：决策机制强制化

test('决策强制化：open 任务决策阻塞 queued-review→reviewing 与 reviewing→done，关闭后放行', () => {
  const { root, contract } = freshProject('block')
  const first = addTask(root, contract, { type: 'feat', title: '收口一', stage: 'queued-review' })
  const decision = addDecision(root, contract, {
    kind: 'input',
    question: '任务一是否进入审查？',
    rationale: '收口点必须由用户裁决',
    scope: 'task',
    blocks: [first.id],
    affects: ['lib/x.mjs'],
  }).decision
  assert.equal(decision.scope, 'task')
  assert.throws(
    () => updateTask(root, contract, first.id, { stage: 'reviewing' }),
    (error) => /open 的任务决策/.test(error.message) && error.message.includes(decision.id),
    'queued-review→reviewing 必须被任务决策阻塞并点名决策 id',
  )
  answerDecision(root, contract, decision.id, { choice: '继续' })
  assert.equal(updateTask(root, contract, first.id, { stage: 'reviewing' }).stage, 'reviewing')

  const second = addTask(root, contract, { type: 'feat', title: '收口二', stage: 'reviewing' })
  const doneDecision = addDecision(root, contract, {
    kind: 'input',
    question: '任务二是否可以 done？',
    rationale: 'done 是终态，必须由用户裁决',
    scope: 'task',
    blocks: [second.id],
    affects: ['lib/x.mjs'],
  }).decision
  assert.throws(
    () => updateTask(root, contract, second.id, { stage: 'done' }),
    (error) => /open 的任务决策/.test(error.message) && error.message.includes(doneDecision.id),
  )
  answerDecision(root, contract, doneDecision.id, { choice: '通过' })
  const done = updateTask(root, contract, second.id, { stage: 'done' }, { noDispatch: true, dispatchReason: '决策测试' })
  assert.equal(done.stage, 'done')
})

test('全局决策：创建必须带 gate，关闭必须引用存在的全局门禁', () => {
  const { root, contract } = freshProject('global')
  assert.throws(
    () => addDecision(root, contract, { kind: 'approval', question: '全局无 gate？', rationale: '创建即拒', scope: 'global' }),
    /必须带 --gate/,
    'scope=global 创建时缺 gate 必须拒绝',
  )
  const badGate = addDecision(root, contract, {
    kind: 'approval',
    question: '全局策略二是否批准？',
    rationale: '校验不存在的门禁',
    scope: 'global',
    gate: 'global-nope',
  }).decision
  assert.throws(
    () => answerDecision(root, contract, badGate.id, { choice: 'approve' }),
    /全局门禁不存在/,
  )
  assert.throws(
    () => answerDecision(root, contract, badGate.id, { choice: 'approve', gate: 'global-nope' }),
    /全局门禁不存在/,
  )
  const answered = answerDecision(root, contract, badGate.id, { choice: 'approve', gate: 'global-runtime' })
  assert.equal(answered.status, 'answered')
  assert.equal(answered.gate, 'global-runtime')

  const withdrawn = addDecision(root, contract, {
    kind: 'input',
    question: '全局策略三是否继续？',
    rationale: 'withdraw 也要引用有效门禁',
    scope: 'global',
    gate: 'global-nope',
  }).decision
  assert.throws(() => withdrawDecision(root, contract, withdrawn.id, { reason: '不做了' }), /全局门禁不存在/)
  const closed = withdrawDecision(root, contract, withdrawn.id, { reason: '不做了', gate: 'global-git' })
  assert.equal(closed.status, 'withdrawn')
  assert.equal(closed.gate, 'global-git')
})

test('决策 list：--scope/--status 过滤；子代理 propose 之后主会话可关闭', () => {
  const { root, contract } = freshProject('filters')
  const taskDecision = addDecision(root, contract, {
    kind: 'input',
    question: '任务决策',
    rationale: '过滤测试',
  }).decision
  const globalDecision = addDecision(root, contract, {
    kind: 'approval',
    question: '全局决策',
    rationale: '过滤测试',
    scope: 'global',
    gate: 'global-runtime',
  }).decision
  const taskOnly = listDecisions(root, contract, { scope: 'task' })
  assert.equal(taskOnly.some((item) => item.id === taskDecision.id), true)
  assert.equal(taskOnly.some((item) => item.id === globalDecision.id), false)
  const globalOnly = listDecisions(root, contract, { scope: 'global', all: true })
  assert.equal(globalOnly.some((item) => item.id === globalDecision.id), true)
  const openOnly = listDecisions(root, contract, { status: 'open' })
  assert.equal(openOnly.every((item) => item.status === 'open'), true)

  // 子代理只 propose：asked_session 记子会话；关闭仍由主会话完成。
  const proposed = addDecision(root, contract, {
    kind: 'input',
    question: '子代理提议',
    rationale: '子代理只能建 open 记录',
    asked_session: 'sub-session-1',
  }).decision
  assert.equal(proposed.status, 'open')
  const closed = answerDecision(root, contract, proposed.id, { choice: '同意' })
  assert.equal(closed.status, 'answered')
})

test('[needs-user] 卡：reviewing→done 必须有 answered 决策，withdraw/open 不算，error.details 可读', () => {
  const { root, contract } = freshProject('needs-user')
  const marked = addTask(root, contract, {
    type: 'feat',
    title: '等用户拍板',
    stage: 'reviewing',
    notes: '[needs-user] 发布前必须由用户确认',
  })
  const blocked = (() => {
    try {
      updateTask(root, contract, marked.id, { stage: 'done' }, { noDispatch: true, dispatchReason: '测试' })
      return null
    } catch (error) {
      return error
    }
  })()
  assert.ok(blocked, '没有 answered 决策时必须拒绝')
  assert.match(blocked.message, /\[needs-user\]/)
  assert.deepEqual(blocked.payload.details, { taskId: marked.id, missing: 'decision-answered' })

  const open = addDecision(root, contract, {
    kind: 'approval',
    question: '是否发布？',
    rationale: '发布需要用户决定',
    scope: 'task',
    blocks: [marked.id],
    affects: ['lib/x.mjs'],
  }).decision
  assert.throws(() => updateTask(root, contract, marked.id, { stage: 'done' }), /open 的任务决策|必须有一条 status=answered/)

  const withdrawn = addDecision(root, contract, {
    kind: 'approval',
    question: '撤回方案是否足够？',
    rationale: 'withdraw 不算满足',
    scope: 'task',
    blocks: [marked.id],
    affects: ['lib/x.mjs'],
  }).decision
  withdrawDecision(root, contract, withdrawn.id, { reason: '不采用' })
  assert.throws(() => updateTask(root, contract, marked.id, { stage: 'done' }), /withdrawn 都不算|status=answered|open 的任务决策/)

  answerDecision(root, contract, open.id, { choice: 'approve' })
  const done = updateTask(root, contract, marked.id, { stage: 'done' }, { noDispatch: true, dispatchReason: '测试' })
  assert.equal(done.stage, 'done')

  // 无标记的卡行为不变。
  const plain = addTask(root, contract, { type: 'feat', title: '普通卡', stage: 'reviewing' })
  assert.equal(updateTask(root, contract, plain.id, { stage: 'done' }, { noDispatch: true, dispatchReason: '测试' }).stage, 'done')

  // note 引用本卡也算（不依赖 blocks）。
  const byNote = addTask(root, contract, { type: 'feat', title: 'note 引用卡', stage: 'reviewing', notes: '[needs-user] note 引用' })
  const noted = addDecision(root, contract, {
    kind: 'input',
    question: 'note 引用是否满足？',
    rationale: '验证 note 引用口径',
    scope: 'task',
  }).decision
  answerDecision(root, contract, noted.id, { choice: '可以', note: '见任务 ' + byNote.id + '，用户已确认' })
  assert.equal(updateTask(root, contract, byNote.id, { stage: 'done' }, { noDispatch: true, dispatchReason: '测试' }).stage, 'done')
})

test('全局决策补绑：flow decision update 写 gateHistory；非法/非全局拒绝', () => {
  const { root, contract } = freshProject('bind-gate')
  const decision = addDecision(root, contract, {
    kind: 'approval',
    question: '补绑定的全局决策',
    rationale: '补绑定测试',
    scope: 'global',
    gate: 'global-runtime',
  }).decision
  assert.equal(decision.gate, 'global-runtime')
  assert.throws(() => updateDecisionGate(root, contract, decision.id, { gate: 'global-nope' }), /全局门禁不存在/)
  const bound = updateDecisionGate(root, contract, decision.id, { gate: 'global-git' })
  assert.equal(bound.gate, 'global-git')
  assert.equal(Array.isArray(bound.gateHistory), true)
  assert.equal(bound.gateHistory.at(-1).gate, 'global-git')
  assert.match(String(bound.gateHistory.at(-1).at), /^\d{4}-/)
  const answered = answerDecision(root, contract, decision.id, { choice: 'approve' })
  assert.equal(answered.status, 'answered')
  assert.equal(answered.gate, 'global-git')

  const taskScoped = addDecision(root, contract, { kind: 'input', question: '任务决策', rationale: '非全局' }).decision
  assert.throws(() => updateDecisionGate(root, contract, taskScoped.id, { gate: 'global-runtime' }), /不是全局决策/)
})

test('决策强制：open 决策阻塞 analyzing→queued-implementation，关闭后放行', () => {
  const { root, contract } = freshProject('decision-block')
  const task = addTask(root, contract, { title: '带决策卡', type: 'feat', stage: 'analyzing', mount: { kind: 'module', id: 'framework' } })
  const asked = addDecision(root, contract, { kind: 'approval', question: '要上线吗？', rationale: '验收前确认', scope: 'task', blocks: [task.id], affects: ['src/x.js'] })
  assert.throws(
    () => updateTask(root, contract, task.id, { stage: 'queued-implementation' }, { actorRole: 'analyzer' }),
    /等待 D-/,
  )
  answerDecision(root, contract, asked.decision.id, { choice: asked.decision.options[0]?.id ?? 'approve' })
  assert.equal(updateTask(root, contract, task.id, { stage: 'queued-implementation' }, { actorRole: 'analyzer' }).stage, 'queued-implementation')
})

test('ask 侧：scope=global 未带 gate 直接拒绝并列出可选门禁', () => {
  const { root, contract } = freshProject('ask-gate')
  assert.throws(
    () => addDecision(root, contract, { kind: 'approval', question: '全局问题？', rationale: '全局', scope: 'global' }),
    /必须带 --gate.*global-runtime/,
  )
  const ok = addDecision(root, contract, { kind: 'approval', question: '全局问题2？', rationale: '全局', scope: 'global', gate: 'global-runtime' })
  assert.equal(ok.decision.gate, 'global-runtime')
})

test('choice 决策自动带 withdraw 出口；选它按 withdraw 记录', () => {
  const { root, contract } = freshProject('choice-cancel')
  const asked = addDecision(root, contract, {
    kind: 'choice',
    question: '选哪条路？',
    rationale: '需要退路',
    recommendation: 'a',
    cancelable: true,
    options: [
      { id: 'a', label: 'A', impact: '走 A' },
      { id: 'b', label: 'B', impact: '走 B' },
    ],
  }).decision
  assert.equal(asked.options.some((option) => option.id === 'withdraw'), true)
  assert.equal(asked.options.at(-1).label, '作废此决策')
  const closed = answerDecision(root, contract, asked.id, { choice: 'withdraw' })
  assert.equal(closed.status, 'withdrawn')
  assert.match(closed.withdraw.reason, /作废/)

  const noCancel = addDecision(root, contract, {
    kind: 'choice', question: '没有退路？', rationale: '--no-cancel', recommendation: 'a',
    options: [{ id: 'a', label: 'A', impact: 'a' }, { id: 'b', label: 'B', impact: 'b' }],
    noCancel: true,
  }).decision
  assert.equal(noCancel.options.some((option) => option.id === 'withdraw'), false)
  assert.equal(withdrawDecision(root, contract, noCancel.id, { reason: '旧决策也能 withdraw' }).status, 'withdrawn')
})

