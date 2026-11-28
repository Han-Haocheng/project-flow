import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { initProject } from '../packages/core/lib/core.mjs'
import { loadContract } from '../packages/core/lib/store/contract.mjs'
import { addTask } from '../packages/core/lib/tasks/records.mjs'

const BIN = path.resolve('packages/cli/bin/flow.mjs')

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-scope-'))
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  spawnSync('git', ['-C', root, 'config', 'user.email', 'a@b'])
  spawnSync('git', ['-C', root, 'config', 'user.name', 'a'])
  spawnSync('git', ['-C', root, 'config', 'commit.gpgsign', 'false'])
  fs.writeFileSync(path.join(root, 'README.md'), 'x\n')
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init'])
  initProject(root, { name: 'scope', noGates: true })
  return root
}

function run(root, args) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args, '--json'], { cwd: root, encoding: 'utf8' })
  let json = null
  try { json = JSON.parse(result.stdout) } catch { /* 非 JSON */ }
  return { code: result.status, json, stdout: result.stdout, stderr: result.stderr }
}

test('staged-scope：越界暂存拒绝并列出路径；只留本卡路径通过', () => {
  const root = repo()
  const { contract } = loadContract(root)
  const card = addTask(root, contract, {
    title: '作用域测试卡', type: 'fix',
    scope: { write: ['lib/cli/'], read: [], deny: [], reason: '测试' },
  })
  fs.mkdirSync(path.join(root, 'lib/cli'), { recursive: true })
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib/cli/a.mjs'), 'x\n')
  fs.writeFileSync(path.join(root, 'docs/x.md'), 'x\n')
  spawnSync('git', ['-C', root, 'add', 'lib/cli/a.mjs', 'docs/x.md'])

  const bad = run(root, ['gate', 'staged-scope', '--card', card.id])
  assert.notEqual(bad.code, 0)
  assert.match(String(bad.stdout + bad.stderr), /docs\/x\.md/)
  assert.match(String(bad.stdout + bad.stderr), /越界/)

  spawnSync('git', ['-C', root, 'reset', '-q', 'docs/x.md'])
  const ok = run(root, ['gate', 'staged-scope', '--card', card.id])
  assert.equal(ok.code, 0, ok.stdout + ok.stderr)
  assert.deepEqual(ok.json.data.violations, [])

  spawnSync('git', ['-C', root, 'add', 'docs/x.md'])
  const warn = run(root, ['gate', 'staged-scope', '--card', card.id, '--warn-only'])
  assert.equal(warn.code, 0)
  assert.equal(warn.json.data.warnOnly, true)
})
