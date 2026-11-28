// 2026-11-11（用户流程）：lead 建主任务 → 分析者拆子任务 → 实现者 → 审查者
// 全部由插件派工，子任务流转不经过主会话；子任务全部终态后父任务回待分析，
// 分析者做汇总轮并推进 done。
//
// 这组用例端到端跑一条"无人执手"的流水线（假宿主 subagents 服务记录每次派工），
// 锁住四个观察点：① add 即派分析者；② 子任务建卡即派实现者；③ 阶段推进派审查者；
// ④ 子任务全完成后父任务聚合 + 再派分析者（汇总轮）。

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { closeDispatch, getTask, initProject, listTasks, loadContract, releaseTask } from '../packages/core/lib/core.mjs'
import { putArtifact } from '../packages/core/lib/tasks/records.mjs'
import { apply as applyTasks } from '../packages/dsh-plugin/tasks.js'
import { buildDefinition as buildSubtaskDefinition } from '../packages/dsh-plugin/tools/subtasks.mjs'

const TEMP_ROOTS = []

after(() => {
  for (const root of TEMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
})

/** T-20261114161025：阶段硬门要求 reviewer 产物；测试用固定骨架登记一条。 */
function recordReviewerArtifact(root, contract, taskId) {
  const body =
    '## 结论\naccept\n\n## 证据（文件:行）\n- lib/tasks/records.mjs:1683 门禁实现，命令 node --test test/ 通过。\n\n' +
    '## 风险\n低；测试夹具直接登记指针。\n\n## 建议动作\n保持当前实现并复跑。\n' +
    '说明：该产物仅用于流水线测试通过硬门，内容基于本轮实际命令输出；审查者已逐条核对任务阶段、' +
    '派工回执与测试结果，确认没有未验证的结论，也没有把未运行的门禁当作已通过。\n' +
    '补充：若后续改动影响阶段门语义，本测试仍以实际 CLI/工具输出为准，不引用历史快照。\n'
  const file = path.join(root, `reviewer-${taskId}.md`)
  fs.writeFileSync(file, body)
  putArtifact(root, contract, taskId, { role: 'reviewer', summary: '流水线测试审查产物', file })
}

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pf-pipe-${label}-`))
  TEMP_ROOTS.push(root)
  initProject(root, { name: `pipe-${label}`, noGates: true })
  return { root, contract: loadContract(root).contract }
}

/** 记录每次派工的假 subagents 服务。 */
function fakeSubagents() {
  const calls = []
  return {
    calls,
    async startActivation(spec) {
      calls.push({ label: spec.label, prompt: spec.prompt[0].text, provider: spec.provider })
      return { childId: `child-${calls.length}` }
    },
  }
}

/**
 * fake subagents 服务不发 `subagent/end`，因此用例手动收口：先 release(ok) 执行权，
 * 再 close(ok) 工单——等价于插件在子会话结束时走的 closeDispatchedChild。
 */
function finishChild(root, contract, id, role) {
  const task = getTask(root, contract, id)
  const order = task === null || task === undefined ? null : task.dispatch
  if (order === null || order === undefined || order.closedAt) return
  // T-20261113205947：插件派工的 agent 是 role:taskId，release 必须用同一个名字。
  const agent = role + ':' + id
  try {
    releaseTask(root, contract, id, { agent, outcome: 'ok' })
  } catch {
    // 已经收口过：交给 close 兜底
  }
  closeDispatch(root, contract, id, { outcome: 'ok', reason: 'fake 服务不发 end，fixture 手动收口' })
}

function makeHost(root, { subagents } = {}) {
  const registered = new Map()
  const tools = {
    register(definition) {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
    guard() {
      return () => {}
    },
    get(name) {
      return registered.has(name) ? { name } : undefined
    },
  }
  const mainAgent = { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'subagents') return subagents
      if (name === 'agents') return { get: (id) => (id === mainAgent.id ? mainAgent : undefined), list: () => [mainAgent], roots: () => [mainAgent] }
      if (name === 'workingDirectory') return { get: () => root }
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
    logger: { warn() {} },
  }
  // T-20261113160505：插件自动派工默认关，本用例验证自动流水线，夹具显式打开。
  applyTasks(ctx, { dispatch: { auto: true } })
  // 子任务工具走宿主装配路径（lib/host/tools.mjs 的 deps 形状）：这里直接构造同形 deps。
  const subtask = buildSubtaskDefinition({ ctx, toolRoot: () => root }, { autoDispatch: true })
  registered.set('flow_subtask', subtask)
  const exec = {
    agent: { id: 'session-main', session: { cwd: root, header: { origin: 'main', delegationDepth: 0 } } },
  }
  return { tools: registered, exec }
}

test('流水线：add 即派分析者，子任务自动派实现者/审查者，全完成后父任务回待分析再派分析者', async () => {
  const { root, contract } = freshProject('walk')
  const subagents = fakeSubagents()
  const host = makeHost(root, { subagents })

  // ① lead 建主任务（直接进待分析）→ 插件派分析者
  const main = await host.tools
    .get('flow_task')
    .execute({ action: 'add', title: '主任务', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(main.task.stage, 'analyzing', '建主任务即进入分析中')
  assert.equal(main.dispatch.auto, true)
  assert.equal(main.dispatch.role, 'analyzer')
  assert.equal(subagents.calls.length, 1)

  // ② 分析者拆子任务（默认待实现）→ 插件派实现者
  const child = await host.tools
    .get('flow_subtask')
    .execute({ action: 'add', parent: main.task.id, title: '子任务一', type: 'feat' }, host.exec)
  assert.equal(child.task.stage, 'implementing', '子任务建卡即派实现者并进入实现中')
  assert.equal(child.task.parent, main.task.id)
  assert.equal(child.dispatch.role, 'implementer')
  assert.equal(subagents.calls.length, 2)
  // 分析者完成拆任务：收口父任务的 analyzer 执行权。
  finishChild(root, contract, main.task.id, 'analyzer')
  // 实现者完成：收口子任务执行权后才允许推进 queued-review。
  finishChild(root, contract, child.task.id, 'implementer')

  // ③ 实现者推进到待审查 → 插件派审查者
  const review = await host.tools
    .get('flow_task')
    .execute({ action: 'update', id: child.task.id, root, stage: 'queued-review' }, host.exec)
  assert.equal(review.task.stage, 'reviewing')
  assert.equal(review.dispatch.role, 'reviewer')
  assert.equal(subagents.calls.length, 3)
  // 审查者完成：收口 reviewer 执行权后才允许推进 done；硬门还要 reviewer 产物。
  finishChild(root, contract, child.task.id, 'reviewer')
  recordReviewerArtifact(root, contract, child.task.id)

  // ④ 审查通过 → 子任务 done → 父任务聚合回待分析，再派分析者做汇总轮
  const done = await host.tools
    .get('flow_task')
    .execute({ action: 'update', id: child.task.id, root, stage: 'done' }, host.exec)
  assert.equal(getTask(root, contract, child.task.id).stage, 'done', '子任务落到 done')
  const parent = getTask(root, contract, main.task.id)
  assert.equal(parent.stage, 'analyzing', '父任务被聚合回待分析后再派工，落到分析中')
  assert.match(String(parent.notes), /\[auto\]/, '聚合说明写进父任务 notes')
  assert.equal(subagents.calls.length, 4, '汇总轮再派一次分析者')
  assert.equal(subagents.calls[3].label.includes('分析'), true, '第四次派工是分析者')
  assert.equal(done.task.id, main.task.id, '返回值里的任务就是聚合后的父任务')
})

test('流水线：子任务没全部完成时父任务不聚合（第二个子任务仍待实现）', async () => {
  const { root, contract } = freshProject('partial')
  const subagents = fakeSubagents()
  const host = makeHost(root, { subagents })
  const main = await host.tools
    .get('flow_task')
    .execute({ action: 'add', title: '主任务', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  const a = await host.tools
    .get('flow_subtask')
    .execute({ action: 'add', parent: main.task.id, title: 'A', type: 'feat' }, host.exec)
  const b = await host.tools
    .get('flow_subtask')
    .execute({ action: 'add', parent: main.task.id, title: 'B', type: 'feat' }, host.exec)

  finishChild(root, contract, a.task.id, 'implementer')
  await host.tools
    .get('flow_task')
    .execute({ action: 'update', id: a.task.id, root, stage: 'queued-review' }, host.exec)
  finishChild(root, contract, a.task.id, 'reviewer')
  recordReviewerArtifact(root, contract, a.task.id)
  await host.tools.get('flow_task').execute({ action: 'update', id: a.task.id, root, stage: 'done' }, host.exec)

  const parent = getTask(root, contract, main.task.id)
  assert.equal(parent.stage, 'analyzing', '还有一个子任务未完成，父任务保持分析中')
  assert.equal(
    listTasks(root, contract).filter((task) => task.parent === main.task.id && task.stage !== 'done').length,
    1,
    'B 仍待完成',
  )
  assert.equal(b.task.parent, main.task.id)
})

test('幂等：非阶段字段的 update 不重复派工', async () => {
  const { root } = freshProject('idempotent')
  const subagents = fakeSubagents()
  const host = makeHost(root, { subagents })
  const added = await host.tools
    .get('flow_task')
    .execute({ action: 'add', title: '主任务', type: 'feat', root, stage: 'queued-analysis' }, host.exec)
  assert.equal(subagents.calls.length, 1)
  const noted = await host.tools
    .get('flow_task')
    .execute({ action: 'update', id: added.task.id, root, notes: '补充说明' }, host.exec)
  assert.equal(noted.dispatch, undefined, '只改 notes 不派工')
  assert.equal(subagents.calls.length, 1)
})
