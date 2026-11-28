// T-20261114161527-02：门禁分类 scope(global|project) + init 前可跑全局门禁。
//
// 全局门禁是插件内置模板（lib/gates/global.mjs），不依赖 .agents/gates/：
//   1. 未初始化项目能列出并运行 global 门禁；
//   2. init 后全局 + 项目门禁合并展示，项目记录 scope=project；
//   3. 禁用全局门禁必须在契约 gates.disabled.<id> 写明理由（≥4 字），项目不能改/删全局门禁；
//   4. scope 非法值在定义期被拒。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'flow.mjs')

import { addGate, getGate, listGates } from '../packages/core/lib/gates/records.mjs'
import { GLOBAL_GATES } from '../packages/core/lib/gates/global.mjs'
import { initProject, loadContract } from '../packages/core/lib/core.mjs'

// B3（T-20261128144212）：`pluginBinPath()` 不再内置默认值（core→cli 耦合已解除），改由调用方注入。
// 本文件在进程内直接 `initProject`（不经 cli 进程），按同一义务把本仓 CLI 入口告诉 core——
// `packages/cli/bin/flow.mjs` 启动时设置的是同一个变量。
process.env.PROJECT_FLOW_CLI_BIN = new URL('../packages/cli/bin/flow.mjs', import.meta.url).pathname


const TEMP_ROOTS = []
after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function freshRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-gate-scope-' + label + '-'))
  TEMP_ROOTS.push(root)
  return root
}

function initFresh(label) {
  const root = freshRoot(label)
  initProject(root, { name: label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function runCli(cwd, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function runJson(cwd, args) {
  const result = runCli(cwd, [...args, '--json'])
  assert.equal(result.code, 0, args.join(' ') + ' → ' + result.stdout + result.stderr)
  return JSON.parse(result.stdout)
}

test('未初始化项目：gate list 列出全局门禁，gate run 能直接运行', () => {
  const root = freshRoot('preinit')
  assert.equal(fs.existsSync(path.join(root, '.agents')), false, 'fixture 必须是未初始化项目')

  const listed = runJson(root, ['--root', root, 'gate', 'list'])
  const ids = listed.data.map((gate) => gate.id)
  for (const gate of GLOBAL_GATES) assert.ok(ids.includes(gate.id), '缺少全局门禁 ' + gate.id)
  assert.ok(listed.data.every((gate) => gate.scope === 'global'), '未初始化时只应看到全局门禁')

  const run = runJson(root, ['--root', root, 'gate', 'run', 'global-runtime'])
  assert.equal(run.data.gate, 'global-runtime')
  assert.equal(run.data.ok, true)

  const phase = runJson(root, ['--root', root, 'gate', 'run', '--phase', 'manual'])
  assert.ok(phase.data.runs.length >= GLOBAL_GATES.length)
  assert.ok(phase.data.runs.every((item) => item.gate.startsWith('global-')))
  assert.equal(fs.existsSync(path.join(root, '.agents')), false, '运行全局门禁不得创建 store')
})

test('init 后合并展示：全局门禁与项目门禁并存，项目记录 scope=project', () => {
  const root = freshRoot('merged')
  initProject(root, { name: 'merged' })
  const contract = loadContract(root).contract
  const gates = listGates(root, contract, { includeGlobal: true })
  const ids = gates.map((gate) => gate.id)
  assert.ok(ids.includes('global-runtime'), 'init 后仍应展示全局门禁')
  assert.ok(ids.includes('precommit'), 'init 后应展示种子项目门禁')
  assert.equal(gates.find((gate) => gate.id === 'global-runtime').scope, 'global')
  assert.equal(gates.find((gate) => gate.id === 'precommit').scope, 'project')

  const shown = runJson(root, ['--root', root, 'gate', 'show', 'precommit'])
  assert.equal(shown.data.scope, 'project')
  const shadow = runCli(root, ['--root', root, 'gate', 'show', 'global-runtime'])
  assert.equal(shadow.code, 0, shadow.stdout + shadow.stderr)
})

test('禁用全局门禁：契约必须写理由；无理由被拒（门禁保持启用），项目不能改/删全局门禁', () => {
  const { root, contract } = initFresh('disable')
  const configFile = path.join(root, '.agents/flow/flow.json')

  // ① 无理由：sanitize 拒绝条目并记 warning，门禁保持启用（静默禁用比红更危险）。
  const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  raw.gates = { ...(raw.gates ?? {}), disabled: { 'global-runtime': { by: 'test' } } }
  fs.writeFileSync(configFile, JSON.stringify(raw, null, 2))
  const noReason = runJson(root, ['--root', root, 'gate', 'list'])
  assert.equal(noReason.data.find((gate) => gate.id === 'global-runtime').enabled, true)
  assert.ok(noReason.warnings.some((line) => /gates\.disabled\.global-runtime/.test(line)), '缺理由必须报 manifest-invalid')

  // ② 写理由：门禁解析为禁用，理由留在契约里。
  const withReason = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  withReason.gates.disabled = {
    'global-runtime': { reason: '本机无可用 Node，临时禁用', by: 'sess-1', at: '2026-11-14T00:00:00+08:00' },
  }
  fs.writeFileSync(configFile, JSON.stringify(withReason, null, 2))
  const disabled = listGates(root, loadContract(root).contract, { includeGlobal: true })
  assert.equal(disabled.find((gate) => gate.id === 'global-runtime').enabled, false)

  // ③ 项目不能 update/rm 全局门禁（可增不可减）。
  const update = runCli(root, ['--root', root, 'gate', 'update', 'global-runtime', '--enabled', 'false'])
  assert.equal(update.code, 1)
  assert.match(update.stderr, /全局门禁/)
  const remove = runCli(root, ['--root', root, 'gate', 'rm', 'global-runtime', '--yes'])
  assert.equal(remove.code, 1)
  assert.match(remove.stderr, /不能删除/)
  assert.equal(getGate(root, contract, 'global-runtime').id, 'global-runtime')
})

test('scope 非法值/项目伪造 global 被拒绝；项目新增门禁 scope 缺省 project', () => {
  const { root, contract } = initFresh('scope')
  assert.throws(() => addGate(root, contract, { id: 'bad-scope', title: '坏 scope', phase: 'manual', scope: 'bogus', steps: [] }), /scope|invalid/i)
  assert.throws(() => addGate(root, contract, { id: 'fake-global', title: '伪造全局', phase: 'manual', scope: 'global', steps: [] }), /scope=global/)

  const created = addGate(root, contract, { id: 'proj-extra', title: '项目新增', phase: 'manual', steps: [] })
  assert.equal(created.scope, 'project')
  assert.equal(getGate(root, contract, 'proj-extra').scope, 'project')
})
