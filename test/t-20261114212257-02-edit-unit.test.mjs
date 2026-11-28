// T-20261114212257-02：edit_unit 校验链。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { addTask, initProject, loadContract, updateTask } from '../packages/core/lib/core.mjs'
import { buildEditUnitTool } from '../packages/dsh-plugin/tools/edit_unit.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fixture(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-edit-unit-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'edit-unit-' + label, noGates: true })
  const { contract } = loadContract(root)
  const source = ['export function alpha() {', '  return 1', '}', '', 'export function beta() {', '  return 2', '}', ''].join('\n')
  fs.writeFileSync(path.join(root, 'src.js'), source)
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'units.json'), JSON.stringify({
    schema: 1,
    units: [
      { id: 'src.js#alpha', file: 'src.js', anchor: 'alpha', range: { from: 1, to: 3 }, module: 'test', aspects: [] },
      { id: 'src.js#beta', file: 'src.js', anchor: 'beta', range: { from: 5, to: 7 }, module: 'test', aspects: [] },
    ],
  }, null, 2))
  let task = addTask(root, contract, { type: 'feat', title: '单元编辑', stage: 'implementing', scope: { allow: ['src.js'] } })
  task = updateTask(root, contract, task.id, { owner: 'session-u' })
  const session = 'session-u'
  const tool = buildEditUnitTool()
  const revision = createHash('sha256').update(source).digest('hex')
  const execFor = (id = session) => ({ agent: { id, session: { cwd: root } } })
  return { root, contract, task, tool, revision, execFor, sourcePath: path.join(root, 'src.js') }
}

test('edit_unit：命中单元内改动成功并写回', async () => {
  const f = fixture('ok')
  const out = await f.tool.execute({
    root: f.root, path: 'src.js', unitId: 'src.js#alpha', expectedRevision: f.revision,
    edits: [{ oldText: 'return 1', newText: 'return 10' }],
  }, f.execFor())
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.match(fs.readFileSync(f.sourcePath, 'utf8'), /return 10/)
})

test('edit_unit：unitId 不属于 path / path 不在 scope / hash 不匹配 / 越界 全部整笔拒绝', async () => {
  const f = fixture('reject')
  const run = (args, exec = f.execFor()) => f.tool.execute({ root: f.root, expectedRevision: f.revision, ...args }, exec)
  const wrongUnit = await run({ path: 'src.js', unitId: 'other.js#x', edits: [{ oldText: 'return 1', newText: 'return 9' }] })
  assert.equal(wrongUnit.ok, false)
  assert.match(wrongUnit.error, /单元不存在/)
  const wrongMount = await run({ path: 'src.js', unitId: 'src.js#alpha', edits: [{ oldText: 'return 1', newText: 'return 9' }] }, f.execFor('session-other'))
  assert.equal(wrongMount.ok, false)
  assert.match(wrongMount.error, /没有进行中的任务卡|scope\.allow/)
  const badHash = await run({ path: 'src.js', unitId: 'src.js#alpha', expectedRevision: '0'.repeat(64), edits: [{ oldText: 'return 1', newText: 'return 9' }] })
  assert.equal(badHash.ok, false)
  assert.match(badHash.error, /hash 不匹配/)
  const outside = await run({ path: 'src.js', unitId: 'src.js#alpha', edits: [{ oldText: 'return 2', newText: 'return 9' }] })
  assert.equal(outside.ok, false)
  assert.match(outside.error, /越界/)
  assert.match(outside.error, /src\.js#beta/)
  assert.match(fs.readFileSync(f.sourcePath, 'utf8'), /return 2/, '整笔拒绝不得落盘')
})
