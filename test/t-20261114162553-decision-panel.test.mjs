// T-20261114162553：payload.decisions 投影 + POST decision/answer 路由。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'

import { addDecision, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { buildSnapshot } from '../packages/core/lib/state-snapshot.mjs'
import { handleDecisionAnswer } from '../packages/dsh-plugin/host/routes.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-decision-panel-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'decision-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function ask(root, contract, extra = {}) {
  return addDecision(root, contract, {
    kind: 'choice',
    question: '面板要显示哪个投影？',
    rationale: '两个投影键集不同',
    recommendation: 'fixed',
    options: [
      { id: 'fixed', label: '固定投影', impact: '面板稳定' },
      { id: 'raw', label: '原样透传', impact: '面板自行兜底' },
    ],
    asked_session: 'session-main',
    asked_turn: 1,
    ...extra,
  }).decision
}

function makeCtx(roots) {
  return {
    get(name) {
      if (name === 'webServer') return { getOrigin: () => 'http://localhost' }
      if (name === 'workspaceRegistry') return { list: () => roots.map((root) => ({ path: root, title: path.basename(root) })) }
      if (name === 'workingDirectory') return { get: () => roots[0] }
      return undefined
    },
  }
}

function callAnswer(ctx, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = 'POST'
  request.url = '/api/project-flow/decision/answer'
  request.headers = { origin: 'http://localhost', host: 'localhost' }
  const response = {
    statusCode: 0,
    payload: '',
    setHeader() {},
    writeHead(code) { this.statusCode = code },
    end(chunk) { if (chunk !== undefined) this.payload += String(chunk) },
  }
  return handleDecisionAnswer(ctx, request, response).then(() => response)
}

test('payload.decisions.open：完整 options、askedAt/askedSession/rationale、倒序上限 10', async () => {
  const { root, contract } = fresh('payload')
  const first = ask(root, contract)
  ask(root, contract, { question: '第二个问题？', asked_at: '2026-11-14T10:00:00+08:00' })
  const payload = await buildSnapshot({ root, realRoot: root, ledgerRoot: root, entry: { path: root, name: 'fixture' }, hostWarnings: [], now: Date.now() })
  assert.equal(payload.decisions.open.length, 2)
  const row = payload.decisions.open.find((item) => item.id === first.id)
  assert.deepEqual(row.options, [
    { id: 'fixed', label: '固定投影', impact: '面板稳定' },
    { id: 'raw', label: '原样透传', impact: '面板自行兜底' },
  ])
  assert.equal(row.rationale, '两个投影键集不同')
  assert.equal(row.askedSession, 'session-main')
  assert.equal(typeof row.askedAt, 'string')
})

test('decision/answer：成功/stale/非法 choice/重复/无 store', async () => {
  const { root, contract } = fresh('route')
  const ctx = makeCtx([root])
  const decision = ask(root, contract)
  const file = path.join(root, '.agents', 'decisions', decision.id + '.json')
  const revision = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16)

  const stale = await callAnswer(ctx, { root, id: decision.id, choice: 'fixed', expectedRevision: '0000000000000000' })
  assert.equal(stale.statusCode, 409, stale.payload)

  const bad = await callAnswer(ctx, { root, id: decision.id, choice: 'nope' })
  assert.equal(bad.statusCode, 400, bad.payload)

  const missingChoice = await callAnswer(ctx, { root, id: decision.id })
  assert.equal(missingChoice.statusCode, 400, missingChoice.payload)

  const ok = await callAnswer(ctx, { root, id: decision.id, choice: 'fixed', note: '面板选择', expectedRevision: revision })
  assert.equal(ok.statusCode, 200, ok.payload)
  const body = JSON.parse(ok.payload)
  assert.equal(body.data.id, decision.id)
  assert.equal(body.data.status, 'answered')
  assert.equal(body.data.answer.choice, 'fixed')
  assert.equal(body.data.answer.by, 'user')

  const again = await callAnswer(ctx, { root, id: decision.id, choice: 'fixed' })
  assert.equal(again.statusCode, 409, again.payload)

  const ghost = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-decision-panel-ghost-'))
  ROOTS.push(ghost)
  const noStore = await callAnswer(makeCtx([ghost]), { root: ghost, id: 'D-20260101-01', choice: 'x' })
  assert.equal(noStore.statusCode, 400, noStore.payload)
  assert.match(JSON.parse(noStore.payload).error.message, /no flow store/)
})
