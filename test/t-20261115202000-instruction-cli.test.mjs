// T-20261115110334：面板指令 inbox 的 CLI 消费面（list / ack）。
// 全部走真实子进程 + 临时 root；fixture 直接写 inbox JSON，不读真实台账。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { initProject } from '../packages/core/lib/core.mjs'
import { buildSnapshot } from '../packages/core/lib/state-snapshot.mjs'
import { readInbox } from '../packages/core/lib/instructions.mjs'
import { isoAt as localIsoAt } from '../packages/core/lib/util/time.mjs'

const BIN = path.resolve('packages/cli/bin/flow.mjs')
const ROOTS = []

after(() => {
  for (const root of ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-instruction-cli-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'instruction-' + label, noGates: true })
  return root
}

function run(root, args) {
  const env = { ...process.env }
  for (const key of ['DSH_SESSION_ID', 'DSH_AGENT', 'DSH_AGENT_ID', 'PROJECT_FLOW_CLAIM_GATE', 'PROJECT_FLOW_DISPATCH_GATE']) delete env[key]
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', timeout: 60000, env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    /* 人类输出 */
  }
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '', json }
}

function inboxDir(root) {
  return path.join(root, '.agents', 'flow', 'inbox')
}

function writeInstruction(root, id, at, text, cardId) {
  const dir = inboxDir(root)
  fs.mkdirSync(dir, { recursive: true })
  const record = { id, at, text, ...(cardId === undefined ? {} : { cardId }) }
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(record, null, 2) + '\n', 'utf8')
}

function archiveNames(root) {
  const dir = path.join(inboxDir(root), 'archive')
  if (fs.existsSync(dir) === false) return []
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
}

function audit(root) {
  const file = path.join(root, '.agents', 'flow', 'instruction-audit.jsonl')
  if (fs.existsSync(file) === false) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function snapshot(root) {
  return buildSnapshot({
    root,
    realRoot: root,
    ledgerRoot: root,
    entry: { path: root, name: 'fixture' },
    hostWarnings: [],
    now: Date.now(),
  })
}

/** 固定基准（不跟随真实挂钟）；偏移由本地时区 isoAt 渲染成 +08:00 口径。 */
const BASE_NOW = Date.parse('2026-11-15T20:00:00+08:00')

function isoAt(offsetMs) {
  return localIsoAt(BASE_NOW - offsetMs)
}

test('instruction list：默认列未归档项，--unread 同口径，按 at 倒序', () => {
  const root = fresh('list')
  writeInstruction(root, 'I-old', isoAt(120000), '旧指令', 'T-1')
  writeInstruction(root, 'I-new', isoAt(30000), '新指令')

  const list = run(root, ['instruction', 'list', '--json'])
  assert.equal(list.code, 0, list.err)
  assert.equal(list.json.ok, true)
  assert.deepEqual(list.json.data.items.map((item) => item.id), ['I-new', 'I-old'])
  assert.equal(list.json.data.unreadCount, 2)
  assert.equal(list.json.data.items[0].text, '新指令')
  assert.equal(list.json.data.items[1].cardId, 'T-1')

  const unread = run(root, ['instruction', 'list', '--unread', '--json'])
  assert.equal(unread.code, 0, unread.err)
  assert.deepEqual(unread.json.data, list.json.data, '--unread 与默认口径一致（inbox 即未读）')

  // 归档一条后，list 只剩未归档项（archive/ 不会被扫进列表）。
  const acked = run(root, ['instruction', 'ack', '--id', 'I-new', '--json'])
  assert.equal(acked.code, 0, acked.err)
  assert.deepEqual(run(root, ['instruction', 'list', '--unread', '--json']).json.data.items.map((item) => item.id), ['I-old'])
  assert.deepEqual(archiveNames(root), ['I-new.json'])
})

test('instruction ack --id：单条归档、archive 计数、审计 actor=cli、unreadCount 与 payload 建议命令递减', async () => {
  const root = fresh('ack-one')
  writeInstruction(root, 'I-a', isoAt(60000), '指令 A')
  writeInstruction(root, 'I-b', isoAt(10000), '指令 B')

  const acked = run(root, ['instruction', 'ack', '--id', 'I-b', '--json'])
  assert.equal(acked.code, 0, acked.err)
  assert.equal(acked.json.ok, true)
  assert.deepEqual(acked.json.data.acked, ['I-b'])
  assert.equal(acked.json.data.unreadCount, 1)
  assert.deepEqual(archiveNames(root), ['I-b.json'])
  assert.deepEqual(readInbox(root).map((item) => item.id), ['I-a'], 'inbox 只留未归档项')

  const last = audit(root).at(-1)
  assert.equal(last.actor, 'cli')
  assert.equal(last.delivery, 'ack')
  assert.equal(last.text, 'I-b')
  assert.equal(typeof last.at, 'string')

  const payload = await snapshot(root)
  assert.equal(payload.inbox.unreadCount, 1)
  assert.deepEqual(payload.inbox.pending.map((item) => item.id), ['I-a'])
  assert.equal(payload.inbox.suggestedCommand, "flow instruction ack --id 'I-a'")
})

test('instruction ack --all：全部归档，unreadCount 归零，payload 空态', async () => {
  const root = fresh('ack-all')
  writeInstruction(root, 'I-1', isoAt(90000), '一')
  writeInstruction(root, 'I-2', isoAt(20000), '二')

  const acked = run(root, ['instruction', 'ack', '--all', '--json'])
  assert.equal(acked.code, 0, acked.err)
  assert.equal(acked.json.data.acked.length, 2)
  assert.deepEqual(acked.json.data.acked.slice().sort(), ['I-1', 'I-2'])
  assert.equal(acked.json.data.unreadCount, 0)
  assert.deepEqual(archiveNames(root), ['I-1.json', 'I-2.json'])
  assert.equal(fs.readdirSync(inboxDir(root)).filter((name) => name.endsWith('.json')).length, 0)

  const ackAudit = audit(root).filter((item) => item.delivery === 'ack')
  assert.equal(ackAudit.length, 1, '一次 --all 只追加一条 ack 审计')
  assert.equal(ackAudit[0].actor, 'cli')

  const payload = await snapshot(root)
  assert.deepEqual(payload.inbox, { pending: [], unreadCount: 0, suggestedCommand: null })
})

test('instruction ack --id 不存在：exit 3 / not-found，且不建 archive、不写审计', () => {
  const root = fresh('ack-missing')
  writeInstruction(root, 'I-exists', isoAt(5000), '存在')

  const missing = run(root, ['instruction', 'ack', '--id', 'I-nope', '--json'])
  assert.equal(missing.code, 3, missing.out + missing.err)
  assert.equal(missing.json.ok, false)
  assert.equal(missing.json.error.code, 'not-found')
  assert.match(missing.json.error.message, /I-nope/)
  assert.deepEqual(archiveNames(root), [])
  assert.deepEqual(audit(root), [], '未命中的 ack 不得写审计')

  const usage = run(root, ['instruction', 'ack', '--json'])
  assert.equal(usage.code, 1, usage.out + usage.err)
  assert.equal(usage.json.error.code, 'usage')

  const both = run(root, ['instruction', 'ack', '--id', 'I-exists', '--all', '--json'])
  assert.equal(both.code, 1, both.out + both.err)
  assert.match(both.json.error.message, /不能同时使用/)
})
