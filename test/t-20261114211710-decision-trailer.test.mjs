// T-20261114211710-02（门 B）：提交策略文件必须带 answered 的 Decision trailer。
//
// 五个情形：
//   1) 策略文件 + 无 trailer → 失败，列 open D 与示例；
//   2) 策略文件 + trailer 指向 open D → 失败（必须 answered）；
//   3) 策略文件 + trailer 指向 answered D → 通过；
//   4) 非策略文件 + 无 trailer → 通过（不打扰普通提交）；
//   5) merge/revert/chore(deps) 白名单 → 通过。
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

import { addDecision, answerDecision, initProject, loadContract } from '../packages/core/lib/core.mjs'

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

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function writeFile(root, rel, text) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
  return file
}

/** 初始化 flow + git 的临时项目；返回 root/contract/open/answered。 */
function fixture(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-decision-trailer-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  assert.equal(git(root, ['init', '-q']).code, 0)
  git(root, ['config', 'user.email', 'flow@test'])
  git(root, ['config', 'user.name', 'flow-test'])
  const contract = loadContract(root).contract

  const open = addDecision(root, contract, {
    question: '要不要改默认值？',
    kind: 'choice',
    rationale: '门 B 测试',
    options: [{ id: 'a', label: 'A', impact: 'x' }, { id: 'b', label: 'B', impact: 'y' }],
    recommendation: 'a',
  }).decision
  const answered = addDecision(root, contract, {
    question: '默认值改成这样？',
    kind: 'choice',
    rationale: '门 B 测试',
    options: [{ id: 'a', label: 'A', impact: 'x' }, { id: 'b', label: 'B', impact: 'y' }],
    recommendation: 'a',
  }).decision
  answerDecision(root, contract, answered.id, { choice: 'a' })
  return { root, contract, open, answered }
}

function stage(root, rel, text) {
  writeFile(root, rel, text)
  assert.equal(git(root, ['add', '--', rel]).code, 0)
}

function runTrailer(root, message) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  if (message !== undefined) env.FLOW_COMMIT_MESSAGE = message
  return spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'decision-trailer', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env,
  })
}

test('情形 1：策略文件 + 无 trailer → 失败，列出 open 决策与示例', () => {
  const { root, open } = fixture('missing')
  stage(root, 'CONTRACT.md', '# 契约\n')
  const result = runTrailer(root, 'feat: 改契约但没写 Decision')
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'check-failed')
  const text = result.stdout + result.stderr
  assert.ok(text.includes(open.id), '必须列出当前 open 决策：' + text)
  assert.match(text, /Decision: D-\d{8}-\d{2}/, '必须给示例 trailer')
})

test('情形 2：trailer 指向 open 决策 → 失败（必须 answered）', () => {
  const { root, open } = fixture('open')
  stage(root, 'CONTRACT.md', '# 契约\n')
  const result = runTrailer(root, 'feat: 改契约\n\nDecision: ' + open.id)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, false)
  assert.match(result.stdout + result.stderr, /未拍板|status=open/)
})

test('情形 3：trailer 指向 answered 决策 → 通过', () => {
  const { root, answered } = fixture('answered')
  stage(root, 'CONTRACT.md', '# 契约\n')
  const result = runTrailer(root, 'feat: 改契约\n\nDecision: ' + answered.id)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.data.trailer, answered.id)
  assert.equal(payload.data.code, 'ok')
})

test('情形 4：非策略文件 + 无 trailer → 通过', () => {
  const { root } = fixture('non-policy')
  stage(root, 'src/a.txt', 'hello\n')
  const result = runTrailer(root, 'feat: 普通代码改动')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.data.skipped, true)
  assert.equal(payload.data.code, 'no-policy-files')
})

function makeFlowPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-bin-'))
  TEMP_ROOTS.push(dir)
  const file = path.join(dir, 'flow')
  fs.writeFileSync(file, '#!/bin/sh\nexec node ' + JSON.stringify(BIN) + ' "$@"\n', { mode: 0o755 })
  fs.chmodSync(file, 0o755)
  return dir
}

function hookEnv() {
  return { ...process.env, PATH: makeFlowPath() + path.delimiter + String(process.env.PATH ?? '') }
}

function installHooks(root, env) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'install-hook', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env,
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result
}

function gitCommit(root, message, env) {
  return spawnSync('git', ['-C', root, 'commit', '-m', message], { encoding: 'utf8', env })
}

function runTrailerWithEnv(root, env) {
  return spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'decision-trailer', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env,
  })
}

test('install-hook 同时安装 pre-commit 与 commit-msg（门 B 的真实拦截点）', () => {
  const { root } = fixture('hooks')
  const env = hookEnv()
  installHooks(root, env)
  const hooksDir = path.join(root, '.git', 'hooks')
  assert.match(fs.readFileSync(path.join(hooksDir, 'pre-commit'), 'utf8'), /project-flow-managed-hook: pre-commit/)
  assert.match(fs.readFileSync(path.join(hooksDir, 'commit-msg'), 'utf8'), /project-flow-managed-hook: commit-msg/)
})

test('真实 git 流程：改 CONTRACT.md 无 trailer → git commit -m 被拒', () => {
  const { root } = fixture('real-reject')
  const env = hookEnv()
  installHooks(root, env)
  stage(root, 'CONTRACT.md', '# 契约\n')
  const result = gitCommit(root, 'feat: 改契约', env)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /decision-trailer|Decision/)
})

test('真实 git 流程：带 answered Decision trailer → 提交通过', () => {
  const { root, answered } = fixture('real-pass')
  const env = hookEnv()
  installHooks(root, env)
  stage(root, 'CONTRACT.md', '# 契约\n')
  const result = gitCommit(root, 'feat: 改契约\n\nDecision: ' + answered.id, env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('真实 git 流程：非策略文件 → 提交通过', () => {
  const { root } = fixture('real-plain')
  const env = hookEnv()
  installHooks(root, env)
  stage(root, 'src/a.txt', 'hello\n')
  const result = gitCommit(root, 'feat: 普通改动', env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('C 回退：暂存区为空、工作树改了 CONTRACT.md → 用 git diff --name-only 判定并要求消息', () => {
  const { root, answered } = fixture('worktree')
  // C 回退只认已跟踪文件：先无 hook 地把 CONTRACT.md 提交为基线，再改它。
  writeFile(root, 'CONTRACT.md', '# 契约\n')
  assert.equal(git(root, ['add', '--', 'CONTRACT.md']).code, 0)
  assert.equal(git(root, ['commit', '-m', 'chore: baseline']).code, 0)
  const env = hookEnv()
  installHooks(root, env)
  fs.appendFileSync(path.join(root, 'CONTRACT.md'), '\n改一行\n')

  const missing = runTrailerWithEnv(root, { ...env, FLOW_COMMIT_MESSAGE: undefined })
  assert.equal(missing.status, 1, missing.stdout + missing.stderr)
  const payload = JSON.parse(missing.stdout)
  assert.equal(payload.error.filesSource, 'worktree')
  assert.match(missing.stdout, /Decision: D-\d{8}-\d{2}/)

  const passed = runTrailerWithEnv(root, { ...env, FLOW_COMMIT_MESSAGE: 'feat: 改契约\n\nDecision: ' + answered.id })
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  assert.equal(JSON.parse(passed.stdout).data.filesSource, 'worktree')
})

test('装了 commit-msg hook 时 pre-commit 的 decision-trailer 步 defer（消息不可靠，交给 commit-msg）', () => {
  const { root } = fixture('defer')
  const env = hookEnv()
  installHooks(root, env)
  stage(root, 'CONTRACT.md', '# 契约\n')
  const result = runTrailerWithEnv(root, { ...env, FLOW_COMMIT_MESSAGE: undefined })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.data.code, 'deferred-to-commit-msg')
  assert.equal(payload.data.skipped, true)
})

test('情形 5：merge / revert / chore(deps) 白名单放行（即使含策略文件）', () => {
  const { root } = fixture('whitelist')
  stage(root, 'docs/agent-context.md', '# 纪律\n')
  for (const [message, reason] of [
    ['Merge branch \'main\'', 'merge'],
    ['Revert "feat: x"', 'revert'],
    ['chore(deps): bump pnpm', 'chore-deps'],
  ]) {
    const result = runTrailer(root, message)
    assert.equal(result.status, 0, message + ' → ' + result.stdout + result.stderr)
    const payload = JSON.parse(result.stdout)
    assert.equal(payload.ok, true)
    assert.equal(payload.data.skipped, true)
    assert.equal(payload.data.whitelist, reason)
  }
})
