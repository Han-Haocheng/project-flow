// T-20261202171525：G2/G3/G4/G5/G7——插件「只经 CLI 连接」还缺的五个面。
//
//   G2 `flow task add --source-json`：捕获来源由调用方原样传入（插件不再自己拼 source）。
//   G4 `flow task veto`            ：分析期否决的建卡/答题（对齐 core/lib/veto.mjs）。
//   G3 `flow trace record`         ：工具留痕的写入面（行形状与宿主埋点同源）。
//   G5 `flow instruction add`      ：面板指令投递（收件箱 + 审计，判重与 HTTP 路由同一条）。
//   G7 `flow aspect renew|release --session`：会话级续租/释放（对齐插件的 *ForSession）。
//
// 每个面都测三件事：**形状**（validateInvocation 必须过）、**错误码**（usage=1 / invalid=2 /
// not-found=3）、**边界**（互斥组合、幂等、只碰自己的东西）。只使用 os.tmpdir() 下的一次性
// 项目；不碰仓库台账、不跑全量、不写 git。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { initProject } from '../packages/core/lib/core.mjs'
import { validateInvocation, commandKeys } from '../packages/cli/lib/cli/contract.mjs'
import { VETO_CHOICES } from '../packages/core/lib/veto.mjs'
import { TRACE_REL } from '../packages/core/lib/tool-trace.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const BIN = path.join(ROOT, 'packages', 'cli', 'bin', 'flow.mjs')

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

function tempRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-g2g7-' + label + '-'))
  TEMP_ROOTS.push(dir)
  return dir
}

function freshProject(label) {
  const root = tempRoot(label)
  initProject(root, { name: label, noGates: true })
  return root
}

const ENV = { ...process.env }
delete ENV.DSH_SESSION_ID
delete ENV.DSH_AGENT_ID

function run(cwd, args, env = ENV) {
  const result = spawnSync(process.execPath, [BIN, '--root', cwd, ...args], { cwd, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

/** 跑一条命令并断言信封 + data 形状；返回结果供取 id。 */
function expectOk(root, key, args, env = ENV) {
  const result = run(root, args.concat(['--json']), env)
  assert.equal(result.code, 0, key + ' ' + args.join(' ') + ' 应 rc0：' + result.stdout + result.stderr)
  assert.deepEqual(validateInvocation(key, result.json), [], key + ' 的形状必须与登记一致：' + result.stdout)
  return result
}

function addTask(root, args = []) {
  const added = run(root, ['task', 'add', '--type', 'feat'].concat(args).concat(['--json']))
  assert.equal(added.code, 0, added.stdout + added.stderr)
  return added.json.data.id
}

function readTask(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- 登记面

test('登记面：三个新命令键都在契约注册表里，且不冒充幽灵形状', () => {
  const keys = commandKeys()
  for (const key of ['task.veto', 'trace.record', 'instruction.add']) {
    assert.ok(keys.includes(key), '契约缺 ' + key + '；当前 ' + keys.length + ' 条')
  }
})

// ---------------------------------------------------------------- G2：--source-json

test('G2 task add --source-json：捕获来源原样落到卡上（create-only 事实）', () => {
  const root = freshProject('g2')
  const source = {
    kind: 'utterance',
    key: 'sess-1|msg-7',
    at: '2026-12-02T09:00:00.000Z',
    text: '完整原句',
    branch: 'line/demo',
    attachments: [{ kind: 'file', attachmentId: 'a-1', name: 'spec.md', bytes: 12 }],
  }
  const added = expectOk(root, 'task.add', ['task', 'add', '--title', '捕获卡', '--type', 'feat', '--source-json', JSON.stringify(source)])
  assert.deepEqual(added.json.data.source, source, 'source 必须原样回传（CLI 不重写语义）')
  assert.deepEqual(readTask(root, added.json.data.id).source, source, '磁盘记录与回显同形')

  // control 是 core 允许的第二种 kind（历史真值，不新写但必须收得住）。
  const control = expectOk(root, 'task.add', [
    'task', 'add', '--title', '控制词卡', '--type', 'feat',
    '--source-json', JSON.stringify({ kind: 'control', key: 'k-2', at: '2026-12-02T09:01:00.000Z' }),
  ])
  assert.equal(control.json.data.source.kind, 'control')

  // git 绑定形状（只有 line）；core 允许 line 与捕获三元组同时存在，这里两种都收。
  const lineOnly = expectOk(root, 'task.add', [
    'task', 'add', '--title', '开线卡', '--type', 'feat',
    '--source-json', JSON.stringify({ line: { branch: 'line/abc', base: 'deadbeef' } }),
  ])
  assert.deepEqual(lineOnly.json.data.source.line, { branch: 'line/abc', base: 'deadbeef' })
})

test('G2 边界：坏 JSON / 空 source / 坏 kind / 缺 branch 都是 usage(1)，--branch 与它互斥', () => {
  const root = freshProject('g2-bad')
  const cases = [
    ['不是 JSON', 'not-json'],
    ['空对象', '{}'],
    ['kind 越界', JSON.stringify({ kind: 'user', key: 'k', at: 't' })],
    ['缺 key', JSON.stringify({ kind: 'utterance', at: 't' })],
    ['空 key', JSON.stringify({ kind: 'utterance', key: '  ', at: 't' })],
    ['line 缺 base', JSON.stringify({ line: { branch: 'b' } })],
    ['顶层是数组', '[1,2]'],
  ]
  for (const [label, raw] of cases) {
    const result = run(root, ['task', 'add', '--title', 'x', '--type', 'feat', '--source-json', raw, '--json'])
    assert.equal(result.code, 1, label + ' 应 exit 1（usage）：' + result.stdout + result.stderr)
    assert.equal(result.json.error.code, 'usage', label + ' 的 error.code')
  }
  // --branch 自己写 source.line，再收一份 source 就是两份来源事实。
  const conflict = run(root, [
    'task', 'add', '--title', '冲突卡', '--type', 'feat', '--branch',
    '--source-json', JSON.stringify({ kind: 'utterance', key: 'k', at: 't' }), '--json',
  ])
  assert.equal(conflict.code, 1, conflict.stdout + conflict.stderr)
  assert.equal(conflict.json.error.code, 'usage')
  // create-only：update 没有 --source-json（不是「静默忽略」，是命令面不提供）。
  const id = addTask(root, ['--title', '不可改来源'])
  const rewrite = run(root, ['task', 'update', id, '--source-json', '{"kind":"utterance","key":"k","at":"t"}', '--json'])
  assert.equal(rewrite.code, 1, 'task update 不接受 --source-json')
  assert.match(rewrite.json.error.message, /task update 不支持 --source-json/)
})

test('G2 薄卡：--source-json 随薄卡一起投影（内容仍在 issue）', () => {
  const root = freshProject('g2-thin')
  const bound = run(root, ['remote', 'bind', '--adapter', 'local', '--repo', 'acme/flow', '--json'])
  assert.equal(bound.code, 0, bound.stdout + bound.stderr)
  const source = { kind: 'utterance', key: 'thin-k', at: '2026-12-02T09:02:00.000Z' }
  const added = expectOk(root, 'task.add', ['task', 'add', '--title', '薄卡', '--type', 'feat', '--source-json', JSON.stringify(source)])
  assert.equal(added.json.data.projectedFrom, 'remote', '有绑定即薄卡')
  assert.deepEqual(readTask(root, added.json.data.id).source, source, '薄卡白名单里有 source')
})

// ---------------------------------------------------------------- G4：task veto

test('G4 主任务否决：停在 analyzing 并另建 modify/delete 决策；非 analyzing 是 invalid(2)', () => {
  const root = freshProject('g4-task')
  const id = addTask(root, ['--title', '被否决的任务', '--stage', 'analyzing'])
  const vetoed = expectOk(root, 'task.veto', ['task', 'veto', id, '--reason', '分析期否决：范围与卡不符', '--session', 's-1'])
  assert.equal(vetoed.json.data.created, true)
  assert.equal(vetoed.json.data.task.stage, 'analyzing', '主任务否决停在 analyzing，不自动推进')
  assert.equal(vetoed.json.data.task.decision, vetoed.json.data.decision.id, 'decision 指针指向新决策')
  assert.equal(vetoed.json.data.task.veto.by, 'analysis')
  assert.equal(vetoed.json.data.task.veto.reason, '分析期否决：范围与卡不符')
  assert.deepEqual(vetoed.json.data.decision.options.map((option) => option.id), [...VETO_CHOICES])
  assert.equal(vetoed.json.data.decision.asked_session, 's-1', '--session 记成决策的归属会话')

  // 否决必须上交决策，所以只有 analyzing 能进：created / implementing 一律 invalid(2)。
  const fresh = addTask(root, ['--title', '未进分析'])
  const wrongStage = run(root, ['task', 'veto', fresh, '--reason', 'r', '--json'])
  assert.equal(wrongStage.code, 2, '非 analyzing 否决应 exit 2：' + wrongStage.stdout)
  assert.equal(wrongStage.json.error.code, 'invalid')
  const decisions = run(root, ['decision', 'list', '--json']).json.data.items.filter((item) => item.status === 'open')
  assert.equal(decisions.length, 1, '被拒的否决不得留下决策')
})

test('G4 子任务否决：会话自决，stage=done + notes [removed]，父任务记一行，不建决策', () => {
  const root = freshProject('g4-sub')
  const parent = addTask(root, ['--title', '父任务'])
  const child = addTask(root, ['--title', '子任务', '--parent', parent])
  const before = run(root, ['decision', 'list', '--json']).json.data.counts.total
  const vetoed = expectOk(root, 'task.veto', ['task', 'veto', child, '--target', 'subtask', '--reason', '子任务超出切片'])
  assert.equal(vetoed.json.data.task.stage, 'done', '子任务否决 = 收口到 done（不物理删除）')
  assert.match(vetoed.json.data.task.notes, /\[removed\] 子任务超出切片/)
  assert.equal(vetoed.json.data.parent.id, parent)
  assert.match(vetoed.json.data.parent.notes, new RegExp('\\[veto\\] 子任务 ' + child), '父任务 notes 必须留一行')
  assert.equal(run(root, ['decision', 'list', '--json']).json.data.counts.total, before, '子任务否决不建决策')
  // 不是子任务却用 --target subtask：invalid(2)，不写盘。
  const notSub = run(root, ['task', 'veto', parent, '--target', 'subtask', '--reason', 'r', '--json'])
  assert.equal(notSub.code, 2, notSub.stdout)
  assert.equal(notSub.json.error.code, 'invalid')
})

test('G4 答否决：modify 回 queued-analysis / delete 进 done；重复答是幂等 applied=false', () => {
  const root = freshProject('g4-answer')
  const modifyId = addTask(root, ['--title', '答 modify', '--stage', 'analyzing'])
  expectOk(root, 'task.veto', ['task', 'veto', modifyId, '--reason', 'r1'])
  const applied = expectOk(root, 'task.veto', ['task', 'veto', modifyId, '--action', 'answer', '--choice', 'modify'])
  assert.equal(applied.json.data.applied, true)
  assert.equal(applied.json.data.task.stage, 'queued-analysis', 'modify 必须退回分析队列')
  assert.equal(applied.json.data.task.decision, null, '答完清空 decision 指针')
  assert.equal(applied.json.data.decision.answer.choice, 'modify')

  const again = expectOk(root, 'task.veto', ['task', 'veto', modifyId, '--action', 'answer', '--choice', 'modify'])
  assert.equal(again.json.data.applied, false, '重复答不重复推进阶段')
  assert.equal(again.json.data.decision, null)

  const deleteId = addTask(root, ['--title', '答 delete', '--stage', 'analyzing'])
  expectOk(root, 'task.veto', ['task', 'veto', deleteId, '--reason', 'r2'])
  const deleted = expectOk(root, 'task.veto', ['task', 'veto', deleteId, '--action', 'answer', '--choice', 'delete'])
  assert.equal(deleted.json.data.task.stage, 'done', 'delete 收口到 done（交给 7 天归档）')
})

test('G4 错误码：缺 reason / 坏 target / 坏 action / 坏 choice / subtask+answer 是 usage(1)，未知卡是 not-found(3)', () => {
  const root = freshProject('g4-err')
  const id = addTask(root, ['--title', '错误码卡', '--stage', 'analyzing'])
  const cases = [
    ['缺 reason', ['task', 'veto', id]],
    ['坏 target', ['task', 'veto', id, '--target', 'nope', '--reason', 'r']],
    ['坏 action', ['task', 'veto', id, '--action', 'nope', '--reason', 'r']],
    ['action answer 缺 choice', ['task', 'veto', id, '--action', 'answer']],
    ['坏 choice', ['task', 'veto', id, '--action', 'answer', '--choice', 'nope']],
    ['subtask + answer', ['task', 'veto', id, '--target', 'subtask', '--action', 'answer', '--choice', 'modify']],
  ]
  for (const [label, args] of cases) {
    const result = run(root, args.concat(['--json']))
    assert.equal(result.code, 1, label + ' 应 exit 1：' + result.stdout + result.stderr)
    assert.equal(result.json.error.code, 'usage', label + ' 的 error.code')
  }
  const missing = run(root, ['task', 'veto', 'T-29990101-99', '--reason', 'r', '--json'])
  assert.equal(missing.code, 3, missing.stdout)
  assert.equal(missing.json.error.code, 'not-found')
})

// ---------------------------------------------------------------- G3：trace record

test('G3 trace record：行落 tool-trace.jsonl 且与宿主埋点同形，summary 能读到', () => {
  const root = freshProject('g3')
  const file = path.join(root, TRACE_REL)
  assert.deepEqual(readLines(file), [], '新项目没有留痕文件')

  const ok = expectOk(root, 'trace.record', [
    'trace', 'record', '--tool', 'flow_task', '--status', 'ok', '--session', 's-1', '--duration-ms', '12',
    '--args-json', JSON.stringify({ keys: ['id', 'text'], lengths: { id: 12, text: 40 } }),
  ])
  assert.equal(ok.json.data.recorded, true)
  assert.equal(ok.json.data.path, TRACE_REL)
  const rows = readLines(file).map((line) => JSON.parse(line))
  assert.equal(rows.length, 1)
  assert.deepEqual(Object.keys(rows[0]).sort(), ['agent', 'args', 'at', 'durationMs', 'session', 'status', 'tool'])
  assert.equal(rows[0].tool, 'flow_task')
  assert.equal(rows[0].agent, 's-1', '缺省 agent 取会话 id（宿主埋点同口径）')
  assert.deepEqual(rows[0].args, { keys: ['id', 'text'], lengths: { id: 12, text: 40 } })

  const failed = expectOk(root, 'trace.record', [
    'trace', 'record', '--tool', 'flow_gate', '--status', 'error', '--error-code', 'E_USAGE', '--agent', 'a-9',
  ])
  assert.equal(failed.json.data.status, 'error')
  const after = readLines(file).map((line) => JSON.parse(line))
  assert.equal(after.length, 2)
  assert.equal(after[1].errorCode, 'E_USAGE')
  assert.equal(after[1].agent, 'a-9')
  assert.equal(after[1].durationMs, null, '没给 --duration-ms 时记 null（不是 0）')

  const summary = expectOk(root, 'trace.summary', ['trace', 'summary'])
  assert.equal(summary.json.data.total, 2, 'summary 读的是同一份文件')
  assert.deepEqual(summary.json.data.tools.map((row) => row.key).sort(), ['flow_gate', 'flow_task'])
})

test('G3 边界：FLOW_TOOL_TRACE=0 只回 recorded=false + warning；坏 status/负 duration/ok 带 errorCode 都是 usage(1)', () => {
  const root = freshProject('g3-edge')
  const file = path.join(root, TRACE_REL)
  const disabled = run(root, ['trace', 'record', '--tool', 'flow_task', '--json'], { ...ENV, FLOW_TOOL_TRACE: '0' })
  assert.equal(disabled.code, 0, disabled.stdout + disabled.stderr)
  assert.equal(disabled.json.data.recorded, false)
  assert.ok(disabled.json.warnings.some((line) => line.startsWith('tool-trace-disabled')), JSON.stringify(disabled.json.warnings))
  assert.deepEqual(readLines(file), [], '关闭时一行都不写')

  const cases = [
    ['缺 tool', ['trace', 'record']],
    ['坏 status', ['trace', 'record', '--tool', 't', '--status', 'nope']],
    ['负 duration', ['trace', 'record', '--tool', 't', '--duration-ms', '-1']],
    ['ok 带 errorCode', ['trace', 'record', '--tool', 't', '--error-code', 'E1']],
    ['args-json 非对象', ['trace', 'record', '--tool', 't', '--args-json', '[]']],
    ['args.keys 非数组', ['trace', 'record', '--tool', 't', '--args-json', '{"keys":"a"}']],
    ['args.lengths 非整数', ['trace', 'record', '--tool', 't', '--args-json', '{"lengths":{"a":"1"}}']],
  ]
  for (const [label, args] of cases) {
    const result = run(root, args.concat(['--json']))
    assert.equal(result.code, 1, label + ' 应 exit 1：' + result.stdout + result.stderr)
    assert.equal(result.json.error.code, 'usage', label + ' 的 error.code')
  }
})

// ---------------------------------------------------------------- G5：instruction add

test('G5 instruction add：写收件箱 + 审计，同正文同卡判重（不重复入队）', () => {
  const root = freshProject('g5')
  const inbox = path.join(root, '.agents', 'flow', 'inbox')
  const audit = path.join(root, '.agents', 'flow', 'instruction-audit.jsonl')

  const first = expectOk(root, 'instruction.add', ['instruction', 'add', '--text', '把面板的卡推到 done', '--card-id', 'T-1'])
  assert.equal(first.json.data.delivery, 'inbox')
  assert.equal(first.json.data.deduplicated, false)
  assert.equal(first.json.data.unreadCount, 1)
  assert.equal(first.json.data.actor, 'cli')
  const file = path.join(inbox, first.json.data.id + '.json')
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(stored).sort(), ['at', 'cardId', 'id', 'text'])
  assert.ok(readLines(audit).map((line) => JSON.parse(line)).some((row) => row.delivery === 'inbox' && row.actor === 'cli'))

  const again = expectOk(root, 'instruction.add', ['instruction', 'add', '--text', '把面板的卡推到 done', '--card-id', 'T-1'])
  assert.equal(again.json.data.deduplicated, true)
  assert.equal(again.json.data.delivery, 'deduplicated')
  assert.equal(again.json.data.id, first.json.data.id, '判重返回既有 id')
  assert.equal(again.json.data.unreadCount, 1, '未读数不涨')
  assert.equal(fs.readdirSync(inbox).filter((name) => name.endsWith('.json')).length, 1, '不重复落文件')
  assert.ok(readLines(audit).map((line) => JSON.parse(line)).some((row) => row.delivery === 'deduplicated'))

  // 判重键是「正文 + 卡」：同正文不同卡是新指令。
  const otherCard = expectOk(root, 'instruction.add', ['instruction', 'add', '--text', '把面板的卡推到 done', '--card-id', 'T-2'])
  assert.equal(otherCard.json.data.deduplicated, false)
  assert.equal(otherCard.json.data.unreadCount, 2)

  // 投递后能被 list 读到、被 ack 归档（同一份 core 实现）。
  const listed = expectOk(root, 'instruction.list', ['instruction', 'list'])
  assert.deepEqual(listed.json.data.items.map((item) => item.id).sort(), [first.json.data.id, otherCard.json.data.id].sort())
  const acked = expectOk(root, 'instruction.ack', ['instruction', 'ack', '--id', first.json.data.id])
  assert.deepEqual(acked.json.data.acked, [first.json.data.id])
  assert.equal(acked.json.data.unreadCount, 1)

  // --actor 进审计（面板/CLI 都能自证是谁投的）。
  const panel = expectOk(root, 'instruction.add', ['instruction', 'add', '--text', '人工投递', '--actor', 'panel'])
  assert.equal(panel.json.data.actor, 'panel')
  assert.ok(readLines(audit).map((line) => JSON.parse(line)).some((row) => row.actor === 'panel'))
})

test('G5 边界：空正文 / 超 4000 字符是 usage(1)；4000 字符正好收下', () => {
  const root = freshProject('g5-edge')
  const empty = run(root, ['instruction', 'add', '--text', '   ', '--json'])
  assert.equal(empty.code, 1, empty.stdout)
  assert.equal(empty.json.error.code, 'usage')
  const tooLong = run(root, ['instruction', 'add', '--text', 'x'.repeat(4001), '--json'])
  assert.equal(tooLong.code, 1, tooLong.stdout)
  assert.equal(tooLong.json.error.code, 'usage')
  const exact = expectOk(root, 'instruction.add', ['instruction', 'add', '--text', 'y'.repeat(4000)])
  assert.equal(exact.json.data.text.length, 4000)
})

// ---------------------------------------------------------------- G7：aspect 会话级

/** 锁文件路径（与 core 的 aspectLockDir 同布局）。 */
function lockPath(root, aspect) {
  return path.join(root, '.agents', 'aspect-locks', aspect + '.json')
}

/** 把锁的 owner.pid 改成测试进程：CLI 每次调用都是新进程，否则锁一落地就被判死。 */
function keepAlive(root, aspect) {
  const file = lockPath(root, aspect)
  const lock = JSON.parse(fs.readFileSync(file, 'utf8'))
  lock.owner.pid = process.pid
  fs.writeFileSync(file, JSON.stringify(lock, null, 1))
}

test('G7 aspect renew/release --session：只处理本会话持有的锁，单锁路径行为不变', () => {
  const root = freshProject('g7')
  expectOk(root, 'aspect', ['aspect', 'acquire', '--aspect', 'a1', '--session', 's-1'])
  keepAlive(root, 'a1')
  expectOk(root, 'aspect', ['aspect', 'acquire', '--aspect', 'a2', '--session', 's-2'])
  keepAlive(root, 'a2')

  // 别人的租约先拍个快照，续租后必须一字未改。
  const before = JSON.parse(fs.readFileSync(lockPath(root, 'a2'), 'utf8'))
  // 会话级续租：--session 必给、--aspect 可省；renewed 是该会话持有的全部 aspect 名。
  const renewed = expectOk(root, 'aspect', ['aspect', 'renew', '--session', 's-1', '--ttl', '60'])
  assert.deepEqual(renewed.json.data.renewed, ['a1'], '只续租 s-1 自己的锁')
  assert.equal(renewed.json.data.session, 's-1')
  // 锁文件里租约时长落在 owner.ttl_seconds（core 的落盘形状，读投影才叫 ttlSeconds）。
  const renewedLock = JSON.parse(fs.readFileSync(lockPath(root, 'a1'), 'utf8'))
  assert.equal(renewedLock.owner.ttl_seconds, 60, '--ttl 透传到锁')
  assert.equal(renewedLock.owner.session, 's-1', '只有占用方自己能被续租')
  assert.deepEqual(JSON.parse(fs.readFileSync(lockPath(root, 'a2'), 'utf8')), before, '别人的锁一字不动')

  // 会话级释放：只释放本会话持有的锁，别人的锁仍在。
  const released = expectOk(root, 'aspect', ['aspect', 'release', '--session', 's-1'])
  assert.deepEqual(released.json.data.released, ['a1'])
  assert.equal(fs.existsSync(lockPath(root, 'a1')), false)
  assert.equal(fs.existsSync(lockPath(root, 'a2')), true, 's-2 的锁不能被 s-1 的释放带走')

  // 幂等：再释放一次是空数组，不是错误。
  const again = expectOk(root, 'aspect', ['aspect', 'release', '--session', 's-1'])
  assert.deepEqual(again.json.data.released, [])
  const nobody = expectOk(root, 'aspect', ['aspect', 'renew', '--session', 'nobody'])
  assert.deepEqual(nobody.json.data.renewed, [])

  // 单锁路径完全不变：给了 --aspect 就还是 {renewed:true, lock}。
  const single = expectOk(root, 'aspect', ['aspect', 'renew', '--aspect', 'a2', '--session', 's-2'])
  assert.equal(single.json.data.renewed, true)
  assert.equal(single.json.data.lock.aspect, 'a2')
})

test('G7 边界：会话级释放不接受 --force/--reason/--by；既无 --aspect 又无 --session 是 usage(1)', () => {
  const root = freshProject('g7-edge')
  expectOk(root, 'aspect', ['aspect', 'acquire', '--aspect', 'b1', '--session', 's-1'])
  keepAlive(root, 'b1')
  for (const args of [
    ['aspect', 'release', '--session', 's-1', '--force', '--reason', '强删'],
    ['aspect', 'release', '--session', 's-1', '--by', 'lead'],
  ]) {
    const result = run(root, args.concat(['--json']))
    assert.equal(result.code, 1, args.join(' ') + ' 应 exit 1：' + result.stdout + result.stderr)
    assert.equal(result.json.error.code, 'usage')
  }
  assert.equal(fs.existsSync(lockPath(root, 'b1')), true, '被拒的释放不得改锁')
  const noTarget = run(root, ['aspect', 'renew', '--json'])
  assert.equal(noTarget.code, 1, noTarget.stdout)
  assert.equal(noTarget.json.error.code, 'usage')
})
