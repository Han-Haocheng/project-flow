// T-20261115205827 / T-20261115205827-01：三态运行模式（off/single/multi）。
//
// 覆盖：resolver 默认与坏值回退、能力矩阵、off 有台账时拒建卡（skipped）、
// 无台账时 CLI 返回 usage、single 跳过 mount 必填门。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { addTask, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { modeAllows, modeSkipMessage, resolveMode } from '../packages/core/lib/store/contract.mjs'
import { assertMountProcessingGate } from '../packages/core/lib/tasks/records.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP = []

process.on('exit', () => {
  for (const dir of TEMP) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-modes-' + label + '-'))
  TEMP.push(root)
  const init = initProject(root, { name: label })
  assert.equal(typeof init.root, 'string', 'initProject failed: ' + JSON.stringify(init))
  const loaded = loadContract(root)
  return { root, contract: loaded && loaded.contract ? loaded.contract : loaded }
}

function writeMode(root, mode) {
  const file = path.join(root, '.agents', 'flow', 'flow.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (raw.runtime === undefined || raw.runtime === null || typeof raw.runtime !== 'object') raw.runtime = {}
  raw.runtime.mode = mode
  fs.writeFileSync(file, JSON.stringify(raw, null, 2))
  const loaded = loadContract(root)
  return loaded && loaded.contract ? loaded.contract : loaded
}

test('resolver：缺省/坏值回退 multi，能力矩阵按模式收窄', () => {
  assert.deepEqual(resolveMode({}), { mode: 'multi', source: 'default' })
  assert.deepEqual(resolveMode({ runtime: { mode: 'single' } }), { mode: 'single', source: 'project' })
  assert.deepEqual(resolveMode({ runtime: { mode: 'nope' } }), { mode: 'multi', source: 'default' })
  assert.equal(modeAllows('off', 'task'), false)
  assert.equal(modeAllows('single', 'task'), true)
  assert.equal(modeAllows('single', 'claims'), false)
  assert.equal(modeAllows('multi', 'worktree'), true)
  assert.equal(modeAllows('off', 'gate-run'), true)
  assert.match(modeSkipMessage('single', 'mount'), /因 mode=single 跳过 mount/)
})

test('off：有台账时拒建卡（skipped）且不写任务文件', () => {
  const { root } = freshProject('off')
  const offContract = writeMode(root, 'off')
  assert.throws(() => addTask(root, offContract, { title: '不该建卡', type: 'feat' }), (error) => error.code === 'skipped')
  const taskDir = path.join(root, '.agents', 'tasks')
  assert.equal(fs.existsSync(taskDir) === false || fs.readdirSync(taskDir).length === 0, true, 'off 不得写任务文件')
})

test('off：无台账时 CLI 返回 usage（不是 skipped）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-modes-empty-'))
  TEMP.push(root)
  const result = spawnSync(process.execPath, [BIN, '--root', root, 'task', 'add', '--title', '无台账', '--type', 'feat', '--json'], {
    cwd: root,
    encoding: 'utf8',
  })
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'usage')
  assert.match(payload.error.message, /flow init/)
})

test('single：无 mount 主卡可跳过 mount 必填门（warning，不硬拦）', () => {
  const { root } = freshProject('single')
  const singleContract = writeMode(root, 'single')
  const task = addTask(root, singleContract, { title: '单会话卡', type: 'feat' })
  assert.equal(task.mount ?? null, null)
  assert.doesNotThrow(() =>
    assertMountProcessingGate(task, { to: 'implementing', from: 'analyzing' }, root, singleContract),
  )
})

/* ---------------------------------------------------------------- T-20261118-modes */
import { applyInitMode, resolvePluginMode, setPluginMode } from '../packages/core/lib/modes/index.mjs'

function runMode(root, args) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args, '--json'], { cwd: root, encoding: 'utf8' })
  return { code: result.status, json: JSON.parse(result.stdout), stderr: result.stderr }
}

test('resolvePluginMode：三种未初始化形态各给可执行提示', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-modes-u1-'))
  TEMP.push(empty)
  assert.equal(resolvePluginMode({ root: empty }).source, 'no-store')
  assert.match(resolvePluginMode({ root: empty }).reason, /flow init/)
  fs.mkdirSync(path.join(empty, '.agents'))
  assert.equal(resolvePluginMode({ root: empty }).source, 'no-flow-json')
  fs.mkdirSync(path.join(empty, '.agents', 'flow'), { recursive: true })
  fs.writeFileSync(path.join(empty, '.agents', 'flow', 'flow.json'), '{bad')
  const corrupt = resolvePluginMode({ root: empty })
  assert.equal(corrupt.source, 'corrupt')
  assert.match(corrupt.reason, /flow init --force/)
  assert.equal(corrupt.capabilities.canWrite, false)
})

test('init 默认 simple、--multi 落 multi，mode CLI 可读可切', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-modes-init-'))
  TEMP.push(root)
  assert.equal(runMode(root, ['init']).json.data.mode, 'simple')
  assert.equal(runMode(root, ['mode']).json.data.capabilities.toolSurface, 'simple')
  assert.equal(runMode(root, ['mode', 'set', 'multi']).json.data.mode, 'multi')
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-modes-init2-'))
  TEMP.push(root2)
  assert.equal(runMode(root2, ['init', '--multi']).json.data.mode, 'multi')
})

test('旧 runtime.mode 只读别名 + 迁移写 flowMode；未初始化不可 set', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-modes-legacy-'))
  TEMP.push(root)
  fs.mkdirSync(path.join(root, '.agents', 'flow'), { recursive: true })
  fs.writeFileSync(path.join(root, '.agents', 'flow', 'flow.json'), JSON.stringify({ schema: 1, runtime: { mode: 'single' } }))
  const legacy = resolvePluginMode({ root })
  assert.equal(legacy.mode, 'simple')
  assert.equal(legacy.source, 'legacy')
  assert.match(legacy.reason, /已废弃/)
  setPluginMode(root, 'multi')
  const raw = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'flow', 'flow.json'), 'utf8'))
  assert.equal(raw.flowMode, 'multi')
  assert.equal(raw.runtime, undefined, '写新值必须清旧键')
  assert.throws(() => setPluginMode(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-modes-uninit-')), 'simple'), /未初始化/)
})

/* ---------------------------------------------------------------- T-20261118-roles */
test('角色边界：analyzer 正常推进，越权派工被拒并提示该找谁', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-roles-a-'))
  TEMP.push(root)
  runMode(root, ['init'])
  runMode(root, ['mode', 'set', 'multi'])
  const added = runMode(root, ['task', 'add', '--title', '角色卡', '--type', 'feat'])
  const id = added.json.data.id
  assert.equal(runMode(root, ['task', 'dispatch', id, '--role', 'analyzer', '--session', 's1']).json.data.stage, 'queued-analysis')
  assert.equal(runMode(root, ['task', 'dispatch', id, '--role', 'analyzer', '--session', 's1']).json.data.stage, 'analyzing')
  const wrong = runMode(root, ['task', 'dispatch', id, '--role', 'implementer'])
  assert.equal(wrong.json.ok, false)
  assert.match(wrong.json.error.message, /应找 analyzer/)
})

test('角色边界：三角色可走到 done；lead 越级无 reason 拒绝、带 reason 放行', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-roles-b-'))
  TEMP.push(root)
  runMode(root, ['init'])
  runMode(root, ['mode', 'set', 'multi'])
  const id = runMode(root, ['task', 'add', '--title', '三角色', '--type', 'feat', '--mount-kind', 'module', '--mount', 'framework']).json.data.id
  runMode(root, ['task', 'dispatch', id, '--role', 'analyzer', '--session', 's1'])
  runMode(root, ['task', 'dispatch', id, '--role', 'analyzer', '--session', 's1'])
  runMode(root, ['task', 'update', id, '--stage', 'queued-implementation', '--role', 'analyzer', '--no-artifact', '角色测试跳过交接产物'])
  assert.equal(runMode(root, ['task', 'dispatch', id, '--role', 'implementer', '--session', 's2']).json.data.stage, 'implementing')
  runMode(root, ['task', 'release', id, '--agent', 's2', '--outcome', 'ok'])
  runMode(root, ['task', 'update', id, '--stage', 'queued-review', '--role', 'implementer'])
  assert.equal(runMode(root, ['task', 'dispatch', id, '--role', 'reviewer', '--session', 's3']).json.data.stage, 'reviewing')
  const done = runMode(root, ['task', 'update', id, '--stage', 'done', '--role', 'reviewer', '--no-artifact', '角色测试跳过审查产物', '--no-dispatch', '--reason', '审查通过'])
  assert.equal(done.json.ok, true, done.json?.error?.message)

  const id2 = runMode(root, ['task', 'add', '--title', '越级', '--type', 'feat']).json.data.id
  runMode(root, ['task', 'dispatch', id2, '--role', 'analyzer', '--session', 's9'])
  runMode(root, ['task', 'dispatch', id2, '--role', 'analyzer', '--session', 's9'])
  const noReason = runMode(root, ['task', 'update', id2, '--stage', 'done', '--role', 'lead'])
  assert.equal(noReason.json.ok, false)
  assert.match(noReason.json.error.message, /必须给 --reason/)
  const withReason = runMode(root, ['task', 'update', id2, '--stage', 'done', '--role', 'lead', '--reason', 'lead 收口'])
  assert.equal(withReason.json.ok, true, withReason.json?.error?.message)
})


