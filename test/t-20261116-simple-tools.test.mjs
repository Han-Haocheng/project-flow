// T-20261116：simple 三工具真实路径（无 bash 环境）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { buildFlowDoneTool, buildFlowListTool, buildFlowNewTool } from '../packages/dsh-plugin/tools/simple.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* noop */ } } })

function repo(label, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-simple-tool-' + label + '-'))
  ROOTS.push(root)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  spawnSync('git', ['-C', root, 'config', 'user.email', 'a@b'])
  spawnSync('git', ['-C', root, 'config', 'user.name', 'a'])
  fs.writeFileSync(path.join(root, 'README.md'), 'x\n')
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init'])
  if (mode !== undefined) {
    spawnSync(process.execPath, [path.resolve('packages/cli/bin/flow.mjs'), 'init', '--no-gates'], { cwd: root })
    if (mode === 'simple') spawnSync(process.execPath, [path.resolve('packages/cli/bin/flow.mjs'), 'mode', 'simple'], { cwd: root })
    else spawnSync(process.execPath, [path.resolve('packages/cli/bin/flow.mjs'), 'mode', 'set', 'multi'], { cwd: root })
  }
  return root
}

function execIn(root) {
  return { agent: { id: 's1', session: { cwd: root } } }
}

test('simple 工具：new → list(active) → done → list(done)', async () => {
  const root = repo('flow', 'simple')
  const created = await buildFlowNewTool().execute({ title: '工具卡' }, execIn(root))
  assert.equal(typeof created.id, 'string')
  assert.ok(fs.existsSync(created.worktree))
  const list1 = await buildFlowListTool().execute({}, execIn(root))
  assert.equal(list1.cards[0].state, 'active')
  fs.mkdirSync(path.join(created.worktree, 'test'), { recursive: true })
  fs.writeFileSync(path.join(created.worktree, 'test/ok.test.mjs'), "import { test } from 'node:test'\ntest('ok', () => {})\n")
  fs.writeFileSync(path.join(created.worktree, 'a.txt'), 'a\n')
  spawnSync('git', ['-C', created.worktree, 'add', '.'])
  spawnSync('git', ['-C', created.worktree, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'work'])
  const done = await buildFlowDoneTool().execute({ id: created.id, confirm: true, testCmd: 'true' }, execIn(root))
  assert.equal(done.state, 'done')
  assert.equal(typeof done.sha, 'string')
  assert.equal(typeof done.before, 'string')
  const list2 = await buildFlowListTool().execute({}, execIn(root))
  assert.equal(list2.cards[0].state, 'done')
})

test('simple 工具：flow_done 未确认时拒绝；非 simple 模式 flow_new 报错', async () => {
  const root = repo('guard', 'simple')
  const created = await buildFlowNewTool().execute({ title: '守卫卡' }, execIn(root))
  await assert.rejects(() => buildFlowDoneTool().execute({ id: created.id }, execIn(root)), /confirm=true/)
  const full = repo('full', 'full')
  await assert.rejects(() => buildFlowNewTool().execute({ title: 'x' }, execIn(full)), /mode=simple/)
})

test('P0-1：工具面不接受 testCmd（RCE 回归），root 越界被拒', async () => {
  const root = repo('rce', 'simple')
  const card = await buildFlowNewTool().execute({ title: 'RCE 卡' }, execIn(root))
  const proof = '/tmp/pf-rce-proof-' + process.pid
  fs.rmSync(proof, { force: true })
  const tool = buildFlowDoneTool()
  assert.equal(Object.prototype.hasOwnProperty.call(tool.parameters.properties, 'testCmd'), false, 'flow_done 不得暴露 testCmd')
  assert.equal(Object.prototype.hasOwnProperty.call(tool.parameters.properties, 'forceUnlock'), false, 'flow_done 不得暴露 forceUnlock')
  await assert.rejects(() => tool.execute({ id: card.id, confirm: true, testCmd: 'touch ' + proof }, execIn(root)))
  assert.equal(fs.existsSync(proof), false, 'testCmd 不得被执行')
  await assert.rejects(() => buildFlowNewTool().execute({ title: 'x', root: '/tmp' }, execIn(root)), /越界/)
})
