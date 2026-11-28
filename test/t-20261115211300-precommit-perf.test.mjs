// T-20261115211300：precommit 性能档（docs-only 跳过 / --fast / 并行 / 超时失败 / 慢步骤）。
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

import { addGate, initProject, loadContract } from '../packages/core/lib/core.mjs'

const TEMP_ROOTS = []
after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-perf-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  const contract = loadContract(root).contract
  return { root, contract }
}

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr)
  return result
}

function initGit(root) {
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'perf@test'])
  git(root, ['config', 'user.name', 'perf'])
  fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\n')
  fs.writeFileSync(path.join(root, 'README.md'), '# perf\n')
  git(root, ['add', '.gitignore', 'README.md'])
  git(root, ['commit', '-qm', 'init'])
}

function runGate(root, gateId, args, env = process.env) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'run', gateId, ...args, '--json'], { cwd: root, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json: JSON.parse(result.stdout) }
}

function addPrecommit(root, contract, steps) {
  addGate(root, contract, { id: 'precommit', title: '性能档', phase: 'commit', steps })
}

test('docs-only：tests/selftest 自动跳过，整步 <10s', () => {
  const { root, contract } = freshProject('docs')
  initGit(root)
  addPrecommit(root, contract, [
    { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0' },
    { id: 'tests', run: 'node --test test/', expect: 'exit 0', timeoutSeconds: 180 },
    { id: 'selftest', run: 'node -e ""', expect: 'exit 0', timeoutSeconds: 180 },
  ])
  fs.appendFileSync(path.join(root, 'README.md'), '\n一行文档改动\n')
  git(root, ['add', 'README.md'])
  const started = Date.now()
  const run = runGate(root, 'precommit', [])
  const elapsed = Date.now() - started
  assert.equal(run.code, 0, run.stdout + run.stderr)
  assert.equal(run.json.data.ok, true)
  assert.equal(run.json.data.docsOnly, true)
  assert.deepEqual(run.json.data.skippedSteps, [{ id: 'tests', reason: 'docs-only' }, { id: 'selftest', reason: 'docs-only' }])
  assert.ok(elapsed < 10000, 'docs-only 必须 <10s，实际 ' + elapsed + 'ms')
})

test('--fast：只跑秒级检查，tests/selftest 标记 fast，<5s', () => {
  const { root, contract } = freshProject('fast')
  initGit(root)
  addPrecommit(root, contract, [
    { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0' },
    { id: 'description', run: 'node -e ""', expect: 'exit 0' },
    { id: 'tests', run: 'node --test test/', expect: 'exit 0', timeoutSeconds: 180 },
    { id: 'selftest', run: 'node -e ""', expect: 'exit 0', timeoutSeconds: 180 },
  ])
  const started = Date.now()
  const run = runGate(root, 'precommit', ['--fast'])
  const elapsed = Date.now() - started
  assert.equal(run.code, 0, run.stdout + run.stderr)
  assert.equal(run.json.data.ok, true)
  assert.equal(run.json.data.scope, 'fast')
  assert.deepEqual(run.json.data.skippedSteps.map((item) => item.reason), ['fast', 'fast'])
  assert.ok(elapsed < 5000, '--fast 必须 <5s，实际 ' + elapsed + 'ms')
})

test('慢步骤并行：两个 0.6s 的秒级步骤并发，总时延由最慢决定', () => {
  const { root, contract } = freshProject('parallel')
  initGit(root)
  addPrecommit(root, contract, [
    { id: 'description', run: 'node -e "setTimeout(()=>{},600)"', expect: 'exit 0' },
    { id: 'commit-scope', run: 'node -e "setTimeout(()=>{},600)"', expect: 'exit 0' },
  ])
  // 相对判据：用 --fail-fast 强制串行（failFast 时 runGate 不并行）取同机同负载的串行基线，
  // 并行耗时应显著短于串行。不用绝对毫秒——CI/高负载下绝对阈值会产生假红。
  // 稳定性：timing-sensitive，一次重试；两次都超过比值才判失败（真退化不会靠重试掩盖）。
  const THRESHOLD = 0.8
  const measure = () => {
    const serialStarted = Date.now()
    const serialRun = runGate(root, 'precommit', ['--fail-fast'])
    const serial = Date.now() - serialStarted
    const parallelStarted = Date.now()
    const run = runGate(root, 'precommit', [])
    const parallel = Date.now() - parallelStarted
    return { serial, parallel, ratio: serial <= 0 ? 1 : parallel / serial, run, serialRun }
  }
  let result = measure()
  if (result.ratio >= THRESHOLD) result = measure()
  assert.equal(result.run.code, 0, result.run.stdout + result.run.stderr)
  assert.equal(result.run.json.data.ok, true)
  assert.equal(result.serialRun.json.data.ok, true)
  assert.ok(
    result.ratio < THRESHOLD,
    '并行/串行 = ' + result.parallel + 'ms/' + result.serial + 'ms = ' + result.ratio.toFixed(2) +
      '（阈值 ' + THRESHOLD + '；已重试一次）。串行基线 ' + result.serial + 'ms，并行 ' + result.parallel + 'ms',
  )
  assert.equal(result.run.json.data.slowestSteps.length, 2)
})

test('超时：挂起用例按 --test-timeout 失败并报出用例名；human 输出给单步重跑命令', () => {
  const { root, contract } = freshProject('timeout')
  initGit(root)
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'test', 'slow.test.mjs'),
    "import { test } from 'node:test'\nimport { setTimeout as sleep } from 'node:timers/promises'\ntest('stuck-case', async () => { await sleep(5000) })\n")
  addPrecommit(root, contract, [
    { id: 'tests', run: 'node --test --test-timeout=300 test/slow.test.mjs', expect: 'exit 0', timeoutSeconds: 5 },
  ])
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const json = runGate(root, 'precommit', [], env)
  assert.equal(json.code, 1, '门禁失败必须非 0 退出码')
  const step = json.json.data.steps.find((item) => item.id === 'tests')
  assert.equal(step.ok, false, '挂起必须按失败处理')
  assert.ok(/stuck-case|timed out/i.test(String(step.tail)), '必须报出卡住的用例名：' + step.tail)

  const human = spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'run', 'precommit'], { cwd: root, encoding: 'utf8', env })
  assert.equal(human.status, 1, '门禁失败人类输出也必须非 0 退出码')
  assert.match(human.stdout, /慢步骤 Top3/)
  assert.match(human.stdout, /重跑单步：flow gate run precommit --step tests/)
})

test('changed scope：改 lib/x.mjs 只跑 test/*x*，可回退 --scope full', () => {
  const { root, contract } = freshProject('scope')
  initGit(root)
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'probecore.mjs'), 'export const probe = 1\n')
  fs.writeFileSync(path.join(root, 'test', 't-probecore.test.mjs'), "import { test } from 'node:test'\ntest('ok', () => {})\n")
  addPrecommit(root, contract, [
    { id: 'tests', run: 'node --test test/', expect: 'exit 0', timeoutSeconds: 180 },
  ])
  git(root, ['add', 'lib/probecore.mjs', 'test/t-probecore.test.mjs'])
  const changed = runGate(root, 'precommit', [])
  const step = changed.json.data.steps.find((item) => item.id === 'tests')
  assert.match(step.run, /t-probecore\.test\.mjs/, 'changed scope 应只跑相关测试：' + step.run)

  const full = runGate(root, 'precommit', ['--scope', 'full'])
  const fullStep = full.json.data.steps.find((item) => item.id === 'tests')
  assert.match(fullStep.run, /node --test --test-timeout=60000 test\//, 'full scope 应保留全量测试')
})
