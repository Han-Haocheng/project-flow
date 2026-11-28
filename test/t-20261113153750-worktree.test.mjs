// T-20261113153750：每线一 worktree + 单一合流点。
//
// 全部在临时 git 仓库里跑真实 git worktree / merge（不读本仓库 .agents）：
//   1. 两条线并行改不同域 → 各自 worktree，主线 --no-ff 合并无冲突；
//   2. 一条线失败 → remove --delete-branch 独立回滚，主线 HEAD 不变；
//   3. 合前门禁红 → merge 拒绝且主线不变（门禁是合流的唯一闸门）；
//   4. CLI 信封/退出码 + ensureLineWorktree 幂等（派工分配入口）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'flow.mjs')

import { ensureLineWorktree, lineNameForTask, worktreeNaming } from '../packages/core/lib/worktree.mjs'

const TEMP_ROOTS = []
after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-wt-' + label + '-'))
  TEMP_ROOTS.push(dir)
  return dir
}

function git(root, args, cwd = root) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
}

function writeFile(root, rel, text) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
  return file
}

function runNode(root, args) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args, '--json'], { cwd: root, encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json: safeJson(result.stdout) }
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 真实 git 仓库 + flow 台账（.agents/.worktrees 全程 gitignore，主树保持 clean）。 */
function freshRepo(label, { seeds = true } = {}) {
  const root = tempDir(label)
  assert.equal(git(root, ['init', '-q']).status, 0)
  assert.equal(git(root, ['config', 'user.email', 'flow@test']).status, 0)
  assert.equal(git(root, ['config', 'user.name', 'flow-test']).status, 0)
  writeFile(root, '.gitignore', '.agents/\n.worktrees/\n')
  writeFile(root, 'README.md', '# ' + label + '\n')
  assert.equal(git(root, ['add', '.gitignore', 'README.md']).status, 0)
  assert.equal(git(root, ['commit', '-qm', 'init']).status, 0)
  const initArgs = ['init', '--name', label]
  if (seeds === false) initArgs.push('--no-gates')
  const init = spawnSync(process.execPath, [BIN, '--root', root, ...initArgs, '--json'], { cwd: root, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stdout + init.stderr)
  spawnSync(process.execPath, [BIN, '--root', root, 'mode', 'set', 'multi'], { cwd: root, encoding: 'utf8' })
  return root
}

function commitIn(root, worktree, rel, text, message) {
  writeFile(root, path.join('.worktrees', worktree, rel), text)
  assert.equal(git(root, ['add', rel], path.join(root, '.worktrees', worktree)).status, 0)
  assert.equal(git(root, ['commit', '-qm', message], path.join(root, '.worktrees', worktree)).status, 0)
}

test('两条线并行改不同域：各自 worktree，主线 --no-ff 合并无冲突', () => {
  const root = freshRepo('parallel')
  const a = runNode(root, ['worktree', 'new', 'line-a', '--card', 'T-20261113153750'])
  const b = runNode(root, ['worktree', 'new', 'line-b'])
  assert.equal(a.code, 0, a.stdout + a.stderr)
  assert.equal(b.code, 0, b.stdout + b.stderr)
  assert.ok(a.json.data.path.includes('.worktrees/line-a'))
  assert.ok(b.json.data.path.includes('.worktrees/line-b'))

  commitIn(root, 'line-a', 'src/a.txt', 'a\n', 'feat: a')
  commitIn(root, 'line-b', 'src/b.txt', 'b\n', 'feat: b')
  assert.ok(!fs.existsSync(path.join(root, 'src/a.txt')), '合并前主线不得出现线内文件')

  const mergedA = runNode(root, ['worktree', 'merge', 'line-a', '--skip-gates'])
  const mergedB = runNode(root, ['worktree', 'merge', 'line-b', '--skip-gates'])
  assert.equal(mergedA.code, 0, mergedA.stdout + mergedA.stderr)
  assert.equal(mergedB.code, 0, mergedB.stdout + mergedB.stderr)
  assert.equal(fs.readFileSync(path.join(root, 'src/a.txt'), 'utf8'), 'a\n')
  assert.equal(fs.readFileSync(path.join(root, 'src/b.txt'), 'utf8'), 'b\n')

  const log = git(root, ['log', '--oneline', '--merges', '-2']).stdout
  assert.match(log, /merge line\/line-a/)
  assert.match(log, /merge line\/line-b/)
  const list = runNode(root, ['worktree', 'list'])
  assert.deepEqual(list.json.data.map((item) => [item.name, item.status]), [['line-a', 'merged'], ['line-b', 'merged']])
})

test('一条线失败：remove --delete-branch 独立回滚，主线 HEAD 不变', () => {
  const root = freshRepo('rollback')
  assert.equal(runNode(root, ['worktree', 'new', 'line-bad']).code, 0)
  commitIn(root, 'line-bad', 'src/bad.txt', 'bad\n', 'feat: bad')
  const before = git(root, ['rev-parse', 'HEAD']).stdout.trim()

  const removed = runNode(root, ['worktree', 'remove', 'line-bad', '--delete-branch'])
  assert.equal(removed.code, 0, removed.stdout + removed.stderr)
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), before, '丢弃失败线不得移动主线')
  assert.ok(!fs.existsSync(path.join(root, '.worktrees/line-bad')))
  assert.notEqual(git(root, ['show-ref', '--verify', '--quiet', 'refs/heads/line/line-bad']).status, 0, '分支应已删除')
  assert.equal(runNode(root, ['worktree', 'list']).json.data[0].status, 'removed')
})

test('合前门禁红：merge 拒绝且主线不变（门禁是唯一合流闸门）', () => {
  const root = freshRepo('gate-red')
  assert.equal(runNode(root, ['worktree', 'new', 'line-red']).code, 0)
  commitIn(root, 'line-red', 'src/red.txt', 'red\n', 'feat: red')
  // 建树要求主树 clean，所以 packages/cli/bin/flow.mjs 软链放在建树之后再建（合流不要求 clean）。
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true })
  fs.symlinkSync(BIN, path.join(root, 'bin', 'flow.mjs'))
  const before = git(root, ['rev-parse', 'HEAD']).stdout.trim()

  const updated = spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'update', 'precommit', '--step', 'bad=exit 1', '--force', '--json'], { cwd: root, encoding: 'utf8' })
  assert.equal(updated.status, 0, updated.stdout + updated.stderr)

  const merged = runNode(root, ['worktree', 'merge', 'line-red'])
  assert.equal(merged.code, 1, merged.stdout + merged.stderr)
  assert.match(merged.json.error.message, /合前门禁失败|check-failed/)
  assert.equal(git(root, ['rev-parse', 'HEAD']).stdout.trim(), before, '门禁红不得留下 merge 或移动 HEAD')
  assert.equal(runNode(root, ['worktree', 'list']).json.data[0].status, 'active', '失败线仍可修后重试')
})

test('scope 命名：默认一卡一树；config --naming scope 后按 role-scope 共线', () => {
  const root = freshRepo('naming')
  const task = { id: 'T-20261115195135', scope: {} }
  assert.equal(lineNameForTask(task), 't-20261115195135')
  assert.equal(lineNameForTask(task, { naming: 'scope', role: 'implementer', scope: 'CLI 面' }), 'implementer-cli')

  assert.equal(runNode(root, ['worktree', 'config', '--naming', 'scope']).code, 0)
  const built = ensureLineWorktree(root, { name: lineNameForTask(task, { naming: worktreeNaming(root), role: 'reviewer', scope: 'gates' }), card: task.id })
  assert.equal(built.branch, 'line/reviewer-gates')
  assert.equal(lineNameForTask(task, { naming: 'scope', role: 'reviewer' }), 't-20261115195135', '缺 scope 回退一卡一树')
})

test('gc：dry-run 只列可回收；跳过 dirty/ahead；合并后回收幂等', () => {
  const root = freshRepo('gc')
  const writeTask = (id, status) => writeFile(root, '.agents/tasks/' + id + '.json', JSON.stringify({
    schema: 1, id, title: id, status, created_at: '2026-11-15T00:00:00+08:00', updated_at: '2026-11-15T00:00:00+08:00',
  }, null, 1))

  writeTask('T-20261101-01', 'done')
  writeTask('T-20261101-02', 'active')
  assert.equal(runNode(root, ['worktree', 'new', 'done-line', '--card', 'T-20261101-01']).code, 0)
  assert.equal(runNode(root, ['worktree', 'new', 'ahead-line', '--card', 'T-20261101-02']).code, 0)
  assert.equal(runNode(root, ['worktree', 'new', 'dirty-line', '--card', 'T-20261101-01']).code, 0)
  commitIn(root, 'ahead-line', 'src/ahead.txt', 'a\n', 'feat: ahead')
  writeFile(root, '.worktrees/dirty-line/dirty.txt', 'wip\n')

  const dry = runNode(root, ['worktree', 'gc', '--dry-run'])
  assert.equal(dry.code, 0, dry.stdout + dry.stderr)
  // T-20261115195135-02 起 gc 返回对象 {dryRun, candidates, cleaned, skipped}
  assert.equal(dry.json.data.dryRun, true)
  assert.deepEqual(dry.json.data.cleaned, [])
  assert.deepEqual(dry.json.data.candidates.map((item) => item.name), ['done-line'])
  assert.equal(dry.json.data.skipped.find((item) => item.name === 'ahead-line').reason, 'unmerged')
  assert.equal(dry.json.data.skipped.find((item) => item.name === 'dirty-line').reason, 'dirty')

  const stale = runNode(root, ['worktree', 'list', '--stale'])
  // --stale 只看「卡已 done 但线仍 active」，dirty 不影响可见性（gc 才跳过 dirty）。
  assert.deepEqual(stale.json.data.map((item) => item.name), ['done-line', 'dirty-line'])

  const gc = runNode(root, ['worktree', 'gc'])
  assert.equal(gc.code, 0, gc.stdout + gc.stderr)
  assert.ok(!fs.existsSync(path.join(root, '.worktrees/done-line')))
  const again = runNode(root, ['worktree', 'gc', '--dry-run'])
  assert.equal(again.json.data.candidates.some((item) => item.name === 'done-line'), false, 'gc 幂等：已移除线不再进清单')
})

test('.worktrees/ 是统一忽略目录：desc build 不收集、check description 不报 missing-semantics', () => {
  const root = freshRepo('ignore-worktrees', { seeds: false })
  writeFile(root, '.worktrees/x/file.js', 'export const hidden = 1\n')

  const built = runNode(root, ['desc', 'build'])
  assert.equal(built.code, 0, built.stdout + built.stderr)
  assert.ok(!JSON.stringify(built.json.data).includes('.worktrees'), 'desc build 不得收集 .worktrees 下的文件')

  const checked = runNode(root, ['check', 'description'])
  assert.equal(checked.code, 0, checked.stdout + checked.stderr)
  assert.ok(!checked.stdout.includes('.worktrees'), 'check description 不得把 .worktrees 报成 missing-semantics')
})

test('CLI 信封/退出码：非法线名 exit 2；ensureLineWorktree 幂等且非 git 返回 null', () => {
  const root = freshRepo('cli')
  const bad = runNode(root, ['worktree', 'new', 'Bad Name'])
  assert.equal(bad.code, 2, bad.stdout + bad.stderr)
  assert.equal(bad.json.ok, false)

  const first = ensureLineWorktree(root, { name: 'dispatch-line', card: 'T-1' })
  assert.ok(first !== null && first.reused === false)
  const second = ensureLineWorktree(root, { name: 'dispatch-line', card: 'T-1' })
  assert.equal(second.reused, true)
  assert.equal(second.branch, 'line/dispatch-line')

  const plain = tempDir('non-git')
  assert.equal(ensureLineWorktree(plain, { name: 'x-line' }), null, '非 git 环境不得抛错（派工 best-effort）')
})
