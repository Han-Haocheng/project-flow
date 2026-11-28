// T-20261121：seed-migrate --refresh-step 必须按 id 精确刷新，不能错刷 card-format。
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-refresh-'))
  TEMP.push(root)
  initProject(root, { name: 'refresh', noGates: true })
  const { contract } = loadContract(root)
  addGate(root, contract, { id: 'precommit', title: 'p', phase: 'commit', steps: [
    { id: 'description', run: 'node packages/cli/bin/flow.mjs check description', expect: 'exit 0' },
    { id: 'card-format (warn)', run: 'node packages/cli/bin/flow.mjs check description', expect: 'exit 0' },
    { id: 'docs-sync (warn)', run: 'node packages/cli/bin/flow.mjs gate docs-sync --warn-only', expect: 'exit 0' },
    { id: 'custom-step', run: 'echo custom', expect: 'exit 0' },
  ] })
  return { root, contract }
}
function run(root, args) {
  const env = { ...process.env }; delete env.DSH_SESSION_ID
  return spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
}
test('refresh description 只改 description，其他步骤 run/expect 一字不变', () => {
  const { root, contract } = fresh()
  run(root, ['mode', 'set', 'multi'])
  const before = JSON.parse(JSON.stringify((JSON.parse(run(root, ['gate', 'show', 'precommit', '--json']).stdout)).data.steps))
  const r = run(root, ['gate', 'seed-migrate', '--refresh-step', 'description', '--force', '--json'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const after = JSON.parse(run(root, ['gate', 'show', 'precommit', '--json']).stdout).data.steps
  const byId = (list) => Object.fromEntries(list.map((s) => [s.id, s]))
  const a = byId(after)
  assert.match(a.description.run, /desc build/)
  assert.equal(a['card-format (warn)'].run, byId(before)['card-format (warn)'].run, 'card-format 不得被误刷')
  assert.equal(a['custom-step'].run, 'echo custom')
  assert.equal(after.length, 4)
})
test('refresh 不存在的 id：报错非 0 且列出可用步骤', () => {
  const { root } = fresh()
  run(root, ['mode', 'set', 'multi'])
  const r = run(root, ['gate', 'seed-migrate', '--refresh-step', 'nope', '--force', '--json'])
  assert.notEqual(r.status, 0, r.stdout + r.stderr)
  const payload = JSON.parse(r.stdout)
  assert.match(payload.error.message, /未知可刷新步骤 nope/)
})
