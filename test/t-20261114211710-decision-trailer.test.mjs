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
const BIN = path.join(REPO, 'bin', 'flow.mjs')

import { addDecision, answerDecision, initProject, loadContract } from '../lib/core.mjs'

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
