import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { initProject } from '../packages/core/lib/core.mjs'
import { loadContract } from '../packages/core/lib/store/contract.mjs'
import { addTask } from '../packages/core/lib/tasks/records.mjs'
import { planRealization, globMatcher } from '../packages/core/lib/desc.mjs'
import { setDescriptionPlan, getDescriptionPlan } from '../packages/core/lib/description/records.mjs'

const BIN = path.resolve('packages/cli/bin/flow.mjs')

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-desc-rule-'))
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  spawnSync('git', ['-C', root, 'config', 'user.email', 'a@b'])
  spawnSync('git', ['-C', root, 'config', 'user.name', 'a'])
  fs.writeFileSync(path.join(root, 'README.md'), 'x\n')
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init'])
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib/a.mjs'), 'export const a = 1\n')
  fs.writeFileSync(path.join(root, 'docs/x.md'), '# x\n')
  fs.writeFileSync(path.join(root, 'test/t-x.test.mjs'), 'export const t = 1\n')
  initProject(root, { name: 'desc-rule', noGates: true })
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'fixture'])
  return root
}

test('计划列 docs/test（exclude）不报 unrealized；include 文件语义不一致仍报', () => {
  const inScope = globMatcher(['**/*.mjs'])
  const excluded = planRealization(
    { task: 'T-1', status: 'implemented', files: [{ path: 'docs/x.md', op: 'change' }, { path: 'test/t-x.test.mjs', op: 'change' }] },
    [],
    (p) => inScope(p) && p.startsWith('docs/') === false && p.startsWith('test/') === false,
  )
  assert.deepEqual(excluded, [])

  const records = [{ path: 'lib/a.mjs', semantics: '实际语义占位文本', modules: [] }]
  const scoped = planRealization(
    { task: 'T-1', status: 'implemented', files: [{ path: 'lib/a.mjs', op: 'change', semantics: '计划里完全不同的语义' }] },
    records,
    (p) => p.startsWith('lib/'),
  )
  assert.equal(scoped.some((item) => item.kind === 'plan-unrealized'), true)
})

test('desc plan --amend：审计文件集变化；缺 reason 拒绝；reviewing 文本改动仍禁止', () => {
  const root = repo()
  const { contract } = loadContract(root)
  const card = addTask(root, contract, { title: 'amend 卡', type: 'fix', stage: 'implementing' })
  setDescriptionPlan(root, contract, card.id, { files: [{ path: 'lib/a.mjs', op: 'change' }] })
  const actor = 'tester'
  const amended = setDescriptionPlan(root, contract, card.id, { files: [{ path: 'lib/a.mjs', op: 'change' }, { path: 'docs/x.md' }] }, { amend: true, reason: '补 docs', actor })
  assert.equal(amended.plan.files.length, 2)
  assert.match(amended.plan.history.at(-1).note, /amend/)
  assert.match(amended.plan.history.at(-1).note, /补 docs/)
  assert.throws(() => setDescriptionPlan(root, contract, card.id, { files: [{ path: 'lib/a.mjs', op: 'change' }] }, { amend: true, actor }), /reason|理由|非空/)

  const review = addTask(root, contract, { title: 'reviewing 卡', type: 'fix', stage: 'reviewing' })
  assert.throws(() => setDescriptionPlan(root, contract, review.id, { files: [{ path: 'lib/a.mjs', op: 'change' }] }, { amend: false }), /不能写语义变更计划/)
})

test('守护：desc build 不删除其它卡的计划记录', () => {
  const root = repo()
  const { contract } = loadContract(root)
  const a = addTask(root, contract, { title: '卡A', type: 'fix', stage: 'implementing' })
  const b = addTask(root, contract, { title: '卡B', type: 'fix', stage: 'implementing' })
  setDescriptionPlan(root, contract, a.id, { files: [{ path: 'lib/a.mjs', op: 'change' }] })
  setDescriptionPlan(root, contract, b.id, { files: [{ path: 'lib/a.mjs', op: 'change' }] })
  spawnSync(process.execPath, [BIN, '--root', root, 'desc', 'build'], { cwd: root })
  assert.notEqual(getDescriptionPlan(root, contract, a.id), null)
  assert.notEqual(getDescriptionPlan(root, contract, b.id), null)
})
