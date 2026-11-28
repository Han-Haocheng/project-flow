// T-20261116-card-schema：卡字段（scope/analysis/review）与 simple 映射。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { addTask, appendTaskAnalysis, appendTaskReview, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { parseCard, renderCard } from '../packages/core/lib/simple/cards.mjs'

const TEMP = []
process.on('exit', () => {
  for (const dir of TEMP) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-card-schema-' + label + '-'))
  TEMP.push(root)
  initProject(root, { name: label })
  const loaded = loadContract(root)
  return { root, contract: loaded && loaded.contract ? loaded.contract : loaded }
}

test('scope：旧 allow 映射到 write，三组空自动补 reason', () => {
  const { root, contract } = freshProject('scope')
  const task = addTask(root, contract, { title: '范围卡', type: 'feat', scope: { allow: ['src/a.js'], deny: ['secret/'] } })
  assert.deepEqual(task.scope.write, ['src/a.js'])
  assert.deepEqual(task.scope.allow, ['src/a.js'], '历史 allow 镜像 write')
  assert.deepEqual(task.scope.deny, ['secret/'])
  const empty = addTask(root, contract, { title: '空范围', type: 'feat' })
  assert.equal(empty.scope.reason.length > 0, true, '三组空必须有 reason')
})

test('analysis/review：append-only、review 校验 role 与 author', () => {
  const { root, contract } = freshProject('review')
  const task = addTask(root, contract, { title: '审查卡', type: 'feat', owner: 'impl-1' })
  const withAnalysis = appendTaskAnalysis(root, contract, task.id, { text: '分析：影响两处', author: 'analyzer-1' })
  assert.equal(withAnalysis.analysis.length, 1)
  assert.equal(withAnalysis.analysis[0].author, 'analyzer-1')

  assert.throws(() => appendTaskReview(root, contract, task.id, { text: '自审', author: 'impl-1', verdict: 'accept' }), /不能是实现者/)
  assert.throws(() => appendTaskReview(root, contract, task.id, { text: '错角色', author: 'r-1', role: 'implementer', verdict: 'accept' }), /role 必须是 reviewer/)
  assert.throws(() => appendTaskReview(root, contract, task.id, { text: '坏结论', author: 'r-1', verdict: 'ok' }), /verdict/)
  const reviewed = appendTaskReview(root, contract, task.id, { text: '通过', author: 'reviewer-1', verdict: 'accept' })
  assert.equal(reviewed.review.length, 1)
  assert.equal(reviewed.review[0].role, 'reviewer')
  assert.equal(reviewed.review[0].verdict, 'accept')
})

test('simple 卡模板：scope/analysis/review 与 full 同名字段可解析', () => {
  const card = {
    id: 'T-20261116-01', title: '简单卡', created: '2026-11-16T00:00:00+08:00',
    goal: '', acceptance: '', evidence: '', sha: '', merged_at: '', branch: '', worktree: '',
    scope: { read: ['a'], write: ['b'], deny: [], reason: '' },
    analysis: [{ author: 'a', at: 't', text: 'x' }],
    review: [],
  }
  const text = renderCard(card)
  const fields = parseCard(text)
  assert.deepEqual(JSON.parse(fields.scope), card.scope)
  assert.deepEqual(JSON.parse(fields.analysis), card.analysis)
  assert.deepEqual(JSON.parse(fields.review), [])
  assert.match(text, /## 分析结果/)
  assert.match(text, /## 审查结果/)
})
