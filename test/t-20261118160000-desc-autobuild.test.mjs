// T-20261118：description 步自动 desc build——stale-hash 自愈，缺语义仍红。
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
function fresh() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-desc-auto-'))
  TEMP.push(root)
  return root
}
function run(root, args) {
  const env = { ...process.env }; delete env.DSH_SESSION_ID
  return spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
}
test('description 步：自动清 stale-hash；新文件缺语义仍红；补语义后绿', () => {
  const root = fresh()
  run(root, ['init', '--name', 'desc-auto'])
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'a.mjs'), 'export const a = 1\n')
  run(root, ['mode', 'set', 'multi'])
  const first = run(root, ['gate', 'run', 'precommit', '--step', 'description', '--json'])
  assert.notEqual(first.status, 0, first.stdout + first.stderr)
  const tail1 = String(JSON.parse(first.stdout).data.steps[0].tail)
  assert.doesNotMatch(tail1, /stale-hash/, 'stale-hash 应被 desc build 自动清掉：' + tail1)
  assert.match(tail1, /missing-semantics lib\/a\.mjs/, '缺语义必须仍红：' + tail1)

  const set = run(root, ['desc', 'set', '--input', JSON.stringify([{ path: 'lib/a.mjs', semantics: '文件语义：a 模块的导出占位，足够长。', modules: [{ id: 'a', semantics: '模块语义：a 的顶层导出。' }] }]), '--json'])
  assert.equal(set.status, 0, set.stdout + set.stderr)
  run(root, ['desc', 'set', '--project-semantics', '项目语义：desc 自动 build 回归测试夹具工程。'])
  const second = run(root, ['gate', 'run', 'precommit', '--step', 'description', '--json'])
  assert.equal(second.status, 0, second.stdout + second.stderr)

  fs.writeFileSync(path.join(root, 'lib', 'a.mjs'), 'export const a = 2\n')
  const third = run(root, ['gate', 'run', 'precommit', '--step', 'description', '--json'])
  assert.equal(third.status, 0, third.stdout + third.stderr)
})
test('doc-counts：README 无声明 = 通过 + 提示', () => {
  const root = fresh()
  run(root, ['init', '--name', 'counts'])
  const r = spawnSync(process.execPath, [path.resolve(HERE, '..', 'scripts', 'doc-counts.mjs')], { cwd: root, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /README 未声明用例数/)
})
