// T-20261116160000：flow gate seed-migrate 的增量迁移与 --refresh-step 收敛。
//
// 迁移只做两件事：缺步就补（插在 description 之后），给了 --refresh-step + --force
// 才按 id 改写既有步骤的 run/expect；位置、其他步骤、id 与 timeoutSeconds 全部保留。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { addGate, initProject, loadContract } from '../packages/core/lib/core.mjs'

// B3（T-20261128144212）：`pluginBinPath()` 不再内置默认值（core→cli 耦合已解除），改由调用方注入。
// 本文件在进程内直接 `initProject`（不经 cli 进程），按同一义务把本仓 CLI 入口告诉 core——
// `packages/cli/bin/flow.mjs` 启动时设置的是同一个变量。
process.env.PROJECT_FLOW_CLI_BIN = new URL('../packages/cli/bin/flow.mjs', import.meta.url).pathname


const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
// 迁移表里写死的目标 run：PATH 无 flow 时必须仍可执行。
const EXPECTED_RUN = 'node packages/cli/bin/flow.mjs gate card-format --warn-only'
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-seed-migrate-' + label + '-'))
  TEMP_ROOTS.push(root)
  return root
}

function runCli(root, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function jsonOf(run) {
  const line = run.stdout.trim().split('\n').pop()
  try { return JSON.parse(line) } catch { return null }
}

function readGate(root) {
  return JSON.parse(fs.readFileSync(path.join(root, '.agents/gates/precommit.json'), 'utf8'))
}

/** 老台账：noGates 初始化后手写 precommit（模拟搬到 card-format 之前的项目）。 */
function legacyProject(label, steps) {
  const root = tempRoot(label)
  initProject(root, { name: label, noGates: true })
  const { contract } = loadContract(root)
  addGate(root, contract, { id: 'precommit', title: '提交前检查', phase: 'commit', steps })
  return root
}

const LEGACY_STEPS = [
  { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0', timeoutSeconds: 600 },
  { id: 'description', run: 'node packages/cli/bin/flow.mjs check description', expect: 'exit 0', timeoutSeconds: 600 },
  { id: 'custom-step', run: 'echo custom-keep-me', expect: 'exit 0', timeoutSeconds: 90 },
]

test('新台账：init 种子已含 card-format (warn) 步骤', () => {
  const root = tempRoot('seeded')
  initProject(root, { name: 'seeded' })
  const gate = readGate(root)
  const step = gate.steps.find((item) => item.id === 'card-format (warn)')
  assert.ok(step, 'init 后的 precommit 必须含 card-format (warn)：' + gate.steps.map((item) => item.id).join(','))
  assert.match(step.run, /gate card-format --warn-only/, '种子步骤应调用 card-format --warn-only')
  assert.equal(step.expect, 'exit 0')
})

test('既有台账迁移后含该步：插在 description 之后，run 指向 node packages/cli/bin/flow.mjs', () => {
  const root = legacyProject('insert', LEGACY_STEPS)
  const run = runCli(root, ['gate', 'seed-migrate', '--json'])
  assert.equal(run.code, 0, run.stdout + run.stderr)
  const envelope = jsonOf(run)
  assert.equal(envelope?.data?.changed, true, JSON.stringify(envelope))
  assert.equal(envelope?.data?.inserted, true, JSON.stringify(envelope))
  const gate = readGate(root)
  const ids = gate.steps.map((item) => item.id)
  assert.deepEqual(ids, ['whitespace', 'description', 'card-format (warn)', 'docs-sync (warn)', 'custom-step'], 'card-format 插在 description 之后、docs-sync 紧随其后，其余顺序不变')
  const step = gate.steps[2]
  assert.equal(step.run, EXPECTED_RUN)
  assert.equal(step.expect, 'exit 0')
  assert.equal(step.timeoutSeconds, 600)
  assert.match(gate.steps[3].run, /gate docs-sync --warn-only/, 'docs-sync 必须紧跟在 card-format 之后')
})

test('跑两次不重复：第二次 changed=false，card-format 仍只有一步', () => {
  const root = legacyProject('twice', LEGACY_STEPS)
  const first = runCli(root, ['gate', 'seed-migrate', '--json'])
  assert.equal(first.code, 0, first.stdout + first.stderr)
  const afterFirst = readGate(root)
  const second = runCli(root, ['gate', 'seed-migrate', '--json'])
  assert.equal(second.code, 0, second.stdout + second.stderr)
  const envelope = jsonOf(second)
  assert.equal(envelope?.data?.changed, false, JSON.stringify(envelope))
  const afterSecond = readGate(root)
  assert.deepEqual(afterSecond.steps.map((item) => item.id), afterFirst.steps.map((item) => item.id))
  assert.equal(afterSecond.steps.filter((item) => String(item.id).includes('card-format')).length, 1)
})

test('自定义步骤保留：迁移只加一步，不改用户写法的 run/expect/timeoutSeconds', () => {
  const root = legacyProject('custom', LEGACY_STEPS)
  const before = readGate(root)
  const run = runCli(root, ['gate', 'seed-migrate', '--json'])
  assert.equal(run.code, 0, run.stdout + run.stderr)
  const after = readGate(root)
  assert.equal(after.steps.length, before.steps.length + 2, '只能新增 card-format / docs-sync 两步')
  const custom = before.steps.find((item) => item.id === 'custom-step')
  assert.deepEqual(after.steps.find((item) => item.id === 'custom-step'), custom, '自定义步骤必须逐字保留')
  assert.deepEqual(after.steps.filter((item) => item.id !== 'card-format (warn)' && item.id !== 'docs-sync (warn)').map((item) => item.id),
    before.steps.map((item) => item.id), '其他步骤的相对顺序不变')
})

test('--refresh-step 替换错误 run：按 id 命中并保留位置；缺 --force 拒绝且不写盘', () => {
  const wrongSteps = [
    { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0', timeoutSeconds: 600 },
    { id: 'description', run: 'node packages/cli/bin/flow.mjs check description', expect: 'exit 0', timeoutSeconds: 600 },
    { id: 'card-format (warn)', run: 'flow gate card-format --warn-only', expect: 'exit 0', timeoutSeconds: 120 },
    { id: 'custom-step', run: 'echo custom-keep-me', expect: 'exit 0', timeoutSeconds: 90 },
  ]
  const root = legacyProject('refresh', wrongSteps)
  const before = readGate(root)

  // 1) 不带 --force：usage 失败，盘上文件不动。
  const beforeText = fs.readFileSync(path.join(root, '.agents/gates/precommit.json'), 'utf8')
  const refused = runCli(root, ['gate', 'seed-migrate', '--refresh-step', 'card-format'])
  assert.equal(refused.code, 1, refused.stdout + refused.stderr)
  assert.match(refused.stderr, /--force/)
  assert.equal(fs.readFileSync(path.join(root, '.agents/gates/precommit.json'), 'utf8'), beforeText)

  // 2) 带 --force：只改命中步骤的 run/expect，位置与其余字段不变。
  const run = runCli(root, ['gate', 'seed-migrate', '--refresh-step', 'card-format', '--force', '--json'])
  assert.equal(run.code, 0, run.stdout + run.stderr)
  const envelope = jsonOf(run)
  assert.equal(envelope?.data?.changed, true, JSON.stringify(envelope))
  assert.equal(envelope?.data?.refreshed, true, JSON.stringify(envelope))
  assert.equal(envelope?.data?.inserted, false, '已有 card-format 步骤时不得重复插入')
  const gate = readGate(root)
  const ids = gate.steps.map((item) => item.id)
  assert.deepEqual(ids, ['whitespace', 'description', 'card-format (warn)', 'docs-sync (warn)', 'custom-step'], 'docs-sync 插在 card-format 之后，其余位置不变')
  const step = gate.steps[2]
  assert.equal(step.run, EXPECTED_RUN)
  assert.equal(step.expect, 'exit 0')
  assert.equal(step.timeoutSeconds, 120, '只换 run/expect，其他字段保留')
  assert.deepEqual(gate.steps[0], before.steps[0])
  assert.deepEqual(gate.steps[4], before.steps[3])

  // 3) 再刷新一次：已与目标一致，changed=false（幂等）。
  const again = runCli(root, ['gate', 'seed-migrate', '--refresh-step', 'card-format', '--force', '--json'])
  assert.equal(again.code, 0, again.stdout + again.stderr)
  assert.equal(jsonOf(again)?.data?.changed, false, again.stdout)
})
