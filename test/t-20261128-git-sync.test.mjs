// T-20261128083341：flow check git-sync 的规则级回归。
//
// 为什么不碰本仓真实台账：真实台账里同时存在 11 条规则的历史债，断言会被别的规则
// 的红黄项干扰；这里每个用例自造一个**临时 git 仓库**（git init + 一条 init 提交），
// 只构造目标规则需要的记录/卡/分支，因此断言的是「规则码 + 级别」而不是某个数字。
//
// 纪律：临时仓库里的 .agents/flow/worktrees.json 由用例自己写（它就是被检查的台账），
// 被测命令只读——R11 的语义待定与本文件无关。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'flow.mjs')

/** 在临时仓库里跑 git（夹具自造，不触碰本仓）。 */
function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** 造一个空台账的临时 git 仓库（main 分支 + 一条 init 提交）。 */
function tempRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pf-gitsync-'))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'test'])
  writeFileSync(path.join(root, 'README.md'), '# fixture\n')
  // 台账是夹具自造的运行时数据：写进 .gitignore，避免分支切换时被 git 带走。
  writeFileSync(path.join(root, '.gitignore'), '.agents/\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'init'])
  mkdirSync(path.join(root, '.agents', 'flow'), { recursive: true })
  writeFileSync(path.join(root, '.agents', 'flow', 'worktrees.json'), JSON.stringify({ schema: 1, worktrees: [] }, null, 2))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** 写入一条 worktree 记录（被检查的台账由夹具负责）。 */
function addRecord(root, record) {
  const file = path.join(root, '.agents', 'flow', 'worktrees.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  manifest.worktrees.push(record)
  writeFileSync(file, JSON.stringify(manifest, null, 2))
}

/** 写入一张任务卡记录（.agents/tasks/<id>.json）。 */
function addTask(root, record) {
  mkdirSync(path.join(root, '.agents', 'tasks'), { recursive: true })
  writeFileSync(path.join(root, '.agents', 'tasks', record.id + '.json'), JSON.stringify(record, null, 2))
}

/** 跑检查（只读），返回 {status, findings, stdout}；findings 只认 --json 的 data 数组。 */
function runCheck(root, extra = []) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, 'check', 'git-sync', '--json', ...extra], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(result.stderr, '', 'check git-sync 不应往 stderr 写东西：' + result.stderr)
  const envelope = JSON.parse(result.stdout)
  assert.equal(envelope.ok, true, 'check git-sync 恒 ok:true（只报不红）')
  return { status: result.status, findings: envelope.data, stdout: result.stdout }
}

/** 断言存在一条指定规则+级别的发现，并返回它。 */
function expectFinding(findings, rule, level, subjectIncludes = '') {
  const hit = findings.find(
    (item) => item.rule === rule && item.level === level && (subjectIncludes === '' || String(item.subject).includes(subjectIncludes)),
  )
  assert.ok(hit, '缺少 ' + level + ' ' + rule + '（' + subjectIncludes + '）：' + JSON.stringify(findings))
  return hit
}

test('R1 孤儿分支：非 main 分支没有记录时列黄项，白名单分支单列', (t) => {
  const root = tempRepo(t)
  git(root, ['branch', 'feat/orphan-r1'])
  git(root, ['branch', 'dsh-whitelist-r1'])
  const { status, findings } = runCheck(root)
  assert.equal(status, 0, 'check git-sync 恒 exit 0')
  expectFinding(findings, 'R1', '黄', 'feat/orphan-r1')
  // 白名单（dsh-*/backup/*/merge/*）不进 data 数组（它不是「发现」），只在人读摘要里计数。
  assert.equal(findings.some((item) => item.subject === 'dsh-whitelist-r1'), false)
})

test('R4 在途无分支：stage=reviewing 的卡没有任何 worktree 记录时列黄项', (t) => {
  const root = tempRepo(t)
  addTask(root, { id: 'T-20261201010101', type: 'feat', title: '在途卡', status: 'active', stage: 'reviewing' })
  const { findings } = runCheck(root)
  expectFinding(findings, 'R4', '黄', 'T-20261201010101')
})

test('R6 卡 done 但分支未合流：列红项并给出分支 tip 证据', (t) => {
  const root = tempRepo(t)
  const branch = 'line/t-r6'
  git(root, ['checkout', '-q', '-b', branch])
  writeFileSync(path.join(root, 'r6.txt'), 'unmerged\n')
  git(root, ['add', 'r6.txt'])
  git(root, ['commit', '-q', '-m', 'r6 work'])
  git(root, ['checkout', '-q', 'main'])
  const base = git(root, ['rev-parse', 'main']).trim()
  addTask(root, { id: 'T-20261201020202', type: 'feat', title: '已完成但没合', status: 'done', stage: 'done' })
  addRecord(root, { name: 't-r6', branch, path: path.join(root, '.worktrees', 't-r6'), card: 'T-20261201020202', base, status: 'active' })
  const { findings } = runCheck(root)
  const hit = expectFinding(findings, 'R6', '红', 'T-20261201020202')
  assert.match(String(hit.evidence), /^tip [0-9a-f]{7}$/, 'R6 的证据应是分支 tip 短 sha：' + hit.evidence)
})

test('R8 空分支：分支 tip 等于记录 base（零提交）时列黄项', (t) => {
  const root = tempRepo(t)
  const branch = 'line/t-r8'
  git(root, ['branch', branch, 'main'])
  const base = git(root, ['rev-parse', 'main']).trim()
  addTask(root, { id: 'T-20261201030303', type: 'feat', title: '零提交线', status: 'active', stage: 'implementing' })
  addRecord(root, { name: 't-r8', branch, path: path.join(root, '.worktrees', 't-r8'), card: 'T-20261201030303', base, status: 'active' })
  const { findings } = runCheck(root)
  expectFinding(findings, 'R8', '黄', 'line/t-r8')
})

test('输出契约：--json 的 data 是数组、人读末行是汇总行、--strict 参数位可用', (t) => {
  const root = tempRepo(t)
  git(root, ['branch', 'feat/orphan-format'])
  git(root, ['branch', 'dsh-whitelist-format'])
  const { findings } = runCheck(root)
  assert.ok(Array.isArray(findings), '--json 的 data 必须是数组')
  for (const item of findings) {
    assert.deepEqual(Object.keys(item).sort(), ['detail', 'evidence', 'level', 'rule', 'subject'])
  }
  const plain = spawnSync(process.execPath, [BIN, '--root', root, 'check', 'git-sync', '--strict'], { cwd: root, encoding: 'utf8' })
  assert.equal(plain.status, 0, '--strict 只是参数位：本轮仍 exit 0')
  const lines = plain.stdout.trim().split('\n')
  assert.equal(lines[lines.length - 1], 'git-sync: 红 0 / 黄 1 / 白名单 1', plain.stdout)
})

test('只读：检查前后 .agents 台账逐字节一致', (t) => {
  const root = tempRepo(t)
  git(root, ['branch', 'feat/orphan-readonly'])
  const file = path.join(root, '.agents', 'flow', 'worktrees.json')
  const before = readFileSync(file, 'utf8')
  runCheck(root)
  spawnSync(process.execPath, [BIN, '--root', root, 'check', 'git-sync'], { cwd: root, encoding: 'utf8' })
  assert.equal(readFileSync(file, 'utf8'), before, 'check git-sync 不得改写 worktrees.json')
})
