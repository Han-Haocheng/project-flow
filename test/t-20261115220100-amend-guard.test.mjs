// T-20261115220100：prepare-commit-msg 机制——禁止 amend 他人的提交。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function git(root, args, env = process.env) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function gitOk(root, args, env) {
  const result = git(root, args, env)
  assert.equal(result.code, 0, args.join(' ') + '：' + result.stderr)
  return result
}

function freshRepo(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-amend-' + label + '-'))
  TEMP_ROOTS.push(root)
  gitOk(root, ['init', '-q'])
  gitOk(root, ['config', 'user.email', 'me@test.local'])
  gitOk(root, ['config', 'user.name', 'me'])
  fs.writeFileSync(path.join(root, 'README.md'), '# amend guard\n')
  gitOk(root, ['add', 'README.md'])
  gitOk(root, ['commit', '-qm', 'init'])
  return root
}

function installHook(root) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'install-hook'], { cwd: root, encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  // 本测试只隔离 prepare-commit-msg：移除同装的 pre-commit/commit-msg（门禁用例在别处覆盖）。
  for (const name of ['pre-commit', 'commit-msg']) {
    fs.rmSync(path.join(root, '.git', 'hooks', name), { force: true })
  }
  return result
}

function commitAs(root, email, message) {
  const env = { ...process.env, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_NAME: email, GIT_COMMITTER_NAME: email }
  return git(root, ['commit', '-m', message], env)
}

test('安装后：他人提交上 amend 被拒，文案点名作者与正确做法', () => {
  const root = freshRepo('other')
  installHook(root)
  const hook = path.join(root, '.git', 'hooks', 'prepare-commit-msg')
  assert.ok(fs.existsSync(hook), '应安装 prepare-commit-msg hook')
  assert.match(fs.readFileSync(hook, 'utf8'), /project-flow-managed-hook: prepare-commit-msg/)

  const other = commitAs(root, 'other@test.local', 'other: 他人的提交')
  assert.notEqual(other.code, 0, other.stdout + other.stderr)
  // 让 HEAD 变成他人提交：用另一个克隆作者直接提交（hook 不拦普通 commit）。
  gitOk(root, ['config', 'user.email', 'other@test.local'])
  fs.writeFileSync(path.join(root, 'other.txt'), 'x\n')
  gitOk(root, ['add', 'other.txt'])
  gitOk(root, ['commit', '-qm', 'other: 正常提交'])
  gitOk(root, ['config', 'user.email', 'me@test.local'])

  const amend = git(root, ['commit', '--amend', '--no-edit'])
  assert.notEqual(amend.code, 0, '他人提交上 amend 必须被拒')
  assert.match(amend.stderr, /HEAD 是 other@test\.local 的提交，禁止 amend 他人的提交/)
  assert.match(amend.stderr, /git commit 不带 --amend/)
})

test('自己提交上 amend 放行；普通 commit 不受影响', () => {
  const root = freshRepo('self')
  installHook(root)
  const own = git(root, ['commit', '--amend', '--no-edit'])
  assert.equal(own.code, 0, own.stdout + own.stderr)

  fs.writeFileSync(path.join(root, 'next.txt'), 'x\n')
  gitOk(root, ['add', 'next.txt'])
  const normal = git(root, ['commit', '-m', 'feat: 普通提交'])
  assert.equal(normal.code, 0, normal.stdout + normal.stderr)
})

test('未安装 hook 的仓库：他人提交上 amend 照常成功（不报错）', () => {
  const root = freshRepo('nohook')
  gitOk(root, ['config', 'user.email', 'other@test.local'])
  fs.writeFileSync(path.join(root, 'other.txt'), 'x\n')
  gitOk(root, ['add', 'other.txt'])
  gitOk(root, ['commit', '-qm', 'other: 提交'])
  gitOk(root, ['config', 'user.email', 'me@test.local'])
  const amend = git(root, ['commit', '--amend', '--no-edit'])
  assert.equal(amend.code, 0, amend.stdout + amend.stderr)
})
