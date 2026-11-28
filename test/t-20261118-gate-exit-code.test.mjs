// T-20261118：gate run 失败必须进程退出码非 0（防假绿）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const roots = []
after(() => { for (const d of roots) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
import { addGate, initProject, loadContract } from '../packages/core/lib/core.mjs'
function fresh() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-exit-'))
  roots.push(root)
  initProject(root, { name: 'exit', noGates: true })
  const { contract } = loadContract(root)
  addGate(root, contract, { id: 'precommit', title: 'x', phase: 'commit', steps: [{ id: 'bad', run: 'node -e "process.exit(1)"', expect: 'exit 0' }] })
  return root
}
function runCli(root, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const r = spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
test('gate run 失败：exit code 非 0 且 --json data.ok=false（含 --step）', () => {
  const root = fresh()
  const full = runCli(root, ['gate', 'run', 'precommit', '--json'])
  assert.notEqual(full.code, 0, full.stdout + full.stderr)
  assert.equal(JSON.parse(full.stdout).data.ok, false)

  const single = runCli(root, ['gate', 'run', 'precommit', '--step', 'bad', '--json'])
  assert.notEqual(single.code, 0, single.stdout + single.stderr)
  assert.equal(JSON.parse(single.stdout).data.ok, false)
})
