// T-20261115211221：simple 三命令 + 跳过 + 失败不改进主线。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const BIN = path.resolve('bin/flow.mjs')
const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* noop */ } } })

function run(cwd, args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 120000 })
  let json = null
  try { json = JSON.parse(r.stdout) } catch { /* plain */ }
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', json }
}
function repo(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-simple-' + label + '-'))
  ROOTS.push(root)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  spawnSync('git', ['-C', root, 'config', 'user.email', 'a@b'])
  spawnSync('git', ['-C', root, 'config', 'user.name', 'a'])
  fs.writeFileSync(path.join(root, 'README.md'), 'hi\n')
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init'])
  return root
}
function newCard(root) {
  const res = run(root, ['new', '第一张卡', '--json'])
  assert.equal(res.code, 0, res.err)
  assert.equal(res.json.ok, true)
  return res.json.data
}

test('simple：new 建卡+worktree，done 合并写 sha，list 推导 done', () => {
  const root = repo('flow')
  const card = newCard(root)
  assert.ok(fs.existsSync(card.file))
  assert.ok(fs.existsSync(card.worktree))
  fs.writeFileSync(path.join(card.worktree, 'a.txt'), 'x\n')
  spawnSync('git', ['-C', card.worktree, 'add', '.'])
  spawnSync('git', ['-C', card.worktree, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'work'])
  const done = run(root, ['done', card.id, '--test-cmd', 'true', '--json'])
  assert.equal(done.code, 0, done.out + done.err)
  assert.equal(done.json.data.state, 'done')
  assert.equal(typeof done.json.data.sha, 'string')
  const list = run(root, ['list', '--json'])
  assert.equal(list.json.data[0].state, 'done')
})

test('simple：测试失败时 done 中止且主线 SHA 不变', () => {
  const root = repo('fail')
  const card = newCard(root)
  const before = spawnSync('git', ['-C', root, 'rev-parse', 'main'], { encoding: 'utf8' }).stdout.trim()
  const done = run(root, ['done', card.id, '--test-cmd', 'exit 7', '--json'])
  assert.equal(done.code, 1)
  assert.equal(done.json.ok, false)
  const after = spawnSync('git', ['-C', root, 'rev-parse', 'main'], { encoding: 'utf8' }).stdout.trim()
  assert.equal(after, before, '失败不得改 main')
})

test('simple：full 命令输出已跳过且 exit 0', () => {
  const root = repo('skip')
  const res = run(root, ['task', 'list', '--json'])
  assert.equal(res.code, 0)
  assert.equal(res.json.data.skipped, 'task')
  assert.match(res.json.data.message, /mode=simple 已跳过 task/)
})
