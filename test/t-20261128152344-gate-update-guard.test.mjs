// T-20261128152344：gate update --step 整体替换的删步守卫。
//
// 事故：用 --step 只改一步命令，13 步门禁被静默改成 7 步、verify 从 5 步变 1 步，
// 直到终验 5/7 才发现。守卫必须：删步拒绝（--force 放行且仍打印差异）、只加步不拦、
// 同数量重命名不拦但打印 id 变更，成功路径统一打印「步骤 N → M」。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { addGate, initProject, loadContract } from '../packages/core/lib/core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP = []
after(() => {
  for (const dir of TEMP) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

// 事故现场的 13 步（id 取自当时的 precommit 链）。
const THIRTEEN = [
  'whitespace', 'decisions', 'tasks-archive', 'description', 'card-format', 'docs-sync',
  'staged-scope', 'decision-trailer', 'commit-scope', 'verify-seed', 'verify-check', 'lint', 'smoke',
]

function fresh(label, steps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-step-guard-' + label + '-'))
  TEMP.push(root)
  initProject(root, { name: label, noGates: true })
  const { contract } = loadContract(root)
  addGate(root, contract, {
    id: 'g13',
    title: '守卫门禁',
    phase: 'commit',
    steps: steps.map((id) => ({ id, run: 'true', expect: 'exit 0' })),
  })
  return root
}

/** --step 'id=true>>exit 0' 序列（整体替换）。 */
function stepArgs(steps) {
  return steps.flatMap((id) => ['--step', id + '=true>>exit 0'])
}

function run(root, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  return spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
}

function ledgerIds(root) {
  const record = JSON.parse(fs.readFileSync(path.join(root, '.agents/gates/g13.json'), 'utf8'))
  return record.steps.map((step) => step.id)
}

test('① 删步无 --force：usage 拒绝，消息含「步骤 13 → 7；缺失: …」，台账不变', () => {
  const root = fresh('reject', THIRTEEN)
  const keep = THIRTEEN.slice(6)
  const result = run(root, ['gate', 'update', 'g13', ...stepArgs(keep)])
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /步骤 13 → 7/)
  assert.match(result.stderr, /缺失: whitespace, decisions, tasks-archive, description, card-format, docs-sync/)
  assert.match(result.stderr, /--force/)
  assert.deepEqual(ledgerIds(root), THIRTEEN, '被拒的更新不得落盘')
})

test('② 删步 + --force：放行，仍打印 13 → 7 与缺失清单', () => {
  const root = fresh('force', THIRTEEN)
  const keep = THIRTEEN.slice(6)
  const result = run(root, ['gate', 'update', 'g13', ...stepArgs(keep), '--force'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /13 → 7/)
  assert.match(result.stdout, /缺失: whitespace, decisions/)
  assert.deepEqual(ledgerIds(root), keep)
})

test('③ 只加步：不拦，打印「步骤 2 → 3」', () => {
  const root = fresh('add', ['alpha', 'beta'])
  const result = run(root, ['gate', 'update', 'g13', ...stepArgs(['alpha', 'beta', 'gamma'])])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /步骤 2 → 3/)
  assert.deepEqual(ledgerIds(root), ['alpha', 'beta', 'gamma'])
})

test('④ 数量不变、id 重命名：不拦，打印「id 变更: beta → gamma」', () => {
  const root = fresh('rename', ['alpha', 'beta'])
  const result = run(root, ['gate', 'update', 'g13', ...stepArgs(['alpha', 'gamma'])])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /步骤 2 → 2/)
  assert.match(result.stdout, /id 变更: beta → gamma/)
  assert.deepEqual(ledgerIds(root), ['alpha', 'gamma'])
})
