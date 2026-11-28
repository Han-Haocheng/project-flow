// task-71 P2.5：面板九阶段视图（行 stage 投影 + 阶段桶 + 守恒断言）。
//
// 这一层保护的是「用户看得见」：行带第 14 键 `stage`，payload 带九个阶段桶与
// 计数，且九键求和 == 任务总数——分组改造最容易丢记录（某条记录落不进任何桶，
// 界面看起来正常，但任务消失了）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { addTask, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { buildSnapshot, stageProjectionOf } from '../packages/core/lib/state-snapshot.mjs'
import { contractRevision } from '../packages/core/lib/store/contract.mjs'
import { STAGE_IDS, legacyStageFromStatus } from '../packages/core/lib/stage.mjs'

const ROW_KEYS = [
  'id', 'type', 'title', 'status', 'owner', 'notes', 'scope',
  'acceptance', 'commits', 'created_at', 'updated_at', 'parent', 'depth', 'stage', 'branch',
  'derivedStage', 'stageConflict', 'stageSource', 'stageEvidence',
]

const TEMP_ROOTS = []

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pf-t71-stage-${label}-`))
  TEMP_ROOTS.push(root)
  initProject(root, { name: `t71-${label}`, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function snapshotOf(root) {
  /* buildSnapshot 只认毫秒数；传 Date 会被忽略并回退真实挂钟（墙钟耦合）。 */
  return buildSnapshot({ root, realRoot: root, entry: { path: root, name: path.basename(root) }, hostWarnings: [], now: DISPATCH_NOW })
}

/** Strip `stage` from a persisted task record: the pre-P2.5 legacy shape. */
function stripStage(root, id) {
  const file = path.join(root, '.agents', 'tasks', `${id}.json`)
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete record.stage
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n')
}

test('行形状：stage 与 branch 是两个投影键，现代记录原样保留', async () => {
  const { root, contract } = freshProject('row')
  const task = addTask(root, contract, { type: 'feat', title: '实现中', stage: 'implementing' })
  const { tasks, ledgerMtime } = await snapshotOf(root)
  assert.equal(tasks.empty, false)
  assert.equal(typeof ledgerMtime, 'number', 'ledgerMtime 是轮询的廉价变化信号')
  const row = tasks.stages.implementing.find((entry) => entry.id === task.id)
  assert.ok(row, 'the implementing bucket must hold the row')
  assert.deepEqual(Object.keys(row), ROW_KEYS, 'the panel row is the 15-key contract, order included')
  assert.equal(row.stage, 'implementing')
  assert.equal(row.branch, null, '手写任务没有捕获分支 → null（面板不渲染徽标）')
  // T-20261118130000：无派生输入时显式报 manual/null，绝不臆造派生 stage。
  assert.equal(row.derivedStage, null)
  assert.equal(row.stageConflict, false)
  assert.equal(row.stageSource, 'manual')
  assert.equal(row.stageEvidence, null)
  assert.equal(row.status, 'active')
  // 四态 counts 保留，阶段计数单独成字段（done/archived 与阶段 id 同名）。
  for (const key of ['draft', 'active', 'done', 'archived', 'cancelled', 'other']) {
    assert.equal(typeof tasks.counts[key], 'number', `four-state counts.${key} must stay`)
  }
  assert.equal(tasks.counts.active, 1)
})

test('十阶段桶：每条记录恰好落进一个桶，十键计数 == 任务总数', async () => {
  const { root, contract } = freshProject('conservation')
  for (const stage of STAGE_IDS) {
    const input = { type: 'feat', title: `stage ${stage}`, stage }
    /* cancelled 是撤销终态：创建即撤销必须带原因（不放宽契约）。 */
    if (stage === 'cancelled') input.cancelReason = '面板桶测试撤销'
    addTask(root, contract, input)
  }
  const { tasks } = await snapshotOf(root)
  assert.equal(tasks.total, STAGE_IDS.length)

  // 键由 STAGE_IDS 生成（不是手写字面量）且顺序稳定。
  assert.deepEqual(Object.keys(tasks.stageCounts), [...STAGE_IDS])
  assert.deepEqual(Object.keys(tasks.stages), [...STAGE_IDS])
  for (const stage of STAGE_IDS) {
    assert.equal(tasks.stageCounts[stage], 1, `stageCounts.${stage} must be 1`)
    assert.equal(tasks.stages[stage].length, 1, `stages.${stage} must hold the row`)
    assert.equal(tasks.stages[stage][0].stage, stage)
    assert.equal(tasks.stages[stage][0].id, tasks.stages[stage][0].id.trim())
  }
  // 守恒：任何一条记录落不进桶，这个求和就会小于 total。
  const sum = Object.values(tasks.stageCounts).reduce((total, value) => total + value, 0)
  assert.equal(sum, tasks.total, 'stageCounts must conserve the task total')
  // 四态计数不参与阶段计数（避免 done/archived 同名互相覆盖）。
  assert.equal(tasks.counts.done, 1)
  assert.equal(tasks.stageCounts.done, 1)
  assert.equal(tasks.counts.active, 6, 'queued-analysis..reviewing are the six active stages')
  assert.equal(tasks.counts.cancelled, 1, 'cancelled 单列，不混入 done')
  assert.equal(tasks.counts.done, 1)
})

test('旧记录（无 stage）：按 legacyStageFromStatus 投影，done 不会落进待办桶', async () => {
  const { root, contract } = freshProject('legacy')
  const legacyDone = addTask(root, contract, { type: 'feat', title: '旧的已完成', stage: 'done' })
  stripStage(root, legacyDone.id)
  const legacyActive = addTask(root, contract, { type: 'feat', title: '旧的进行中', stage: 'analyzing' })
  stripStage(root, legacyActive.id)

  const { tasks } = await snapshotOf(root)
  const doneRow = tasks.stages.done.find((row) => row.id === legacyDone.id)
  assert.ok(doneRow, 'a legacy done record must land in the done bucket')
  assert.equal(doneRow.stage, 'done', 'the row stage is the legacy projection, stored nowhere')
  assert.equal(tasks.stages.created.some((row) => row.id === legacyDone.id), false, 'done must not leak into 待办')
  const activeRow = tasks.stages[legacyStageFromStatus('active')].find((row) => row.id === legacyActive.id)
  assert.ok(activeRow, 'a legacy active record projects to legacyStageFromStatus(active)')
  assert.equal(activeRow.stage, legacyStageFromStatus('active'))
  // 守恒仍然成立（含旧记录）。
  const sum = Object.values(tasks.stageCounts).reduce((total, value) => total + value, 0)
  assert.equal(sum, tasks.total)
  assert.equal(tasks.stageCounts.done, 1)
})

test('派生状态投影：derived 与台账不一致时两者同报、source/evidence 透传（T-20261118130000）', async () => {
  const record = { id: 'T-1', stage: 'implementing', status: 'active' }
  const conflict = stageProjectionOf(record, { 'T-1': { stage: 'done', source: 'dispatch', evidence: 'git: feat/x@abc123' } })
  assert.equal(conflict.derivedStage, 'done')
  assert.equal(conflict.stageConflict, true, '派生 done vs 台账 implementing 必须标冲突')
  assert.equal(conflict.stageSource, 'dispatch')
  assert.equal(conflict.stageEvidence, 'git: feat/x@abc123')

  // 一致时不标红；来源仍是派生/派工。
  const agree = stageProjectionOf(record, { 'T-1': { stage: 'implementing', source: 'dispatch' } })
  assert.equal(agree.stageConflict, false)

  // 没有接口 / 非法 stage / 无该 id：显式 manual + null，绝不臆造。
  const fallback = { derivedStage: null, stageConflict: false, stageSource: 'manual', stageEvidence: null }
  assert.deepEqual(stageProjectionOf(record, null), fallback)
  assert.deepEqual(stageProjectionOf(record, { 'T-1': { stage: 'bogus' } }), fallback)
  assert.deepEqual(stageProjectionOf(record, { 'T-2': { stage: 'done' } }), fallback)
})

test('零任务：九个桶为空、九键为 0，不崩', async () => {
  const { root } = freshProject('empty')
  const { tasks } = await snapshotOf(root)
  assert.equal(tasks.total, 0)
  // T-20261118130000：空域必须显式 empty=true（面板据此渲染「无卡」，不留旧值/空白）。
  assert.equal(tasks.empty, true)
  assert.deepEqual(Object.keys(tasks.stageCounts), [...STAGE_IDS])
  for (const stage of STAGE_IDS) {
    assert.equal(tasks.stageCounts[stage], 0)
    assert.deepEqual(tasks.stages[stage], [])
  }
  assert.equal(0, Object.values(tasks.stageCounts).reduce((total, value) => total + value, 0))
})

test('行形状：捕获卡的 source.branch 投影到第 15 键，非法/缺失一律 null', async () => {
  const { root, contract } = freshProject('row-branch')
  const tagged = addTask(root, contract, {
    type: 'chore',
    title: '分支上的卡片',
    stage: 'queued-analysis',
    source: { kind: 'utterance', key: 'k-branch', at: '2026-11-09T10:00:00+08:00', text: 'x', branch: 'feat/panel-badge' },
  })
  const { tasks } = await snapshotOf(root)
  const row = tasks.stages['queued-analysis'].find((entry) => entry.id === tagged.id)
  assert.ok(row)
  assert.equal(row.branch, 'feat/panel-badge')
  assert.equal(Object.keys(row).at(-1), 'stageEvidence', 'stageEvidence 是第 19 键（15 键之后追加派生四键）')

  // 手工把记录里的 branch 改成非字符串：投影仍须是 null，不能把对象丢给面板。
  const file = path.join(root, '.agents', 'tasks', `${tagged.id}.json`)
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  record.source.branch = 42
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n')
  const again = await snapshotOf(root)
  const broken = again.tasks.stages['queued-analysis'].find((entry) => entry.id === tagged.id)
  assert.equal(broken.branch, null, '非字符串 branch 投影为 null')
})

// ------------------------------------- dispatch 摘要（T-20261113155234 阶段 3）
const DISPATCH_KEYS = ['id', 'round', 'attempt', 'agent', 'role', 'status', 'expiresAt', 'stale', 'orphan', 'outcome', 'closedAt']

/** 一条合法工单（snapshotOf 的 now = 2026-11-07T10:00+08:00）。 */
function dispatchOrder(overrides = {}) {
  return {
    id: 'D-1',
    createdAt: '2026-11-07T09:00:00+08:00',
    expiresAt: '2026-11-07T09:10:00+08:00',
    requester: 'parent-session',
    agent: 'analyzer',
    role: 'analyzer',
    round: 1,
    attempt: 1,
    ...overrides,
  }
}

/** 直接改写任务记录（绕过写命令），用来造 stale/orphan/closed 的确定态。 */
function patchTaskRecord(root, id, patch) {
  const file = path.join(root, '.agents', 'tasks', id + '.json')
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  Object.assign(record, patch)
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n')
}

/** 工单三态/界的固定时钟（buildSnapshot 只认毫秒数，不认 Date）。 */
const DISPATCH_NOW = Date.parse('2026-11-07T10:00:00+08:00')

/** 与 snapshotOf 同参，但用固定时钟并注入宿主注册表证据（liveSessions）。 */
function snapshotAt(root, liveSessions = []) {
  return buildSnapshot({
    root,
    realRoot: root,
    entry: { path: root, name: path.basename(root) },
    hostWarnings: [],
    now: DISPATCH_NOW,
    liveSessions,
  })
}

test('每卡 dispatch 摘要：pending/acked/closed 三态 + stale/orphan 复用任务域口径', async () => {
  const { root, contract } = freshProject('dispatch-summary')
  const pending = addTask(root, contract, { type: 'feat', title: '待领单', stage: 'queued-analysis' })
  const acked = addTask(root, contract, { type: 'feat', title: '已领单', stage: 'queued-analysis' })
  const closed = addTask(root, contract, { type: 'feat', title: '已关闭', stage: 'queued-analysis' })
  const bare = addTask(root, contract, { type: 'feat', title: '没工单', stage: 'queued-analysis' })

  // expiresAt 09:10 < now 10:00 → 未关闭 = stale（口径来自 dispatchStateOf，不在这里重算）。
  patchTaskRecord(root, pending.id, { dispatch: dispatchOrder() })
  // 已 ack、未过期、但 checkpoints 里没有 open claim → orphan。
  patchTaskRecord(root, acked.id, {
    dispatch: dispatchOrder({ id: 'D-2', expiresAt: '2026-11-07T11:00:00+08:00', ackedAt: '2026-11-07T09:05:00+08:00' }),
  })
  patchTaskRecord(root, closed.id, {
    dispatch: dispatchOrder({ id: 'D-3', closedAt: '2026-11-07T09:06:00+08:00', outcome: 'ok' }),
  })

  const { tasks } = await snapshotAt(root)
  const rows = tasks.stages['queued-analysis']
  const rowOf = (id) => rows.find((entry) => entry.id === id)

  const pendingRow = rowOf(pending.id)
  assert.ok(pendingRow && pendingRow.dispatch, '有工单的卡必须带 dispatch 摘要')
  assert.deepEqual(Object.keys(pendingRow.dispatch), DISPATCH_KEYS, 'dispatch 是固定 11 键投影，顺序即契约')
  assert.equal(pendingRow.dispatch.status, 'pending')
  assert.equal(pendingRow.dispatch.stale, true, '过期且未关闭 = stale')
  assert.equal(pendingRow.dispatch.orphan, false, 'pending 不判 orphan')
  assert.equal(pendingRow.dispatch.outcome, null)
  assert.equal(pendingRow.dispatch.closedAt, null)
  assert.equal(pendingRow.dispatch.round, 1)
  assert.equal(pendingRow.dispatch.attempt, 1)
  assert.equal(pendingRow.dispatch.agent, 'analyzer')
  assert.equal(pendingRow.dispatch.role, 'analyzer')
  assert.equal(pendingRow.dispatch.expiresAt, '2026-11-07T09:10:00+08:00')

  const ackedRow = rowOf(acked.id)
  assert.equal(ackedRow.dispatch.status, 'acked')
  assert.equal(ackedRow.dispatch.orphan, true, 'acked 且没有 open claim = orphan')
  assert.equal(ackedRow.dispatch.stale, false, '未过期不 stale')

  const closedRow = rowOf(closed.id)
  assert.equal(closedRow.dispatch.status, 'closed')
  assert.equal(closedRow.dispatch.outcome, 'ok')
  assert.equal(closedRow.dispatch.closedAt, '2026-11-07T09:06:00+08:00')
  assert.equal(closedRow.dispatch.stale, false, '已关闭的工单永不 stale')
  assert.equal(closedRow.dispatch.orphan, false)

  const bareRow = rowOf(bare.id)
  assert.equal(Object.hasOwn(bareRow, 'dispatch'), false, '无工单的卡不出现 dispatch 字段')
  assert.deepEqual(Object.keys(bareRow), ROW_KEYS, '无工单的行仍是 15 键契约（只增不改）')
})

// ------------------------------- settings.proposals（T-20261114140210，agent 提议闭环）
const PROPOSAL_MARKER = '[auto-dispatch-proposal]'

test('settings.proposals：无标记给空数组；有标记解析成只读提议行（单套键 + 署名）', async () => {
  const { root, contract } = freshProject('proposals-basic')
  addTask(root, contract, { type: 'feat', title: '普通卡', stage: 'queued-analysis' })
  const before = (await snapshotOf(root)).settings
  assert.equal(Object.hasOwn(before, 'proposals'), true, 'proposals 键必须始终存在（形状稳定）')
  assert.deepEqual(before.proposals, [], '没有标记时是空数组，不是 undefined/null')

  const proposal = addTask(root, contract, {
    type: 'feat',
    title: '提议卡',
    stage: 'created',
    owner: 'card-owner',
    notes: '背景说明\n' + PROPOSAL_MARKER + ' by=analyzer:child-1 能省一次派工，影响面：lib/dispatch.mjs',
  })
  const after = (await snapshotOf(root)).settings
  assert.equal(after.proposals.length, 1)
  const [row] = after.proposals
  assert.deepEqual(Object.keys(row), ['taskId', 'title', 'by', 'reason', 'raw', 'updated_at'], 'payload 只留一套键（taskId/by）')
  assert.equal(row.taskId, proposal.id)
  assert.equal(row.title, '提议卡')
  assert.equal(row.by, 'analyzer:child-1', 'by 从标记行解析，不冒用卡 owner')
  assert.notEqual(row.by, 'card-owner', '卡归属会话不是提案作者')
  assert.equal(row.reason, '能省一次派工，影响面：lib/dispatch.mjs')
  assert.equal(row.raw, PROPOSAL_MARKER + ' by=analyzer:child-1 能省一次派工，影响面：lib/dispatch.mjs')
  assert.equal(row.updated_at, typeof row.updated_at === 'string' ? row.updated_at : null)
})

test('settings.proposals：多标记按 updated_at 倒序；坏行/坏署名给空 by + 原始行、非行首标记不算', async () => {
  const { root, contract } = freshProject('proposals-multi')
  const older = addTask(root, contract, { type: 'feat', title: '旧提议', stage: 'queued-analysis', notes: PROPOSAL_MARKER + ' by=analyzer:a 旧提议' })
  const newer = addTask(root, contract, { type: 'feat', title: '新提议', stage: 'queued-analysis', notes: PROPOSAL_MARKER + ' by=reviewer:r 新提议' })
  // 只有标记（既无 by 也无说明）：by 为空、reason 回落原始行。
  const broken = addTask(root, contract, { type: 'feat', title: '坏行', stage: 'queued-analysis', notes: PROPOSAL_MARKER })
  // 有说明但没有 by=：署名解析不到 → by 为空，说明保留。
  const unsigned = addTask(root, contract, { type: 'feat', title: '无署名', stage: 'queued-analysis', notes: PROPOSAL_MARKER + ' 没有署名的提议' })
  const inline = addTask(root, contract, { type: 'feat', title: '行内标记', stage: 'queued-analysis', notes: '前缀 ' + PROPOSAL_MARKER + ' 不是行首' })
  patchTaskRecord(root, older.id, { updated_at: new Date(DISPATCH_NOW - 3 * 60_000).toISOString() })
  patchTaskRecord(root, newer.id, { updated_at: new Date(DISPATCH_NOW - 1 * 60_000).toISOString() })
  patchTaskRecord(root, broken.id, { updated_at: new Date(DISPATCH_NOW - 2 * 60_000).toISOString() })
  patchTaskRecord(root, unsigned.id, { updated_at: new Date(DISPATCH_NOW - 4 * 60_000).toISOString() })
  patchTaskRecord(root, inline.id, { updated_at: new Date(DISPATCH_NOW - 5 * 60_000).toISOString() })

  const { proposals } = (await snapshotOf(root)).settings
  assert.deepEqual(
    proposals.map((row) => row.taskId),
    [newer.id, broken.id, older.id, unsigned.id],
    '按 updated_at 倒序；非行首标记不产生提议'
  )
  assert.equal(proposals[0].by, 'reviewer:r')
  assert.equal(proposals[1].by, '', '只有标记时 by 为空（不冒用 owner）')
  assert.equal(proposals[1].reason, PROPOSAL_MARKER, '标记后没有说明时 reason 回落原始行，不丢信息')
  assert.equal(proposals[1].raw, PROPOSAL_MARKER)
  assert.equal(proposals[3].by, '', '没有 by= 的说明行 by 为空')
  assert.equal(proposals[3].reason, '没有署名的提议')
})

test('settings.proposals：最多 20 条，超限保留 updated_at 最新的 20 张卡', async () => {
  const { root, contract } = freshProject('proposals-limit')
  const ids = []
  for (let index = 0; index < 25; index += 1) {
    const task = addTask(root, contract, {
      type: 'feat',
      title: '建议 ' + index,
      stage: 'queued-analysis',
      notes: PROPOSAL_MARKER + ' by=analyzer:child 第 ' + index + ' 条',
    })
    patchTaskRecord(root, task.id, { updated_at: new Date(DISPATCH_NOW - index * 60_000).toISOString() })
    ids.push(task.id)
  }
  const { proposals } = (await snapshotOf(root)).settings
  assert.equal(proposals.length, 20, '超过 20 条只投影前 20')
  assert.equal(proposals[0].taskId, ids[0], 'updated_at 最新的排第一')
  assert.equal(proposals[19].taskId, ids[19], '第 21 条起被截断')
  assert.equal(proposals.some((row) => row.taskId === ids[20]), false, '最旧的 5 条不进 payload')
})

// ------------------------- settings.autoDispatch 纳入 mount config（T-20261114142801）
function snapshotWithSettings(root, settings) {
  return buildSnapshot({
    root,
    realRoot: root,
    entry: { path: root, name: path.basename(root) },
    hostWarnings: [],
    now: DISPATCH_NOW,
    settings,
  })
}

test('settings.autoDispatch：mount config 参与 resolver；契约没写时 value=true/source=settings', async () => {
  const { root } = freshProject('settings-mount')
  // 契约（flow.json）没有 dispatch.auto：只有 mount config 能决定。
  const withoutMount = (await snapshotOf(root)).settings.autoDispatch
  assert.equal(withoutMount.value, false)
  assert.match(withoutMount.revision, /^[0-9a-f]{16}$/, 'payload 必须自带 flow.json revision（T-20261114190334）')
  assert.equal(withoutMount.revision, contractRevision(root), 'revision = flow.json sha256 前 16（与 config get 一致）')
  const withConfigRevision = await snapshotOf(root)
  assert.equal(withConfigRevision.configRevision, contractRevision(root), '顶层 configRevision 同样给出可编程 CAS 令牌')
  assert.equal(withoutMount.source, 'default')
  assert.equal(withoutMount.degraded, true, '拿不到 mount config 时必须显式 degraded，不自称 project')

  const withMount = (await snapshotWithSettings(root, { autoDispatch: true })).settings.autoDispatch
  assert.equal(withMount.value, true, '契约无该键 + mount config true → 生效值 true')
  assert.equal(withMount.source, 'settings', '来源是 mount settings，不是 project')
  assert.equal(withMount.degraded, false, 'mount config 已纳入解析 → 不再 degraded')
  assert.equal(withMount.writable, true)

  const withMountOff = (await snapshotWithSettings(root, { autoDispatch: false })).settings.autoDispatch
  assert.equal(withMountOff.value, false)
  assert.equal(withMountOff.source, 'settings')
  assert.equal(withMountOff.degraded, false)
})

test('dispatch.orphan 复用 liveness 口径：同一张卡，注册表判死 → orphan，判活 → 不 orphan', async () => {
  const { root, contract } = freshProject('dispatch-liveness')
  const task = addTask(root, contract, { type: 'feat', title: '已 ack 且在跑', stage: 'queued-analysis' })
  patchTaskRecord(root, task.id, {
    dispatch: dispatchOrder({ id: 'D-9', expiresAt: '2026-11-07T11:00:00+08:00', ackedAt: '2026-11-07T09:05:00+08:00' }),
    checkpoints: [
      { kind: 'claim', role: 'analyzer', agent: 'analyzer', session: 'child-live', at: '2026-11-07T09:05:00+08:00' },
    ],
  })

  const deadRow = (await snapshotAt(root, [])).tasks.stages['queued-analysis'].find((entry) => entry.id === task.id)
  assert.equal(deadRow.dispatch.orphan, true, 'claim 的 session 心跳判死 → orphan')

  const liveRow = (await snapshotAt(root, ['child-live'])).tasks.stages['queued-analysis'].find((entry) => entry.id === task.id)
  assert.equal(liveRow.dispatch.orphan, false, '同一张卡在注册表判活时不 orphan（同一 liveness 口径）')
})

