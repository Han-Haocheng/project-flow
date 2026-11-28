// T-20261121：门禁最近失败但超 7 天未运行 → stale（gates-stale），不是 failed。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { addGate, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { collectHealth, GATES_STALE_DAYS } from '../packages/core/lib/cli/health.mjs'
const TEMP = []
after(() => { for (const d of TEMP) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
function fresh() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-gates-'))
  TEMP.push(root)
  initProject(root, { name: 'health-gates', noGates: true })
  const { contract } = loadContract(root)
  for (const id of ['gt-old', 'gt-new']) addGate(root, contract, { id, title: id, phase: 'manual', steps: [{ id: 'a', run: 'true', expect: 'exit 0' }] })
  const writeRun = (id, days) => {
    const dir = path.join(root, '.agents', 'flow', 'logs', id)
    fs.mkdirSync(dir, { recursive: true })
    const at = new Date(Date.now() - days * 86400000).toISOString()
    fs.writeFileSync(path.join(dir, 'r1.json'), JSON.stringify({ gate: id, ok: false, started_at: at, finished_at: at }))
  }
  writeRun('gt-old', GATES_STALE_DAYS + 1)
  writeRun('gt-new', 1)
  return { root, contract }
}
test('8 天前失败未再运行 → stale；1 天前失败 → failed', async () => {
  const { root, contract } = fresh()
  const report = await collectHealth(root, contract, { profile: 'fast' })
  const stale = report.findings.find((item) => item.id === 'gates-stale')
  const failed = report.findings.find((item) => item.id === 'gates')
  assert.ok(stale, JSON.stringify(report.findings))
  assert.match(stale.message, /gt-old/)
  assert.match(stale.message, /天未运行，建议跑一次/)
  assert.ok(failed, JSON.stringify(report.findings))
  assert.match(failed.message, /gt-new/)
  assert.doesNotMatch(failed.message, /gt-old/)
})
