// T-20261116001000：tests 步骤逐用例证据落盘 + JSON 字段。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

import { addGate, initProject, loadContract, runGate } from '../packages/core/lib/core.mjs'

const TEMP_ROOTS = []
after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-step-log-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  const { contract } = loadContract(root)
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  return { root, contract }
}

function addTestsGate(root, contract, run) {
  addGate(root, contract, { id: 'precommit', title: '日志测试', phase: 'commit', steps: [{ id: 'tests', run, expect: 'exit 0', timeoutSeconds: 60 }] })
}

test('失败：日志文件存在、含失败用例名，JSON 带 logPath/failedCases/status/exitCode', async () => {
  const { root, contract } = fresh('failed')
  fs.writeFileSync(path.join(root, 'test/failing.test.mjs'), "import { test } from 'node:test'\ntest('broken-case-xyz', () => { throw new Error('boom') })\n")
  addTestsGate(root, contract, 'node --test --test-timeout=60000 test/failing.test.mjs')
  const saved = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  let run
  try { run = await runGate(root, contract, 'precommit') } finally { if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved }
  const step = run.steps.find((item) => item.id === 'tests')
  assert.equal(step.ok, false)
  assert.equal(step.status, 'fail')
  assert.equal(step.exitCode, 1)
  assert.equal(step.failedCases, 1)
  assert.match(step.logPath, /^\.agents\/flow\/gate-logs\/precommit-tests-.+\.log$/)
  const abs = path.join(root, step.logPath)
  assert.ok(fs.existsSync(abs), '日志文件必须存在：' + abs)
  const text = fs.readFileSync(abs, 'utf8')
  assert.match(text, /broken-case-xyz/, '日志必须含失败用例名')
  // 汇总行随 reporter 变：spec 是 `ℹ fail 1`，Node 20 的非 TTY 默认 TAP 是 `# fail 1`。
  assert.match(text, /(?:ℹ|#) fail 1/, '日志必须含失败汇总行（spec `ℹ fail 1` / TAP `# fail 1`）')
})

test('成功：默认也保留 tests 日志（可追溯到底跑了哪些用例）', async () => {
  const { root, contract } = fresh('passed')
  fs.writeFileSync(path.join(root, 'test/passing.test.mjs'), "import { test } from 'node:test'\ntest('ok-case', () => {})\n")
  addTestsGate(root, contract, 'node --test --test-timeout=60000 test/passing.test.mjs')
  const saved = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  let run
  try { run = await runGate(root, contract, 'precommit') } finally { if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved }
  const step = run.steps.find((item) => item.id === 'tests')
  assert.equal(step.ok, true)
  assert.equal(step.status, 'pass')
  assert.equal(step.exitCode, 0)
  assert.equal(step.failedCases, 0)
  assert.ok(step.logPath, '成功路径也要有 logPath')
  const text = fs.readFileSync(path.join(root, step.logPath), 'utf8')
  assert.match(text, /ok-case/)
})
