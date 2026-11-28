// T-20261121：session-open 区分 no-record（not-applicable）与真实 dead。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { endHeartbeat, initProject, loadContract, startHeartbeat } from '../packages/core/lib/core.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP = []
after(() => { for (const d of TEMP) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
function fresh() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-open-'))
  TEMP.push(root)
  initProject(root, { name: 'session-open', noGates: true })
  return { root, contract: loadContract(root).contract }
}
function run(root, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  delete env.FLOW_SESSION
  return spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
}
test('no-record → not-applicable（exit 0）', () => {
  const { root } = fresh()
  const r = run(root, ['heartbeat', 'status', '--require-active', '--json'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const data = JSON.parse(r.stdout).data
  assert.equal(data.notApplicable, true)
  assert.equal(data.reason, 'no-record')
})
test('新鲜 active → pass（exit 0）', () => {
  const { root, contract } = fresh()
  startHeartbeat(root, contract, { session: 'alive-session', goal: '测试', createTask: false })
  const r = run(root, ['heartbeat', 'status', '--session', 'alive-session', '--require-active', '--json'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(JSON.parse(r.stdout).data.active, true)
})
test('已结束（非 active）→ failed（exit 非 0）', () => {
  const { root, contract } = fresh()
  startHeartbeat(root, contract, { session: 'dead-session', goal: '测试', createTask: false })
  endHeartbeat(root, contract, { session: 'dead-session', status: 'done' })
  const r = run(root, ['heartbeat', 'status', '--session', 'dead-session', '--require-active', '--json'])
  assert.notEqual(r.status, 0, r.stdout + r.stderr)
})
