// T-20261130103459（决策 D-20261130-01，hybrid 口径）：把 CLI 已有、工具面缺的三个动作补齐——
// flow_gate 的 enable/disable 与 run 的 step/scope/phase，flow_decision 的 update（改绑全局门禁），
// flow_heartbeat 的 gc/rm。start/end 仍然只归插件（工具侧继续拒绝，文案不变）。
//
// 口径取证（scope 的取值不是 structure|behavior）：
//   packages/core/lib/gates/records.mjs:368  const scope = options.scope === 'full' ? 'full' : 'changed'
//   packages/cli/lib/cli/gates.mjs:844      --scope 只接受 changed | full
// structure|behavior 是门禁的 kind（records.mjs 的 gateKindOf），不是 run 的 scope。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildDefinition as buildGateTool } from '../packages/dsh-plugin/tools/gates.mjs'
import { renderToolText } from '../packages/dsh-plugin/plugin/shared.mjs'
import { buildToolDefinitions } from '../packages/dsh-plugin/host/tools.mjs'
import {
  addDecision,
  addGate,
  getGate,
  initProject,
  loadContract,
  startHeartbeat,
} from '../packages/core/lib/core.mjs'
// 规则基线走 core 的公开面（插件侧也只能从这里进 core）。
import { initRules } from '../packages/core/entry/records.mjs'

const TEMP_ROOTS = []
after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

/** 工具定义只拿得到 ctx 与 root 解析器；测试里 root 走显式参数。 */
function tools(root) {
  const deps = { ctx: {}, toolRoot: (_ctx, args) => args.root ?? root }
  const gate = buildGateTool(deps)
  const host = buildToolDefinitions(deps, undefined)
  const byName = new Map(host.map((item) => [item.name, item]))
  return { gate, heartbeat: byName.get('flow_heartbeat'), decision: byName.get('flow_decision') }
}

/** 主会话的 exec：agent.id 供 requireSession，header.origin=main 让写动作放行。 */
function exec(root) {
  return { agent: { id: 'sess-main', session: { cwd: root, header: { origin: 'main' } } } }
}

/** 子会话的 exec：header.origin=subagent 让 lifecycle/update 被拒。 */
function childExec(root) {
  return { agent: { id: 'sess-child', session: { cwd: root, header: { origin: 'subagent' } } } }
}

/** 规则文件防篡改的受控对象：CONTRACT.md 的两个区段 + docs/module-domain.json。 */
const CONTRACT_TEXT = [
  '# 契约',
  '',
  '## 1 总则',
  '正文一',
  '',
  '## 2 门禁',
  '正文二',
  '',
  '## 3 附录',
  '附录正文（区段外，改它不需要留痕）',
  '',
].join('\n')

function writeRuleFiles(root) {
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  const moduleDomain = {
    schema: 1,
    modules: {},
    sections: {
      'CONTRACT.md': {
        c1: { from: '## 1 总则', to: '## 2 门禁' },
        c2: { from: '## 2 门禁', to: '## 3 附录' },
      },
    },
  }
  fs.writeFileSync(path.join(root, 'docs/module-domain.json'), JSON.stringify(moduleDomain, null, 2) + '\n')
  fs.writeFileSync(path.join(root, 'CONTRACT.md'), CONTRACT_TEXT)
}

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `flow-toolgap-${label}-`))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  const { contract } = loadContract(root)
  return { root, contract }
}

test('flow_gate 参数面：enable/disable 入枚举，run 的 scope 取值是 changed|full', () => {
  const { gate } = tools('/nonexistent')
  const actions = gate.parameters.properties.action.enum
  assert.ok(actions.includes('enable') && actions.includes('disable'), actions.join(','))
  assert.deepEqual(gate.parameters.properties.scope.enum, ['changed', 'full'])
  assert.ok(gate.parameters.properties.step, 'run 的 step 必须在参数表里')
})

test('flow_gate run step：只跑选中步骤，其余记 skipped(not-selected)；未知 id 明确报错', async () => {
  const { root, contract } = freshProject('step')
  addGate(root, contract, {
    id: 'gt',
    title: 'gt',
    phase: 'manual',
    steps: [
      { id: 'alpha', run: 'true', expect: 'exit 0' },
      { id: 'beta', run: 'true', expect: 'exit 0' },
    ],
  })
  const { gate } = tools(root)
  await assert.rejects(
    gate.execute({ action: 'update', root, id: 'gt', scope: 'full' }, exec(root)),
    /does not accept "scope"/,
    'scope/step 只属于 run，update 的白名单不能被放宽',
  )
  const out = await gate.execute({ action: 'run', root, id: 'gt', step: 'alpha' }, exec(root))
  assert.deepEqual(out.run.steps.filter((step) => step.skipped !== true).map((step) => step.id), ['alpha'])
  assert.deepEqual(out.run.skippedSteps.map((step) => step.id), ['beta'])

  await assert.rejects(
    gate.execute({ action: 'run', root, id: 'gt', step: 'nope' }, exec(root)),
    /未知步骤 nope/,
    '未知 step 不能伪装成 0 步 pass',
  )
})

test('flow_gate run scope：full/changed 透传到运行记录，其它值拒绝', async () => {
  const { root, contract } = freshProject('scope')
  addGate(root, contract, {
    id: 'gt',
    title: 'gt',
    phase: 'manual',
    steps: [{ id: 'alpha', run: 'true', expect: 'exit 0' }],
  })
  const { gate } = tools(root)
  const full = await gate.execute({ action: 'run', root, id: 'gt', scope: 'full' }, exec(root))
  assert.equal(full.run.scope, 'full')
  const changed = await gate.execute({ action: 'run', root, id: 'gt', scope: 'changed' }, exec(root))
  assert.equal(changed.run.scope, 'changed')
  await assert.rejects(
    gate.execute({ action: 'run', root, id: 'gt', scope: 'structure' }, exec(root)),
    /changed \| full/,
  )
})

test('flow_gate run phase：按阶段批量跑，与 id 互斥，非法 phase 拒绝', async () => {
  const { root, contract } = freshProject('phase')
  addGate(root, contract, {
    id: 'commit-gate',
    title: 'commit-gate',
    phase: 'commit',
    steps: [{ id: 'one', run: 'true', expect: 'exit 0' }],
  })
  const { gate } = tools(root)
  const summary = await gate.execute({ action: 'run', root, phase: 'commit' }, exec(root))
  assert.equal(summary.summary.phase, 'commit')
  assert.ok(summary.summary.runs.some((run) => run.gate === 'commit-gate'))

  await assert.rejects(
    gate.execute({ action: 'run', root, id: 'commit-gate', phase: 'commit' }, exec(root)),
    /either id or phase/,
  )
  await assert.rejects(
    gate.execute({ action: 'run', root, phase: 'bogus' }, exec(root)),
    /phase must be one of/,
  )
})

test('flow_gate enable/disable：只翻 enabled 布尔，禁用后 run 被拒、启用后恢复', async () => {
  const { root, contract } = freshProject('enabled')
  addGate(root, contract, {
    id: 'gt',
    title: 'gt',
    phase: 'manual',
    steps: [{ id: 'alpha', run: 'true', expect: 'exit 0' }],
  })
  const { gate } = tools(root)
  const off = await gate.execute({ action: 'disable', root, id: 'gt' }, exec(root))
  assert.equal(off.gate.enabled, false)
  assert.equal(getGate(root, contract, 'gt').enabled, false)
  await assert.rejects(gate.execute({ action: 'run', root, id: 'gt' }, exec(root)), /disabled/)

  const on = await gate.execute({ action: 'enable', root, id: 'gt' }, exec(root))
  assert.equal(on.gate.enabled, true)
  const run = await gate.execute({ action: 'run', root, id: 'gt' }, exec(root))
  assert.equal(run.run.ok, true)
})

test('flow_decision update：改绑全局门禁并留 gateHistory；缺 gate 明确报错', async () => {
  const { root, contract } = freshProject('decision')
  const { decision } = addDecision(root, contract, {
    question: '插件工具面对齐走哪个口径？',
    kind: 'choice',
    rationale: '必须现在定，否则工具面与 CLI 继续分叉',
    recommendation: 'fill',
    default: 'fill',
    options: [
      { id: 'fill', label: '补齐', impact: '按 CLI 语义补动作' },
      { id: 'proxy', label: '代理', impact: '全部转发到 CLI' },
    ],
    scope: 'global',
    gate: 'global-runtime',
  })
  const { decision: tool } = tools(root)
  const before = decision.gateHistory?.length ?? 0
  const out = await tool.execute({ action: 'update', root, id: decision.id, gate: 'global-git' }, exec(root))
  assert.equal(out.decision.gate, 'global-git')
  assert.equal(out.decision.gateHistory.length, before + 1, '改绑必须留痕')

  await assert.rejects(
    tool.execute({ action: 'update', root, id: decision.id }, exec(root)),
    /requires gate/,
  )
})

test('flow_heartbeat gc：dryRun 只报告不删，随后真跑才回收 legacy 记录', async () => {
  const { root, contract } = freshProject('gc')
  startHeartbeat(root, contract, { session: 'legacy-sub-1', agent: 'subagent', createTask: false, goal: '旧记录' })
  const { heartbeat } = tools(root)

  const dry = await heartbeat.execute({ action: 'gc', root, dryRun: true }, exec(root))
  assert.equal(dry.dryRun, true)
  assert.ok(dry.removed.some((item) => String(item.file).includes('legacy-sub-1')), JSON.stringify(dry.removed))

  const real = await heartbeat.execute({ action: 'gc', root }, exec(root))
  assert.equal(real.dryRun, false)
  assert.ok(real.removed.some((item) => String(item.file).includes('legacy-sub-1')), 'dryRun 不得真删')

  const again = await heartbeat.execute({ action: 'gc', root }, exec(root))
  assert.equal(again.removed.length, 0)
})

test('flow_heartbeat rm：按 session 精确删除，重复删除幂等', async () => {
  const { root, contract } = freshProject('rm')
  startHeartbeat(root, contract, { session: 'sess-rm', agent: 'main', createTask: false, goal: '待删' })
  const { heartbeat } = tools(root)
  const first = await heartbeat.execute({ action: 'rm', root, session: 'sess-rm' }, exec(root))
  assert.deepEqual({ session: first.session, removed: first.removed }, { session: 'sess-rm', removed: true })
  const second = await heartbeat.execute({ action: 'rm', root, session: 'sess-rm' }, exec(root))
  assert.equal(second.removed, false)
})

test('flow_gate 渲染：run --phase 的 summary 走一行汇总，不回落通用 JSON', () => {
  const summary = {
    phase: 'commit',
    runs: [{ gate: 'a', ok: true }, { gate: 'b', ok: true }, { gate: 'c', ok: true }],
    skipped: [{ id: 'd', reason: 'disabled' }],
    segments: { structure: { gates: 2, failed: [], ok: true }, behavior: { gates: 1, failed: [], ok: true } },
  }
  const text = renderToolText('flow_gate', { root: '/r', summary }, 'run')
  assert.match(text, /phase=commit/)
  assert.match(text, /3 跑/)
  assert.match(text, /1 跳过/)
  assert.match(text, /2 段/)
  assert.equal(text.includes('"summary"'), false, '不能回落通用 JSON：\n' + text)
  assert.equal(text.includes('{"'), false, '不能回落通用 JSON：\n' + text)

  const failed = renderToolText(
    'flow_gate',
    { root: '/r', summary: { ...summary, runs: [{ gate: 'a', ok: false }] } },
    'run',
  )
  assert.match(failed, /失败 1（a）/)
})

test('flow_heartbeat：子会话可 gc、只能删自己的记录；删他人仅主会话；start/end 仍被拒', async () => {
  const { root, contract } = freshProject('child')
  startHeartbeat(root, contract, { session: 'legacy-sub-2', agent: 'subagent', createTask: false, goal: '旧记录' })
  startHeartbeat(root, contract, { session: 'sess-other', agent: 'main', createTask: false, goal: '别人的记录' })
  // gc 把 agent=subagent 的记录当 legacy 回收；这条要留着测「子会话删自己」，用非 subagent 标签。
  startHeartbeat(root, contract, { session: 'sess-child', agent: 'main', createTask: false, goal: '自己的记录' })
  const { heartbeat } = tools(root)

  const gc = await heartbeat.execute({ action: 'gc', root }, childExec(root))
  assert.ok(gc.removed.some((item) => String(item.file).includes('legacy-sub-2')), '子会话必须能清理遗留记录')

  // 越权面：session 由入参决定，子会话删他人必须被拒。
  await assert.rejects(
    heartbeat.execute({ action: 'rm', root, session: 'sess-other' }, childExec(root)),
    /only deletes its own heartbeat/,
  )

  // 正例：子会话删自己（显式 id 与缺省都行）。
  const own = await heartbeat.execute({ action: 'rm', root, session: 'sess-child' }, childExec(root))
  assert.deepEqual({ session: own.session, removed: own.removed }, { session: 'sess-child', removed: true })

  // 主会话仍可删他人。
  const other = await heartbeat.execute({ action: 'rm', root, session: 'sess-other' }, exec(root))
  assert.deepEqual({ session: other.session, removed: other.removed }, { session: 'sess-other', removed: true })

  await assert.rejects(heartbeat.execute({ action: 'start', root }, childExec(root)), /is not a session action/)
  await assert.rejects(heartbeat.execute({ action: 'end', root }, childExec(root)), /is not a session action/)
})

test('flow_gate rules：主会话 verify 红→record 推进基线转绿；子会话被拒', async () => {
  const { root, contract } = freshProject('rules')
  writeRuleFiles(root)
  initRules(root, contract)
  const { gate } = tools(root)

  const clean = await gate.execute({ action: 'rules', root, mode: 'verify' }, exec(root))
  assert.equal(clean.ok, true)
  assert.equal(clean.code, 'unchanged')

  // 改受控区段正文 → verify 红并点名区段。
  fs.writeFileSync(path.join(root, 'CONTRACT.md'), CONTRACT_TEXT.replace('正文一', '正文一（已改）'))
  const red = await gate.execute({ action: 'rules', root, mode: 'verify' }, exec(root))
  assert.equal(red.ok, false)
  assert.equal(red.code, 'unrecorded-change')
  assert.equal(red.changed[0].path, 'CONTRACT.md')

  // record：reason 必填且至少 4 个字。
  await assert.rejects(gate.execute({ action: 'rules', root, mode: 'record' }, exec(root)), /requires reason/)
  await assert.rejects(
    gate.execute({ action: 'rules', root, mode: 'record', reason: '改规则' }, exec(root)),
    /至少 4 个字/,
  )

  const recorded = await gate.execute(
    { action: 'rules', root, mode: 'record', reason: '补写门禁区段正文的说明', paths: ['CONTRACT.md'] },
    exec(root),
  )
  assert.equal(recorded.changed, true)
  assert.deepEqual(recorded.entry.changes.map((change) => change.path), ['CONTRACT.md'])

  const green = await gate.execute({ action: 'rules', root, mode: 'verify' }, exec(root))
  assert.equal(green.ok, true)
  assert.equal(green.code, 'unchanged')

  // 守卫：子会话两个模式都被拒；mode 缺失明确报错。
  await assert.rejects(gate.execute({ action: 'rules', root, mode: 'verify' }, childExec(root)), /only serves main sessions/)
  await assert.rejects(
    gate.execute({ action: 'rules', root, mode: 'record', reason: '子会话想留痕' }, childExec(root)),
    /only serves main sessions/,
  )
  await assert.rejects(gate.execute({ action: 'rules', root }, exec(root)), /requires mode/)
})

test('flow_heartbeat start/end 仍被拒：生命周期只归插件', async () => {
  const { root } = freshProject('lifecycle')
  const { heartbeat } = tools(root)
  const actions = heartbeat.parameters.properties.action.enum
  assert.equal(actions.includes('start'), false)
  assert.equal(actions.includes('end'), false)
  for (const action of ['start', 'end']) {
    await assert.rejects(heartbeat.execute({ action, root }, exec(root)), /is not a session action/)
  }
})
