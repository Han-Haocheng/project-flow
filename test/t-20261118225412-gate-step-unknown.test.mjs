// T-20261118225412：gate run --step 未知 id 必须显式报错，不能 0 步伪装 pass。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP = []
after(() => { for (const d of TEMP) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
import { addGate, initProject, loadContract } from '../packages/core/lib/core.mjs'

function fresh() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-step-unknown-'))
  TEMP.push(root)
  initProject(root, { name: 'unknown', noGates: true })
  const { contract } = loadContract(root)
  addGate(root, contract, { id: 'gt', title: 'gt', phase: 'manual', steps: [
    { id: 'alpha', run: 'true', expect: 'exit 0' },
    { id: 'beta', run: 'true', expect: 'exit 0' },
  ] })
  return root
}
function run(root, args) {
  const env = { ...process.env }; delete env.DSH_SESSION_ID
  return spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
}

test('未知 step：非 0 退出并列出可用步骤；已知 step 正常', () => {
  const root = fresh()
  const bad = run(root, ['gate', 'run', 'gt', '--step', 'nope', '--json'])
  assert.notEqual(bad.status, 0, bad.stdout + bad.stderr)
  const badJson = JSON.parse(bad.stdout)
  assert.equal(badJson.ok, false)
  assert.match(badJson.error.message, /未知步骤 nope/)
  assert.match(badJson.error.message, /可用步骤：alpha、beta/)

  const ok = run(root, ['gate', 'run', 'gt', '--step', 'alpha', '--json'])
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.equal(JSON.parse(ok.stdout).data.ok, true)
  assert.deepEqual(JSON.parse(ok.stdout).data.steps.filter((s) => s.skipped !== true).map((s) => s.id), ['alpha'])
})

test('未知 phase：非 0 退出并给出合法值', () => {
  const root = fresh()
  const bad = run(root, ['gate', 'run', '--phase', 'bogus', '--json'])
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr || bad.stdout, /commit|release|manual/)
})
