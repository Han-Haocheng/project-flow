// T-20261114163047：面板指令投递（注入 / inbox 队列 / 审计 / payload.inbox）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { initProject, loadContract } from '../packages/core/lib/core.mjs'
import { buildSnapshot } from '../packages/core/lib/state-snapshot.mjs'
import { handleInstruction, handleInstructionAck } from '../packages/dsh-plugin/host/routes.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-inbox-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'inbox-' + label, noGates: true })
  return root
}

function makeCtx(root, injected = []) {
  const sessions = injected === null ? undefined : { injectUserMessage(text) { injected.push(text) } }
  return {
    get(name) {
      if (name === 'webServer') return { getOrigin: () => 'http://localhost' }
      if (name === 'workspaceRegistry') return { list: () => [{ path: root, title: path.basename(root) }] }
      if (name === 'sessions') return sessions
      return undefined
    },
  }
}

function call(ctx, body, handler = handleInstruction) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = 'POST'
  request.url = '/api/project-flow/instruction'
  request.headers = { origin: 'http://localhost', host: 'localhost' }
  const response = {
    statusCode: 0,
    payload: '',
    setHeader() {},
    writeHead(code) { this.statusCode = code },
    end(chunk) { if (chunk !== undefined) this.payload += String(chunk) },
  }
  return handler(ctx, request, response).then(() => response)
}

function audit(root) {
  const file = path.join(root, '.agents', 'flow', 'instruction-audit.jsonl')
  if (fs.existsSync(file) === false) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('instruction：宿主支持注入时走 session，不写 inbox；审计 delivery=session', async () => {
  const root = fresh('session')
  const injected = []
  const res = await call(makeCtx(root, injected), { root, text: '请检查 precommit', actor: 'u1' })
  assert.equal(res.statusCode, 200, res.payload)
  assert.deepEqual(injected, ['请检查 precommit'])
  const body = JSON.parse(res.payload)
  assert.equal(body.data.delivery, 'session')
  assert.equal(fs.existsSync(path.join(root, '.agents/flow/inbox')), false)
  assert.deepEqual(audit(root).at(-1), { at: audit(root).at(-1).at, text: '请检查 precommit', actor: 'u1', delivery: 'session' })
})

test('instruction：无宿主注入时落 inbox、去重、payload.inbox 形状', async () => {
  const root = fresh('inbox')
  const ctx = makeCtx(root, null)
  const first = await call(ctx, { root, text: '跑全量', cardId: 'T-1' })
  assert.equal(first.statusCode, 200, first.payload)
  assert.equal(JSON.parse(first.payload).data.delivery, 'inbox')
  const dup = await call(ctx, { root, text: '跑全量', cardId: 'T-1' })
  assert.equal(dup.statusCode, 200, dup.payload)
  assert.equal(JSON.parse(dup.payload).data.deduplicated, true)
  assert.equal(JSON.parse(dup.payload).data.id, JSON.parse(first.payload).data.id)

  const files = fs.readdirSync(path.join(root, '.agents', 'flow', 'inbox')).filter((name) => name.endsWith('.json'))
  assert.equal(files.length, 1, '同一 text+cardId 只保留一条')
  const payload = await buildSnapshot({ root, realRoot: root, ledgerRoot: root, entry: { path: root, name: 'fixture' }, hostWarnings: [], now: Date.now() })
  assert.deepEqual(Object.keys(payload.inbox).sort(), ['pending', 'suggestedCommand', 'unreadCount'])
  assert.equal(payload.inbox.unreadCount, 1)
  assert.deepEqual(payload.inbox.pending[0].text, '跑全量')
  assert.equal(payload.inbox.pending[0].cardId, 'T-1')
  assert.equal(payload.inbox.suggestedCommand, `flow instruction ack --id '${payload.inbox.pending[0].id}'`)
  const deliveries = audit(root).map((item) => item.delivery)
  assert.deepEqual(deliveries, ['inbox', 'deduplicated'])
})

test('instruction/ack：读走即归档，unreadCount 递减，已读不重复计数', async () => {
  const root = fresh('ack')
  const ctx = makeCtx(root, null)
  const a = await call(ctx, { root, text: '指令 A' })
  await call(ctx, { root, text: '指令 B' })
  const ackOne = await call(ctx, { root, id: JSON.parse(a.payload).data.id }, handleInstructionAck)
  assert.equal(ackOne.statusCode, 200, ackOne.payload)
  assert.equal(JSON.parse(ackOne.payload).data.unreadCount, 1)
  const afterOne = await buildSnapshot({ root, realRoot: root, ledgerRoot: root, entry: { path: root, name: 'fixture' }, hostWarnings: [], now: Date.now() })
  assert.equal(afterOne.inbox.unreadCount, 1)
  const ackAll = await call(ctx, { root, all: true }, handleInstructionAck)
  assert.equal(JSON.parse(ackAll.payload).data.unreadCount, 0)
  const afterAll = await buildSnapshot({ root, realRoot: root, ledgerRoot: root, entry: { path: root, name: 'fixture' }, hostWarnings: [], now: Date.now() })
  assert.deepEqual(afterAll.inbox, { pending: [], unreadCount: 0, suggestedCommand: null })
  assert.ok(audit(root).some((item) => item.delivery === 'ack'), 'ack 必须有审计')
})

test('instruction：缺 text / 无 store 给 400，空 inbox 降级', async () => {
  const root = fresh('errors')
  const empty = await call(makeCtx(root, null), { root, text: '   ' })
  assert.equal(empty.statusCode, 400, empty.payload)
  const payload = await buildSnapshot({ root, realRoot: root, ledgerRoot: root, entry: { path: root, name: 'fixture' }, hostWarnings: [], now: Date.now() })
  assert.deepEqual(payload.inbox, { pending: [], unreadCount: 0, suggestedCommand: null })
})
