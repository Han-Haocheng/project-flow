// T-20261114144117-02：run_tests / git_read 白名单与越界防护。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { buildGitReadTool, buildRunTestsTool } from '../packages/dsh-plugin/tools/testing.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function project(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-narrow-' + label + '-'))
  ROOTS.push(root)
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'test', 'ok.test.mjs'), "import { test } from 'node:test'\ntest('ok', () => {})\n")
  fs.writeFileSync(path.join(root, 'outside.test.mjs'), "import { test } from 'node:test'\ntest('x', () => {})\n")
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: root })
  return root
}

test('run_tests：test/ 内文件与默认目录可跑；越界/绝对/symlink/非 test 文件拒绝', async () => {
  const root = project('run')
  const tool = buildRunTestsTool()
  const exec = { agent: { session: { cwd: root } } }
  const all = await tool.execute({ root }, exec)
  assert.equal(all.exitCode, 0)
  assert.equal(all.ok, true, all.tail)

  const one = await tool.execute({ root, path: 'test/ok.test.mjs' }, exec)
  assert.equal(one.ok, true)

  await assert.rejects(() => tool.execute({ root, path: '../outside.test.mjs' }, exec), /escapes test\//)
  await assert.rejects(() => tool.execute({ root, path: path.join(root, 'test/ok.test.mjs') }, exec), /absolute paths/)
  await assert.rejects(() => tool.execute({ root, path: 'outside.test.mjs' }, exec), /escapes test\//)

  fs.symlinkSync(path.join(root, 'outside.test.mjs'), path.join(root, 'test', 'escape.test.mjs'))
  await assert.rejects(() => tool.execute({ root, path: 'test/escape.test.mjs' }, exec), /escapes test\//)
})

test('git_read：status/diff/log 正常；非法 action/参数拒绝且不执行', async () => {
  const root = project('git')
  fs.writeFileSync(path.join(root, 'a.txt'), 'x\n')
  const tool = buildGitReadTool()
  const exec = { agent: { session: { cwd: root } } }
  const status = await tool.execute({ root, action: 'status', args: ['--short'] }, exec)
  assert.equal(status.ok, true)
  assert.match(status.tail, /a\.txt/)
  const log = await tool.execute({ root, action: 'log', args: ['--oneline'] }, exec)
  assert.equal(typeof log.exitCode, 'number')
  await assert.rejects(() => tool.execute({ root, action: 'push', args: [] }, exec), /status\|diff\|log/)
  await assert.rejects(() => tool.execute({ root, action: 'status', args: ['--force'] }, exec), /argument not allowed/)
  await assert.rejects(() => tool.execute({ root, action: 'diff', args: ['--output=/tmp/x'] }, exec), /argument not allowed/)
})
