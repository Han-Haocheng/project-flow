// T-20261114212916：测试分层规约——真实路径测试（e2e-real）。
//
// 覆盖两类真实路径，全部用临时 root/临时 git 仓库，不读本仓库 .agents：
//   1. 真实 git 流程 + install-hook：真 `git commit -m` 下门 B（Decision trailer）拒/过/非策略；
//      「先 add 再跑 precommit」与「先跑 precommit 再 add」两种顺序都覆盖。
//   2. CLI 进程级端到端：spawn node packages/cli/bin/flow.mjs，覆盖 init/config/task/gate/decision ≥5 个动词，
//      断言 JSON 信封（schemaVersion/ok/data）与退出码。
//
// 命名约定：新增门禁或 CLI 动词必须配本类真实路径测试，不能只有单元测试（docs/agent-context §4.4）。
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

import { addDecision, answerDecision, loadContract } from '../packages/core/lib/core.mjs'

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-e2e-real-' + label + '-'))
  TEMP_ROOTS.push(dir)
  return dir
}

function writeFile(root, rel, text) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
  return file
}

function runNode(cwd, args, env = process.env) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function runJson(cwd, args, env = process.env) {
  const result = runNode(cwd, [...args, '--json'], env)
  assert.equal(result.code, 0, args.join(' ') + ' → ' + result.stdout + result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.schemaVersion, 1, 'JSON 信封必须有 schemaVersion=1')
  assert.equal(payload.ok, true, args.join(' ') + ' 应 ok=true')
  return payload
}

/** 让 hook 里的 `flow` 走本仓库 packages/cli/bin/flow.mjs（临时仓库没有 packages/cli/bin/flow.mjs）。 */
function flowEnv() {
  const dir = tempDir('path')
  const file = path.join(dir, 'flow')
  fs.writeFileSync(file, '#!/bin/sh\nexec node ' + JSON.stringify(BIN) + ' "$@"\n', { mode: 0o755 })
  fs.chmodSync(file, 0o755)
  return { ...process.env, PATH: dir + path.delimiter + String(process.env.PATH ?? '') }
}

function git(root, args, env = process.env) {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env })
}

function gitRepo(label) {
  const root = tempDir(label)
  assert.equal(git(root, ['init', '-q']).status, 0)
  assert.equal(git(root, ['config', 'user.email', 'flow@test']).status, 0)
  assert.equal(git(root, ['config', 'user.name', 'flow-test']).status, 0)
  return root
}

/** init + 一条 answered 决策（门 B 的合法 trailer 目标）。 */
function flowRepo(label) {
  const root = gitRepo(label)
  runJson(root, ['--root', root, 'init', '--name', label, '--no-gates'])
  runJson(root, ['--root', root, 'mode', 'set', 'multi'])
  const contract = loadContract(root).contract
  const decision = addDecision(root, contract, {
    question: 'e2e：改契约？',
    kind: 'choice',
    rationale: 'e2e-real',
    options: [{ id: 'a', label: 'A', impact: 'x' }, { id: 'b', label: 'B', impact: 'y' }],
    recommendation: 'a',
  }).decision
  answerDecision(root, contract, decision.id, { choice: 'a' })
  return { root, decided: decision.id }
}

function installHooks(root, env) {
  const result = runNode(root, ['--root', root, 'gate', 'install-hook', '--json'], env)
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.equal(fs.existsSync(path.join(root, '.git', 'hooks', 'commit-msg')), true)
}

function commit(root, message, env) {
  return git(root, ['commit', '-m', message], env)
}

// ---------------------------------------------------------------- 真实 git 流程

test('真实 git：改 CONTRACT.md 无 trailer → git commit -m 被拒', () => {
  const { root } = flowRepo('git-reject')
  const env = flowEnv()
  installHooks(root, env)
  writeFile(root, 'CONTRACT.md', '# 契约\n')
  assert.equal(git(root, ['add', '--', 'CONTRACT.md']).status, 0)
  const result = commit(root, 'feat: 改契约', env)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /decision-trailer|Decision:/)
})

test('真实 git：带 answered Decision trailer → git commit -m 通过', () => {
  const { root, decided } = flowRepo('git-pass')
  const env = flowEnv()
  installHooks(root, env)
  writeFile(root, 'CONTRACT.md', '# 契约\n')
  assert.equal(git(root, ['add', '--', 'CONTRACT.md']).status, 0)
  const result = commit(root, 'feat: 改契约\n\nDecision: ' + decided, env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('真实 git：非策略文件 → git commit -m 通过', () => {
  const { root } = flowRepo('git-plain')
  const env = flowEnv()
  installHooks(root, env)
  writeFile(root, 'src/a.txt', 'hello\n')
  assert.equal(git(root, ['add', '--', 'src/a.txt']).status, 0)
  const result = commit(root, 'feat: 普通文件', env)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('顺序 A（先 add 再跑 precommit）：staged 策略文件 + 无消息 → 失败；带 trailer → 通过', () => {
  const { root, decided } = flowRepo('order-add-first')
  writeFile(root, 'CONTRACT.md', '# 契约\n')
  assert.equal(git(root, ['add', '--', 'CONTRACT.md']).status, 0)

  const missing = runNode(root, ['--root', root, 'gate', 'decision-trailer', '--json'])
  assert.equal(missing.code, 1, missing.stdout + missing.stderr)
  const failed = JSON.parse(missing.stdout)
  assert.equal(failed.ok, false)
  assert.equal(failed.error.filesSource, 'staged')

  const env = { ...process.env, FLOW_COMMIT_MESSAGE: 'feat: 改契约\n\nDecision: ' + decided }
  const passed = runNode(root, ['--root', root, 'gate', 'decision-trailer', '--json'], env)
  assert.equal(passed.code, 0, passed.stdout + passed.stderr)
  assert.equal(JSON.parse(passed.stdout).data.filesSource, 'staged')
})

test('顺序 B（先跑 precommit 再 add）：工作树已跟踪的 CONTRACT.md 改动 → 失败；带 trailer → 通过', () => {
  const { root, decided } = flowRepo('order-precommit-first')
  writeFile(root, 'CONTRACT.md', '# 契约\n')
  assert.equal(git(root, ['add', '--', 'CONTRACT.md']).status, 0)
  assert.equal(git(root, ['commit', '-m', 'chore: baseline']).status, 0)
  fs.appendFileSync(path.join(root, 'CONTRACT.md'), '\n改一行\n')

  const missing = runNode(root, ['--root', root, 'gate', 'decision-trailer', '--json'])
  assert.equal(missing.code, 1, missing.stdout + missing.stderr)
  assert.equal(JSON.parse(missing.stdout).error.filesSource, 'worktree')

  const env = { ...process.env, FLOW_COMMIT_MESSAGE: 'feat: 改契约\n\nDecision: ' + decided }
  const passed = runNode(root, ['--root', root, 'gate', 'decision-trailer', '--json'], env)
  assert.equal(passed.code, 0, passed.stdout + passed.stderr)
  assert.equal(JSON.parse(passed.stdout).data.filesSource, 'worktree')
})

// ---------------------------------------------------------------- CLI 进程级

test('CLI 进程级：init/config/task/gate/decision ≥5 动词（JSON 信封 + 退出码）', () => {
  const root = tempDir('cli-verbs')
  const init = runJson(root, ['--root', root, 'init', '--name', 'e2e-real'])
  runJson(root, ['--root', root, 'mode', 'set', 'multi'])
  assert.ok(Array.isArray(init.data.created) && init.data.created.includes('.agents/flow/flow.json'))

  const config = runJson(root, ['--root', root, 'config', 'set', 'dispatch.auto', 'true', '--actor', 'e2e', '--reason', 'e2e-real 开关'])
  assert.equal(config.data.key, 'dispatch.auto')
  assert.equal(config.data.after, true)

  const added = runJson(root, ['--root', root, 'task', 'add', '--type', 'feat', '--title', 'E2E 任务', '--json'])
  assert.match(added.data.id, /^T-\d{14}(?:-\d{2})?$/)

  const updated = runJson(root, ['--root', root, 'task', 'update', added.data.id, '--status', 'active'])
  assert.equal(updated.data.status, 'active')

  const gates = runJson(root, ['--root', root, 'gate', 'list'])
  assert.ok(Array.isArray(gates.data) && gates.data.some((gate) => gate.id === 'precommit'))

  const decisions = runJson(root, ['--root', root, 'decision', 'list'])
  assert.ok(decisions.data !== null && typeof decisions.data === 'object', 'decision list 必须返回对象/数组')

  const bad = runNode(root, ['--root', root, 'config', 'set', 'dispatch.auto', 'bogus', '--json'])
  assert.equal(bad.code, 1, '无效配置值必须退出 1')
  const badPayload = JSON.parse(bad.stdout)
  assert.equal(badPayload.ok, false)
  assert.equal(badPayload.error.code, 'usage')
})
