// T-20261114142114：每线一 worktree（scripts/worktree-new.mjs / worktree-merge.mjs）端到端。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const NEW = path.join(REPO, 'scripts', 'worktree-new.mjs')
const MERGE = path.join(REPO, 'scripts', 'worktree-merge.mjs')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP = []

process.on('exit', () => {
  for (const root of TEMP) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, 'git ' + args.join(' ') + ': ' + result.stderr)
  return result.stdout.trim()
}

function makeRepo(label) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-wt-' + label + '-'))
  TEMP.push(parent)
  const root = path.join(parent, 'main')
  fs.mkdirSync(root)
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'wt@example.test'])
  git(root, ['config', 'user.name', 'wt-test'])
  fs.writeFileSync(path.join(root, 'README.md'), '# temp\n')
  fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-qm', 'init'])
  return { parent, root }
}

function run(script, cwd, args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

test('worktree-new：建 ../wt-<name> + line/<name>，台账提示在主树；脏树/重名被拒', () => {
  const { parent, root } = makeRepo('new')
  const created = run(NEW, root, ['feat-a', '--card', 'T-1', '--json'])
  assert.equal(created.code, 0, created.stderr)
  const info = JSON.parse(created.stdout)
  assert.equal(info.worktree, path.join(parent, 'wt-feat-a'))
  assert.equal(info.branch, 'line/feat-a')
  assert.equal(info.ledger, path.join(root, '.agents', 'flow'))
  assert.ok(fs.existsSync(info.worktree))
  assert.match(git(root, ['branch', '--list', 'line/feat-a']), /line\/feat-a/)

  const dup = run(NEW, root, ['feat-a'])
  assert.equal(dup.code, 2, '同名重复建树必须拒绝')
  assert.match(dup.stderr, /分支已存在|目录已存在/)

  fs.writeFileSync(path.join(root, 'README.md'), '# dirty\n')
  const dirty = run(NEW, root, ['feat-b'])
  assert.equal(dirty.code, 2, '主树脏必须拒绝')
  assert.match(dirty.stderr, /未提交改动/)
})

test('worktree-merge：--no-ff 合回主树，树内改动不影响主树台账', () => {
  const { parent, root } = makeRepo('merge')
  const init = spawnSync(process.execPath, [BIN, 'init', '--root', root, '--name', 'wt-merge', '--no-gates'], { encoding: 'utf8' })
  assert.equal(init.status, 0, init.stdout + init.stderr)
  fs.mkdirSync(path.join(root, '.agents'), { recursive: true })
  fs.writeFileSync(path.join(root, '.agents', 'ledger-marker.txt'), 'main-ledger\n')
  const created = run(NEW, root, ['feat-m', '--json'])
  assert.equal(created.code, 0, created.stderr)
  const info = JSON.parse(created.stdout)

  fs.writeFileSync(path.join(info.worktree, 'feature.txt'), 'from line\n')
  git(info.worktree, ['add', '.'])
  git(info.worktree, ['commit', '-qm', 'feat: line change'])
  // 树内制造的台账副本不应被合流带进主树。
  fs.mkdirSync(path.join(info.worktree, '.agents'), { recursive: true })
  fs.writeFileSync(path.join(info.worktree, '.agents', 'ledger-marker.txt'), 'worktree-ledger\n')
  assert.equal(git(info.worktree, ['status', '--porcelain']), '', '树内台账副本必须被 .gitignore 忽略（不进入合并）')

  const merged = run(MERGE, root, ['feat-m', '--skip-gates', '--json'])
  assert.equal(merged.code, 0, merged.stderr)
  const out = JSON.parse(merged.stdout)
  assert.equal(out.branch, 'line/feat-m')
  assert.equal(out.skippedGates, true)
  assert.equal(fs.readFileSync(path.join(root, 'feature.txt'), 'utf8'), 'from line\n')
  assert.equal(git(root, ['log', '-1', '--pretty=%s']).includes('merge line/feat-m'), true, '必须是 --no-ff 合并提交')
  assert.equal(fs.readFileSync(path.join(root, '.agents', 'ledger-marker.txt'), 'utf8'), 'main-ledger\n', '主树台账不得被树内副本覆盖')
  assert.ok(fs.existsSync(path.join(parent, 'wt-feat-m')))

  const checked = spawnSync(process.execPath, [BIN, 'check', 'description', '--root', root], { encoding: 'utf8' })
  assert.equal(checked.status, 0, '合流后 check description 必须绿：' + checked.stdout + checked.stderr)
})

test('worktree-merge：冲突中止并打印冲突文件，不留半合并状态', () => {
  const { root } = makeRepo('conflict')
  const created = run(NEW, root, ['feat-c', '--json'])
  assert.equal(created.code, 0, created.stderr)
  const info = JSON.parse(created.stdout)
  fs.writeFileSync(path.join(info.worktree, 'README.md'), '# line\n')
  git(info.worktree, ['commit', '-qam', 'line edit'])
  fs.writeFileSync(path.join(root, 'README.md'), '# main\n')
  git(root, ['commit', '-qam', 'main edit'])

  const merged = run(MERGE, root, ['feat-c', '--skip-gates'])
  assert.equal(merged.code, 1, '冲突必须中止')
  assert.match(merged.stderr, /合流中止/)
  assert.match(merged.stderr, /README\.md/)
  assert.equal(fs.existsSync(path.join(root, '.git', 'MERGE_HEAD')), false, 'MERGE_HEAD 必须被清掉')
  assert.equal(git(root, ['status', '--porcelain']), '', '合流中止后主树必须干净')
})

test('worktree-merge：合前门禁红时不合流', () => {
  const { root } = makeRepo('gate')
  const created = run(NEW, root, ['feat-g', '--json'])
  assert.equal(created.code, 0, created.stderr)
  const info = JSON.parse(created.stdout)
  fs.writeFileSync(path.join(info.worktree, 'g.txt'), 'g\n')
  git(info.worktree, ['add', '.'])
  git(info.worktree, ['commit', '-qm', 'gate line'])

  // 临时仓库没有 .agents/flow：check description 必然红 → 不允许合流。
  const merged = run(MERGE, root, ['feat-g', '--flow', BIN])
  assert.equal(merged.code, 1, '门禁红必须中止：' + merged.stdout + merged.stderr)
  assert.match(merged.stderr, /合前门禁失败|check description/)
  assert.equal(git(root, ['log', '-1', '--pretty=%s']).includes('merge line/feat-g'), false, '门禁红时不得产生合并提交')
})
