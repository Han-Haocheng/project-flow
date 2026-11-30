// T-20261130103458：`flow_task` 的「会话日常写路径」动作面（D-20261130-01 hybrid）。
//
// 这组用例锁四件事：
//   ① 新动作/新参数都挂在同一张工具面上；每个新动作对未知参数仍先被白名单拒绝；
//   ② done 无 remote 时等价于 update stage=done；有 remote（local adapter）时先校验
//      再关 issue，PR 未合并/校验失败时卡与 issue 都不动（fail-closed）；
//   ③ next 是纯读（台账文件一字节不变），终态明确返回 terminal:true 而不是编一个下一步；
//   ④ claim/release/art/analysis/review/verify 走 core 的写入口，结果可从台账读回。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { addTask, getTask, initProject, listTasks, loadContract, updateTask } from '../packages/core/lib/core.mjs'
import { apply as applyTasks } from '../packages/dsh-plugin/tasks.js'
import { mergeDispatchResults } from '../packages/dsh-plugin/tools/tasks.mjs'

const ROOTS = []

after(() => {
  for (const root of ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-task-actions-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 't-actions-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

/** 记录每次派工的假 subagents 服务：本组用例不需要真起子代理。 */
function fakeSubagents() {
  const calls = []
  return {
    calls,
    async startActivation(spec) {
      calls.push({ label: spec.label })
      return { childId: 'child-' + calls.length }
    },
  }
}

/** 与 lib/host/tools.mjs 的挂载形状一致的最小宿主（同 CAS 工具用例的夹具）。 */
function makeHost(root, { subagents = fakeSubagents() } = {}) {
  const registered = new Map()
  const tools = {
    register(definition) {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
    guard() {
      return () => {}
    },
    restrict() {
      return () => {}
    },
    get(name) {
      return registered.has(name) ? { name } : undefined
    },
  }
  const sessionAgent = {
    id: 'session-actions',
    session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } },
  }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'subagents') return subagents
      if (name === 'workingDirectory') return { get: () => root }
      if (name === 'agents') {
        return {
          get: (id) => (id === sessionAgent.id ? sessionAgent : undefined),
          list: () => [sessionAgent],
          roots: () => [sessionAgent],
        }
      }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          // 卸载失败不影响断言
        }
      }
    },
    on() {
      return () => {}
    },
    logger: { warn() {} },
  }
  applyTasks(ctx)
  const tool = registered.get('flow_task')
  assert.ok(tool, 'flow_task must be registered')
  const exec = { agent: sessionAgent }
  return { tool, exec, subagents }
}

function rawTask(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
}

const NEW_ACTIONS = ['done', 'next', 'verify', 'claim', 'release', 'art', 'analysis', 'review']

test('动作面：新动作/新参数在 schema 中，每个新动作仍拒绝未知参数', async () => {
  const { root } = freshProject('schema')
  const { tool, exec } = makeHost(root)
  const actions = tool.parameters.properties.action.enum
  for (const action of NEW_ACTIONS) assert.ok(actions.includes(action), 'schema 缺动作 ' + action)
  const args = [
    'mount', 'mountKind', 'branch', 'base', 'remote', 'adapter', 'repo', 'noDispatch', 'noArtifact',
    'role', 'pr', 'text', 'author', 'verdict', 'agent', 'outcome', 'summary', 'file', 'timeout',
  ]
  for (const key of args) assert.ok(tool.parameters.properties[key], 'schema 缺参数 ' + key)
  assert.equal(tool.parameters.additionalProperties, false)
  for (const action of NEW_ACTIONS) {
    await assert.rejects(
      tool.execute({ action, id: 'T-20260101000000', bogus: 1 }, exec),
      (error) => error?.message === 'invalid: flow_task ' + action + ' does not accept "bogus"',
      action + ' 必须拒绝未知参数（白名单是唯一拦截点）',
    )
  }
})

test('add：mount/mountKind 成对写入，只给一半被拒；update 可清空', async () => {
  const { root } = freshProject('mount')
  const { tool, exec } = makeHost(root)
  const created = await tool.execute(
    { action: 'add', type: 'feat', title: '挂载卡', mountKind: 'module', mount: 'core' },
    exec,
  )
  assert.deepEqual(created.task.mount, { kind: 'module', id: 'core' })
  const bare = await tool.execute({ action: 'add', type: 'feat', title: '无挂载卡' }, exec)
  assert.equal(Object.hasOwn(bare.task, 'mount'), false)
  await assert.rejects(
    tool.execute({ action: 'add', type: 'feat', title: '半挂载', mount: 'core' }, exec),
    /mount 与 mountKind 必须成对给出/,
  )
  const cleared = await tool.execute({ action: 'update', id: created.task.id, mount: 'none' }, exec)
  assert.equal(cleared.task.mount, null)
})

test('add：branch 建卡即开线（分支 + source.line）；base 不存在整笔回滚', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-task-actions-branch-'))
  ROOTS.push(root)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  fs.writeFileSync(path.join(root, 'README.md'), 'x\n')
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init'])
  initProject(root, { name: 't-actions-branch', noGates: true })
  const contract = loadContract(root).contract
  const { tool, exec } = makeHost(root)

  const created = await tool.execute({ action: 'add', type: 'feat', title: '开线卡', branch: true, base: 'main' }, exec)
  const expected = 'line/' + created.task.id.toLowerCase()
  assert.equal(created.line.branch, expected)
  assert.equal(created.line.base.length, 40, 'source.line.base 应是完整 sha')
  const branches = spawnSync('git', ['-C', root, 'branch', '--list'], { encoding: 'utf8' }).stdout
  assert.match(branches, new RegExp(expected.replace('/', '\\/')))

  const before = listTasks(root, contract).length
  await assert.rejects(
    tool.execute({ action: 'add', type: 'feat', title: '坏基线', branch: true, base: 'no-such-base' }, exec),
    /base 不存在/,
  )
  assert.equal(listTasks(root, contract).length, before, '建分支失败不得留下卡')
})

test('update 派工结果：两条同时发生时 dispatch 与 afterDispatch 都在，不互相覆盖（复审红-4）', () => {
  const automatic = { role: 'implementer', from: 'queued-implementation', to: 'implementing' }
  const aggregated = { role: 'analyzer', from: 'implementing', to: 'queued-analysis' }
  assert.deepEqual(mergeDispatchResults(automatic, undefined), { dispatch: automatic }, '只有自动派工：仍叫 dispatch')
  assert.deepEqual(mergeDispatchResults(undefined, aggregated), { dispatch: aggregated }, '只有聚合派工：仍叫 dispatch（旧形状）')
  const both = mergeDispatchResults(automatic, aggregated)
  assert.equal(Object.keys(both).length, 2, '两条派工都必须在结果里可见')
  assert.deepEqual(both.dispatch, automatic, 'dispatch 保留本次写入的自动派工')
  assert.deepEqual(both.afterDispatch, aggregated, 'afterDispatch 保留父任务聚合派工')
  assert.deepEqual(mergeDispatchResults(undefined, undefined), {}, '没有派工时不多出键')
})

test('add --branch：adoptLine 冲突时走补偿回滚（删分支 / purge 卡 / 审计留存）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-task-actions-rollback-'))
  ROOTS.push(root)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  fs.writeFileSync(path.join(root, 'README.md'), 'x\n')
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init'])
  initProject(root, { name: 't-actions-rollback', noGates: true })
  const contract = loadContract(root).contract
  const { tool, exec } = makeHost(root)

  /* 预置冲突：线名（分支名 slug 后的卡号）已被另一条分支占用 → adoptLine 抛 conflict。
     这一步发生在 addTask 写卡之后，因此必然走 add 的补偿回滚分支。 */
  const id = 'T-20261130120000'
  const name = id.toLowerCase()
  const manifestPath = path.join(root, '.agents', 'flow', 'worktrees.json')
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      worktrees: [
        {
          name,
          branch: 'line/other',
          path: path.join(root, '.worktrees', name),
          card: 'T-20261130000000',
          cards: ['T-20261130000000'],
          base: '0'.repeat(40),
          status: 'active',
          created_at: new Date().toISOString(),
        },
      ],
    }),
  )
  const before = listTasks(root, contract).length

  await assert.rejects(
    tool.execute({ action: 'add', type: 'feat', title: '冲突开线卡', id, branch: true, base: 'main' }, exec),
    (error) =>
      /线名已被另一条分支占用/.test(error.message) &&
      /已回滚/.test(error.message) &&
      error.message.includes('卡 ' + id) &&
      error.message.includes('分支 line/' + name),
    '错误文案必须说清冲突原因与已回滚项',
  )

  // ① 分支被删：git 里不剩 line/<卡号>
  const branches = spawnSync('git', ['-C', root, 'branch', '--list', 'line/' + name], { encoding: 'utf8' })
  assert.equal(String(branches.stdout).trim(), '', '回滚必须删掉刚建的分支')

  // ② 卡被 purge：台账里没有该 id
  assert.equal(fs.existsSync(path.join(root, '.agents', 'tasks', id + '.json')), false, '卡文件必须被删')
  assert.equal(listTasks(root, contract).some((task) => task.id === id), false, 'listTasks 里不得残留')
  assert.equal(listTasks(root, contract).length, before, '任务总数回到建卡前')

  // ③ 审计留存：task-purge 审计文件带 id / 原因 / source
  const auditDir = path.join(root, '.agents', 'flow', 'logs', 'task-purge')
  const audits = fs.readdirSync(auditDir).filter((file) => file.startsWith(id + '-'))
  assert.equal(audits.length, 1, 'purge 必须留一条审计')
  const audit = JSON.parse(fs.readFileSync(path.join(auditDir, audits[0]), 'utf8'))
  assert.equal(audit.id, id)
  assert.equal(audit.source, 'flow task rm --purge')
  assert.match(audit.reason, /补偿回滚/, '审计原因要写明是建卡补偿')
  assert.match(audit.reason, /线名已被另一条分支占用/, '审计要带真实失败原因')

  // ④ 回滚不能误删别人那条线记录
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.worktrees.length, 1)
  assert.equal(manifest.worktrees[0].branch, 'line/other')
})

test('next：纯读（台账文件不变），给主推荐/备选；终态 terminal:true 且没有下一步', async () => {
  const { root, contract } = freshProject('next')
  const { tool, exec } = makeHost(root)
  const task = addTask(root, contract, { type: 'feat', title: '实现中的卡', stage: 'implementing' })
  const file = path.join(root, '.agents', 'tasks', task.id + '.json')
  const before = fs.readFileSync(file, 'utf8')
  const step = await tool.execute({ action: 'next', id: task.id }, exec)
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'next 不得写台账')
  assert.equal(step.stage, 'implementing')
  assert.equal(step.terminal, false)
  assert.equal(step.next.stage, 'queued-review')
  assert.equal(step.next.actor, 'session')
  assert.equal(typeof step.acceptance.executable, 'number')

  const analyzing = addTask(root, contract, { type: 'feat', title: '分析中的卡', stage: 'analyzing' })
  const second = await tool.execute({ action: 'next', id: analyzing.id }, exec)
  assert.equal(second.next.stage, 'queued-implementation', '主推荐 = 拆任务')
  assert.ok(second.alternatives.some((row) => row.stage === 'done'), '备选里应有汇总收口边')

  const finished = addTask(root, contract, { type: 'feat', title: '终态卡', stage: 'analyzing' })
  updateTask(root, contract, finished.id, { stage: 'done' })
  const terminal = await tool.execute({ action: 'next', id: finished.id }, exec)
  assert.equal(terminal.terminal, true)
  assert.equal(terminal.next, null)
  assert.deepEqual(terminal.alternatives, [])
  assert.match(terminal.note, /终态/)
})

test('verify：cmd:true 通过并写回执；失败写 ok:false；无验收项 skipped 不写盘', async () => {
  const { root, contract } = freshProject('verify')
  const { tool, exec } = makeHost(root)
  const task = addTask(root, contract, { type: 'feat', title: '验收卡', acceptance: ['cmd:true'] })
  const result = await tool.execute({ action: 'verify', id: task.id, timeout: 30 }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.executed, 1)
  assert.equal(result.passed, 1)
  assert.equal(getTask(root, contract, task.id).verification.ok, true)

  const failing = addTask(root, contract, { type: 'feat', title: '失败验收', acceptance: ['cmd:false'] })
  await assert.rejects(
    tool.execute({ action: 'verify', id: failing.id }, exec),
    (error) => error?.code === 'check-failed' && /验收未通过/.test(error.message),
  )
  assert.equal(getTask(root, contract, failing.id).verification.ok, false, '失败也要留回执')

  const empty = addTask(root, contract, { type: 'feat', title: '空验收' })
  const skipped = await tool.execute({ action: 'verify', id: empty.id }, exec)
  assert.equal(skipped.skipped, 'no-executable-acceptance')
  assert.equal(getTask(root, contract, empty.id).verification, undefined)
})

test('claim → release：回执开合；重复 release 被拒', async () => {
  const { root, contract } = freshProject('claim')
  const { tool, exec } = makeHost(root)
  const task = addTask(root, contract, { type: 'feat', title: '领取卡', stage: 'analyzing' })
  const claimed = await tool.execute(
    { action: 'claim', id: task.id, agent: 'agent-analyzer', role: 'analyzer' },
    exec,
  )
  const openClaims = (claimed.task.checkpoints ?? []).filter((item) => item.kind === 'claim')
  assert.equal(openClaims.length, 1)
  assert.equal(openClaims[0].agent, 'agent-analyzer')
  assert.equal(openClaims[0].closedAt, undefined)

  const released = await tool.execute(
    { action: 'release', id: task.id, agent: 'agent-analyzer', outcome: 'ok', summary: '分析完成' },
    exec,
  )
  const closed = (released.task.checkpoints ?? []).filter((item) => item.kind === 'claim').at(-1)
  assert.equal(closed.outcome, 'ok')
  assert.equal(typeof closed.closedAt, 'string')

  await assert.rejects(
    tool.execute({ action: 'release', id: task.id, agent: 'agent-analyzer', outcome: 'ok' }, exec),
    /no open claim/,
  )
})

test('art：put 写指针，list/show 读回；缺件时报 usage', async () => {
  const { root, contract } = freshProject('art')
  const { tool, exec } = makeHost(root)
  const task = addTask(root, contract, { type: 'feat', title: '产物卡', stage: 'implementing' })
  fs.writeFileSync(path.join(root, 'report.md'), '# 实现报告\n\n' + 'x'.repeat(240) + '\n')
  const put = await tool.execute(
    { action: 'art', id: task.id, role: 'implementer', summary: '实现交接', file: 'report.md' },
    exec,
  )
  assert.equal(put.artifact.role, 'implementer')
  assert.equal(put.artifact.summary, '实现交接')
  assert.match(put.artifact.path, /^\.agents\/reports\//)

  const listed = await tool.execute({ action: 'art', id: task.id }, exec)
  assert.equal(listed.total, 1)
  const shown = await tool.execute({ action: 'art', id: task.id, role: 'implementer' }, exec)
  assert.match(shown.content, /# 实现报告/)

  await assert.rejects(
    tool.execute({ action: 'art', id: task.id, role: 'implementer', summary: '缺文件' }, exec),
    /art put 需要 role、summary、file 同时给出/,
  )
})

test('analysis/review：append-only 写入；缺 verdict 与实现者自审都被拒', async () => {
  const { root, contract } = freshProject('review')
  const { tool, exec } = makeHost(root)
  const task = addTask(root, contract, { type: 'feat', title: '审查卡', stage: 'reviewing' })
  const analysis = await tool.execute(
    { action: 'analysis', id: task.id, text: '分析结论', author: 'analyzer-a' },
    exec,
  )
  assert.equal(analysis.task.analysis.at(-1).text, '分析结论')

  await assert.rejects(
    tool.execute({ action: 'review', id: task.id, text: '结论', author: 'reviewer-r' }, exec),
    /review 需要 verdict/,
  )
  const review = await tool.execute(
    { action: 'review', id: task.id, text: '通过', author: 'reviewer-r', verdict: 'accept' },
    exec,
  )
  assert.equal(review.task.review.at(-1).verdict, 'accept')

  // 实现者自审：author === owner 必须被拒（core 同一条规则）。
  await tool.execute({ action: 'update', id: task.id, owner: 'session-actions' }, exec)
  await assert.rejects(
    tool.execute({ action: 'review', id: task.id, text: '自审', author: 'session-actions', verdict: 'accept' }, exec),
    /不能是实现者/,
  )
})

test('done（无 remote）：等价于 update stage=done；noDispatch 缺 reason 被拒', async () => {
  const { root, contract } = freshProject('done-local')
  const { tool, exec } = makeHost(root)
  const a = addTask(root, contract, { type: 'feat', title: 'done 收口', stage: 'analyzing' })
  const b = addTask(root, contract, { type: 'feat', title: 'update 收口', stage: 'analyzing' })
  const doneA = await tool.execute({ action: 'done', id: a.id }, exec)
  const updatedB = await tool.execute({ action: 'update', id: b.id, stage: 'done' }, exec)
  assert.equal(doneA.task.stage, 'done')
  assert.equal(doneA.task.status, 'done')
  assert.deepEqual(doneA.remoteCheck, {})
  assert.equal(updatedB.task.stage, 'done')
  assert.equal(getTask(root, contract, a.id).status, 'done', '落盘结果与 update 一致')

  const c = addTask(root, contract, { type: 'feat', title: '覆盖卡', stage: 'analyzing' })
  await assert.rejects(
    tool.execute({ action: 'done', id: c.id, noDispatch: true }, exec),
    /noDispatch 必须同时给 reason/,
  )
  await assert.rejects(tool.execute({ action: 'done', id: b.id, pr: 3 }, exec), /没有 remote/)
})

test('done（local adapter）：先校验再关 issue；PR 未合并时卡与 issue 都不动', async () => {
  const { root, contract } = freshProject('done-remote')
  const { tool, exec } = makeHost(root)
  const created = await tool.execute(
    { action: 'add', type: 'feat', title: '远程收口卡', stage: 'analyzing', remote: true },
    exec,
  )
  assert.equal(created.remote.provider, 'local')
  assert.equal(created.task.remote.number, 1)
  assert.match(created.url, /^local:\/\//)

  const issueFile = path.join(root, '.agents', 'flow', 'local-issues', '1.json')
  // 本地伪 issue 没有 PR 概念 → 明确未合并 → fail-closed：卡与 issue 都不动。
  await assert.rejects(
    tool.execute({ action: 'done', id: created.task.id, pr: 7 }, exec),
    (error) => error?.code === 'io' && /未合并/.test(error.message),
  )
  assert.equal(getTask(root, contract, created.task.id).stage, 'analyzing', '校验失败不放行')
  assert.equal(JSON.parse(fs.readFileSync(issueFile, 'utf8')).state, 'open', 'issue 也不能先被关')

  // 正常收口：本地先 done，再关 issue。
  const finished = await tool.execute({ action: 'done', id: created.task.id }, exec)
  assert.equal(finished.task.stage, 'done')
  assert.equal(finished.remoteCheck.issue.closed, true)
  assert.equal(JSON.parse(fs.readFileSync(issueFile, 'utf8')).state, 'closed')
  assert.equal(rawTask(root, created.task.id).remote.number, 1, 'remote 链接不被收口抹掉')
})
