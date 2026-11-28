// T-20261115194843：人类输出精简（默认每项一行/上限/提示），--json 字段不变。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

import { initProject } from '../packages/core/lib/core.mjs'
import { shortSha } from '../packages/cli/lib/cli/shared.mjs'

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-compact-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  return root
}

function run(root, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function seedTasks(root, count) {
  fs.mkdirSync(path.join(root, '.agents/tasks'), { recursive: true })
  for (let i = 0; i < count; i += 1) {
    const id = 'T-2026111600' + String(i).padStart(4, '0')
    const record = {
      schema: 1, id, title: '压测任务 ' + i + '：标题足够长以触发可能的换行与折叠逻辑，确保默认输出仍然一行',
      type: 'chore', status: 'draft', stage: 'created', owner: '', notes: '',
      scope: { allow: [], deny: [] }, acceptance: [], checkpoints: [], commits: [],
      created_at: '2026-11-16T00:00:00+08:00', updated_at: '2026-11-16T00:00:00+08:00',
    }
    fs.writeFileSync(path.join(root, '.agents/tasks', id + '.json'), JSON.stringify(record, null, 1))
  }
}

test('task list：默认 ≤ 45 行 + 总数提示；--limit 控制；--verbose 全量；JSON 不受影响', () => {
  const root = fresh('tasks')
  seedTasks(root, 50)
  const def = run(root, ['task', 'list'])
  assert.equal(def.code, 0, def.stderr)
  const lines = def.stdout.split('\n').filter(Boolean).length
  assert.ok(lines <= 45, '默认输出应 ≤45 行，实际 ' + lines)
  assert.match(def.stdout, /共 50 条/)
  assert.match(def.stdout, /--json/)

  const limited = run(root, ['task', 'list', '--limit', '3'])
  assert.ok(limited.stdout.split('\n').filter(Boolean).length <= 8, limited.stdout)

  const verbose = run(root, ['task', 'list', '--verbose'])
  assert.ok(verbose.stdout.split('\n').filter(Boolean).length >= 52, '--verbose 应全量')

  const json = JSON.parse(run(root, ['task', 'list', '--json']).stdout)
  const verboseJson = JSON.parse(run(root, ['task', 'list', '--verbose', '--json']).stdout)
  assert.equal(json.data.length, 50)
  assert.deepEqual(json.data, verboseJson.data, '--verbose 不得改变 JSON 数据')
  for (const key of ['id', 'title', 'status', 'created_at', 'updated_at']) assert.ok(key in json.data[0], 'JSON 字段缺失：' + key)
  const limitedJson = JSON.parse(run(root, ['task', 'list', '--limit', '1', '--json']).stdout)
  assert.equal(limitedJson.data.length, 50, '--limit 只作用于人类输出')
})

test('unit/decision/worktree list：默认紧凑且 JSON 形状不变', () => {
  const root = fresh('lists')
  for (const [args, max] of [[['unit', 'list'], 4], [['decision', 'list'], 4], [['worktree', 'list'], 4]]) {
    const human = run(root, args)
    assert.ok(human.stdout.split('\n').filter(Boolean).length <= max, args.join(' ') + ' 输出过长：' + human.stdout)
    const a = JSON.parse(run(root, [...args, '--json']).stdout)
    const b = JSON.parse(run(root, [...args, '--verbose', '--json']).stdout)
    assert.deepEqual(a.data, b.data, args.join(' ') + ' 的 --verbose 不得改变 JSON')
  }
})

test('sha256：人类辅助函数只留前 12 位 + …，原值不变', () => {
  const full = 'a'.repeat(64)
  assert.equal(shortSha(full), 'a'.repeat(12) + '…')
  assert.equal(shortSha('short'), 'short')
})
