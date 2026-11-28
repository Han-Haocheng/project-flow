// T-20261128131947：`flow desc build` 三守卫的回归测试。
//
// 背景：build 读的是「当前根的源码」，写的却是「台账根」（主工作树，git worktree list 第一项）。
// 两者不是同一个目录时，它会用本树源码去剪共享台账：2026-11-21 与 2026-11-28 两次把主台账的
// 手写语义按路径洗掉。本文件钉四件事：
//   ① 非主工作树拒绝（precommit 的 description 步在该树变红且信息可读）；
//   ② 剪枝前自动备份（备份内语义完整），--force 跳过备份但必须显著提示；
//   ③ 语义只填不改（空不覆盖非空），--reset-semantics 才重置且必须先备份；
//   ④ 无剪枝无损失时零副作用（不写备份、人类输出与 --json 形状不变）。
//
// 夹具纪律：所有项目都在 os.tmpdir() 下一次性的目录里；worktree 夹具是自造 git 仓库，
// 只读主台账的对比用快照做，绝不碰本仓真实 .agents。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { preserveSemantics } from '../packages/core/lib/description/records.mjs'
import { validateInvocation } from '../packages/cli/lib/cli/contract.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响结论
    }
  }
})

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-descguard-' + label + '-'))
  TEMP_ROOTS.push(root)
  return root
}

function writeFile(root, relative, content) {
  const absolute = path.join(root, ...relative.split('/'))
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  fs.writeFileSync(absolute, content)
  return absolute
}

function runCli(cwd, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function freshProject(label, files = {}) {
  const root = tempRoot(label)
  const init = runCli(root, ['init', '--name', label, '--no-gates'])
  assert.equal(init.code, 0, init.stdout + init.stderr)
  for (const [relative, content] of Object.entries(files)) writeFile(root, relative, content)
  return root
}

function buildHuman(root, extra = []) {
  const result = runCli(root, ['desc', 'build', ...extra])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result
}

function backupDirs(root) {
  const dir = path.join(root, '.agents-backups')
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
}

function latestBackupPath(root) {
  const names = backupDirs(root)
  return names.length === 0 ? null : path.join(root, '.agents-backups', names[names.length - 1])
}

function readRecords(filesDir) {
  if (fs.existsSync(filesDir) === false) return []
  return fs
    .readdirSync(filesDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(filesDir, name), 'utf8')))
}

function recordOf(records, relative) {
  return records.find((record) => record.path === relative) ?? null
}

function snapshotTree(dir) {
  const out = {}
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else out[path.relative(dir, absolute).split(path.sep).join('/')] = fs.readFileSync(absolute, 'utf8')
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return out
}

function setSemantics(root, patch) {
  const result = runCli(root, ['desc', 'set', '--input', JSON.stringify(patch)])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result
}

// ------------------------------------------------------------ ① 非主工作树拒绝

test('desc build（①）：非主工作树拒绝；precommit 的 description 步在该树红且信息可读', () => {
  const root = tempRoot('wt-main')
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'guard@test'])
  git(root, ['config', 'user.name', 'guard'])
  writeFile(root, '.gitignore', '.agents/\n.worktrees/\n')
  writeFile(root, 'src/a.mjs', 'export function alpha() {}\n')
  git(root, ['add', '-A'])
  git(root, ['-c', 'user.email=guard@test', '-c', 'user.name=guard', 'commit', '-qm', 'init'])
  const init = runCli(root, ['init', '--name', 'guard'])
  assert.equal(init.code, 0, init.stdout + init.stderr)
  buildHuman(root)

  const worktree = root + '-wt'
  TEMP_ROOTS.push(worktree)
  git(root, ['worktree', 'add', '-q', worktree, '-b', 'line/desc-guard'])
  assert.equal(fs.existsSync(path.join(worktree, '.agents')), false, 'worktree 里没有独立台账（事故前提）')

  const before = snapshotTree(path.join(root, '.agents', 'description'))
  const refused = runCli(worktree, ['desc', 'build'])
  assert.equal(refused.code, 1, '非主工作树必须 exit 1：' + refused.stdout + refused.stderr)
  assert.match(refused.stderr, /非主工作树/)
  assert.ok(refused.stderr.includes('请用 flow --root ' + root + ' desc build'), '消息必须给主工作树的 build 修法：' + refused.stderr)
  assert.ok(refused.stderr.includes('或先 flow --root ' + root + ' backup'), '消息必须给备份修法：' + refused.stderr)
  assert.deepEqual(snapshotTree(path.join(root, '.agents', 'description')), before, '拒绝时主台账一个字节都不许动')

  // precommit 的 description 步：`<cli> desc build >/dev/null && <cli> check description`。
  const gatesDir = path.join(root, '.agents', 'gates')
  const gates = fs
    .readdirSync(gatesDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(gatesDir, name), 'utf8')))
  const precommit = gates.find((gate) => gate.id === 'precommit')
  assert.ok(precommit, '夹具里必须有种子 precommit 门禁')
  const step = precommit.steps.find((item) => item.id === 'description')
  assert.ok(step, 'precommit 必须有 description 步')
  assert.ok(step.run.includes('desc build') && step.run.includes('check description'), '种子步骤形状：' + step.run)
  const executed =
    process.platform === 'win32'
      ? spawnSync(process.execPath, [BIN, 'desc', 'build'], { cwd: worktree, encoding: 'utf8' })
      : spawnSync(step.run, { shell: true, cwd: worktree, encoding: 'utf8' })
  const stepOutput = String(executed.stdout ?? '') + String(executed.stderr ?? '')
  assert.notEqual(executed.status, 0, 'worktree 里该步必须红：' + stepOutput)
  assert.ok(stepOutput.includes('请用 flow --root ' + root), '该步的红必须是可读的拒绝，而不是静默毁账：' + stepOutput)
  assert.deepEqual(snapshotTree(path.join(root, '.agents', 'description')), before, '该步红完之后主台账仍然没动')

  // 主工作树里完全正常：守卫不误伤。
  const ok = runCli(root, ['desc', 'build'])
  assert.equal(ok.code, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /描述已同步：新建 0 · 更新 0 · 未变 1 · 剪枝 0/)
})

// ------------------------------------------------------------ ② 剪枝前强制备份

test('desc build（②）：剪枝前自动备份且备份内语义完整；--force 跳过备份并显著提示', () => {
  const root = freshProject('prune', {
    'lib/a.mjs': 'export function alpha() {}\n',
    'lib/b.mjs': 'export function beta() {}\n',
  })
  buildHuman(root)
  const records = readRecords(path.join(root, '.agents', 'description', 'files'))
  const moduleId = recordOf(records, 'lib/a.mjs').modules[0].id
  setSemantics(root, { path: 'lib/a.mjs', semantics: '文件 A 的手写语义：扫描器与记录模型的入口' })
  setSemantics(root, { path: 'lib/b.mjs', semantics: '文件 B 的手写语义：台账编排与锁内写盘入口' })
  setSemantics(root, { path: 'lib/a.mjs', modules: [{ id: moduleId, op: 'change', semantics: '模块 ' + moduleId + ' 的手写语义：负责扫描结果归一' }] })
  assert.deepEqual(backupDirs(root), [], '没有破坏性写之前不该有备份')

  const before = snapshotTree(path.join(root, '.agents', 'description'))
  fs.rmSync(path.join(root, 'lib', 'b.mjs'))
  const pruned = buildHuman(root)
  assert.match(pruned.stdout, /剪枝 1/)
  const latest = latestBackupPath(root)
  assert.ok(latest !== null, '剪枝必须自动留快照')
  assert.ok(pruned.stdout.includes(latest), '必须把备份目录打印到输出：' + pruned.stdout)
  assert.ok(pruned.stdout.includes('备份 '), '输出必须有一行备份回执：' + pruned.stdout)

  // 备份必须是在剪枝**之前**拍的：被剪掉的记录与两条文件语义都还在。
  const backupRecords = readRecords(path.join(latest, 'description', 'files'))
  const backupA = recordOf(backupRecords, 'lib/a.mjs')
  const backupB = recordOf(backupRecords, 'lib/b.mjs')
  assert.ok(backupA && backupB, '备份里必须有 A、B 两条记录')
  assert.equal(backupB.semantics, '文件 B 的手写语义：台账编排与锁内写盘入口')
  assert.equal(backupA.semantics, '文件 A 的手写语义：扫描器与记录模型的入口')
  assert.ok(backupA.modules[0].semantics.includes('负责扫描结果归一'), '模块语义也要在备份里')
  assert.deepEqual(snapshotTree(path.join(latest, 'description')), before, '备份内容必须等于剪枝前的台账')
  assert.equal(recordOf(readRecords(path.join(root, '.agents', 'description', 'files')), 'lib/b.mjs'), null, '剪枝后主台账不再有 B')

  // --force：跳过备份，但输出必须显著提示，且真的没有新快照。
  const forcedRoot = freshProject('prune-force', { 'lib/c.mjs': 'export function gamma() {}\n', 'lib/d.mjs': 'export function delta() {}\n' })
  buildHuman(forcedRoot)
  fs.rmSync(path.join(forcedRoot, 'lib', 'd.mjs'))
  const forced = buildHuman(forcedRoot, ['--force'])
  assert.match(forced.stdout, /剪枝 1/)
  assert.ok(forced.stdout.includes('⚠ 跳过备份'), '--force 必须显著提示跳过备份：' + forced.stdout)
  assert.deepEqual(backupDirs(forcedRoot), [], '--force 不得偷偷留快照')
  const forcedJson = runCli(forcedRoot, ['desc', 'build', '--force', '--json'])
  assert.equal(forcedJson.code, 0, forcedJson.stdout + forcedJson.stderr)
  assert.equal(forcedJson.json.data.pruned, 0, '第二次没有可剪的记录了')
})

// ------------------------------------------------------------ ③ 语义只填不改

test('desc build（③）：空语义不覆盖非空；--reset-semantics 才重置且必须先备份', () => {
  // 单元级：空值回填、reset 才清空（这条守卫是 build 写盘前的最后一道）。
  const existing = {
    path: 'a.mjs',
    semantics: '旧的文件语义描述文本',
    modules: [{ id: 'top', semantics: '旧的模块语义描述文本', members: ['alpha'] }],
  }
  const emptyNext = { path: 'a.mjs', semantics: '', modules: [{ id: 'top', semantics: '', members: ['alpha'] }] }
  const kept = preserveSemantics(existing, emptyNext)
  assert.equal(kept.preserved, 2, '文件级 + 模块级各回填一条')
  assert.equal(kept.record.semantics, '旧的文件语义描述文本')
  assert.equal(kept.record.modules[0].semantics, '旧的模块语义描述文本')
  const dropped = preserveSemantics(existing, existing, { reset: true })
  assert.equal(dropped.cleared, 2)
  assert.equal(dropped.record.semantics, '')
  assert.equal(dropped.record.modules[0].semantics, '')

  const root = freshProject('semantics', { 'lib/a.mjs': 'export function alpha() {}\n' })
  buildHuman(root)
  const moduleId = readRecords(path.join(root, '.agents', 'description', 'files'))[0].modules[0].id
  setSemantics(root, { path: 'lib/a.mjs', semantics: '文件语义：必须被 build 保留下来（不得被空串覆盖）' })
  setSemantics(root, { path: 'lib/a.mjs', modules: [{ id: moduleId, op: 'change', semantics: '模块语义：同样必须被 build 保留下来' }] })
  const keptSnapshot = snapshotTree(path.join(root, '.agents', 'description'))
  const again = buildHuman(root)
  assert.match(again.stdout, /新建 0 · 更新 0 · 未变 1 · 剪枝 0/)
  assert.deepEqual(backupDirs(root), [], '无语义损失时不写备份')
  assert.deepEqual(snapshotTree(path.join(root, '.agents', 'description')), keptSnapshot, '无语义损失时零写盘')

  const reset = runCli(root, ['desc', 'build', '--reset-semantics', '--json'])
  assert.equal(reset.code, 0, reset.stdout + reset.stderr)
  assert.deepEqual(validateInvocation('desc.build', reset.json), [], '带 backup/语义重置的变体也必须过 --json 契约')
  assert.equal(reset.json.data.semanticsReset, true)
  assert.ok(reset.json.data.backup && reset.json.data.backup.path, '--reset-semantics 必须先备份：' + reset.stdout)
  assert.ok(fs.existsSync(path.join(reset.json.data.backup.path, 'description', 'files')), '备份目录必须真的存在')
  const resetRecords = readRecords(path.join(reset.json.data.backup.path, 'description', 'files'))
  assert.equal(recordOf(resetRecords, 'lib/a.mjs').semantics, '文件语义：必须被 build 保留下来（不得被空串覆盖）', '备份里是重置前的语义')
  const cleared = readRecords(path.join(root, '.agents', 'description', 'files'))[0]
  assert.equal(cleared.semantics, '', '--reset-semantics 才允许清空文件语义')
  assert.equal(cleared.modules[0].semantics, '', '--reset-semantics 才允许清空模块语义')

  // 重置与「跳过备份」互斥：不允许既重置又没有快照。
  const conflict = runCli(root, ['desc', 'build', '--reset-semantics', '--force'])
  assert.equal(conflict.code, 1)
  assert.match(conflict.stderr, /--reset-semantics 要求先留备份/)
})

// ------------------------------------------------------------ ④ 零副作用

test('desc build（④）：无剪枝无损失时零副作用（不写备份、输出与 --json 形状不变）', () => {
  const root = freshProject('zero', { 'lib/a.mjs': 'export function alpha() {}\n', 'lib/b.mjs': 'export function beta() {}\n' })
  buildHuman(root)
  setSemantics(root, { path: 'lib/a.mjs', semantics: '文件 A 的语义：零副作用用例的固定手写内容' })
  const before = snapshotTree(path.join(root, '.agents', 'description'))

  const human = buildHuman(root)
  assert.equal(human.stdout.trim(), '描述已同步：新建 0 · 更新 0 · 未变 2 · 剪枝 0', '人类输出与旧行为逐字一致')
  assert.deepEqual(backupDirs(root), [], '无破坏性写时不写备份')
  assert.deepEqual(snapshotTree(path.join(root, '.agents', 'description')), before, '零写盘')

  const json = runCli(root, ['desc', 'build', '--json'])
  assert.equal(json.code, 0, json.stdout + json.stderr)
  assert.deepEqual(Object.keys(json.json.data).sort(), ['created', 'pruned', 'unchanged', 'updated', 'warnings'], '正常路径不夹带备份/重置字段')
  assert.equal(json.json.data.unchanged, 2)
})
