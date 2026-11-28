// T-20261115211221：simple 三命令 + 跳过 + 失败不改进主线。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const BIN = path.resolve('packages/cli/bin/flow.mjs')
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

test('simple：canWrite 可跑，canGate/canDispatch 必须被拒', () => {
  const root = repo('skip')
  newCard(root)
  const res = run(root, ['task', 'list', '--json'])
  assert.equal(res.code, 0)
  assert.equal(Array.isArray(res.json.data), true)
  const gate = run(root, ['gate', 'list', '--json'])
  assert.equal(gate.json.ok, false)
  assert.equal(gate.json.error.code, 'mode-denied')
  const dispatch = run(root, ['task', 'dispatch', 'T-x', '--role', 'analyzer', '--json'])
  assert.equal(dispatch.json.ok, false)
  assert.equal(dispatch.json.error.code, 'mode-denied')
})

test('D1：无 cards 的旧仓库回落 full（task 不跳过）', () => {
  const root = repo('legacy')
  const res = run(root, ['task', 'list', '--json'])
  assert.equal(res.code, 0)
  assert.notEqual(res.json.data?.skipped, 'task')
})

test('D2：新卡 active；提交后 pending-merge；合后 done', () => {
  const root = repo('state')
  const card = newCard(root)
  assert.equal(run(root, ['list', '--json']).json.data[0].state, 'active')
  fs.writeFileSync(path.join(card.worktree, 's.txt'), 's\\n')
  spawnSync('git', ['-C', card.worktree, 'add', '.'])
  spawnSync('git', ['-C', card.worktree, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 's'])
  assert.equal(run(root, ['list', '--json']).json.data[0].state, 'pending-merge')
  assert.equal(run(root, ['done', card.id, '--test-cmd', 'true', '--json']).code, 0)
  assert.equal(run(root, ['list', '--json']).json.data[0].state, 'done')
})

test('D3：死 pid 的 merge.lock 可被自动回收', () => {
  const root = repo('lock')
  const card = newCard(root)
  fs.mkdirSync(path.join(root, '.agents/flow'), { recursive: true })
  fs.writeFileSync(path.join(root, '.agents/flow/merge.lock'), '999999 host x 2020-01-01T00:00:00+08:00\\n')
  assert.equal(run(root, ['done', card.id, '--test-cmd', 'true', '--json']).code, 0)
})

test('D4：flow init 后 .gitignore 含运行时目录，脏 .agents 不阻塞 new', () => {
  const root = repo('d4')
  fs.rmSync(path.join(root, '.gitignore'), { force: true })
  const init = run(root, ['init', '--no-gates', '--json'])
  assert.equal(init.code, 0, init.out + init.err)
  const ignored = fs.readFileSync(path.join(root, '.gitignore'), 'utf8')
  assert.match(ignored, /^\.agents\/$/m)
  assert.match(ignored, /^\.worktrees\/$/m)
  fs.mkdirSync(path.join(root, '.agents/flow'), { recursive: true })
  fs.writeFileSync(path.join(root, '.agents/flow/dirty.tmp'), 'x')
  const card = run(root, ['new', '脏 agents 也能建卡', '--json'])
  assert.equal(card.code, 0, card.out + card.err)
})

test('D8：flow.json 损坏时 flow mode 报错且不截断文件', () => {
  const root = repo('d8')
  const file = path.join(root, '.agents/flow/flow.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{ broken json')
  const before = fs.readFileSync(file, 'utf8')
  const res = run(root, ['mode', 'simple', '--json'])
  assert.notEqual(res.code, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), before, '失败不得截断/改写 flow.json')
})
