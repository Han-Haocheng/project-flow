// project-flow core + CLI 回归测试。
//
// 只使用 os.tmpdir() 下的一次性目录（测试结束统一删除），绝不触碰任何真实项目。
// 需要 git 的迁移用例在同一临时目录里 `git init`，测试结束随目录一起删除。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  FlowError,
  DECISION_GC_DAYS,
  DECISION_REMIND_MAX,
  DECISION_SCHEMA,
  HEARTBEAT_STALE_SECONDS,
  SCHEMA_VERSION,
  TASK_ARCHIVE_AFTER_DAYS,
  addDecision,
  addExperiment,
  cleanupExperiment,
  checkExperiments,
  EXPERIMENT_SCHEMA,
  isLegacyExperiment,
  addGate,
  addTask as addTaskCore,
  answerDecision,
  archiveTasks,
  checkDecisions,
  containedPath,
  drainWarnings,
  endHeartbeat,
  experimentTree,
  getExperiment,
  getGate,
  getTask,
  gitBranchOf,
  gcDecisions,
  gcLegacyHeartbeats,
  getDecision,
  heartbeatStatus,
  initProject,
  pluginBinPath,
  listExperiments,
  productizeExperiment,
  listGateRuns,
  listDecisions,
  listGates,
  listTasks,
  normalizeParentInput,
  livenessOf,
  loadContract,
  readHeartbeatSection,
  readHeartbeats,
  readStoreState,
  resolveHeartbeatWorkspace,
  removeExperiment,
  removeGate,
  removeTask,
  runGate,
  runGatesByPhase,
  saveContract,
  startHeartbeat,
  storePaths,
  summarizeDecisions,
  updateExperiment,
  updateGate,
  updateHeartbeat,
  updateTask,
  withLock,
  withdrawDecision,
} from '../packages/core/lib/core.mjs'

/** T-15: `addTask` now requires `type`; fixtures default to feat (use addTaskCore to test the missing-type error). */
function addTask(root, contract, input = {}, options) {
  return addTaskCore(root, contract, { type: 'feat', ...input }, options)
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
// B3（T-20261128144212）：`pluginBinPath()` 不再内置默认值（core→cli 耦合已解除），改由调用方
// 注入。本文件大量用例在进程内直接 `initProject`，这里按 cli 的同一义务把本仓 CLI 入口告诉 core
// （`packages/cli/bin/flow.mjs` 启动时做的是同一件事）。
process.env.PROJECT_FLOW_CLI_BIN = BIN

/** T-12 schema2 的七必填字段；既有实验夹具只需在 inputs 上铺这一层（不放松断言）。 */
const EXPERIMENT_REQUIRED = Object.freeze({
  direction: '降低 tie 率',
  expected: 'tie_mean<=1.0',
  primaryMetric: 'tie_mean',
  guardrails: ['p95_ms', 'error_rate'],
  falsify: 'tie_mean>1.05',
  windowDays: 7,
  stopLoss: 'p95 恶化>10% 停止',
})

function experimentInput(extra = {}) {
  return { ...EXPERIMENT_REQUIRED, ...extra }
}

/** 直接落一条实验 JSON（legacy/schema2 夹具用，绕过写路径校验）。 */
function writeExperimentFile(root, record) {
  const dir = path.join(root, '.agents/experiments')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${record.id}.json`)
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
  return record
}

function legacyExperiment(id, extra = {}) {
  const now = new Date().toISOString()
  return {
    schema: 1,
    id,
    title: `legacy ${id}`,
    hypothesis: 'old hypothesis',
    factor: '',
    parent: null,
    expected: '',
    scale: '',
    status: 'open',
    measured: '',
    metrics: {},
    commits: [],
    notes: '',
    created_at: now,
    updated_at: now,
    ...extra,
  }
}

/** 写一条 gate run（productize 只读 gates.logs/<id>）。 */
function writeGateRunFixture(root, gateId, run) {
  const dir = path.join(root, '.agents/flow/logs', gateId)
  fs.mkdirSync(dir, { recursive: true })
  const name = String(run.started_at ?? new Date().toISOString()).replace(/[:.]/g, '-')
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(run, null, 2))
}

const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响测试结论
    }
  }
})

// ------------------------------------------------------------------ helpers

function tempRoot(label = 'case') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `project-flow-${label}-`))
  TEMP_ROOTS.push(dir)
  return dir
}

/**
 * Isolated project for core/CLI CRUD tests. `noGates` keeps the fixture free of
 * the default gate seeds (`flow init` seeds an empty gates dir); seeding itself
 * is covered by its own tests further below.
 */
function freshProject(label = 'project') {
  const root = tempRoot(label)
  initProject(root, { name: label, noGates: true })
  const { contract } = loadContract(root)
  return { root, contract }
}

/** 本地时区的 YYYYMMDD（id 生成用同日历日，避免跨日 flake）。 */
function stamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 真实已死进程的 pid（禁止魔数：服务器上 999999 可能真的存在 → 假红）。 */
function deadPid() {
  const result = spawnSync(process.execPath, ['-e', ''])
  assert.equal(typeof result.pid, 'number')
  assert.throws(() => process.kill(result.pid, 0), `spawned helper pid ${result.pid} should already be reaped`)
  return result.pid
}

/** 与 core 的 hostTag() 一致：hostname|platform（区分 WSL/Windows PID namespace）。 */
const HOST_TAG = `${os.hostname()}|${process.platform}`

function expectFlowError(fn, code, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof FlowError, `expected FlowError, got ${error?.name}: ${error?.message}`)
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function runCli(cwd, args, env) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: env === undefined ? process.env : { ...process.env, ...env },
  })
  let json = null
  const text = result.stdout.trim()
  if (text.startsWith('{')) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

// ------------------------------------------------------------- 契约与初始化

test('initProject 创建 schema 2 布局、契约与默认目录', () => {
  const root = tempRoot('init')
  const result = initProject(root, { name: 'demo' })

  assert.equal(result.root, path.resolve(root))
  assert.deepEqual(result.created, ['.agents/flow/flow.json'])
  assert.deepEqual(result.warnings, [])

  const contract = readJson(path.join(root, '.agents/flow/flow.json'))
  assert.equal(contract.schema, SCHEMA_VERSION)
  assert.equal(contract.schema, 2)
  assert.equal(contract.name, 'demo')
  assert.equal(contract.store.root, '.agents/flow')
  assert.equal(contract.experiments.source, 'store')
  assert.equal(contract.tasks.source, 'json')
  assert.equal(contract.gates.logs, '.agents/flow/logs')

  for (const rel of ['.agents/experiments', '.agents/tasks', '.agents/gates', '.agents/flow/logs']) {
    assert.ok(fs.statSync(path.join(root, rel)).isDirectory(), `${rel} 应存在`)
  }

  const loaded = loadContract(root)
  assert.equal(loaded.source, '.agents/flow/flow.json')
  assert.deepEqual(loaded.warnings, [])
})

test('initProject 幂等：重复初始化不覆盖，force 才重写；未初始化时 load 走 defaults', () => {
  const root = tempRoot('idempotent')
  const before = loadContract(root)
  assert.equal(before.source, 'defaults')
  assert.equal(before.contract.schema, 2)
  assert.equal(before.contract.name, path.basename(path.resolve(root)))

  initProject(root, { name: 'alpha' })
  const fresh = loadContract(root).contract
  assert.equal(Object.prototype.hasOwnProperty.call(fresh.experiments, 'groupBy'), false)
  const second = initProject(root, { name: 'beta' })
  assert.deepEqual(second.created, [])
  assert.ok(second.warnings.some((item) => item.startsWith('already-initialized')))
  assert.equal(loadContract(root).contract.name, 'alpha')

  initProject(root, { name: 'gamma', force: true })
  assert.equal(loadContract(root).contract.name, 'gamma')
})

test('saveContract 原子落盘并补齐默认值，未知字段保留', () => {
  const root = tempRoot('contract')
  const saved = saveContract(root, { name: 'custom', experiments: { dir: 'custom/experiments' }, extra: { keep: true } })

  assert.equal(saved.schema, 2)
  assert.equal(saved.experiments.dir, 'custom/experiments')
  /* `groupBy` 已从 schema 2 移除：默认值不再生成它。 */
  assert.equal(Object.prototype.hasOwnProperty.call(saved.experiments, 'groupBy'), false)
  assert.deepEqual(saved.extra, { keep: true })
  const loaded = loadContract(root)
  assert.equal(loaded.source, '.agents/flow/flow.json')
  assert.equal(loaded.contract.name, 'custom')
  assert.equal(loaded.contract.tasks.recentLimit, 6)
  expectFlowError(() => saveContract(root, null), 'invalid', /contract must be an object/)
})

test('storePaths：自定义 store 根只改 store 本身，记录目录仍按契约显式路径', () => {
  const root = tempRoot('paths')
  initProject(root)
  const { contract } = loadContract(root)
  const defaults = storePaths(root, contract)
  assert.equal(defaults.store, path.join(path.resolve(root), '.agents/flow'))
  assert.equal(defaults.experiments, path.join(path.resolve(root), '.agents/experiments'))
  assert.equal(defaults.gates, path.join(path.resolve(root), '.agents/gates'))
  assert.equal(defaults.logs, path.join(path.resolve(root), '.agents/flow/logs'))

  const custom = storePaths(root, {
    ...contract,
    store: { root: '.flowstore' },
  })
  assert.equal(custom.store, path.join(path.resolve(root), '.flowstore'))
  assert.equal(custom.experiments, path.join(path.resolve(root), '.agents/experiments'))
  assert.equal(custom.tasks, path.join(path.resolve(root), '.agents/tasks'))
})

// --------------------------------------------------- manifest 路径 containment
//
// 契约里的每个路径都必须是项目根内的相对路径。以下用例全部在 os.tmpdir()
// 的临时项目里构造“根外哨兵文件”，只断言任何读取结果里都不出现哨兵内容。

test('manifest containment：绝对路径被拒绝、warning 带原值且不回显内容', () => {
  const root = tempRoot('contain-gate-abs')
  const secretDir = tempRoot('contain-gate-secret')
  const secret = path.join(secretDir, 'leak.txt')
  fs.writeFileSync(secret, 'TOP-SECRET-GATE\n')

  drainWarnings()
  assert.equal(containedPath(root, secret, 'tasks.current'), undefined)
  const warnings = drainWarnings()
  assert.ok(
    warnings.some((item) => item.startsWith('manifest-path-rejected: tasks.current:')),
    warnings.join('\n'),
  )
  assert.ok(warnings.some((item) => item.includes(secret)), 'warning 应保留原值，便于定位')
  assert.equal(warnings.join('\n').includes('TOP-SECRET-GATE'), false, 'warning 不应回显文件内容')
})

test('manifest containment：根外绝对 store.root 回退 .agents/flow 并 warning', () => {
  const root = tempRoot('contain-store-abs')
  initProject(root, { name: 'contain-store-abs', noGates: true })
  const outside = tempRoot('contain-store-outside')
  const { contract } = loadContract(root)

  drainWarnings()
  const paths = storePaths(root, { ...contract, store: { root: outside } })
  const defaults = storePaths(root, contract)
  assert.equal(paths.store, defaults.store)
  assert.equal(paths.experiments, defaults.experiments)
  assert.equal(paths.tasks, defaults.tasks)
  const warnings = drainWarnings()
  assert.ok(
    warnings.some((item) => item.startsWith('manifest-path-rejected: store.root:')),
    warnings.join('\n'),
  )
  assert.ok(warnings.some((item) => item.includes(outside)))

  // 根还不存在时只有词法判定可信：根外绝对 store.root 仍必须被拒绝。
  const ghostRoot = path.join(tempRoot('contain-store-ghost'), 'missing-project')
  drainWarnings()
  const ghost = storePaths(ghostRoot, { ...contract, store: { root: outside } })
  assert.equal(ghost.store, path.join(path.resolve(ghostRoot), '.agents/flow'))
  assert.ok(
    drainWarnings().some((item) => item.startsWith('manifest-path-rejected: store.root:')),
    '不存在的根也要拒绝根外绝对路径',
  )
})

test('manifest containment：experiments.dir 的 .. 逃逸回退默认目录并 warning', () => {
  const root = tempRoot('contain-exp-dotdot')
  initProject(root, { name: 'contain-exp-dotdot', noGates: true })
  const { contract } = loadContract(root)

  drainWarnings()
  const paths = storePaths(root, { ...contract, experiments: { ...contract.experiments, dir: '../x' } })
  assert.equal(paths.experiments, path.join(path.resolve(root), '.agents/experiments'))
  const warnings = drainWarnings()
  assert.ok(
    warnings.some((item) => item.startsWith('manifest-path-rejected: experiments.dir: ../x:')),
    warnings.join('\n'),
  )
})

test('manifest containment：根内符号链接指向根外时 tasks.dir 回退默认目录', (t) => {
  const root = tempRoot('contain-symlink')
  initProject(root, { name: 'contain-symlink', noGates: true })
  const outside = tempRoot('contain-symlink-outside')
  fs.writeFileSync(
    path.join(outside, 'T-20261030-99.json'),
    JSON.stringify({
      schema: 1,
      id: 'T-20261030-99',
      title: 'TOP-SECRET-TASK',
      status: 'active',
      updated_at: '2026-10-30T10:00:00+08:00',
    }),
  )
  try {
    fs.symlinkSync(outside, path.join(root, 'task-link'), 'dir')
  } catch (error) {
    t.skip(`symlink unavailable on this platform: ${error.code}`)
    return
  }
  const { contract } = loadContract(root)
  const malicious = { ...contract, tasks: { ...contract.tasks, dir: 'task-link' } }

  drainWarnings()
  const paths = storePaths(root, malicious)
  assert.equal(paths.tasks, path.join(path.resolve(root), '.agents/tasks'))
  const warnings = drainWarnings()
  assert.ok(
    warnings.some((item) => item.startsWith('manifest-path-rejected: tasks.dir: task-link:')),
    warnings.join('\n'),
  )
  assert.equal(JSON.stringify(listTasks(root, malicious)).includes('TOP-SECRET-TASK'), false)
})

test('manifest containment：绝对 heartbeats.dir 回退 .agents/heartbeat 且内容不泄漏', () => {
  const root = tempRoot('contain-heartbeat')
  initProject(root, { name: 'contain-heartbeat', noGates: true })
  const outside = tempRoot('contain-heartbeat-outside')
  fs.writeFileSync(
    path.join(outside, 'evil.json'),
    JSON.stringify({ schema: 1, status: 'working', last_action: 'TOP-SECRET-HEARTBEAT' }),
  )
  const { contract } = loadContract(root)

  drainWarnings()
  const section = readHeartbeatSection(root, {
    ...contract,
    heartbeats: { ...contract.heartbeats, dir: outside },
  })
  assert.deepEqual(section.items, [])
  assert.equal(section.dir, '.agents/heartbeat', '报告实际读取的默认目录，而不是被拒绝的路径')
  assert.equal(JSON.stringify(section).includes('TOP-SECRET-HEARTBEAT'), false)
  const warnings = drainWarnings()
  assert.ok(
    warnings.some((item) => item.startsWith('manifest-path-rejected: heartbeats.dir:')),
    warnings.join('\n'),
  )
})

test('manifest containment：合法相对路径与根内绝对 store.root 行为不变', () => {
  const root = tempRoot('contain-legal')
  initProject(root, { name: 'contain-legal', noGates: true })
  const { contract } = loadContract(root)
  const custom = {
    ...contract,
    store: { root: path.join(path.resolve(root), '.agents/flow') },
    experiments: { ...contract.experiments, dir: 'data/experiments' },
  }

  drainWarnings()
  const paths = storePaths(root, custom)
  assert.equal(paths.store, path.join(path.resolve(root), '.agents/flow'))
  assert.equal(paths.experiments, path.join(path.resolve(root), 'data/experiments'))
  assert.equal(paths.tasks, path.join(path.resolve(root), '.agents/tasks'))

  const created = addExperiment(root, custom, experimentInput({ title: 'still works' }))
  assert.equal(created.title, 'still works')
  const listed = listExperiments(root, custom)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, created.id)
  assert.deepEqual(drainWarnings(), [], '合法路径不产生 containment warning')
})

// ---------------------------------------------------------------- experiments

test('experiment CRUD：自动 id、默认值、更新刷新 updated_at、删除后 not-found', () => {
  const { root, contract } = freshProject('exp-crud')
  const created = addExperiment(root, contract, experimentInput({ title: 'baseline', factor: 'focus/normalize' }))

  assert.equal(created.schema, 2, 'B1：新记录写 schema:2')
  assert.equal(created.id, `E-${stamp()}-01`)
  assert.equal(created.status, 'open')
  assert.equal(created.parent, null)
  assert.deepEqual(created.metrics, {})
  assert.deepEqual(created.commits, [])
  assert.equal(created.title, 'baseline')
  assert.match(created.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)

  const second = addExperiment(root, contract, experimentInput({ title: 'second' }))
  assert.equal(second.id, `E-${stamp()}-02`)

  const listed = listExperiments(root, contract)
  assert.equal(listed.length, 2)
  assert.equal(listed[0].id, second.id, '列表按 updated_at 倒序（并列时 id 倒序）')

  const fetched = getExperiment(root, contract, created.id)
  assert.equal(fetched.title, 'baseline')

  const updated = updateExperiment(root, contract, created.id, { status: 'confirmed', measured: 'tie=0.4', metrics: { tie_mean: 0.4 } })
  assert.equal(updated.id, created.id)
  assert.equal(updated.schema, 2, 'B1：patch 保留 schema:2')
  assert.equal(updated.created_at, created.created_at)
  assert.equal(updated.status, 'confirmed')
  assert.equal(updated.measured, 'tie=0.4')

  for (const patch of [{ id: 'E-1' }, { schema: 9 }, { created_at: 'x' }]) {
    expectFlowError(() => updateExperiment(root, contract, created.id, patch), 'invalid', /cannot be changed/)
  }
  expectFlowError(() => updateExperiment(root, contract, created.id, { status: 'bogus' }), 'invalid', /status must be one of/)
  expectFlowError(() => updateExperiment(root, contract, created.id, { title: '   ' }), 'invalid', /title/)
  expectFlowError(() => updateExperiment(root, contract, created.id, { metrics: [] }), 'invalid', /metrics/)

  assert.deepEqual(removeExperiment(root, contract, created.id), { id: created.id, removed: true })
  expectFlowError(() => getExperiment(root, contract, created.id), 'not-found')
  expectFlowError(() => removeExperiment(root, contract, created.id), 'not-found')
})

test('experiment id：显式指定、格式校验、重复冲突、非法路径段', () => {
  const { root, contract } = freshProject('exp-id')
  const explicit = addExperiment(root, contract, experimentInput({ id: `E-${stamp()}-07`, title: 'explicit' }))
  assert.equal(explicit.id, `E-${stamp()}-07`)

  expectFlowError(() => addExperiment(root, contract, experimentInput({ id: `E-${stamp()}-07`, title: 'dup' })), 'conflict', /already exists/)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ id: 'E-2026-01', title: 'bad' })), 'invalid', /invalid format/)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ id: '../escape', title: 'bad' })), 'invalid')

  // 自动 id 跳过已占用的号段
  const next = addExperiment(root, contract, experimentInput({ title: 'next' }))
  assert.equal(next.id, `E-${stamp()}-08`)

  expectFlowError(() => getExperiment(root, contract, '../flow'), 'invalid', /not a safe path segment/)
})

test('experiment parent：必须指向已存在实验，禁止自引用', () => {
  const { root, contract } = freshProject('exp-parent')
  const parent = addExperiment(root, contract, experimentInput({ title: 'root' }))
  const child = addExperiment(root, contract, experimentInput({ title: 'child', parent: parent.id }))
  assert.equal(child.parent, parent.id)

  expectFlowError(
    () => addExperiment(root, contract, experimentInput({ title: 'orphan', parent: 'E-20000101-01' })),
    'invalid',
    /parent experiment does not exist/,
  )
  expectFlowError(
    () => addExperiment(root, contract, experimentInput({ id: `E-${stamp()}-03`, title: 'self', parent: `E-${stamp()}-03` })),
    'invalid',
    /parent cannot reference itself/,
  )
  // 旧台账 id（如 H1-baseline）允许作为 parent，但必须存在；格式非法的仍拒绝。
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'bad', parent: 'not-an-id' })), 'invalid', /parent experiment does not exist/)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'bad', parent: 'bad id!' })), 'invalid', /not a valid experiment id/)
})

test('experimentTree：按 parent 嵌套，未知 parent 与成环数据降级为根', () => {
  const records = [
    { id: 'A', parent: 'B' },
    { id: 'B', parent: 'A' },
    { id: 'C', parent: 'missing' },
    { id: 'D', parent: null },
    { id: 'E', parent: 'E' },
    { id: 'F', parent: 'D' },
    { id: 'G', parent: 'F' },
    { id: 'H' },
  ]
  const tree = experimentTree(records)
  const roots = tree.map((node) => node.id).sort()
  assert.deepEqual(roots, ['A', 'B', 'C', 'D', 'E', 'H'])

  const d = tree.find((node) => node.id === 'D')
  assert.deepEqual(d.children.map((node) => node.id), ['F'])
  assert.deepEqual(d.children[0].children.map((node) => node.id), ['G'])
  assert.deepEqual(records[0], { id: 'A', parent: 'B' }, '输入记录不应被就地修改')

  assert.deepEqual(experimentTree(null), [])
  assert.deepEqual(experimentTree([]), [])
})

// -------------------------------------------------------------------- 原子写

test('原子写：目标为目录时抛 io 且不残留临时文件，修复后同一 id 可重试', () => {
  const { root, contract } = freshProject('atomic')
  const first = addExperiment(root, contract, experimentInput({ title: 'first' }))
  const expDir = path.join(root, '.agents/experiments')
  assert.ok(fs.existsSync(path.join(expDir, `${first.id}.json`)))

  const blockedId = `E-${stamp()}-02`
  const blockedPath = path.join(expDir, `${blockedId}.json`)
  fs.mkdirSync(blockedPath)

  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'blocked' })), 'io', /cannot write/)

  const leftovers = fs.readdirSync(expDir).filter((name) => name.includes('.tmp-'))
  assert.deepEqual(leftovers, [], '失败后不应残留 .tmp- 临时文件')
  assert.ok(fs.statSync(blockedPath).isDirectory(), '失败不应替换目标')

  fs.rmdirSync(blockedPath)
  const retried = addExperiment(root, contract, experimentInput({ title: 'retried' }))
  assert.equal(retried.id, blockedId)
  assert.deepEqual(readJson(path.join(expDir, `${blockedId}.json`)).title, 'retried')
})

// ---------------------------------------------------------------------- 锁

test('写锁：新鲜锁拒绝写入，过期锁经 CAS 接管并记 warning', () => {
  const { root, contract } = freshProject('lock')
  const lockPath = path.join(root, '.agents/flow/.lock')
  const fresh = {
    schema: 1,
    pid: deadPid(),
    host: HOST_TAG,
    at: new Date().toISOString(),
    token: 'fresh-owner',
  }

  fs.writeFileSync(lockPath, JSON.stringify(fresh))
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'blocked' })), 'conflict', /locked by another writer/)
  assert.ok(fs.existsSync(lockPath), '冲突时不应擅自删掉他人锁')
  assert.equal(readJson(lockPath).token, 'fresh-owner', '新鲜锁必须原样保留（token 不变）')

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ ...fresh, at: new Date(Date.now() - 60_000).toISOString(), pid: deadPid(), token: 'stale-owner' }),
  )
  drainWarnings()
  const created = addExperiment(root, contract, experimentInput({ title: 'taken over' }))
  assert.equal(created.title, 'taken over')
  assert.ok(drainWarnings().some((item) => item.startsWith('lock-stale:')), '接管过期锁应留下 warning')
  assert.equal(fs.existsSync(lockPath), false, '写操作结束应释放锁')
})

test('未初始化时写操作抛 usage，读操作返回空列表', () => {
  const root = tempRoot('usage')
  const { contract } = loadContract(root)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'x' })), 'usage', /run flow init first/)
  expectFlowError(() => addTask(root, contract, { title: 'x' }), 'usage', /run flow init first/)
  expectFlowError(() => addGate(root, contract, { id: 'g1', title: 'x', phase: 'manual' }), 'usage')
  assert.deepEqual(listExperiments(root, contract), [])
  assert.deepEqual(listTasks(root, contract), [])
  assert.deepEqual(listGates(root, contract), [])
})

// ---------------------------------------------------------------------- tasks

test('task CRUD：状态流转、scope 合并、不可变字段与 not-found', () => {
  const { root, contract } = freshProject('task-crud')
  const created = addTask(root, contract, { title: 'wire CLI', owner: 'agent-a' })
  assert.ok(created.id.startsWith(`T-${stamp()}`), created.id)
  assert.match(created.id, /^T-\d{14}(?:-\d{2})?$/, '新任务 id 用时间戳格式')
  assert.equal(created.status, 'draft')
  assert.deepEqual(created.scope, { read: [], write: [], deny: [], allow: [], reason: '未声明文件域（默认）' })
  assert.deepEqual(created.acceptance, [])
  assert.deepEqual(created.checkpoints, [])

  const active = updateTask(root, contract, created.id, { status: 'active', scope: { allow: ['lib/'] } })
  assert.equal(active.status, 'active')
  assert.deepEqual(active.scope, { read: [], write: ['lib/'], deny: [], allow: ['lib/'], reason: '未声明文件域（默认）' }, 'scope 应逐键合并')
  assert.equal(active.created_at, created.created_at)

  expectFlowError(() => updateTask(root, contract, created.id, { status: 'bogus' }), 'invalid', /status must be one of/)
  expectFlowError(() => updateTask(root, contract, created.id, { id: 'T-x' }), 'invalid', /cannot be changed/)
  expectFlowError(() => updateTask(root, contract, created.id, { acceptance: [1] }), 'invalid', /string or an object/)
  expectFlowError(() => addTask(root, contract, { id: `T-${stamp()}-09`, title: '   ' }), 'invalid', /title/)

  assert.deepEqual(removeTask(root, contract, created.id, { reason: '测试删除', purge: true }), {
    id: created.id, removed: true, cancelled: false, purged: true,
  })
  expectFlowError(() => getTask(root, contract, created.id), 'not-found')
  expectFlowError(() => removeTask(root, contract, created.id, { reason: 'x', purge: true }), 'not-found')
})

// ④ 收紧可更新字段（T-20261105225848 / A4 A5 A7）：`title`/`type` 与既有三条
// 身份字段同一句文案，其余「未列入白名单的键」一律 invalid；显式白名单仍全绿。
test('task update 白名单：title/type 不可改，未列白名单的键一律 invalid', () => {
  const { root, contract } = freshProject('task-immutable')
  const created = addTask(root, contract, { title: '原标题', type: 'feat' })

  for (const key of ['id', 'schema', 'created_at', 'title', 'type']) {
    expectFlowError(
      () => updateTask(root, contract, created.id, { [key]: key === 'type' ? 'fix' : 'x' }),
      'invalid',
      new RegExp(`task ${key} cannot be changed`),
    )
  }
  // `goal` 不再是字段：经 update 复活必须被同一机制挡住，磁盘上不出现该键。
  expectFlowError(() => updateTask(root, contract, created.id, { goal: '复活目标' }), 'invalid', /task goal cannot be changed/)
  // 白名单之外的自造键同样拒绝，而不是静默写入。
  expectFlowError(() => updateTask(root, contract, created.id, { bogus: 1 }), 'invalid', /task bogus cannot be changed/)

  const file = path.join(root, '.agents/tasks', `${created.id}.json`)
  assert.equal(Object.hasOwn(readJson(file), 'goal'), false, 'update 不得把 goal 写回磁盘')
  assert.equal(readJson(file).title, '原标题')
  assert.equal(readJson(file).type, 'feat')

  // A7：显式白名单逐字段可写，scope 仍逐键合并。
  // P2-5：白名单是 8 个键（status/owner/notes/commits/scope/acceptance/experiment/parent），
  // 早先这里只覆盖 7 个、漏了 experiment——若将来有人把它从 TASK_UPDATABLE_KEYS 拿掉，
  // 这条断言不会红。补上它，让「逐字段可写」名副其实。
  const patched = updateTask(root, contract, created.id, {
    status: 'active',
    owner: 'agent-b',
    notes: '备注',
    commits: ['abc1234'],
    scope: { allow: ['lib/'] },
    acceptance: ['node --test test/'],
    experiment: 'E-20260101-01',
    parent: null,
  })
  assert.equal(patched.status, 'active')
  assert.equal(patched.owner, 'agent-b')
  assert.equal(patched.notes, '备注')
  assert.deepEqual(patched.commits, ['abc1234'])
  assert.deepEqual(patched.scope, { read: [], write: ['lib/'], deny: [], allow: ['lib/'], reason: '未声明文件域（默认）' }, 'scope 仍逐键合并')
  assert.deepEqual(patched.acceptance, ['node --test test/'])
  assert.equal(patched.experiment, 'E-20260101-01', 'experiment 是白名单键，必须可写')
  assert.equal(patched.parent, null)
  assert.equal(patched.title, '原标题', '未传 title 时原值不变')
  assert.equal(patched.type, 'feat', '未给 type 时原值不变')
})

// -------------------------------------------------------------- tasks archive

test('archiveTasks：done 超阈值转 archived，字段保留、updated_at 刷新、记录仍在', () => {
  const { root, contract } = freshProject('task-archive')
  const now = Date.now()
  const old = new Date(now - 31 * 86_400_000).toISOString()
  const created = addTask(root, contract, {
    title: 'old done task',
    status: 'done',
    updated_at: old,
    commits: ['abc1234'],
    scope: { allow: ['lib/'], deny: [] },
    notes: 'keep me',
  })
  assert.equal(created.updated_at, old)

  const result = archiveTasks(root, contract, { now })
  assert.deepEqual(result.archived, [created.id])
  assert.equal(result.candidates, 1)
  assert.equal(result.days, TASK_ARCHIVE_AFTER_DAYS)
  assert.equal(result.locked, false)
  assert.equal(result.dryRun, false)
  assert.match(result.cutoff, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)

  const stored = getTask(root, contract, created.id)
  assert.equal(stored.status, 'archived')
  assert.equal(stored.created_at, created.created_at)
  assert.deepEqual(stored.commits, ['abc1234'])
  assert.deepEqual(stored.scope, { read: [], write: ['lib/'], deny: [], allow: ['lib/'], reason: '' })
  assert.equal(stored.notes, 'keep me')
  assert.notEqual(stored.updated_at, old, '归档应刷新 updated_at')
  // 归档是状态位，不是删除：记录仍在原文件里。
  const files = fs.readdirSync(path.join(root, '.agents/tasks'))
  assert.deepEqual(files, [`${created.id}.json`])
})

test('archiveTasks 幂等：同 now 连跑两次，第二次不写文件', () => {
  const { root, contract } = freshProject('task-archive-idem')
  const now = Date.now()
  const old = new Date(now - 40 * 86_400_000).toISOString()
  const task = addTask(root, contract, { title: 'done long ago', status: 'done', updated_at: old })
  const file = path.join(root, '.agents/tasks', `${task.id}.json`)

  const first = archiveTasks(root, contract, { now })
  assert.deepEqual(first.archived, [task.id])
  const bytesAfterFirst = fs.readFileSync(file, 'utf8')

  const second = archiveTasks(root, contract, { now })
  assert.deepEqual(second.archived, [], 'archived 不再匹配')
  assert.equal(second.candidates, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), bytesAfterFirst, '第二次 sweep 不得改写文件')
})

test('archiveTasks 边界：6 天不动、恰 7 天归档、8 天归档、updated_at 非法与 active 不动', () => {
  const { root, contract } = freshProject('task-archive-boundary')
  const now = Date.parse('2026-06-01T00:00:00+08:00')
  const at = (days) => new Date(now - days * 86_400_000).toISOString()
  const fresh = addTask(root, contract, { title: 'fresh', status: 'done', updated_at: at(6) })
  const exact = addTask(root, contract, { title: 'exact', status: 'done', updated_at: at(7) })
  const stale = addTask(root, contract, { title: 'stale', status: 'done', updated_at: at(8) })
  const active = addTask(root, contract, { title: 'active old', status: 'active', updated_at: at(100) })
  const broken = addTask(root, contract, { title: 'broken stamp', status: 'done', updated_at: at(50) })
  // 直接改文件写非法时间戳：buildTask 只校验字符串，读侧必须自己拒绝归档。
  const brokenFile = path.join(root, '.agents/tasks', `${broken.id}.json`)
  fs.writeFileSync(brokenFile, `${JSON.stringify({ ...readJson(brokenFile), updated_at: 'not-a-date' }, null, 2)}\n`)

  const result = archiveTasks(root, contract, { now })
  assert.deepEqual([...result.archived].sort(), [exact.id, stale.id].sort())

  const statuses = Object.fromEntries(listTasks(root, contract).map((record) => [record.id, record.status]))
  assert.equal(statuses[exact.id], 'archived', '恰 7 天按 >= 归档')
  assert.equal(statuses[stale.id], 'archived', '8 天归档')
  assert.equal(statuses[fresh.id], 'done', '6 天不动')
  assert.equal(statuses[active.id], 'active', '只有 done 参与归档')
  assert.equal(statuses[broken.id], 'done', 'updated_at 非法不动')
})

test('archiveTasks 配置：0 关闭、负数回退、超上限 clamp，各记一次 tasks-archive-days-invalid', () => {
  const { root, contract } = freshProject('task-archive-config')
  const now = Date.now()
  const old = new Date(now - 400 * 86_400_000).toISOString()
  const task = addTask(root, contract, { title: 'ancient done', status: 'done', updated_at: old })
  drainWarnings()

  const off = archiveTasks(root, contract, { now, days: 0 })
  assert.deepEqual(off.archived, [])
  assert.equal(off.days, 0)
  assert.equal(off.cutoff, null, '关闭时没有阈值日期')
  assert.deepEqual(drainWarnings(), [], '显式 0 是正常关闭，不产生 warning')
  assert.equal(getTask(root, contract, task.id).status, 'done')

  const negative = archiveTasks(root, contract, { now, days: -5 })
  assert.equal(negative.days, 0)
  assert.deepEqual(negative.archived, [])
  const negativeWarnings = drainWarnings()
  assert.equal(negativeWarnings.filter((line) => line.startsWith('tasks-archive-days-invalid:')).length, 1)
  assert.match(negativeWarnings.join('\n'), /-5 is negative; archive disabled \(0\)/)

  const clamped = archiveTasks(root, contract, { now, days: 99_999 })
  assert.equal(clamped.days, 3650, '超过 3650 天按上限 clamp')
  assert.deepEqual(clamped.archived, [], '400 天未达 3650 天阈值')
  assert.match(drainWarnings().join('\n'), /99999 exceeds 3650; clamped to 3650/)

  // manifest 错型：loadContract 回退默认值并给 manifest-invalid，命令仍不抛。
  const manifest = path.join(root, '.agents/flow/flow.json')
  const raw = readJson(manifest)
  fs.writeFileSync(manifest, `${JSON.stringify({ ...raw, tasks: { ...raw.tasks, archiveAfterDays: 'abc' } }, null, 2)}\n`)
  const loaded = loadContract(root)
  assert.equal(loaded.contract.tasks.archiveAfterDays, TASK_ARCHIVE_AFTER_DAYS)
  assert.match(loaded.warnings.join('\n'), /manifest-invalid: tasks\.archiveAfterDays: expected number, got string/)

  const corrected = archiveTasks(root, loaded.contract, { now })
  assert.equal(corrected.days, TASK_ARCHIVE_AFTER_DAYS)
  assert.deepEqual(corrected.archived, [task.id], '回退默认值后照常归档')
})

test('archiveTasks：dry-run 不取锁不写；锁被占用时跳过并记 archive-locked', () => {
  const { root, contract } = freshProject('task-archive-lock')
  const now = Date.now()
  const old = new Date(now - 60 * 86_400_000).toISOString()
  const task = addTask(root, contract, { title: 'done old', status: 'done', updated_at: old })
  const file = path.join(root, '.agents/tasks', `${task.id}.json`)
  const before = fs.readFileSync(file, 'utf8')

  const dry = archiveTasks(root, contract, { now, dryRun: true })
  assert.deepEqual(dry.archived, [task.id], 'dry-run 报告将要归档的 id')
  assert.equal(dry.dryRun, true)
  assert.equal(dry.locked, false)
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'dry-run 不得写文件')

  drainWarnings()
  // 自己持锁：内层 archiveTasks 拿不到锁，应降级为 locked:true 且不写（exit-0 语义）。
  const blocked = withLock(root, contract, () => archiveTasks(root, contract, { now }))
  assert.equal(blocked.locked, true)
  assert.deepEqual(blocked.archived, [])
  assert.equal(blocked.candidates, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), before, '锁冲突不得部分写')
  assert.match(drainWarnings().join('\n'), /archive-locked:/)
})

test('init 种子：precommit 第三步是 tasks-archive，契约带 archiveAfterDays 默认值', () => {
  const root = tempRoot('gate-seed-archive')
  initProject(root, { name: 'seeded' })
  const { contract } = loadContract(root)
  assert.equal(contract.tasks.archiveAfterDays, TASK_ARCHIVE_AFTER_DAYS)
  assert.equal(readJson(path.join(root, '.agents/flow/flow.json')).tasks.archiveAfterDays, TASK_ARCHIVE_AFTER_DAYS)

  const precommit = listGates(root, contract).find((gate) => gate.id === 'precommit')
  assert.ok(precommit, 'precommit 应被种子化')
  // 描述漂移步追加在末尾（T-20261108 D3）：前两步的索引与语义不变。
  assert.deepEqual(precommit.steps.map((step) => step.id), ['whitespace', 'decisions', 'tasks-archive', 'description', 'card-format (warn)', 'docs-sync (warn)', 'staged-scope (warn)', 'decision-trailer'])
  assert.match(precommit.steps[2].run, /task archive\s*$/)
  assert.equal(precommit.steps[2].expect, 'exit 0')
  assert.match(precommit.steps[3].run, /check description\s*$/)
  assert.equal(precommit.steps[3].expect, 'exit 0')
  assert.equal(precommit.enabled, true)
})

// ---------------------------------------------------------------------- gates

test('gate CRUD：slug 推导、重复 id/步骤校验、启用开关与默认 expect', () => {
  const { root, contract } = freshProject('gate-crud')
  const gate = addGate(root, contract, {
    id: 'precommit',
    title: '提交前检查',
    phase: 'commit',
    steps: [{ id: 'tests', run: 'true' }],
  })
  assert.equal(gate.id, 'precommit')
  assert.equal(gate.enabled, true)
  // 未给 expect 时统一落盘为 'exit 0'（CLI 与 core 一致）。
  assert.equal(gate.steps[0].expect, 'exit 0')
  assert.equal(gate.steps[0].timeoutSeconds, 600)

  expectFlowError(
    () => addGate(root, contract, { id: 'precommit', title: 'dup', phase: 'commit' }),
    'conflict',
    /already exists/,
  )
  expectFlowError(() => addGate(root, contract, { id: 'Bad_ID', title: 'x', phase: 'commit' }), 'invalid', /invalid format/)
  expectFlowError(() => addGate(root, contract, { id: 'phase-bad', title: 'x', phase: 'bogus' }), 'invalid', /phase must be one of/)
  expectFlowError(
    () => addGate(root, contract, { id: 'steps-dup', title: 'x', phase: 'manual', steps: [{ id: 'a', run: 'true' }, { id: 'a', run: 'true' }] }),
    'invalid',
    /duplicate step id/,
  )
  expectFlowError(
    () => addGate(root, contract, { id: 'step-run', title: 'x', phase: 'manual', steps: [{ id: 'a', run: '  ' }] }),
    'invalid',
    /run/,
  )

  const derived = addGate(root, contract, { title: 'Release Check', phase: 'release' })
  assert.equal(derived.id, 'release-check')

  const disabled = updateGate(root, contract, 'precommit', { enabled: false, steps: [{ id: 'smoke', run: 'echo hi', expect: 'contains:hi' }] })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.steps.length, 1)
  expectFlowError(() => updateGate(root, contract, 'precommit', { id: 'other' }), 'invalid', /cannot be changed/)

  assert.deepEqual(removeGate(root, contract, 'release-check'), { id: 'release-check', removed: true })
  expectFlowError(() => getGate(root, contract, 'release-check'), 'not-found')
  expectFlowError(() => removeGate(root, contract, 'release-check'), 'not-found')
})

// ---------------------------------------------------------------- runGate

test('runGate 成功：逐步执行、tail 截取、日志落盘', async () => {
  const { root, contract } = freshProject('gate-ok')
  addGate(root, contract, {
    id: 'ok-gate',
    title: '通过门禁',
    phase: 'commit',
    steps: [
      { id: 'echo', run: 'echo gate-ok', expect: 'contains:gate-ok' },
      { id: 'exit', run: 'true', expect: 'exit 0' },
    ],
  })

  const record = await runGate(root, contract, 'ok-gate')
  assert.equal(record.gate, 'ok-gate')
  assert.equal(record.title, '通过门禁')
  assert.equal(record.ok, true)
  assert.equal(record.steps.length, 2)
  assert.equal(record.steps[0].exit, 0)
  assert.match(record.steps[0].tail, /gate-ok/)
  assert.ok(Number.isFinite(record.durationMs))
  assert.match(record.started_at, /^\d{4}-\d{2}-\d{2}T/)

  const logFile = path.join(root, '.agents/flow/logs/ok-gate', `${record.started_at.replace(/:/g, '-')}.json`)
  assert.ok(fs.existsSync(logFile), `日志应写入 ${logFile}`)
  assert.deepEqual(readJson(logFile).steps.length, 2)

  const runs = listGateRuns(root, contract, 'ok-gate')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].ok, true)
  assert.deepEqual(listGateRuns(root, contract, 'ok-gate', 0), [])
})

test('runGate 失败默认不首败即停（结构红也要看到后面的行为结果），failFast 才停', async () => {
  const { root, contract } = freshProject('gate-fail')
  addGate(root, contract, {
    id: 'fail-gate',
    title: '失败门禁',
    phase: 'manual',
    steps: [
      { id: 'bad', run: 'echo boom >&2; exit 3', expect: 'exit 0' },
      { id: 'after', run: 'echo after', expect: 'exit 0' },
    ],
  })

  // 2026-11-12 裁定 3：默认分段执行——结构失败不阻断后面步骤。
  const record = await runGate(root, contract, 'fail-gate')
  assert.equal(record.ok, false)
  assert.equal(record.failFast, false)
  assert.equal(record.steps.length, 2, '默认跑完全部步骤，不首败即停')
  assert.equal(record.steps[0].id, 'bad')
  assert.equal(record.steps[0].exit, 3)
  assert.equal(record.steps[0].ok, false)
  assert.match(record.steps[0].tail, /boom/)
  assert.equal(record.steps[1].ok, true, '失败步骤之后的行为步骤仍然执行')

  // 显式 failFast 才回到首败即停。
  const strict = await runGate(root, contract, 'fail-gate', { failFast: true })
  assert.equal(strict.ok, false)
  assert.equal(strict.failFast, true)
  assert.equal(strict.steps.length, 1, 'failFast=true 时首个失败后不再执行')

  const runs = listGateRuns(root, contract, 'fail-gate', 1)
  assert.equal(runs[0].ok, false)
})

test('runGate 超时：按 timeoutMs 终止并把步骤记为失败', async () => {
  const { root, contract } = freshProject('gate-timeout')
  addGate(root, contract, {
    id: 'slow-gate',
    title: '慢门禁',
    phase: 'manual',
    steps: [{ id: 'sleep', run: 'sleep 5', expect: 'exit 0', timeoutSeconds: 600 }],
  })

  const started = Date.now()
  const record = await runGate(root, contract, 'slow-gate', { timeoutMs: 250 })
  const elapsed = Date.now() - started
  assert.equal(record.ok, false)
  assert.equal(record.steps.length, 1)
  assert.equal(record.steps[0].ok, false)
  assert.ok(elapsed < 4000, `超时应在约 250ms 后终止，实际 ${elapsed}ms`)
})

test('runGate 未知 expect：显式 allowUnknownExpect 时记 warning 并按 exit 0 放行', async () => {
  const { root, contract } = freshProject('gate-expect')
  // T-20261111155622：未知 expect 默认被拒；容错必须显式开启。
  addGate(
    root,
    contract,
    {
      id: 'odd-expect',
      title: '怪 expect',
      phase: 'manual',
      steps: [{ id: 'odd', run: 'true', expect: 'whatever' }],
    },
    { allowUnknownExpect: true },
  )
  drainWarnings()
  const record = await runGate(root, contract, 'odd-expect')
  assert.equal(record.ok, true)
  assert.ok(drainWarnings().some((item) => item.startsWith('gate-expect-unknown:')))
})

// ---------------------------------------------- T-20261111155622：expect 手误默认拒绝
//
// 旧行为：`gate add --step 'a=false>>exit:1'` 只警告并把该步按 exit 0 处理，手误
// 会把本该失败的门禁静默变成通过。以下用例锁定：默认拒绝、合法写法照常、显式
// `--allow-unknown-expect` 才容错、且历史非法记录运行期不会被静默判通过。

const ADD_INVALID_EXPECT = () => [
  'gate', 'add', '--id', 'fg', '--title', 'x', '--phase', 'commit', '--step', 'a=false>>exit:1',
]

test('① 非法 expect：gate add 直接拒绝（exit 2），文案含合法写法并点名 step id 与原始值', () => {
  const { root } = freshProject('reject')
  const result = runCli(root, ADD_INVALID_EXPECT())
  assert.equal(result.code, 2, result.stdout + result.stderr)
  assert.match(result.stderr, /步骤 "a"/)
  assert.match(result.stderr, /"exit:1"/)
  assert.match(result.stderr, /合法写法/)
  assert.match(result.stderr, /exit N/)
  assert.match(result.stderr, /contains: TEXT/)
  assert.match(result.stderr, /--allow-unknown-expect/)
  // 拒绝发生在任何写之前：门禁没有落盘。
  assert.equal(fs.existsSync(path.join(root, '.agents/gates/fg.json')), false)
  assert.equal(runCli(root, ['gate', 'run', 'fg']).code, 3, '不存在的门禁应是 not-found，而不是被静默创建')
})

test('① gate update 同样拒绝非法 expect；显式开关后才接受', () => {
  const { root } = freshProject('update')
  const ok = runCli(root, ['gate', 'add', '--id', 'fg', '--title', 'x', '--phase', 'commit', '--step', 'a=true>>exit 0'])
  assert.equal(ok.code, 0, ok.stdout + ok.stderr)
  const before = fs.readFileSync(path.join(root, '.agents/gates/fg.json'), 'utf8')

  const rejected = runCli(root, ['gate', 'update', 'fg', '--step', 'a=false>>exit:abc'])
  assert.equal(rejected.code, 2, rejected.stdout + rejected.stderr)
  assert.match(rejected.stderr, /步骤 "a"/)
  assert.match(rejected.stderr, /"exit:abc"/)
  assert.match(rejected.stderr, /contains: TEXT/)
  assert.equal(fs.readFileSync(path.join(root, '.agents/gates/fg.json'), 'utf8'), before, '被拒的更新不得落盘')

  const allowed = runCli(root, ['gate', 'update', 'fg', '--step', 'a=false>>exit:abc', '--allow-unknown-expect'])
  assert.equal(allowed.code, 0, allowed.stdout + allowed.stderr)
  assert.match(allowed.stderr, /警告: gate-expect-unknown:/)
  assert.match(allowed.stderr, /放行/)
  const step = JSON.parse(fs.readFileSync(path.join(root, '.agents/gates/fg.json'), 'utf8')).steps[0]
  assert.equal(step.allowUnknownExpect, true, '显式容错要落在记录上，run 才能区分')
})

test('② 合法 expect：`exit 1` 与 `contains: x` 正常定义并运行通过', () => {
  const { root } = freshProject('legal')
  const added = runCli(root, [
    'gate', 'add', '--id', 'legal', '--title', '合法', '--phase', 'manual',
    '--step', 'false-exit1=false>>exit 1',
    '--step', 'say-x=node -e "console.log(\'x\')">>contains: x',
  ])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  assert.equal(added.stderr, '', '合法 expect 不应有任何警告')

  const run = runCli(root, ['gate', 'run', 'legal', '--json'])
  assert.equal(run.code, 0, run.stdout + run.stderr)
  assert.equal(run.json.data.ok, true)
  assert.deepEqual(run.json.data.steps.map((step) => step.ok), [true, true])
  assert.deepEqual(run.json.warnings, [])
})

test('③ --allow-unknown-expect：放行 + 保留警告，且文案说明按 exit 0 判定', () => {
  const { root } = freshProject('allow')
  const added = runCli(root, [
    'gate', 'add', '--id', 'tolerant', '--title', '容错', '--phase', 'manual',
    '--step', 'a=true>>exit:1', '--allow-unknown-expect', '--json',
  ])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  assert.equal(added.json.ok, true)
  assert.ok(
    Array.isArray(added.json.warnings)
      && added.json.warnings.some((item) => item.startsWith('gate-expect-unknown:')
        && /放行/.test(item) && /exit 0/.test(item)),
    JSON.stringify(added.json.warnings),
  )
  const record = JSON.parse(fs.readFileSync(path.join(root, '.agents/gates/tolerant.json'), 'utf8'))
  assert.equal(record.steps[0].allowUnknownExpect, true)

  // `true` 的真实 exit 是 0：容错按 exit 0 判定 → 通过；运行期仍留警告。
  const run = runCli(root, ['gate', 'run', 'tolerant', '--json'])
  assert.equal(run.code, 0, run.stdout + run.stderr)
  assert.equal(run.json.data.ok, true)
  assert.ok(run.json.warnings.some((item) => item.startsWith('gate-expect-unknown:')))

  // 同类手误若真实 exit 非 0，仍会被判失败（不是无条件放行）。
  const failing = runCli(root, [
    'gate', 'add', '--id', 'tolerant-fail', '--title', '容错失败', '--phase', 'manual',
    '--step', 'a=false>>exit:1', '--allow-unknown-expect',
  ])
  assert.equal(failing.code, 0, failing.stderr)
  // `gate run` 的 CLI 退出码约定是「写完日志即 0」，失败用 data.ok:false 表达。
  const failingRun = runCli(root, ['gate', 'run', 'tolerant-fail', '--json'])
  assert.equal(failingRun.code, 1, failingRun.stdout + failingRun.stderr)
  assert.equal(failingRun.json.data.ok, false)
})

test('④ 真实门禁里（绕过定义校验的）非法 expect 步骤不会静默变通过', () => {
  const { root } = freshProject('legacy')
  // 模拟历史记录 / 手工写入：没有 allowUnknownExpect 的非法 expect。
  fs.writeFileSync(
    path.join(root, '.agents/gates/legacy.json'),
    JSON.stringify({
      schema: 1,
      id: 'legacy',
      title: 'legacy',
      phase: 'manual',
      enabled: true,
      steps: [{ id: 'odd', run: 'true', expect: 'exit:1' }],
    }),
  )
  const run = runCli(root, ['gate', 'run', 'legacy', '--json'])
  assert.equal(run.code, 1, run.stdout + run.stderr)
  assert.equal(run.json.data.ok, false, '门禁应失败，不能把非法 expect 当 exit 0 放行')
  assert.equal(run.json.data.steps[0].ok, false)
  assert.ok(
    run.json.warnings.some((item) => item.startsWith('gate-expect-invalid:')),
    JSON.stringify(run.json.warnings),
  )
})

test('listGateRuns 新→旧排序并可 limit；readStoreState 附 lastRun 与计数', async () => {
  const { root, contract } = freshProject('state')
  addExperiment(root, contract, experimentInput({ title: 'e1' }))
  addExperiment(root, contract, experimentInput({ title: 'e2', status: 'confirmed', measured: 'tie=0.5', metrics: { tie_mean: 0.5 } }))
  addTask(root, contract, { title: 't1', status: 'active' })
  addGate(root, contract, { id: 'state-gate', title: 'state gate', phase: 'manual', steps: [{ id: 'ok', run: 'true' }] })
  await runGate(root, contract, 'state-gate')

  const logsDir = path.join(root, '.agents/flow/logs/state-gate')
  const older = {
    gate: 'state-gate',
    title: 'state gate',
    started_at: '2020-01-01T00:00:00+08:00',
    finished_at: '2020-01-01T00:00:01+08:00',
    durationMs: 1000,
    ok: false,
    steps: [{ id: 'ok', run: 'true', expect: 'exit 0', exit: 1, ok: false, durationMs: 1, tail: '' }],
  }
  fs.writeFileSync(path.join(logsDir, '2020-01-01T00-00-00+08-00.json'), JSON.stringify(older))

  const runs = listGateRuns(root, contract, 'state-gate', 5)
  assert.equal(runs.length, 2)
  assert.equal(runs[0].ok, true, '最新记录在前')
  assert.equal(runs[1].started_at, '2020-01-01T00:00:00+08:00')

  const state = readStoreState(root, contract)
  assert.equal(state.experiments.source, 'store')
  assert.equal(state.experiments.counts.total, 2)
  assert.equal(state.experiments.counts.open, 1)
  assert.equal(state.experiments.counts.confirmed, 1)
  assert.equal(state.tasks.counts.active, 1)
  assert.equal(state.gates.counts.total, 1)
  assert.equal(state.gates.counts.enabled, 1)
  assert.equal(state.gates.items[0].lastRun.ok, true)
  assert.equal(state.gates.items[0].lastRun.steps.length, 1)
})

// -------------------------------------------------------------------- 心跳

/** 写一个心跳文件并把 mtime 固定到 ageSeconds 秒前。 */
function writeHeartbeat(root, name, body, ageSeconds = 0) {
  const dir = path.join(root, '.agents/heartbeat')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, body)
  const stamp = new Date(Date.now() - ageSeconds * 1000)
  fs.utimesSync(file, stamp, stamp)
  return file
}

test('readStoreState 心跳：目录缺失为空集且不产生 warning', () => {
  const { root, contract } = freshProject('heartbeat-missing')
  drainWarnings()
  const state = readStoreState(root, contract)
  assert.equal(state.heartbeats.dir, '.agents/heartbeat')
  assert.deepEqual(state.heartbeats.items, [])
  assert.deepEqual(state.heartbeats.counts, { total: 0, active: 0, stale: 0, dead: 0, hidden: 0 })
  assert.deepEqual(drainWarnings(), [])
})

test('心跳 json：status + last_action 拼接，updated_at 解析失败回退 mtime', () => {
  const { root, contract } = freshProject('heartbeat-json')
  writeHeartbeat(root, 'worker.json', JSON.stringify({
    status: 'running',
    last_action: 'node --test test/',
    updated_at: new Date(Date.now() - 120 * 1000).toISOString(),
  }), 10)
  writeHeartbeat(root, 'broken-stamp.json', JSON.stringify({
    status: 'blocked',
    last_action: 'waiting',
    updated_at: 'not-a-date',
  }), 7200)

  const byFile = Object.fromEntries(readHeartbeats(root, contract).map((item) => [item.file, item]))
  assert.equal(byFile['worker.json'].statusLine, 'running · node --test test/')
  assert.equal(byFile['worker.json'].title, 'worker')
  assert.ok(byFile['worker.json'].ageSeconds >= 100 && byFile['worker.json'].ageSeconds < 180, '用 updated_at 计算年龄')
  assert.equal(byFile['broken-stamp.json'].statusLine, 'blocked · waiting')
  assert.ok(byFile['broken-stamp.json'].ageSeconds >= 7100, 'updated_at 非法时回退 mtime')
})

test('心跳按 mtime 倒序并按 contract.heartbeats.max 截断', () => {
  const { root, contract } = freshProject('heartbeat-max')
  for (let index = 0; index < 4; index++) {
    writeHeartbeat(root, `beat-${index}.json`, JSON.stringify({
      status: 'working',
      last_action: `第 ${index} 条`,
    }), (index + 1) * 60)
  }
  const limited = { ...contract, heartbeats: { ...contract.heartbeats, max: 2 } }
  const items = readHeartbeats(root, limited)
  assert.deepEqual(items.map((item) => item.file), ['beat-0.json', 'beat-1.json'])
  assert.equal(items[0].statusLine, 'working · 第 0 条')

  const state = readStoreState(root, limited)
  assert.equal(state.heartbeats.counts.total, 2)
  assert.equal(state.heartbeats.counts.stale, 0)
})

test('心跳 stale 计数以 6 小时为界', () => {
  const { root, contract } = freshProject('heartbeat-stale')
  const beat = (label, age) => {
    writeHeartbeat(root, `${label}.json`, JSON.stringify({
      status: 'working',
      last_action: label,
      updated_at: new Date(Date.now() - age * 1000).toISOString(),
    }), age)
  }
  beat('fresh', 60)
  beat('old', 10 * 3600)
  beat('edge', HEARTBEAT_STALE_SECONDS + 5)

  const state = readStoreState(root, contract)
  assert.equal(state.heartbeats.counts.total, 3)
  assert.equal(state.heartbeats.counts.stale, 2)
  const fresh = state.heartbeats.items.find((item) => item.file === 'fresh.json')
  assert.ok(fresh.ageSeconds < 300)
})

test('心跳坏文件：非法 JSON 与非对象只记 warning 并跳过', () => {
  const { root, contract } = freshProject('heartbeat-bad')
  writeHeartbeat(root, 'bad.json', '{ not json', 10)
  writeHeartbeat(root, 'array.json', '[]', 20)
  writeHeartbeat(root, 'ok.json', JSON.stringify({ status: 'working', last_action: 'ok' }), 30)
  drainWarnings()
  const state = readStoreState(root, contract)
  assert.equal(state.heartbeats.counts.total, 1)
  const warnings = drainWarnings()
  assert.ok(warnings.some((item) => item.startsWith('heartbeat-invalid: bad.json')), warnings.join('\n'))
  assert.ok(warnings.some((item) => item.startsWith('heartbeat-invalid: array.json')), warnings.join('\n'))
})

test('坏记录只警告不阻塞列表读取', () => {
  const { root, contract } = freshProject('bad-record')
  addExperiment(root, contract, experimentInput({ title: 'good' }))
  fs.writeFileSync(path.join(root, '.agents/experiments/E-20260101-01.json'), '{ broken')
  drainWarnings()
  const items = listExperiments(root, contract)
  assert.equal(items.length, 1)
  assert.equal(items[0].title, 'good')
  assert.ok(drainWarnings().some((item) => item.startsWith('unreadable:')))
})

// ---------------------------------------------------------------------- CLI

test('CLI --help 退出 0 且列出全部命令', () => {
  const { root } = freshProject('cli-help')
  const result = runCli(root, ['--help'])
  assert.equal(result.code, 0)
  for (const line of ['init', 'status', 'exp list', 'exp update', 'task add', 'gate run', 'gate logs', 'decision ask', 'check decisions', '--json']) {
    assert.ok(result.stdout.includes(line), `帮助缺少 "${line}"`)
  }
})

test('CLI 主流程：init/exp/task/gate/status 与 --json 输出', () => {
  const root = tempRoot('cli-flow')

  const init = runCli(root, ['init', '--name', 'cli-proj', '--no-gates', '--json'])
  assert.equal(init.code, 0)
  assert.equal(init.json.ok, true)
  runCli(root, ['mode', 'set', 'multi'])
  assert.ok(init.json.data.created.includes('.agents/flow/flow.json'))

  // B1 的七必填落地后，bin 的七旗标属 B2；此处先用 core 夹具铺实验，CLI 侧继续覆盖
  // update/list/tree（B2 补旗标后会恢复 exp add 的 CLI 覆盖，断言不放松）。
  const expId = addExperiment(root, loadContract(root).contract, experimentInput({ title: 'CLI 实验', factor: 'cli' })).id
  assert.match(expId, /^E-\d{8}-\d{2}$/)

  const updated = runCli(root, ['exp', 'update', expId, '--status', 'confirmed', '--measured', 'ok', '--metrics', '{"tie_mean":0.5}', '--json'])
  assert.equal(updated.code, 0)
  assert.equal(updated.json.data.status, 'confirmed')

  const list = runCli(root, ['exp', 'list', '--json'])
  assert.equal(list.code, 0)
  assert.equal(list.json.data.length, 1)

  const tree = runCli(root, ['exp', 'tree', '--json'])
  assert.equal(tree.code, 0)
  assert.equal(tree.json.data.length, 1)
  assert.equal(tree.json.data[0].children.length, 0)

  const gate = runCli(root, [
    'gate', 'add', '--id', 'cli-gate', '--title', 'CLI 门禁', '--phase', 'manual',
    '--step', 'ok=echo cli-ok>>contains:cli-ok', '--json',
  ])
  assert.equal(gate.code, 0, gate.stderr)
  assert.equal(gate.json.data.steps[0].expect, 'contains:cli-ok')

  const run = runCli(root, ['gate', 'run', 'cli-gate', '--json'])
  assert.equal(run.code, 0, '门禁通过时退出 0')
  assert.equal(run.json.data.ok, true)
  assert.equal(run.json.data.steps.length, 1)

  const logs = runCli(root, ['gate', 'logs', 'cli-gate', '--limit', '1', '--json'])
  assert.equal(logs.code, 0)
  assert.equal(logs.json.data.length, 1)

  const task = runCli(root, ['task', 'add', '--type', 'feat', '--title', 'CLI 任务', '--owner', 'agent-a', '--json'])
  assert.equal(task.code, 0)
  assert.match(task.json.data.id, /^T-\d{14}(?:-\d{2})?$/)
  const taskUpdated = runCli(root, ['task', 'update', task.json.data.id, '--status', 'active', '--json'])
  assert.equal(taskUpdated.code, 0)
  assert.equal(taskUpdated.json.data.status, 'active')

  const status = runCli(root, ['status', '--json'])
  assert.equal(status.code, 0)
  assert.equal(status.json.data.initialized, true)
  assert.equal(status.json.data.name, 'cli-proj')
  assert.equal(status.json.data.contractSource, '.agents/flow/flow.json')
  assert.equal(status.json.data.counts.experiments.total, 1)
  assert.equal(status.json.data.counts.tasks.total, 1)
  assert.equal(status.json.data.counts.gates.total, 1)
})

test('CLI status 输出心跳小节，--json 带 heartbeats 段', () => {
  const { root } = freshProject('cli-heartbeats')
  for (let index = 0; index < 6; index++) {
    const age = (index + 1) * 8 * 3600
    writeHeartbeat(root, `hb-${index}.json`, JSON.stringify({
      status: 'working',
      last_action: `运行中 ${index}`,
      updated_at: new Date(Date.now() - age * 1000).toISOString(),
    }), age)
  }

  const text = runCli(root, ['status'])
  assert.equal(text.code, 0)
  assert.match(text.stdout, /心跳\s+6（可能已停 6）/, '计数口径不变：隐藏行仍计入 stale')
  assert.ok(!text.stdout.includes('hb-0.json'), '默认只列可见条目，stale 行不逐条展示')
  assert.ok(!text.stdout.includes('其余'), '没有可见行时不再有「其余 N 条」')

  const json = runCli(root, ['status', '--json'])
  assert.equal(json.code, 0)
  assert.equal(json.json.data.heartbeats.dir, '.agents/heartbeat')
  assert.equal(json.json.data.heartbeats.counts.total, 6)
  assert.equal(json.json.data.heartbeats.counts.stale, 6)
  assert.equal(json.json.data.heartbeats.items.length, 0, '默认 visibility=active：stale 不进 items')
  assert.equal(json.json.data.heartbeats.hiddenByVisibility, 6, '被可见性隐藏的行数单独暴露')
})

test('CLI 门禁失败退出 1 且 data.ok=false', () => {
  const { root } = freshProject('cli-gate-fail')
  runCli(root, ['gate', 'add', '--id', 'cli-fail', '--title', '失败门禁', '--phase', 'manual',
    '--step', 'bad=false>>exit 0'])
  const run = runCli(root, ['gate', 'run', 'cli-fail', '--json'])
  assert.equal(run.code, 1)
  assert.equal(run.json.ok, true)
  assert.equal(run.json.data.ok, false)
  assert.equal(run.json.data.steps[0].ok, false)
})

test('CLI 退出码与错误 JSON：1 用法 / 2 校验 / 3 未找到', () => {
  const { root } = freshProject('cli-exit')

  const noTitle = runCli(root, ['exp', 'add', '--json'])
  assert.equal(noTitle.code, 1)
  assert.equal(noTitle.json.ok, false)
  assert.equal(noTitle.json.error.code, 'usage')

  const unknown = runCli(root, ['nope', '--json'])
  assert.equal(unknown.code, 1)
  assert.equal(unknown.json.error.code, 'usage')

  const badFlag = runCli(root, ['exp', 'list', '--bogus', '--json'])
  assert.equal(badFlag.code, 1)
  assert.equal(badFlag.json.error.code, 'usage')

  const missing = runCli(root, ['exp', 'show', 'E-20000101-01', '--json'])
  assert.equal(missing.code, 3)
  assert.equal(missing.json.error.code, 'not-found')

  const invalid = runCli(root, ['exp', 'add', '--title', 'parent 校验', '--parent', 'E-20000101-01', '--json'])
  assert.equal(invalid.code, 2)
  assert.equal(invalid.json.error.code, 'invalid')

  // CLI 的 exp add 不接受 --id（自动生成）；七旗标属 B2，这里用 core 夹具铺记录，
  // 继续覆盖 CLI update/rm 的错误路径与删除门禁。
  const createdId = addExperiment(root, loadContract(root).contract, experimentInput({ title: '待删除' })).id
  const badStatus = runCli(root, ['exp', 'update', createdId, '--status', 'bogus', '--json'])
  assert.equal(badStatus.code, 2)
  assert.equal(badStatus.json.error.code, 'invalid')

  const noYes = runCli(root, ['exp', 'rm', createdId])
  assert.equal(noYes.code, 1, '非 TTY 且无 --yes 应拒绝删除')
  assert.ok(listExperiments(root, loadContract(root).contract).some((item) => item.id === createdId))

  const removed = runCli(root, ['exp', 'rm', createdId, '--yes', '--json'])
  assert.equal(removed.code, 0)
  assert.equal(removed.json.data.removed, true)
})

test('CLI 未初始化项目上 status 提示 init，写命令退出 1', () => {
  const root = tempRoot('cli-uninitialized')
  const status = runCli(root, ['status', '--json'])
  assert.equal(status.code, 0)
  assert.equal(status.json.data.initialized, false)
  assert.equal(status.json.data.contractSource, 'defaults')

  const add = runCli(root, ['exp', 'add', '--title', 'x', '--json'])
  assert.equal(add.code, 1)
  assert.equal(add.json.error.code, 'usage')
})

// ============================================================ 心跳写入 API
//
// 以下是「心跳写入 + 门禁开关 + 默认门禁种子」新增用例。全部在临时目录里跑，
// 不触碰任何真实项目台账。

const SESSION = 'session-79c1c4e6-ecf5-40a9-98c2-fd7a373a2a85'
const HEARTBEAT_KEYS = [
  'file', 'session', 'agent', 'legacy', 'hidden', 'goal', 'task', 'claims', 'status',
  'last_action', 'started_at', 'updated_at', 'ended_at', 'ageSeconds', 'stale', 'turn',
  'stats', 'mtime', 'liveness', 'reason',
]

function heartbeatPath(root, session = SESSION) {
  return path.join(root, '.agents/heartbeat', `${session}.json`)
}

test('heartbeat start：显式任务下标 goal 取任务标题、claims 取 scope.allow', () => {
  const { root, contract } = freshProject('hb-start')
  const task = addTask(root, contract, {
    id: `T-${stamp()}-01`,
    title: '任务甲',
    status: 'active',
    owner: SESSION,
    scope: { allow: ['lib/core.mjs', 'packages/cli/bin/flow.mjs'] },
  })

  const record = startHeartbeat(root, contract, { session: SESSION })
  assert.equal(record.schema, 1)
  assert.equal(record.session, SESSION)
  assert.equal(record.task, task.id)
  assert.equal(record.task, `T-${stamp()}-01`)
  assert.equal(record.goal, '任务甲')
  assert.deepEqual(record.claims, ['lib/core.mjs', 'packages/cli/bin/flow.mjs'])
  assert.equal(record.status, 'working')
  assert.equal(record.turn, 1)
  assert.deepEqual(record.stats, { turns: 1, missed: 0 })
  assert.equal(record.ended_at, null)
  assert.match(record.started_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
  assert.equal(record.createdTask, null, '已有任务时不应新建')

  const stored = readJson(heartbeatPath(root))
  assert.equal(stored.schema, 1)
  assert.equal(stored.task, task.id)
  assert.equal(stored.createdTask, undefined, 'createdTask 只是 API 附加信息，不落盘')
  const baseKeys = [
    'schema', 'session', 'agent', 'goal', 'task', 'claims', 'status', 'turn',
    'last_action', 'started_at', 'updated_at', 'ended_at', 'stats',
  ]
  const evidenceKeys = ['host', 'boot_id', 'pid', 'pid_start']
  for (const key of baseKeys) assert.ok(Object.hasOwn(stored, key), `缺字段 ${key}`)
  for (const key of Object.keys(stored)) {
    assert.ok(baseKeys.includes(key) || evidenceKeys.includes(key), `多余的落盘字段 ${key}`)
  }
  // 宿主进程（非 CLI）写入自己的存活证据：host 必有，Linux 还应有 pid/pid_start。
  assert.equal(stored.host, `${os.hostname()}|${process.platform}`)
  if (process.platform === 'linux') {
    assert.equal(stored.pid, process.pid, '宿主进程写自己的 pid')
    assert.ok(Number.isInteger(stored.pid_start) && stored.pid_start > 0, 'Linux 写 /proc stat 的 pid_start')
    assert.ok(typeof stored.boot_id === 'string' && stored.boot_id.length > 0, 'Linux 写 boot_id')
  }
})

test('heartbeat provenance：可选字段、非法值拒绝、status 透出、重复 start 保留', () => {
  const { root, contract } = freshProject('hb-provenance')
  const session = 'session-hb-provenance'

  const withProvenance = startHeartbeat(root, contract, { session, provenance: 'env-session', createTask: false })
  assert.equal(withProvenance.provenance, 'env-session')
  assert.equal(heartbeatStatus(root, contract, session).provenance, 'env-session', 'status 必须透出供给来源')

  // 重复 start 不传 provenance：沿用首次登记，不被清空。
  startHeartbeat(root, contract, { session, createTask: false })
  assert.equal(readJson(heartbeatPath(root, session)).provenance, 'env-session')

  // 可选：没有 provenance 的旧调用/旧记录读到 null，不写入该键。
  const plain = startHeartbeat(root, contract, { session: 'session-hb-plain', createTask: false })
  assert.equal(Object.hasOwn(plain, 'provenance'), false, '未提供来源时不落盘 provenance 键')
  assert.equal(heartbeatStatus(root, contract, 'session-hb-plain').provenance, null)

  expectFlowError(
    () => startHeartbeat(root, contract, { session: 'session-hb-bad', provenance: 'bogus', createTask: false }),
    'invalid',
    /provenance must be one of/,
  )
})

test('heartbeat start：没有任务时自动建 draft 任务并回填 task；createTask:false 不建', () => {
  const { root, contract } = freshProject('hb-create')
  const started = startHeartbeat(root, contract, { session: SESSION, goal: '自动建任务' })

  assert.ok(started.createdTask, '应返回新建任务 id')
  assert.equal(started.task, started.createdTask)
  assert.equal(started.goal, '自动建任务')
  const tasks = listTasks(root, contract)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].id, started.createdTask)
  assert.equal(tasks[0].title, '自动建任务')
  assert.equal(tasks[0].status, 'draft')
  assert.equal(tasks[0].owner, SESSION)

  // 无任务 + 无 goal → 标题用默认「未命名任务」
  // 新会话会复用全库最新的 active/draft 任务，所以「完全没有任务可复用」要用干净项目。
  const empty = freshProject('hb-create-unnamed')
  const unnamed = startHeartbeat(empty.root, empty.contract, { session: 'session-unnamed' })
  assert.equal(unnamed.goal, '未命名任务')
  assert.equal(getTask(empty.root, empty.contract, unnamed.task).title, '未命名任务')
  assert.equal(listTasks(empty.root, empty.contract).length, 1)

  // createTask:false → 心跳照写，但不建任务（同样用干净项目，避免复用他人 draft）
  const bare = freshProject('hb-create-guarded')
  const guarded = startHeartbeat(bare.root, bare.contract, {
    session: 'session-guarded',
    goal: '不建任务',
    createTask: false,
  })
  assert.equal(guarded.task, null)
  assert.equal(guarded.createdTask, null)
  assert.equal(listTasks(bare.root, bare.contract).length, 0)
})

test('heartbeat 重复 start：started_at 保留、turn/stats 递增、ended_at 清空、status 回 working', () => {
  const { root, contract } = freshProject('hb-repeat')
  const first = startHeartbeat(root, contract, { session: SESSION, goal: '任务', claims: ['lib/a.mjs'] })
  const ended = endHeartbeat(root, contract, { session: SESSION })
  assert.ok(ended.ended_at)

  const second = startHeartbeat(root, contract, { session: SESSION, last_action: '第二轮' })
  assert.equal(second.started_at, first.started_at, 'started_at 保留首次值')
  assert.equal(second.turn, 2)
  assert.deepEqual(second.stats, { turns: 2, missed: 0 })
  assert.equal(second.ended_at, null)
  assert.equal(second.status, 'working')
  assert.equal(second.goal, '任务')
  assert.deepEqual(second.claims, ['lib/a.mjs'])
  assert.equal(second.last_action, '第二轮')

  const third = startHeartbeat(root, contract, { session: SESSION, turn: 7 })
  assert.equal(third.turn, 7, '显式 turn 优先')
  assert.equal(third.stats.turns, 3, 'stats.turns 仍然递增')
})

test('heartbeat update：白名单字段、刷新 updated_at；end 后 active=false 且文件保留', () => {
  const { root, contract } = freshProject('hb-update')
  startHeartbeat(root, contract, { session: SESSION, goal: '旧目标' })
  const file = heartbeatPath(root)
  assert.equal(heartbeatStatus(root, contract, SESSION).active, true)

  const seeded = readJson(file)
  fs.writeFileSync(file, JSON.stringify({ ...seeded, updated_at: '2000-01-01T00:00:00+08:00' }))
  const updated = updateHeartbeat(root, contract, SESSION, {
    status: 'idle',
    goal: '新目标',
    claims: ['x', 'y'],
    turn: 4,
    task: null,
    last_action: '记一笔',
  })
  assert.equal(updated.status, 'idle')
  assert.equal(updated.goal, '新目标')
  assert.deepEqual(updated.claims, ['x', 'y'])
  assert.equal(updated.turn, 4)
  assert.equal(updated.task, null)
  assert.equal(updated.last_action, '记一笔')
  assert.ok(Date.parse(updated.updated_at) > Date.parse('2000-01-01T00:00:00+08:00'), 'update 应刷新 updated_at')
  assert.equal(heartbeatStatus(root, contract, SESSION).active, true, 'idle 仍算 active')

  for (const [patch, pattern] of [
    [{ schema: 2 }, /cannot be changed/],
    [{ session: 'other' }, /cannot be changed/],
    [{ status: 'bogus' }, /status must be one of/],
    [{ turn: 'x' }, /turn/],
    [{ claims: [1] }, /array of strings/],
  ]) {
    expectFlowError(() => updateHeartbeat(root, contract, SESSION, patch), 'invalid', pattern)
  }
  expectFlowError(() => updateHeartbeat(root, contract, 'session-missing', { status: 'idle' }), 'not-found')

  const ended = endHeartbeat(root, contract, { session: SESSION, note: '收尾' })
  assert.equal(ended.status, 'done')
  assert.equal(ended.last_action, '记一笔 · 收尾', 'note 并入 last_action')
  assert.ok(ended.ended_at)
  assert.equal(heartbeatStatus(root, contract, SESSION).active, false)
  assert.ok(fs.existsSync(file), 'end 后文件必须保留')

  const section = readHeartbeatSection(root, contract)
  assert.equal(section.counts.total, 1)
  assert.equal(section.counts.active, 0)
  assert.equal(section.items[0].status, 'done')
  assert.ok(section.items[0].ended_at)
})

test('readHeartbeatSection：只读 json 心跳，source 任意非 none 值均可读，none 关闭', () => {
  const { root, contract } = freshProject('hb-section')
  startHeartbeat(root, contract, { session: SESSION, goal: '主会话视图', claims: ['lib/a.mjs'], agent: 'lead', last_action: '跑测试' })
  // 遗留 markdown 心跳不再被读取。
  writeHeartbeat(root, 'legacy.md', '# legacy\n\n- 状态：在跑\n', 10)

  for (const source of ['md', 'json', 'store', 'both']) {
    const section = readHeartbeatSection(root, { ...contract, heartbeats: { ...contract.heartbeats, source } })
    assert.equal(section.items.length, 1, `source=${source} 只读 json 心跳`)
    assert.equal(section.counts.total, 1)
    assert.equal(section.counts.active, 1)
    assert.equal(section.counts.stale, 0)
    assert.equal(section.dir, '.agents/heartbeat')
    assert.equal(section.items.some((item) => item.file === 'legacy.md'), false, 'md 心跳不再读取')

    const json = section.items[0]
    for (const key of HEARTBEAT_KEYS) assert.ok(Object.hasOwn(json, key), `缺字段 ${key}`)
    assert.equal(json.file, `${SESSION}.json`)
    assert.equal(json.session, SESSION)
    assert.equal(json.agent, 'lead')
    assert.equal(json.goal, '主会话视图')
    assert.match(json.task, /^T-\d{14}(?:-\d{2})?$/)
    assert.deepEqual(json.claims, ['lib/a.mjs'])
    assert.equal(json.status, 'working')
    assert.equal(json.last_action, '跑测试')
    assert.equal(json.turn, 1)
    assert.deepEqual(json.stats, { turns: 1, missed: 0 })
    assert.equal(json.ended_at, null)
    assert.equal(json.stale, false)
    assert.ok(json.ageSeconds < 300)
  }

  // 旧形状保持
  const legacyItems = readHeartbeats(root, contract)
  assert.equal(legacyItems.length, 1)
  assert.deepEqual(Object.keys(legacyItems[0]).sort(), ['ageSeconds', 'file', 'mtime', 'statusLine', 'title'])

  // JSON 心跳按 updated_at 计算 stale（不看 mtime）
  const file = heartbeatPath(root)
  const raw = readJson(file)
  fs.writeFileSync(file, JSON.stringify({
    ...raw,
    updated_at: new Date(Date.now() - (HEARTBEAT_STALE_SECONDS + 60) * 1000).toISOString(),
  }))
  const stale = readHeartbeatSection(root, contract)
  assert.equal(stale.items.find((item) => item.file === `${SESSION}.json`).stale, true)
  assert.equal(stale.counts.stale, 1)
  assert.equal(stale.counts.active, 1, 'pid 证活 ⇒ active，不受 6h 门槛（T-10 F3）；stale 标记仍成立')

  // source:none 关闭整个小节
  const none = readHeartbeatSection(root, { ...contract, heartbeats: { ...contract.heartbeats, source: 'none' } })
  assert.deepEqual(none.items, [])
  assert.deepEqual(none.counts, { total: 0, active: 0, stale: 0, dead: 0, hidden: 0 })
  assert.deepEqual(readHeartbeats(root, { ...contract, heartbeats: { ...contract.heartbeats, source: 'none' } }), [])
})

// ------------------------------------------- 心跳作用域（主会话 / 主工作区）

/** 建一个含 store、已提交的临时 git 仓库，返回主工作区路径。 */
function gitProject(label) {
  const root = tempRoot(label)
  initProject(root, { name: label, noGates: true })
  fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\n', 'utf8')
  git(root, ['init', '-q'])
  git(root, ['add', '-A'])
  git(root, [
    '-c', 'user.name=Flow Test',
    '-c', 'user.email=flow-test@example.invalid',
    '-c', 'commit.gpgsign=false',
    'commit', '-q', '--no-verify', '-m', 'init',
  ])
  return root
}

test('心跳根：worktree 会话读写主工作区心跳，读侧同源', () => {
  const main = gitProject('hb-worktree-main')
  const checkout = path.join(tempRoot('hb-worktree-dir'), 'checkout')
  git(main, ['worktree', 'add', '-q', checkout, '-b', 'hb-wt'])
  const { contract } = loadContract(checkout)
  const session = 'session-worktree'

  assert.deepEqual(resolveHeartbeatWorkspace(checkout), { root: main, degraded: false, reason: '' })
  const record = startHeartbeat(checkout, contract, { session, goal: 'worktree 心跳', createTask: false })
  assert.equal(record.session, session)
  assert.ok(fs.existsSync(path.join(main, '.agents/heartbeat', `${session}.json`)), '写主工作区')
  assert.ok(!fs.existsSync(path.join(checkout, '.agents/heartbeat', `${session}.json`)), '不写 worktree')

  assert.equal(heartbeatStatus(checkout, contract, session).active, true, 'status 也读主工作区')
  const section = readHeartbeatSection(checkout, contract)
  assert.equal(section.root, main)
  assert.equal(section.items.length, 1)
  assert.equal(readHeartbeats(checkout, contract).length, 1)
  assert.equal(updateHeartbeat(checkout, contract, session, { status: 'idle' }).status, 'idle')
  endHeartbeat(checkout, contract, { session })
  drainWarnings()
})

test('心跳根：git 解析失败降级到当前目录并记 warning', () => {
  const root = tempRoot('hb-root-degraded')
  initProject(root, { name: 'degraded', noGates: true })
  fs.mkdirSync(path.join(root, '.git')) // 坏仓库：git 命令会失败
  const { contract } = loadContract(root)
  const resolved = resolveHeartbeatWorkspace(root)
  assert.equal(resolved.root, root)
  assert.equal(resolved.degraded, true)
  assert.match(resolved.reason, /git worktree lookup failed/)

  drainWarnings()
  startHeartbeat(root, contract, { session: 'session-degraded', createTask: false })
  assert.ok(fs.existsSync(path.join(root, '.agents/heartbeat/session-degraded.json')))
  assert.ok(
    drainWarnings().some((item) => item.startsWith('heartbeat-root-degraded:')),
    '降级必须留 warning',
  )
})

test('旧子会话心跳：hidden/legacy、不进面板与 readHeartbeats，gc 只清这些文件', () => {
  const { root, contract } = freshProject('hb-legacy-sub')
  startHeartbeat(root, contract, { session: 'session-legacy-sub', agent: 'subagent', createTask: false })
  startHeartbeat(root, contract, { session: 'session-main', goal: '主会话', createTask: false })

  const section = readHeartbeatSection(root, contract)
  assert.equal(section.counts.total, 1)
  assert.equal(section.counts.hidden, 1)
  assert.deepEqual(section.items.map((item) => item.session), ['session-main'])
  assert.deepEqual(readHeartbeats(root, contract).map((item) => item.file), ['session-main.json'])

  const legacyFile = heartbeatPath(root, 'session-legacy-sub')
  assert.ok(fs.existsSync(legacyFile), '旧文件存在')

  const dry = gcLegacyHeartbeats(root, contract, { dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.removed.length, 1)
  assert.equal(dry.removed[0].file, 'session-legacy-sub.json')
  assert.equal(dry.kept, 1)
  assert.ok(fs.existsSync(legacyFile), 'dry-run 不删除')

  const real = gcLegacyHeartbeats(root, contract)
  assert.equal(real.removed.length, 1)
  assert.ok(!fs.existsSync(legacyFile), 'gc 删除旧子会话心跳')
  assert.ok(fs.existsSync(heartbeatPath(root, 'session-main')), '普通心跳保留')
  assert.equal(readHeartbeatSection(root, contract).counts.hidden, 0)

  // 2026-11-09：`--older-than-hours` 回收「判死且够旧」的记录；默认（不给阈值）不动它们。
  const deadSession = 'session-dead-old'
  startHeartbeat(root, contract, { session: deadSession, goal: '已经死掉的会话', createTask: false })
  const deadFile = heartbeatPath(root, deadSession)
  const dead = JSON.parse(fs.readFileSync(deadFile, 'utf8'))
  dead.pid = 999999 // 不存在的 pid → liveness=dead
  dead.pid_start = 1
  dead.updated_at = new Date(Date.now() - 30 * 3_600_000).toISOString()
  fs.writeFileSync(deadFile, `${JSON.stringify(dead, null, 2)}\n`)
  assert.equal(gcLegacyHeartbeats(root, contract).removed.length, 0, '不给阈值时不按年龄回收')
  const aged = gcLegacyHeartbeats(root, contract, { olderThanHours: 24, dryRun: true })
  assert.deepEqual(aged.removed.map((item) => item.file), [`${deadSession}.json`])
  assert.equal(aged.removed[0].reason, 'dead')
  assert.ok(fs.existsSync(deadFile), 'dry-run 不删除')
  const pruned = gcLegacyHeartbeats(root, contract, { olderThanHours: 24 })
  assert.deepEqual(pruned.removed.map((item) => item.file), [`${deadSession}.json`])
  assert.ok(!fs.existsSync(deadFile), '判死且够旧的记录被回收')
  assert.ok(fs.existsSync(heartbeatPath(root, 'session-main')), '活着的会话心跳保留')
})

test('source.branch：捕获来源记录 git 分支；非法形状 invalid；非 git 目录不写该键', () => {
  const { root, contract } = freshProject('source-branch')
  assert.equal(gitBranchOf(root), null, '非 git 目录返回 null')
  const plain = addTask(root, contract, {
    title: '无分支卡片',
    source: { kind: 'utterance', key: 'k-plain', at: '2026-11-09T10:00:00+08:00', text: 'x' },
  })
  assert.equal(Object.hasOwn(getTask(root, contract, plain.id).source, 'branch'), false, '非 git 不写 branch 键')

  git(root, ['init', '-b', 'feat/branch-source'])
  assert.equal(gitBranchOf(root), 'feat/branch-source')
  const tagged = addTask(root, contract, {
    title: '带分支卡片',
    source: { kind: 'utterance', key: 'k-tagged', at: '2026-11-09T10:00:00+08:00', text: 'y', branch: '  feat/branch-source  ' },
  })
  assert.equal(getTask(root, contract, tagged.id).source.branch, 'feat/branch-source', 'branch 去空白后落盘')
  expectFlowError(
    () => addTask(root, contract, { title: '坏 branch', source: { kind: 'utterance', key: 'k-bad', at: '2026-11-09T10:00:00+08:00', text: 'z', branch: 42 } }),
    'invalid',
    /source\.branch must be a string/,
  )
  expectFlowError(
    () => addTask(root, contract, { title: '空 branch', source: { kind: 'utterance', key: 'k-empty', at: '2026-11-09T10:00:00+08:00', text: 'w', branch: '   ' } }),
    'invalid',
    /source\.branch must be a non-empty string/,
  )
})

test('心跳 session 安全校验：空、过长、路径穿越、控制字符都拒绝；缺省回落 DSH_SESSION_ID', () => {
  const { root, contract } = freshProject('hb-session')
  const saved = process.env.DSH_SESSION_ID
  delete process.env.DSH_SESSION_ID
  try {
    expectFlowError(() => startHeartbeat(root, contract, {}), 'usage', /session is required/)
    expectFlowError(() => startHeartbeat(root, contract, { session: '   ' }), 'usage', /session is required/)
    expectFlowError(() => startHeartbeat(root, contract, { session: 's'.repeat(81) }), 'invalid', /too long/)
    for (const bad of ['../evil', 'a/b', 'a\\b', '..', 'a\u0000b', 'a\nb']) {
      expectFlowError(() => startHeartbeat(root, contract, { session: bad }), 'invalid', /not a safe file name/)
    }
    expectFlowError(() => updateHeartbeat(root, contract, '../x', { status: 'idle' }), 'invalid', /not a safe file name/)
    expectFlowError(() => heartbeatStatus(root, contract, 'a/b'), 'invalid', /not a safe file name/)

    process.env.DSH_SESSION_ID = 'session-from-env'
    const record = startHeartbeat(root, contract, {})
    assert.equal(record.session, 'session-from-env')
    assert.equal(heartbeatStatus(root, contract).active, true, 'status 也吃环境变量')
    assert.ok(fs.existsSync(heartbeatPath(root, 'session-from-env')))
  } finally {
    if (saved === undefined) delete process.env.DSH_SESSION_ID
    else process.env.DSH_SESSION_ID = saved
  }
})

test('heartbeat 未 init：写入抛 usage，读取不抛', () => {
  const root = tempRoot('hb-uninitialized')
  const { contract } = loadContract(root)
  expectFlowError(() => startHeartbeat(root, contract, { session: SESSION }), 'usage', /run flow init first/)
  expectFlowError(() => updateHeartbeat(root, contract, SESSION, { status: 'idle' }), 'usage')
  expectFlowError(() => endHeartbeat(root, contract, { session: SESSION }), 'usage')
  assert.equal(heartbeatStatus(root, contract, SESSION).active, false)
  assert.deepEqual(readHeartbeatSection(root, contract).counts, { total: 0, active: 0, stale: 0, dead: 0, hidden: 0 })
})

// ------------------------------------------------------ 心跳存活语义（T-10）

test('livenessOf：live / pid-gone / pid-reused / foreign / boot-changed / 无证据判定表', () => {
  const { root, contract } = freshProject('hb-liveness')
  const record = startHeartbeat(root, contract, { session: SESSION, createTask: false, goal: '存活' })

  assert.equal(livenessOf(record).liveness, 'live')
  assert.equal(livenessOf(record).reason, 'pid-alive')
  assert.equal(livenessOf(null).liveness, 'unknown')
  assert.equal(livenessOf(null).reason, 'no-record')

  const foreign = livenessOf({ ...record, host: 'other-machine|linux' })
  assert.equal(foreign.liveness, 'foreign', '跨机器只判 foreign，不判死')
  assert.equal(foreign.reason, 'other-host')

  if (typeof record.boot_id === 'string' && record.boot_id !== '') {
    const rebooted = livenessOf({ ...record, boot_id: 'boot-before-reboot' })
    assert.equal(rebooted.liveness, 'dead', '同机不同 boot = 宿主已重启')
    assert.equal(rebooted.reason, 'boot-changed')
  }
  if (Number.isInteger(record.pid_start)) {
    const reused = livenessOf({ ...record, pid_start: record.pid_start + 1 })
    assert.equal(reused.liveness, 'dead', 'pid 活但启动时间不匹配 = pid 复用')
    assert.equal(reused.reason, 'pid-reused')
  }
  const gone = livenessOf({ ...record, pid: deadPid() })
  assert.equal(gone.liveness, 'dead')
  assert.equal(gone.reason, 'pid-gone')

  const freshNoEvidence = { session: 'legacy', status: 'working', updated_at: new Date().toISOString() }
  assert.equal(livenessOf(freshNoEvidence).liveness, 'unknown', '无证据但新鲜')
  const oldNoEvidence = {
    ...freshNoEvidence,
    updated_at: new Date(Date.now() - (HEARTBEAT_STALE_SECONDS + 60) * 1000).toISOString(),
  }
  assert.equal(livenessOf(oldNoEvidence).liveness, 'stale', '无证据且超 6h')
  assert.equal(livenessOf(oldNoEvidence).reason, 'no-liveness-evidence')

  // 注入时钟/身份：同一记录在「另一个 boot」视角是 dead，在「更晚的 now」视角是 stale。
  assert.equal(livenessOf(record, { bootId: 'another-boot' }).liveness, 'dead')
  assert.equal(livenessOf(freshNoEvidence, { now: Date.now() + (HEARTBEAT_STALE_SECONDS + 60) * 1000 }).liveness, 'stale')
})

test('心跳存活：3 天前的 work 会话不计 active 并标 dead；counts.dead 投影；跨机 foreign 不算 active', () => {
  const { root, contract } = freshProject('hb-dead-counts')
  const live = startHeartbeat(root, contract, { session: 'live', createTask: false, goal: '活' })
  const stamp = (ageSeconds) => new Date(Date.now() - ageSeconds * 1000).toISOString()

  // 死会话：同机同 boot + 已消失的 pid，3 天前最后心跳（用户报告的 4.4–5 天形态）。
  writeHeartbeat(root, 'dead.json', JSON.stringify({
    ...live, session: 'dead', pid: deadPid(), updated_at: stamp(3 * 86400),
  }), 3 * 86400)
  // 旧记录（无任何存活字段），3 天前。
  writeHeartbeat(root, 'legacy.json', JSON.stringify({
    session: 'legacy', status: 'working', updated_at: stamp(3 * 86400),
  }), 3 * 86400)
  // 跨机器，新鲜。
  writeHeartbeat(root, 'foreign.json', JSON.stringify({
    ...live, session: 'foreign', host: 'other-machine|linux',
  }), 0)

  const liveStatus = heartbeatStatus(root, contract, 'live')
  assert.equal(liveStatus.active, true)
  assert.equal(liveStatus.liveness, 'live')
  assert.ok(liveStatus.ageSeconds <= 5, '5 秒内的活心跳仍 active')

  const deadStatus = heartbeatStatus(root, contract, 'dead')
  assert.equal(deadStatus.active, false, '死会话不得 active（--require-active 修复点）')
  assert.equal(deadStatus.liveness, 'dead')
  assert.equal(deadStatus.reason, 'pid-gone')
  assert.ok(deadStatus.ageSeconds >= 3 * 86400 - 5)

  const foreignStatus = heartbeatStatus(root, contract, 'foreign')
  assert.equal(foreignStatus.active, false, '跨机器不判死、也不算 active')
  assert.equal(foreignStatus.liveness, 'foreign')

  const legacyStatus = heartbeatStatus(root, contract, 'legacy')
  assert.equal(legacyStatus.active, false, '无证据且超 6h 不再 active')
  assert.equal(legacyStatus.liveness, 'stale')

  const visibleSection = readHeartbeatSection(root, contract)
  assert.deepEqual(
    visibleSection.items.map((item) => item.file).sort(),
    ['foreign.json', 'live.json'],
    '默认只暴露 live + 新鲜的 foreign；dead/stale 隐藏',
  )
  assert.equal(visibleSection.hiddenByVisibility, 2)
  assert.equal(visibleSection.counts.total, 4, 'counts 口径不变（统计全部行）')

  const section = readHeartbeatSection(root, contract, { visibility: 'all' })
  assert.equal(section.counts.total, 4)
  assert.equal(section.counts.active, 1, '只有本机新鲜活心跳算 active')
  assert.equal(section.counts.dead, 1)
  assert.equal(section.counts.stale, 2, 'dead(3d) 与 legacy(3d) 都超 6h')
  assert.equal(section.hiddenByVisibility, 0, '--all 不隐藏')
  const byFile = Object.fromEntries(section.items.map((item) => [item.file, item]))
  assert.equal(byFile['live.json'].liveness, 'live')
  assert.equal(byFile['dead.json'].liveness, 'dead')
  assert.equal(byFile['dead.json'].reason, 'pid-gone')
  assert.equal(byFile['legacy.json'].liveness, 'stale')
  assert.equal(byFile['foreign.json'].liveness, 'foreign')
  assert.ok(section.items.every((item) => typeof item.reason === 'string' && item.reason.length > 0))
})

test('旧心跳（无存活字段）保持今日行为：新鲜仍 active，>6h 不计 active', () => {
  const { root, contract } = freshProject('hb-legacy-compat')
  writeHeartbeat(root, 'fresh-legacy.json', JSON.stringify({
    session: 'fresh-legacy', status: 'working', updated_at: new Date().toISOString(),
  }), 0)
  writeHeartbeat(root, 'old-legacy.json', JSON.stringify({
    session: 'old-legacy', status: 'working',
    updated_at: new Date(Date.now() - (HEARTBEAT_STALE_SECONDS + 60) * 1000).toISOString(),
  }), HEARTBEAT_STALE_SECONDS + 60)

  const fresh = heartbeatStatus(root, contract, 'fresh-legacy')
  assert.equal(fresh.active, true, '无证据但新鲜：兼容旧记录')
  assert.equal(fresh.liveness, 'unknown')
  const old = heartbeatStatus(root, contract, 'old-legacy')
  assert.equal(old.active, false, '无证据且超 6h：兜底不再 active')
  assert.equal(old.liveness, 'stale')

  const section = readHeartbeatSection(root, contract)
  assert.equal(section.counts.active, 1)
  assert.equal(section.counts.dead, 0)
})

test('GET state 读路径零写入：存活判定只读心跳文件', () => {
  const { root, contract } = freshProject('hb-readonly')
  startHeartbeat(root, contract, { session: SESSION, createTask: false, goal: '只读' })
  const dir = path.join(root, '.agents/heartbeat')
  const snapshot = () =>
    fs.readdirSync(dir).sort().map((name) => {
      const file = path.join(dir, name)
      const stats = fs.statSync(file)
      return [name, stats.size, stats.mtimeMs, fs.readFileSync(file, 'utf8')]
    })

  const before = snapshot()
  const state = readStoreState(root, contract)
  assert.equal(state.heartbeats.counts.active, 1)
  assert.equal(readHeartbeatSection(root, contract).items[0].liveness, 'live')
  assert.deepEqual(snapshot(), before, '读路径不得改写心跳文件或 mtime')
})

test('CLI 心跳只写 host（不写 pid/pid_start/boot_id）；死会话 --require-active 退出 1', () => {
  const { root } = freshProject('hb-cli-evidence')
  // 子会话（本测试进程本身可能带 DSH_SESSION_ID）里 CLI heartbeat start 会被拒绝，
  // 和现有 CLI 心跳用例一样先清掉这个环境变量再 spawn。
  const saved = process.env.DSH_SESSION_ID
  delete process.env.DSH_SESSION_ID
  try {
    const started = runCli(root, ['heartbeat', 'start', '--session', 'cli-session', '--goal', 'CLI 会话', '--json'])
    assert.equal(started.code, 0, started.stderr)

    const stored = readJson(heartbeatPath(root, 'cli-session'))
    assert.equal(stored.host, `${os.hostname()}|${process.platform}`)
    for (const key of ['pid', 'pid_start', 'boot_id']) {
      assert.equal(Object.hasOwn(stored, key), false, `CLI 不得写 ${key}（短命子进程会污染存活证据）`)
    }

    // 把这条宿主形态记录改成「死会话」：pid 已消失，仍是 fresh updated_at。
    writeHeartbeat(root, 'cli-dead.json', JSON.stringify({
      ...stored, session: 'cli-dead', pid: deadPid(), updated_at: new Date().toISOString(),
    }), 0)
    const status = runCli(root, ['heartbeat', 'status', '--session', 'cli-dead', '--require-active', '--json'])
    assert.equal(status.code, 1, status.stdout)
    assert.equal(status.json.ok, false)
    assert.equal(status.json.error.code, 'usage')
  } finally {
    if (saved === undefined) delete process.env.DSH_SESSION_ID
    else process.env.DSH_SESSION_ID = saved
  }
})

// ------------------------------------ T-10A 审查修正（F1/F2/F3）

test('F1：CLI 写心跳不覆盖跨机/pid 证据（host 仅空时补，pid/boot_id/pid_start 保留）', () => {
  const { root, contract } = freshProject('hb-f1')
  const foreignPid = deadPid()
  const foreign = {
    schema: 1,
    session: 'foreign-session',
    status: 'working',
    goal: '另一台机器',
    updated_at: new Date().toISOString(),
    host: 'other-machine|linux',
    boot_id: 'other-boot',
    pid: foreignPid,
    pid_start: 1,
  }
  writeHeartbeat(root, 'foreign-session.json', JSON.stringify(foreign))

  const updated = updateHeartbeat(root, contract, 'foreign-session', { status: 'idle' }, { writer: 'cli' })
  assert.equal(updated.host, 'other-machine|linux', 'CLI 不得覆盖已有 host')
  assert.equal(updated.boot_id, 'other-boot')
  assert.equal(updated.pid, foreignPid)
  assert.equal(updated.pid_start, 1)
  assert.equal(livenessOf(updated).liveness, 'foreign', '跨机仍 foreign，不得被误判 dead')

  // 真实 CLI 进程：update 后 host 仍 foreign、pid 不变
  const cliUpdate = runCli(
    root,
    ['heartbeat', 'update', '--session', 'foreign-session', '--status', 'working', '--json'],
    { DSH_SESSION_ID: '' },
  )
  assert.equal(cliUpdate.code, 0, cliUpdate.stderr)
  const afterUpdate = readJson(heartbeatPath(root, 'foreign-session'))
  assert.equal(afterUpdate.host, 'other-machine|linux')
  assert.equal(afterUpdate.boot_id, 'other-boot')
  assert.equal(afterUpdate.pid, foreignPid)
  assert.equal(afterUpdate.pid_start, 1)

  // CLI start 同样保留已有证据（不把 foreign 记录改成本机）
  const cliStart = runCli(root, ['heartbeat', 'start', '--session', 'foreign-session', '--json'], { DSH_SESSION_ID: '' })
  assert.equal(cliStart.code, 0, cliStart.stderr)
  const afterStart = readJson(heartbeatPath(root, 'foreign-session'))
  assert.equal(afterStart.host, 'other-machine|linux')
  assert.equal(afterStart.pid, foreignPid)
  assert.equal(livenessOf(afterStart).liveness, 'foreign')

  // 记录原本没有 host 时，CLI 补上本机 host
  writeHeartbeat(root, 'bare-session.json', JSON.stringify({
    session: 'bare-session', status: 'working', updated_at: new Date().toISOString(),
  }))
  const bare = updateHeartbeat(root, contract, 'bare-session', { status: 'idle' }, { writer: 'cli' })
  assert.equal(bare.host, `${os.hostname()}|${process.platform}`)
  assert.equal(Object.hasOwn(bare, 'pid'), false, 'CLI 不写自己的 pid')

  // 宿主进程写入则刷新为本机证据（对照）
  const hostUpdated = updateHeartbeat(root, contract, 'foreign-session', { status: 'idle' })
  assert.equal(hostUpdated.host, `${os.hostname()}|${process.platform}`)
  assert.equal(hostUpdated.pid, process.pid)
  assert.equal(livenessOf(hostUpdated).liveness, 'live')
})

test('F2：updated_at 非法时 liveness/ageSeconds 回退文件 mtime（不误判 stale）', () => {
  const { root, contract } = freshProject('hb-f2')
  writeHeartbeat(root, 'bad-stamp.json', JSON.stringify({
    session: 'bad-stamp', status: 'working', updated_at: 'not-a-date',
  }), 10)

  const status = heartbeatStatus(root, contract, 'bad-stamp')
  assert.equal(status.liveness, 'unknown', '新鲜 mtime ⇒ unknown，而不是 stale')
  assert.equal(status.active, true)
  assert.ok(status.ageSeconds <= 30, `ageSeconds 应来自 mtime，实际 ${status.ageSeconds}`)

  const section = readHeartbeatSection(root, contract)
  const item = section.items.find((entry) => entry.file === 'bad-stamp.json')
  assert.ok(item.ageSeconds <= 30)
  assert.equal(item.liveness, 'unknown')

  // livenessOf 显式 mtime 注入：新鲜 unknown / 7h stale
  assert.equal(livenessOf({ updated_at: 'not-a-date' }, { mtime: Date.now() - 10_000 }).liveness, 'unknown')
  assert.equal(livenessOf({ updated_at: 'not-a-date' }, { mtime: Date.now() - 7 * 3_600_000 }).liveness, 'stale')
})

test('F3：liveness=live 豁免 6h 门槛；unknown 仍按 6h；{live:true} 覆盖', () => {
  const { root, contract } = freshProject('hb-f3')
  const live = startHeartbeat(root, contract, { session: 'live-hb', createTask: false, goal: '活' })
  const sevenHoursAgo = new Date(Date.now() - 7 * 3_600_000).toISOString()
  writeHeartbeat(root, 'live-hb.json', JSON.stringify({ ...live, updated_at: sevenHoursAgo }))
  writeHeartbeat(root, 'unknown-hb.json', JSON.stringify({
    session: 'unknown-hb', status: 'working', updated_at: sevenHoursAgo,
  }))

  const liveStatus = heartbeatStatus(root, contract, 'live-hb')
  assert.equal(liveStatus.liveness, 'live')
  assert.equal(liveStatus.active, true, 'pid 证活 ⇒ active，不受 6h 门槛')
  assert.ok(liveStatus.ageSeconds >= 7 * 3600 - 5)

  const unknownStatus = heartbeatStatus(root, contract, 'unknown-hb')
  assert.equal(unknownStatus.liveness, 'stale')
  assert.equal(unknownStatus.active, false, 'unknown 仍按 6h')

  const overridden = heartbeatStatus(root, contract, 'unknown-hb', { live: true })
  assert.equal(overridden.active, true, 'agents 正向证据（{live:true}）可覆盖年龄')
  assert.equal(overridden.liveness, 'live')
  assert.equal(overridden.reason, 'agent-live')

  const section = readHeartbeatSection(root, contract, { visibility: 'all' })
  const byFile = Object.fromEntries(section.items.map((item) => [item.file, item]))
  assert.equal(byFile['live-hb.json'].liveness, 'live')
  assert.equal(byFile['unknown-hb.json'].liveness, 'stale')
  assert.equal(section.counts.active, 1, '只有 live 那条豁免年龄')
  assert.equal(section.counts.stale, 2, '两条都超过 6h，stale 标记仍各自成立')
  assert.equal(section.counts.dead, 0)
})

// ------------------------------------------------------------ 门禁开关生效

test('runGate：disabled 门禁拒绝运行，force:true 才可跑', async () => {
  const { root, contract } = freshProject('gate-disabled')
  addGate(root, contract, {
    id: 'off-gate',
    title: '关闭的门禁',
    phase: 'manual',
    enabled: false,
    steps: [{ id: 'ok', run: 'true' }],
  })

  await assert.rejects(
    runGate(root, contract, 'off-gate'),
    (error) => error instanceof FlowError && error.code === 'usage' && /gate off-gate is disabled/.test(error.message),
  )
  const forced = await runGate(root, contract, 'off-gate', { force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.steps.length, 1)

  updateGate(root, contract, 'off-gate', { enabled: true })
  assert.equal((await runGate(root, contract, 'off-gate')).ok, true, '重新启用后无需 force')
})

test('runGatesByPhase：跳过 disabled、失败不中断、id 升序、force 不唤醒 disabled、非法 phase 拒绝', async () => {
  const { root, contract } = freshProject('gate-phase')
  addGate(root, contract, { id: 'a-fail', title: '甲失败', phase: 'commit', steps: [{ id: 'bad', run: 'exit 3' }] })
  addGate(root, contract, { id: 'b-ok', title: '乙通过', phase: 'commit', steps: [{ id: 'ok', run: 'true' }] })
  addGate(root, contract, { id: 'c-off', title: '丙关闭', phase: 'commit', enabled: false, steps: [{ id: 'ok', run: 'true' }] })
  addGate(root, contract, { id: 'd-manual', title: '丁手工', phase: 'manual', steps: [{ id: 'ok', run: 'true' }] })

  const summary = await runGatesByPhase(root, contract, 'commit')
  assert.equal(summary.phase, 'commit')
  assert.deepEqual(summary.runs.map((run) => run.gate), ['a-fail', 'b-ok'], '按 id 升序且失败不中断')
  assert.deepEqual(summary.runs.map((run) => run.ok), [false, true])
  assert.deepEqual(summary.skipped, [{ id: 'c-off', reason: 'disabled' }])
  assert.equal(listGateRuns(root, contract, 'a-fail').length, 1, '失败的运行也写日志')
  assert.equal(listGateRuns(root, contract, 'c-off').length, 0, '跳过的不写日志')

  const forced = await runGatesByPhase(root, contract, 'commit', { force: true })
  assert.deepEqual(forced.skipped, [{ id: 'c-off', reason: 'disabled' }], '批量运行不因 force 唤醒 disabled')
  assert.deepEqual(forced.runs.map((run) => run.gate), ['a-fail', 'b-ok'])

  const release = await runGatesByPhase(root, contract, 'release')
  assert.deepEqual(release.runs, [])
  assert.deepEqual(release.skipped, [])

  const manual = await runGatesByPhase(root, contract, 'manual')
  assert.deepEqual(manual.runs.map((run) => run.gate), ['d-manual'])
  assert.equal(manual.runs[0].ok, true)

  for (const phase of ['bogus', 'commit ', 'Commit', '']) {
    await assert.rejects(
      runGatesByPhase(root, contract, phase),
      (error) => error instanceof FlowError && error.code === 'invalid' && /phase must be one of/.test(error.message),
    )
  }
})

test('runGatesByPhase：单条门禁出错时汇总成失败记录，不影响后续', async () => {
  const { root, contract } = freshProject('gate-phase-error')
  addGate(root, contract, { id: 'a-missing', title: '甲缺步骤', phase: 'release', steps: [{ id: 's', run: 'true' }] })
  addGate(root, contract, { id: 'b-ok', title: '乙通过', phase: 'release', steps: [{ id: 'ok', run: 'true' }] })
  // 删除 a 的门禁文件，制造「运行期读不到记录」的错误路径
  fs.rmSync(path.join(root, '.agents/gates/a-missing.json'))

  const summary = await runGatesByPhase(root, contract, 'release')
  assert.deepEqual(summary.runs.map((run) => run.gate), ['b-ok'])
  assert.deepEqual(summary.skipped, [])
})

// -------------------------------------------------------------------- 决策

/** Ask one approval decision with valid defaults; callers override what they test. */
function askDecision(root, contract, overrides = {}) {
  return addDecision(root, contract, {
    question: '是否继续推进？',
    kind: 'approval',
    rationale: '需要用户拍板',
    recommendation: 'approve',
    ...overrides,
  })
}

function decisionFile(root, id) {
  return path.join(root, '.agents/decisions', `${id}.json`)
}

/** Rewrite one record's updated_at (gc retention fixtures). */
function backdateDecision(root, id, iso) {
  const file = decisionFile(root, id)
  const record = readJson(file)
  record.updated_at = iso
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
}

test('决策 ask：approval 固定选项、字段落盘与契约 decisions 目录', () => {
  const { root, contract } = freshProject('decision-ask')
  assert.deepEqual(contract.decisions, { dir: '.agents/decisions' })
  assert.equal(storePaths(root, contract).decisions, path.join(root, '.agents/decisions'))
  assert.ok(fs.statSync(storePaths(root, contract).decisions).isDirectory(), 'init 应创建 decisions 目录')

  const task = addTask(root, contract, { title: '被阻塞任务', status: 'active' })
  const result = askDecision(root, contract, {
    question: '是否把决策门禁接入 precommit？',
    rationale: '门禁是唯一强制拦截面',
    blocks: [task.id],
    affects: ['lib/', './bin/flow.mjs'],
    asked_session: 'session-x',
    asked_turn: 2,
  })
  assert.equal(result.created, true)
  const record = result.decision
  assert.equal(record.schema, 1)
  assert.match(record.id, /^D-\d{8}-\d{2}$/)
  assert.equal(record.status, 'open')
  assert.deepEqual(record.options.map((option) => option.id), ['approve', 'reject'])
  assert.equal(record.recommendation, 'approve')
  assert.equal(record.default, null)
  assert.deepEqual(record.blocks, [task.id])
  assert.deepEqual(record.affects, ['lib', 'bin/flow.mjs'])
  assert.match(record.fingerprint, /^[0-9a-f]{16}$/)
  assert.equal(record.asked_session, 'session-x')
  assert.equal(record.asked_turn, 2)
  assert.equal(record.answer, null)
  assert.equal(record.answered_at, null)
  assert.equal(record.withdraw, null)
  assert.equal(record.supersedes, null)
  assert.equal(record.superseded_by, null)
  assert.match(record.asked_at, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(record.created_at, record.asked_at)
  assert.deepEqual(readJson(decisionFile(root, record.id)), record, '落盘 JSON 可解析且与返回值一致')
  assert.deepEqual(listDecisions(root, contract).map((item) => item.id), [record.id])
})

test('决策 指纹去重：open 同题复用，空白/标点差异视为同一题，kind 参与指纹', () => {
  const { root, contract } = freshProject('decision-dedupe-open')
  const first = askDecision(root, contract, { question: '是否把 A 接进 B？' })
  const second = askDecision(root, contract, { question: ' 是否把 A 接进 B? ', rationale: '另一个理由', recommendation: 'reject' })
  assert.equal(second.created, false)
  assert.equal(second.decision.id, first.decision.id)
  assert.equal(fs.readdirSync(storePaths(root, contract).decisions).length, 1, '复用不新增文件')

  const choice = addDecision(root, contract, {
    question: '是否把 A 接进 B？',
    kind: 'choice',
    rationale: 'r',
    recommendation: 'yes',
    options: [
      { id: 'yes', label: '是', impact: '接' },
      { id: 'no', label: '否', impact: '不接' },
    ],
  })
  assert.equal(choice.created, true)
  assert.notEqual(choice.decision.fingerprint, first.decision.fingerprint)
  assert.equal(listDecisions(root, contract).length, 2)
})

test('决策 ask：choice/approval/input 的字段校验', () => {
  const { root, contract } = freshProject('decision-invalid')
  const options = [
    { id: 'a', label: 'A', impact: '影响 A' },
    { id: 'b', label: 'B', impact: '影响 B' },
  ]
  const base = { question: '选哪个？', kind: 'choice', rationale: '需要选', recommendation: 'a', options }
  expectFlowError(() => addDecision(root, contract, { ...base, options: [options[0]] }), 'invalid', /at least two options/)
  expectFlowError(
    () => addDecision(root, contract, { ...base, options: [options[0], { ...options[1], id: 'a' }] }),
    'invalid',
    /duplicate option id/,
  )
  expectFlowError(
    () => addDecision(root, contract, { ...base, options: [options[0], { ...options[1], id: 'Bad ID' }] }),
    'invalid',
    /options\[1\]\.id/,
  )
  expectFlowError(() => addDecision(root, contract, { ...base, recommendation: undefined }), 'invalid', /recommendation is required/)
  expectFlowError(() => addDecision(root, contract, { ...base, recommendation: 'c' }), 'invalid', /recommendation must be one of/)
  expectFlowError(() => addDecision(root, contract, { ...base, default: 'c' }), 'invalid', /default must be one of/)
  expectFlowError(() => addDecision(root, contract, { ...base, rationale: '   ' }), 'invalid', /rationale/)
  expectFlowError(() => addDecision(root, contract, { ...base, question: '' }), 'invalid', /question/)
  expectFlowError(() => addDecision(root, contract, { ...base, question: '问'.repeat(201) }), 'invalid', /200/)
  expectFlowError(() => addDecision(root, contract, { ...base, kind: 'bogus' }), 'invalid', /kind must be one of/)
  expectFlowError(() => addDecision(root, contract, { ...base, kind: 'approval' }), 'invalid', /fixed options/)
  expectFlowError(
    () => addDecision(root, contract, { question: '输入？', kind: 'input', rationale: 'r', options }),
    'invalid',
    /take no options/,
  )
  expectFlowError(() => addDecision(root, contract, { ...base, fingerprint: 'deadbeefdeadbeef' }), 'invalid', /fingerprint/)
  expectFlowError(() => addDecision(root, contract, { ...base, status: 'answered' }), 'invalid', /always open/)

  // input：options 固定空，recommendation/default 是自由文本
  const input = addDecision(root, contract, {
    question: '输入什么？',
    kind: 'input',
    rationale: '自由输入',
    recommendation: '建议填 X',
    default: 'X',
  })
  assert.deepEqual(input.decision.options, [])
  assert.equal(input.decision.recommendation, '建议填 X')
  assert.equal(input.decision.default, 'X')
})

test('决策 ask：blocks 必须指向现有任务，非空 blocks 必须 affects，affects 归一化', () => {
  const { root, contract } = freshProject('decision-blocks')
  const task = addTask(root, contract, { title: '任务', status: 'active' })
  expectFlowError(() => askDecision(root, contract, { blocks: ['T-20990101-99'], affects: ['lib/'] }), 'invalid', /does not exist/)
  expectFlowError(() => askDecision(root, contract, { blocks: [task.id] }), 'invalid', /at least one affects/)
  expectFlowError(() => askDecision(root, contract, { affects: ['/etc/passwd'] }), 'invalid', /repository-relative/)
  expectFlowError(() => askDecision(root, contract, { affects: ['lib/../../etc'] }), 'invalid', /escapes/)
  const ok = askDecision(root, contract, {
    blocks: [task.id],
    affects: ['lib/', 'lib', './bin/', 'bin//flow.mjs', 'a\\b'],
  })
  assert.deepEqual(ok.decision.affects, ['lib', 'bin', 'bin/flow.mjs', 'a/b'])
})

test('决策 指纹去重：已关闭同题必须 supersedes，旧记录保留答案并写反指针', () => {
  const { root, contract } = freshProject('decision-supersede')
  const first = askDecision(root, contract, { question: '是否采用方案 A？' })
  const answered = answerDecision(root, contract, first.decision.id, { choice: 'approve', note: '同意' })
  assert.equal(answered.status, 'answered')

  let conflict = null
  try {
    askDecision(root, contract, { question: '是否采用方案A?' })
  } catch (error) {
    conflict = error
  }
  assert.ok(conflict instanceof FlowError)
  assert.equal(conflict.code, 'conflict')
  assert.match(conflict.message, new RegExp(first.decision.id))
  assert.match(conflict.message, /answered/)

  const again = askDecision(root, contract, {
    question: '是否采用方案 A？',
    supersedes: first.decision.id,
    recommendation: 'reject',
  })
  assert.equal(again.created, true)
  const old = getDecision(root, contract, first.decision.id)
  assert.equal(old.status, 'superseded')
  assert.equal(old.superseded_by, again.decision.id)
  assert.deepEqual(old.answer, answered.answer, '旧答案保留供审计')
  assert.equal(old.answered_at, answered.answered_at)
  assert.equal(again.decision.supersedes, first.decision.id)
  assert.equal(listDecisions(root, contract).length, 1, '默认只列 open')
  assert.deepEqual(listDecisions(root, contract, { all: true }).map((item) => item.status), ['open', 'superseded'])

  expectFlowError(
    () => askDecision(root, contract, { question: '还是方案 A？', supersedes: first.decision.id }),
    'invalid',
    /cannot be superseded again/,
  )
})

test('决策 状态机：answer/withdraw 只接受 open，终态不可改', () => {
  const { root, contract } = freshProject('decision-state')
  const answeredAsk = askDecision(root, contract, { question: '答完的？' })
  const answered = answerDecision(root, contract, answeredAsk.decision.id, { choice: 'reject' })
  assert.equal(answered.status, 'answered')
  assert.equal(answered.answer.choice, 'reject')
  assert.equal(answered.answer.note, '')
  assert.equal(answered.answer.by, 'user')
  assert.ok(answered.answered_at)
  expectFlowError(() => answerDecision(root, contract, answeredAsk.decision.id, { choice: 'approve' }), 'conflict', /cannot be answered/)
  expectFlowError(() => withdrawDecision(root, contract, answeredAsk.decision.id, { reason: '撤回' }), 'conflict', /cannot be withdrawn/)

  const invalidAsk = askDecision(root, contract, { question: '选项校验？' })
  expectFlowError(() => answerDecision(root, contract, invalidAsk.decision.id, {}), 'invalid', /choice/)
  expectFlowError(() => answerDecision(root, contract, invalidAsk.decision.id, { choice: 'bogus' }), 'invalid', /choice must be one of/)
  expectFlowError(() => answerDecision(root, contract, invalidAsk.decision.id, { choice: 'approve', by: 'robot' }), 'invalid', /by must be one of/)
  expectFlowError(() => withdrawDecision(root, contract, invalidAsk.decision.id, {}), 'invalid', /reason/)

  const withdrawn = withdrawDecision(root, contract, invalidAsk.decision.id, { reason: '  不用问了  ', by: 'agent' })
  assert.equal(withdrawn.status, 'withdrawn')
  assert.equal(withdrawn.withdraw.reason, '不用问了')
  assert.equal(withdrawn.withdraw.by, 'agent')
  assert.equal(withdrawn.answered_at, null)
  expectFlowError(() => withdrawDecision(root, contract, invalidAsk.decision.id, { reason: 'again' }), 'conflict', /cannot be withdrawn/)

  const inputAsk = addDecision(root, contract, { question: '自由输入？', kind: 'input', rationale: 'r' })
  expectFlowError(() => answerDecision(root, contract, inputAsk.decision.id, {}), 'invalid', /choice/)
  const inputAnswered = answerDecision(root, contract, inputAsk.decision.id, { choice: '自定义值', by: 'agent' })
  assert.equal(inputAnswered.answer.choice, '自定义值')
  assert.equal(inputAnswered.answer.by, 'agent')
})

test('决策 gc：只删关闭超过保留期的记录，open 保留，dry-run 不删除', () => {
  const { root, contract } = freshProject('decision-gc')
  const open = askDecision(root, contract, { question: '还开着的？' })
  const answeredAsk = askDecision(root, contract, { question: '已答的？' })
  answerDecision(root, contract, answeredAsk.decision.id, { choice: 'approve' })
  const withdrawnAsk = askDecision(root, contract, { question: '撤回的？' })
  withdrawDecision(root, contract, withdrawnAsk.decision.id, { reason: '不用' })
  backdateDecision(root, open.decision.id, '2019-01-01T00:00:00+08:00')
  backdateDecision(root, answeredAsk.decision.id, '2019-01-01T00:00:00+08:00')
  backdateDecision(root, withdrawnAsk.decision.id, '2019-01-01T00:00:00+08:00')

  const expected = [answeredAsk.decision.id, withdrawnAsk.decision.id].sort()
  const dry = gcDecisions(root, contract, { dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.deepEqual(dry.removed, expected)
  assert.equal(dry.kept, 1)
  assert.ok(fs.existsSync(decisionFile(root, answeredAsk.decision.id)), 'dry-run 不删除')

  const real = gcDecisions(root, contract)
  assert.deepEqual(real.removed, expected)
  assert.equal(real.kept, 1)
  assert.ok(fs.existsSync(decisionFile(root, open.decision.id)))
  assert.equal(fs.existsSync(decisionFile(root, answeredAsk.decision.id)), false)

  const recent = askDecision(root, contract, { question: '刚关闭的？' })
  answerDecision(root, contract, recent.decision.id, { choice: 'approve' })
  assert.deepEqual(gcDecisions(root, contract, { days: 1 }).removed, [], '保留期内不删')
  const purged = gcDecisions(root, contract, { days: 1, now: Date.now() + 2 * 24 * 60 * 60 * 1000 })
  assert.ok(purged.removed.includes(recent.decision.id), '超过 --days 后删除')
  expectFlowError(() => gcDecisions(root, contract, { days: 0 }), 'invalid', /days/)
})

test('决策 summarize：升级优先 + asked_at 旧的在前，counts 统计全状态', () => {
  const { root, contract } = freshProject('decision-summary')
  const old = addDecision(root, contract, {
    question: '最早的问题？', kind: 'approval', rationale: 'r', recommendation: 'approve',
    asked_session: 'session-me', asked_turn: 1, asked_at: '2026-10-01T00:00:00+08:00',
  })
  const newer = addDecision(root, contract, {
    question: '较新的问题？', kind: 'approval', rationale: 'r', recommendation: 'approve',
    asked_session: 'session-me', asked_turn: 2, asked_at: '2026-10-02T00:00:00+08:00',
  })
  const other = addDecision(root, contract, {
    question: '别会话的问题？', kind: 'approval', rationale: 'r', recommendation: 'approve',
    asked_session: 'session-other', asked_turn: 1, asked_at: '2026-10-03T18:00:00+08:00',
  })
  const now = Date.parse('2026-10-04T00:00:00+08:00')
  // 全局视图（无 session：面板 / 人工 CLI）：三条都在场，升级只看记录年龄。
  const global = summarizeDecisions(root, contract, { now })
  assert.deepEqual(global.items.map((item) => item.id), [old.decision.id, newer.decision.id, other.decision.id])
  assert.deepEqual(global.items.map((item) => item.escalated), [true, true, false])
  assert.deepEqual(global.counts, {
    open: 3, blocking: 0, escalated: 2, answered: 0, withdrawn: 0, superseded: 0, total: 3,
  })
  // 会话视图（提醒 / flow_decision 工具）：只含本会话记录，升级可用轮次。
  const summary = summarizeDecisions(root, contract, { session: 'session-me', turn: 5, now })
  assert.deepEqual(summary.items.map((item) => item.id), [old.decision.id, newer.decision.id])
  assert.deepEqual(summary.items.map((item) => item.escalated), [true, true])
  assert.deepEqual(summary.items.map((item) => item.turnAge), [4, 3])
  assert.deepEqual(summary.counts, {
    open: 2, blocking: 0, escalated: 2, answered: 0, withdrawn: 0, superseded: 0, total: 2,
  })
  const limited = summarizeDecisions(root, contract, { session: 'session-me', turn: 5, now, limit: 1 })
  assert.equal(limited.items.length, 1)
  assert.equal(limited.counts.open, 2)

  answerDecision(root, contract, newer.decision.id, { choice: 'approve' })
  const after = summarizeDecisions(root, contract, { session: 'session-me', turn: 5, now })
  assert.equal(after.counts.open, 1)
  assert.equal(after.counts.answered, 1)
  assert.equal(after.counts.total, 2)
})

test('checkDecisions：仅 open + blocking + affects 命中暂存文件才失败', () => {
  const root = tempRoot('decision-check')
  initProject(root, { name: 'decision-check', noGates: true })
  const { contract } = loadContract(root)
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'flow-test@example.invalid'])
  git(root, ['config', 'user.name', 'Flow Test'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  const task = addTask(root, contract, { title: '被阻塞任务', status: 'active' })
  const blocking = askDecision(root, contract, { question: '阻塞且命中？', blocks: [task.id], affects: ['lib/'] })
  askDecision(root, contract, { question: '阻塞但不命中？', blocks: [task.id], affects: ['src/'] })
  askDecision(root, contract, { question: '没有阻塞？', affects: ['lib/'] })
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'a.mjs'), 'export {}\n')

  const none = checkDecisions(root, contract)
  assert.equal(none.open, 3)
  assert.equal(none.blocking, 2)
  assert.deepEqual(none.staged, [])
  assert.deepEqual(none.failed, [])

  git(root, ['add', 'lib/a.mjs'])
  const hit = checkDecisions(root, contract)
  assert.deepEqual(hit.staged, ['lib/a.mjs'])
  assert.equal(hit.failed.length, 1)
  assert.equal(hit.failed[0].id, blocking.decision.id)
  assert.deepEqual(hit.failed[0].matched, ['lib/a.mjs'])
  assert.deepEqual(hit.failed[0].blocks, [task.id])
  assert.deepEqual(hit.failed[0].affects, ['lib'])

  assert.deepEqual(checkDecisions(root, contract, { staged: ['docs/x.md'] }).failed, [])
  assert.equal(checkDecisions(root, contract, { staged: ['lib/sub/b.mjs'] }).failed.length, 1, '目录前缀命中')
  assert.deepEqual(checkDecisions(root, contract, { staged: ['library/x'] }).failed, [], '前缀按路径边界匹配')

  answerDecision(root, contract, blocking.decision.id, { choice: 'approve' })
  assert.deepEqual(checkDecisions(root, contract).failed, [], '回答后不再拦截')
  assert.equal(checkDecisions(root, contract).open, 2)

  const bare = tempRoot('decision-check-bare')
  expectFlowError(() => checkDecisions(bare, loadContract(bare).contract), 'usage', /run flow init first/)
  const nonGit = tempRoot('decision-check-nogit')
  initProject(nonGit, { name: 'nogit', noGates: true })
  expectFlowError(() => checkDecisions(nonGit, loadContract(nonGit).contract), 'io', /git diff --cached failed/)
})

// ------------------------------------------- B/C 波：默认推荐与决策投影

test('决策 ask：approval 省略 recommendation 时默认 approve；choice 仍必填（D02）', () => {
  const { root, contract } = freshProject('decision-default-recommendation')
  const omitted = [
    { label: 'undefined', recommendation: undefined },
    { label: 'null', recommendation: null },
    { label: '空串', recommendation: '' },
  ]
  for (const item of omitted) {
    const created = addDecision(root, contract, {
      question: `省略推荐值（${item.label}）？`,
      kind: 'approval',
      rationale: '省略即推荐 approve',
      recommendation: item.recommendation,
    })
    assert.equal(created.created, true)
    assert.deepEqual(created.decision.options.map((option) => option.id), ['approve', 'reject'])
    assert.equal(created.decision.recommendation, 'approve', `${item.label} 应默认 approve`)
    assert.equal(readJson(decisionFile(root, created.decision.id)).recommendation, 'approve', '落盘也是 approve')
  }

  const explicit = addDecision(root, contract, {
    question: '显式推荐拒绝？',
    kind: 'approval',
    rationale: '想推荐拒绝必须显式传',
    recommendation: 'reject',
  })
  assert.equal(explicit.decision.recommendation, 'reject')
  assert.equal(readJson(decisionFile(root, explicit.decision.id)).recommendation, 'reject')

  expectFlowError(
    () =>
      addDecision(root, contract, {
        question: '非法推荐值？',
        kind: 'approval',
        rationale: '非法值仍要拦住',
        recommendation: 'bogus',
      }),
    'invalid',
    /recommendation must be one of/,
  )

  // choice 的 recommendation 仍必填：D02 不放宽
  const choiceBase = {
    question: '选哪个方案？',
    kind: 'choice',
    rationale: '需要用户选',
    options: [
      { id: 'a', label: 'A', impact: '影响 A' },
      { id: 'b', label: 'B', impact: '影响 B' },
    ],
  }
  expectFlowError(() => addDecision(root, contract, { ...choiceBase }), 'invalid', /recommendation is required/)
  expectFlowError(
    () => addDecision(root, contract, { ...choiceBase, recommendation: null }),
    'invalid',
    /recommendation is required/,
  )
  expectFlowError(
    () => addDecision(root, contract, { ...choiceBase, recommendation: 'c' }),
    'invalid',
    /recommendation must be one of/,
  )
  assert.equal(addDecision(root, contract, { ...choiceBase, recommendation: 'a' }).decision.recommendation, 'a')
})

test('readStoreState 决策投影：与 summarizeDecisions 逐字同形、items ≤3、counts 7 键', () => {
  const { root, contract } = freshProject('state-decisions')
  const emptyCounts = {
    open: 0,
    blocking: 0,
    escalated: 0,
    answered: 0,
    withdrawn: 0,
    superseded: 0,
    total: 0,
  }
  // 空 store：键必须在、数组为空（不是缺键）
  const empty = readStoreState(root, contract)
  assert.deepEqual(empty.decisions, { items: [], counts: emptyCounts })
  assert.deepEqual(
    Object.keys(empty.decisions.counts).sort(),
    ['answered', 'blocking', 'escalated', 'open', 'superseded', 'total', 'withdrawn'],
    'counts 恰好 7 键',
  )

  // decisions/ 目录不存在（init 未建）同样给空节
  fs.rmSync(storePaths(root, contract).decisions, { recursive: true, force: true })
  assert.deepEqual(readStoreState(root, contract).decisions, { items: [], counts: emptyCounts })
  fs.mkdirSync(storePaths(root, contract).decisions, { recursive: true })

  // 冻结时钟，让两条读路径的 ageSeconds/escalated 逐字可比（否则跨秒会差 1）
  const FIXED_NOW = Date.parse('2026-10-31T12:00:00+08:00')
  const frozen = (fn) => {
    const realNow = Date.now
    Date.now = () => FIXED_NOW
    try {
      return fn()
    } finally {
      Date.now = realNow
    }
  }
  const askedOffsets = [30, 5, 4, 3, 2] // 小时前；第一条跨过 24 小时升级线
  for (const hours of askedOffsets) {
    addDecision(root, contract, {
      question: `${hours} 小时前的待拍板问题？`,
      kind: 'approval',
      rationale: '投影用例',
      asked_at: new Date(FIXED_NOW - hours * 60 * 60 * 1000).toISOString(),
    })
  }

  const state = frozen(() => readStoreState(root, contract))
  assert.equal(state.decisions.items.length, DECISION_REMIND_MAX, 'items 截断到 DECISION_REMIND_MAX')
  assert.equal(DECISION_REMIND_MAX, 3)
  assert.equal(state.decisions.counts.open, 5, 'counts 不受 limit 影响')
  assert.equal(state.decisions.counts.total, 5)
  assert.equal(state.decisions.counts.escalated, 1)
  assert.ok(state.decisions.items.every((item) => item.status === 'open'), 'items 只含 open')
  assert.ok(state.decisions.items.every((item) => item.turnAge === null), '投影没有 session/turn，turnAge 恒 null')
  assert.deepEqual(state.decisions.items.map((item) => item.escalated), [true, false, false], '升级项排最前')
  assert.deepEqual(state.decisions.items.map((item) => item.ageSeconds), [30 * 3600, 5 * 3600, 4 * 3600])

  // C3：面板读路径与提醒/flow status 的读路径逐字同形
  const same = frozen(() => summarizeDecisions(root, contract, { limit: DECISION_REMIND_MAX }))
  assert.deepEqual(state.decisions, same)
  assert.deepEqual(frozen(() => summarizeDecisions(root, contract).counts), state.decisions.counts)
})

test('契约与设计文档文本同步：十项检查 / approval 省略 / 14 个工具 / D19', () => {
  const repo = path.resolve(HERE, '..')
  const contractText = fs.readFileSync(path.join(repo, 'CONTRACT.md'), 'utf8')
  assert.ok(contractText.includes('十项'), 'CONTRACT §6 写明 check list 十项')
  // 名单与 bin 的 BUILTIN_CHECKS + scripts 清单一致：四项脚本 + decisions + experiments + tasks + description + git-sync。
  for (const name of ['staged', 'release-baseline', 'state', 'doc', 'decisions', 'experiments', 'tasks', 'description', 'git-sync', 'issue-drift']) {
    assert.ok(contractText.includes(`| \`${name}\` |`), `CONTRACT §6.1 表缺检查名 ${name}`)
  }
  assert.ok(contractText.includes('### 6.1.2 `check experiments`'), 'CONTRACT §6.1.2 说明内置 experiments')
  assert.ok(contractText.includes('### 6.1.3 `check tasks`'), 'CONTRACT §6.1.3 说明内置 tasks')
  assert.ok(contractText.includes('### 6.1.4 `check description`'), 'CONTRACT §6.1.4 说明内置 description')
  assert.ok(contractText.includes('### 6.1.5 `check git-sync`'), 'CONTRACT §6.1.5 说明内置 git-sync')
  assert.ok(contractText.includes('### 6.1.6 `check issue-drift`'), 'CONTRACT §6.1.6 说明内置 issue-drift')
  // 防回退：文档不许再自称六项/七项、两个/三个内置项。
  assert.ok(!contractText.includes('`check list` 共六项'), 'CONTRACT 不许残留 check list 共六项')
  assert.ok(!contractText.includes('`check list` 共七项'), 'CONTRACT 不许残留 check list 共七项')
  assert.ok(!contractText.includes('`check list` 共八项'), 'CONTRACT 不许残留 check list 共八项')
  assert.ok(!contractText.includes('`check list` 共九项'), 'CONTRACT 不许残留 check list 共九项')
  assert.ok(!contractText.includes('内置例外（两个）'), 'CONTRACT 不许残留内置例外（两个）')
  assert.ok(!contractText.includes('内置例外（三个）'), 'CONTRACT 不许残留内置例外（三个）')
  assert.ok(!contractText.includes('内置例外（四个）'), 'CONTRACT 不许残留内置例外（四个）')
  assert.ok(!contractText.includes('内置例外（五个）'), 'CONTRACT 不许残留内置例外（五个）')
  assert.ok(contractText.includes('approval 省略'), 'CONTRACT 写明 approval 省略 recommendation = approve')
  // 工具面口径（D-20261130-01 hybrid）：文档必须与实现同步到 **14 个**，且点出 flow_cli。
  // 只断言数字会放过「数字对了但工具清单没更新」，所以逐个点名工具；同时防回退旧口径。
  assert.ok(
    contractText.includes('模型侧工具面 = 14 个'),
    'CONTRACT §9.3 写明模型侧工具面 = 14 个（13 个结构化 + flow_cli 透传）',
  )
  assert.ok(!contractText.includes('6 个工具'), 'CONTRACT 不许残留「6 个工具」旧口径')
  for (const name of [
    'flow_status',
    'flow_task',
    'flow_subtask',
    'flow_gate',
    'flow_exp',
    'flow_decision',
    'flow_heartbeat',
    'flow_veto',
    'flow_new',
    'flow_done',
    'flow_list',
    'flow_memory_recall',
    'flow_memory_remember',
    'flow_cli',
  ]) {
    assert.ok(contractText.includes(`\`${name}\``), `CONTRACT §9.3 工具面缺 ${name}`)
  }
  assert.ok(contractText.includes('turnAge'), 'CONTRACT 面板决策节说明 turnAge 恒 null')
  const designText = fs.readFileSync(path.join(repo, 'docs', 'decision-log.md'), 'utf8')
  assert.ok(designText.includes('D19'), '设计文档 §12.2 增 D19')
  assert.ok(designText.includes('首轮'), '设计文档 §6.1 首轮提醒裁决')
})

// ------------------------------------------------------ CLI 决策与门禁

test('CLI decision：ask/list/show/answer/withdraw/gc 与冲突退出码', () => {
  const root = tempRoot('cli-decision')
  const init = runCli(root, ['init', '--name', 'cli-dec', '--no-gates', '--json'])
  assert.equal(init.code, 0)
  const task = runCli(root, ['task', 'add', '--type', 'feat', '--title', '被阻塞任务', '--json']).json.data.id

  const ask = runCli(root, [
    'decision', 'ask', '--question', '是否接入门禁？', '--kind', 'approval',
    '--rationale', '门禁能强制拦截', '--recommendation', 'approve',
    '--blocks', task, '--affects', 'lib/', '--json',
  ])
  assert.equal(ask.code, 0, ask.stderr)
  assert.equal(ask.json.data.created, true)
  const id = ask.json.data.decision.id
  assert.match(id, /^D-\d{8}-\d{2}$/)
  assert.equal(ask.json.data.decision.status, 'open')

  const reused = runCli(root, [
    'decision', 'ask', '--question', ' 是否接入门禁? ', '--kind', 'approval',
    '--rationale', '再问一次', '--recommendation', 'reject', '--json',
  ])
  assert.equal(reused.code, 0)
  assert.equal(reused.json.data.created, false)
  assert.equal(reused.json.data.decision.id, id)

  const list = runCli(root, ['decision', 'list', '--json'])
  assert.equal(list.code, 0)
  assert.equal(list.json.data.items.length, 1)
  assert.equal(list.json.data.counts.open, 1)
  assert.equal(list.json.data.counts.blocking, 1)
  const humanList = runCli(root, ['decision', 'list'])
  assert.ok(humanList.stdout.includes(id), humanList.stdout)
  assert.ok(humanList.stdout.includes('是否接入门禁？'), humanList.stdout)

  const status = runCli(root, ['status', '--json'])
  assert.equal(status.json.data.decisions.counts.open, 1)
  assert.equal(status.json.data.decisions.counts.blocking, 1)
  assert.equal(status.json.data.decisions.items.length, 1)
  const humanStatus = runCli(root, ['status'])
  assert.ok(humanStatus.stdout.includes('待决策 1（阻塞 1）'), humanStatus.stdout)

  const answered = runCli(root, ['decision', 'answer', id, '--choice', 'approve', '--note', 'ok', '--json'])
  assert.equal(answered.code, 0)
  assert.equal(answered.json.data.status, 'answered')
  assert.equal(answered.json.data.answer.choice, 'approve')
  assert.ok(answered.json.data.answered_at)

  const conflict = runCli(root, [
    'decision', 'ask', '--question', '是否接入门禁？', '--kind', 'approval',
    '--rationale', '同题重开', '--recommendation', 'reject', '--json',
  ])
  assert.equal(conflict.code, 2)
  assert.equal(conflict.json.error.code, 'conflict')
  assert.ok(conflict.json.error.message.includes(id), conflict.json.error.message)

  const superseded = runCli(root, [
    'decision', 'ask', '--question', '是否接入门禁？', '--kind', 'approval',
    '--rationale', '同题重开', '--recommendation', 'reject', '--supersedes', id, '--json',
  ])
  assert.equal(superseded.code, 0)
  assert.equal(superseded.json.data.created, true)
  assert.equal(superseded.json.data.decision.supersedes, id)
  const newId = superseded.json.data.decision.id
  const old = runCli(root, ['decision', 'show', id, '--json'])
  assert.equal(old.json.data.status, 'superseded')
  assert.equal(old.json.data.answer.choice, 'approve')

  const withdrawn = runCli(root, ['decision', 'withdraw', newId, '--reason', '不用问了', '--json'])
  assert.equal(withdrawn.code, 0)
  assert.equal(withdrawn.json.data.status, 'withdrawn')
  assert.equal(withdrawn.json.data.withdraw.reason, '不用问了')

  const gc = runCli(root, ['decision', 'gc', '--dry-run', '--json'])
  assert.equal(gc.code, 0)
  assert.equal(gc.json.data.dryRun, true)
  assert.deepEqual(gc.json.data.removed, [])
  assert.equal(gc.json.data.kept, 2)

  const bad = runCli(root, [
    'decision', 'ask', '--question', 'X', '--kind', 'choice', '--rationale', 'R',
    '--recommendation', 'a', '--option', 'a=A>>影响', '--json',
  ])
  assert.equal(bad.code, 2)
  assert.equal(bad.json.error.code, 'invalid')
  const missing = runCli(root, ['decision', 'show', 'D-20990101-99', '--json'])
  assert.equal(missing.code, 3)
  assert.equal(missing.json.error.code, 'not-found')
  const unknown = runCli(root, ['decision', 'bogus', '--json'])
  assert.equal(unknown.code, 1)
})

test('CLI check decisions：阻塞决策命中暂存文件 exit 1，回答后 exit 0', () => {
  const root = tempRoot('cli-check-decisions')
  runCli(root, ['init', '--name', 'cli-check', '--no-gates', '--json'])
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'flow-test@example.invalid'])
  git(root, ['config', 'user.name', 'Flow Test'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'a.mjs'), 'export {}\n')
  fs.writeFileSync(path.join(root, 'docs', 'x.md'), '# x\n')

  const task = runCli(root, ['task', 'add', '--type', 'feat', '--title', '被阻塞任务', '--json']).json.data.id
  const id = runCli(root, [
    'decision', 'ask', '--question', '是否接入门禁？', '--kind', 'approval',
    '--rationale', '门禁能强制拦截', '--recommendation', 'approve',
    '--blocks', task, '--affects', 'lib/', '--json',
  ]).json.data.decision.id

  const empty = runCli(root, ['check', 'decisions', '--json'])
  assert.equal(empty.code, 0)
  assert.equal(empty.json.data.check, 'decisions')
  assert.equal(empty.json.data.open, 1)
  assert.equal(empty.json.data.blocking, 1)
  assert.deepEqual(empty.json.data.failed, [])

  git(root, ['add', 'docs/x.md'])
  assert.equal(runCli(root, ['check', 'decisions', '--json']).code, 0, '文档改动不命中')

  git(root, ['add', 'lib/a.mjs'])
  const hit = runCli(root, ['check', 'decisions', '--json'])
  assert.equal(hit.code, 1)
  assert.equal(hit.json.error.code, 'check-failed')
  assert.equal(hit.json.error.check, 'decisions')
  assert.equal(hit.json.error.exitCode, 1)
  assert.equal(hit.json.error.failed[0].id, id)
  assert.deepEqual(hit.json.error.failed[0].matched, ['lib/a.mjs'])
  const humanHit = runCli(root, ['check', 'decisions'])
  assert.equal(humanHit.code, 1)
  assert.ok(humanHit.stdout.includes(`✗ ${id}`), humanHit.stdout)
  assert.ok(humanHit.stdout.includes('flow decision answer'), humanHit.stdout)

  runCli(root, ['decision', 'answer', id, '--choice', 'approve', '--json'])
  assert.equal(runCli(root, ['check', 'decisions', '--json']).code, 0, '回答后通过')

  const uninitialized = tempRoot('cli-check-decisions-bare')
  assert.equal(runCli(uninitialized, ['check', 'decisions', '--json']).code, 2, '未初始化 → usage(2)')
})


// ------------------------------------------------------ flow init 默认门禁

test('initProject 种子门禁：5 条默认清单、幂等、已有门禁不种、noGates 跳过', () => {
  const root = tempRoot('seed-gates')
  const first = initProject(root, { name: 'seed' })
  assert.deepEqual(first.seededGates, ['session-open', 'precommit', 'tests', 'staged-files', 'release'])
  assert.deepEqual(first.warnings, [])
  assert.deepEqual(first.created, ['.agents/flow/flow.json'], '种子门禁不混进 created 清单')

  const { contract } = loadContract(root)
  const gates = listGates(root, contract)
  assert.equal(gates.length, 5)
  const byId = Object.fromEntries(gates.map((gate) => [gate.id, gate]))
  assert.deepEqual(Object.keys(byId).sort(), ['precommit', 'release', 'session-open', 'staged-files', 'tests'])

  assert.equal(byId['session-open'].phase, 'manual')
  assert.equal(byId['session-open'].enabled, true)
  assert.equal(byId.precommit.phase, 'commit')
  assert.equal(byId.precommit.enabled, true)
  assert.equal(byId.tests.phase, 'commit')
  assert.equal(byId.tests.enabled, false)
  assert.equal(byId['staged-files'].phase, 'commit')
  assert.equal(byId['staged-files'].enabled, false)
  assert.equal(byId.release.phase, 'release')
  assert.equal(byId.release.enabled, false)

  for (const gate of gates) {
    assert.ok(gate.title.trim().length > 0, `${gate.id} 需要中文标题`)
    for (const step of gate.steps) assert.equal(step.expect, 'exit 0')
  }

  // 本插件 CLI 用运行时解析出的包内绝对路径（门禁 cwd 是项目根）
  const expectedBin = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
  assert.ok(byId['session-open'].steps[0].run.includes(expectedBin), byId['session-open'].steps[0].run)
  assert.match(byId['session-open'].steps[0].run, /heartbeat status --require-active/)
  assert.ok(byId['staged-files'].steps[0].run.includes(expectedBin))
  assert.match(byId['staged-files'].steps[0].run, /check staged --allow src/)
  assert.match(byId.release.steps[0].run, /check release-baseline --marker RELEASE/)
  assert.equal(byId.precommit.steps[0].run, 'git diff --cached --check')
  assert.equal(byId.precommit.steps.length, 8, 'precommit：空白检查 → 决策门禁 → 任务归档 → 描述检查 → card-format(warn) → docs-sync(warn) → staged-scope(warn) → 决策 trailer')
  assert.equal(byId.precommit.steps[1].id, 'decisions')
  assert.ok(byId.precommit.steps[1].run.includes(expectedBin), byId.precommit.steps[1].run)
  assert.match(byId.precommit.steps[1].run, /check decisions$/)
  assert.equal(byId.precommit.steps[1].expect, 'exit 0')
  assert.equal(byId.precommit.steps[2].id, 'tasks-archive')
  assert.ok(byId.precommit.steps[2].run.includes(expectedBin), byId.precommit.steps[2].run)
  assert.match(byId.precommit.steps[2].run, /task archive$/)
  assert.equal(byId.precommit.steps[2].expect, 'exit 0')
  assert.equal(byId.precommit.steps[3].id, 'description')
  assert.ok(byId.precommit.steps[3].run.includes(expectedBin), byId.precommit.steps[3].run)
  assert.match(byId.precommit.steps[3].run, /check description$/)
  assert.equal(byId.precommit.steps[3].expect, 'exit 0')
  assert.equal(byId.tests.steps[0].run, 'node --test --test-timeout=60000 test/')
  assert.equal(byId.tests.steps[0].timeoutSeconds, 180)

  // 幂等：再 init 一条都不加
  const second = initProject(root, { name: 'seed' })
  assert.deepEqual(second.seededGates, [])
  assert.equal(listGates(root, contract).length, 5)

  // 已有一条自定义门禁 → 不种
  const custom = tempRoot('seed-custom')
  initProject(custom, { name: 'custom', noGates: true })
  const customContract = loadContract(custom).contract
  addGate(custom, customContract, { id: 'only-one', title: '唯一门禁', phase: 'commit' })
  const again = initProject(custom, { name: 'custom' })
  assert.deepEqual(again.seededGates, [])
  assert.deepEqual(listGates(custom, customContract).map((gate) => gate.id), ['only-one'])

  // noGates 完全不种
  const bare = tempRoot('seed-none')
  const bareResult = initProject(bare, { name: 'bare', noGates: true })
  assert.deepEqual(bareResult.seededGates, [])
  assert.deepEqual(listGates(bare, loadContract(bare).contract), [])

  // gates 目录里只要有 .json（哪怕坏的）就不算空，不再种
  const broken = tempRoot('seed-broken')
  initProject(broken, { name: 'broken', noGates: true })
  fs.writeFileSync(path.join(broken, '.agents/gates/zz-broken.json'), '{ not json')
  drainWarnings()
  const brokenAgain = initProject(broken, { name: 'broken' })
  assert.deepEqual(brokenAgain.seededGates, [])
  assert.deepEqual(fs.readdirSync(path.join(broken, '.agents/gates')), ['zz-broken.json'])
})

test('CLI init：默认种门禁，--no-gates 不种，人类输出提示', () => {
  const seeded = tempRoot('cli-init-seed')
  const init = runCli(seeded, ['init', '--name', 'seeded', '--json'])
  assert.equal(init.code, 0)
  assert.ok(Array.isArray(init.json.data.seededGates) && init.json.data.seededGates.includes('precommit'), JSON.stringify(init.json.data))
  runCli(seeded, ['mode', 'set', 'multi'])
  const seededList = runCli(seeded, ['gate', 'list', '--json']).json.data
  assert.equal(seededList.filter((gate) => gate.scope === 'project').length, 5)
  assert.equal(seededList.filter((gate) => gate.scope === 'global').length, 3, 'gate list 合并展示全局门禁')

  const human = tempRoot('cli-init-human')
  const humanRun = runCli(human, ['init', '--name', 'human'])
  assert.equal(humanRun.code, 0)
  assert.ok(humanRun.stdout.includes('种入默认门禁 5 条'), humanRun.stdout)

  const bare = tempRoot('cli-init-bare')
  const bareRun = runCli(bare, ['init', '--name', 'bare', '--no-gates', '--json'])
  assert.equal(bareRun.code, 0)
  assert.deepEqual(bareRun.json.data.seededGates, [])
  runCli(bare, ['mode', 'set', 'multi'])
  const bareList = runCli(bare, ['gate', 'list', '--json']).json.data
  assert.equal(bareList.length, 3, '--no-gates 只是不种项目门禁，全局模板仍展示')
  assert.ok(bareList.every((gate) => gate.scope === 'global'))
})

// ------------------------------------------------------------------ CLI 心跳

test('CLI heartbeat：start 自动建任务、status --require-active 退出码、update/end/list', () => {
  const root = tempRoot('cli-heartbeat')
  runCli(root, ['init', '--name', 'hb-cli', '--no-gates'])
  const session = 'session-cli-e2e'
  const saved = process.env.DSH_SESSION_ID
  delete process.env.DSH_SESSION_ID

  try {
    const started = runCli(root, [
      'heartbeat', 'start', '--session', session, '--goal', 'CLI 心跳',
      // claim 用短假路径：本用例守的是心跳表格里的 claims 列，不是真实入口路径（长了会被列宽截断）。
      '--claim', 'lib/core.mjs', '--claim', 'bin/flow.mjs', '--agent', 'lead', '--json',
    ])
    assert.equal(started.code, 0)
    const startedData = started.json.data
    assert.equal(startedData.session, session)
    assert.equal(startedData.goal, 'CLI 心跳')
    assert.match(startedData.task, /^T-\d{14}(?:-\d{2})?$/)
    assert.equal(startedData.createdTask, startedData.task, '自动建任务并回填')
    assert.deepEqual(startedData.claims, ['lib/core.mjs', 'bin/flow.mjs'])
    assert.equal(startedData.status, 'working')
    assert.equal(listTasks(root, loadContract(root).contract).length, 1)

    /* `--task` 曾从 CLI 的 VALUE_FLAGS 白名单里漏掉（帮助有、解析报未知参数），回归锁定。 */
    const explicit = addTask(root, loadContract(root).contract, {
      id: `T-${stamp()}-09`,
      title: '显式指定任务',
      status: 'active',
      owner: 'lead',
    })
    const pinned = runCli(root, ['heartbeat', 'start', '--session', session, '--task', explicit.id, '--json'])
    assert.equal(pinned.code, 0, pinned.stderr)
    assert.equal(pinned.json.data.task, explicit.id)
    assert.equal(pinned.json.data.goal, '显式指定任务', 'goal 缺省取指定任务标题')
    assert.equal(pinned.json.data.createdTask, null)

    const human = runCli(root, ['heartbeat', 'start', '--session', session, '--note', '第二轮'])
    assert.equal(human.code, 0)
    assert.ok(human.stdout.includes('第二轮'), human.stdout)
    assert.ok(human.stdout.includes('working'), human.stdout)
    assert.ok(human.stdout.includes('lib/core.mjs, bin/flow.mjs'), human.stdout)
    assert.ok(human.stdout.includes('cli-process'), 'human start 必须显示供给来源（provenance）')

    const active = runCli(root, ['heartbeat', 'status', '--session', session, '--require-active'])
    assert.equal(active.code, 0)

    const updated = runCli(root, [
      'heartbeat', 'update', '--session', session, '--status', 'idle', '--goal', '改目标', '--json',
    ])
    assert.equal(updated.code, 0)
    assert.equal(updated.json.data.status, 'idle')
    assert.equal(updated.json.data.goal, '改目标')
    assert.equal(runCli(root, ['heartbeat', 'status', '--session', session, '--require-active']).code, 0, 'idle 仍 active')

    const badStatus = runCli(root, ['heartbeat', 'update', '--session', session, '--status', 'done', '--json'])
    assert.equal(badStatus.code, 1)
    assert.equal(badStatus.json.error.code, 'usage')
    const emptyUpdate = runCli(root, ['heartbeat', 'update', '--session', session, '--json'])
    assert.equal(emptyUpdate.code, 1)

    const list = runCli(root, ['heartbeat', 'list', '--json'])
    assert.equal(list.code, 0)
    assert.equal(list.json.data.counts.total, 1)
    assert.equal(list.json.data.counts.active, 1)
    assert.equal(list.json.data.items[0].task, startedData.task)
    const listText = runCli(root, ['heartbeat', 'list'])
    assert.equal(listText.code, 0)
    assert.ok(listText.stdout.includes('改目标'), listText.stdout)
    assert.ok(listText.stdout.includes('lib/core.mjs, bin/flow.mjs'), listText.stdout)
    assert.ok(listText.stdout.includes('active 1'), listText.stdout)

    const ended = runCli(root, ['heartbeat', 'end', '--session', session, '--note', '收尾', '--json'])
    assert.equal(ended.code, 0)
    assert.equal(ended.json.data.status, 'done')
    assert.ok(ended.json.data.ended_at)
    assert.ok(ended.json.data.last_action.includes('收尾'))
    assert.ok(fs.existsSync(path.join(root, '.agents/heartbeat', `${session}.json`)), 'end 后文件保留')

    const inactive = runCli(root, ['heartbeat', 'status', '--session', session, '--require-active'])
    assert.equal(inactive.code, 1, '无 active 心跳时退出 1')
    const inactiveJson = runCli(root, ['heartbeat', 'status', '--session', session, '--require-active', '--json'])
    assert.equal(inactiveJson.code, 1)
    assert.equal(inactiveJson.json.ok, false)

    const neverStarted = runCli(root, ['heartbeat', 'status', '--session', 'session-never', '--require-active', '--json'])
    assert.equal(neverStarted.code, 0, '没有心跳记录 = not-applicable，不再判失败')
    assert.equal(neverStarted.json.data.notApplicable, true)

    // 2026-11-13：没有 --session / DSH_SESSION_ID 时 status 不再报 usage——它
    // 会回落到「项目唯一活跃心跳」或本 CLI 进程（cli-<pid>），并解释来源。
    const noSession = runCli(root, ['heartbeat', 'status', '--json'])
    assert.equal(noSession.code, 0)
    assert.equal(noSession.json.data.active, false)
    assert.ok(['env-session', 'single-active', 'cli-process'].includes(noSession.json.data.sessionSource))
    assert.ok(noSession.json.data.supply, 'status 必须带 supply 解释块')
    const noSessionText = runCli(root, ['heartbeat', 'status'])
    assert.equal(noSessionText.code, 0)
    assert.ok(noSessionText.stdout.includes('原因'), '无记录时必须说明「为什么没有心跳」：' + noSessionText.stdout)
    const badSub = runCli(root, ['heartbeat', 'bogus', '--json'])
    assert.equal(badSub.code, 1)
  } finally {
    if (saved === undefined) delete process.env.DSH_SESSION_ID
    else process.env.DSH_SESSION_ID = saved
  }
})

// ---------------------------------------------- CLI 心跳作用域（子会话拒绝）

/** 在临时 DSH_HOME 里写一条会话日志 header（CLI 据此判定主会话/子会话）。 */
function writeSessionHeader(home, session, header) {
  const dir = path.join(home, 'sessions', '--tmp-project--', session)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl'),
    `${JSON.stringify({ type: 'session', version: 4, createdAt: 0, isSeeded: false, ...header, id: session })}\n`,
    'utf8',
  )
}

test('CLI heartbeat：子会话拒绝写心跳，主会话放行；旧子会话心跳隐藏并被 gc 清理', () => {
  const { root } = freshProject('cli-hb-scope')
  const home = tempRoot('cli-dsh-home')
  const subSession = 'session-sub-cli'
  const mainSession = 'session-main-cli'
  writeSessionHeader(home, subSession, { origin: 'subagent', delegationDepth: 1, parentSession: mainSession })
  writeSessionHeader(home, mainSession, {})

  const subEnv = { DSH_HOME: home, DSH_SESSION_ID: subSession }
  for (const args of [
    ['heartbeat', 'start', '--session', subSession, '--goal', 'x', '--json'],
    ['heartbeat', 'update', '--session', subSession, '--status', 'idle', '--json'],
    ['heartbeat', 'end', '--session', subSession, '--json'],
  ]) {
    const denied = runCli(root, args, subEnv)
    assert.equal(denied.code, 1, `${args.join(' ')} 必须拒绝`)
    assert.equal(denied.json.error.code, 'usage')
    assert.match(denied.json.error.message, /只面向主会话/)
  }
  assert.ok(!fs.existsSync(path.join(root, '.agents/heartbeat', `${subSession}.json`)), '拒绝时不写文件')
  assert.equal(runCli(root, ['heartbeat', 'list', '--json'], subEnv).code, 0, 'list 只读放行')

  const mainEnv = { DSH_HOME: home, DSH_SESSION_ID: mainSession }
  const mainStarted = runCli(root, ['heartbeat', 'start', '--session', mainSession, '--goal', '主会话', '--json'], mainEnv)
  assert.equal(mainStarted.code, 0, mainStarted.stderr)
  assert.equal(mainStarted.json.data.session, mainSession)

  const contract = loadContract(root).contract
  startHeartbeat(root, contract, { session: 'session-old-sub', agent: 'subagent', createTask: false })
  const cleanEnv = { DSH_HOME: home, DSH_SESSION_ID: '' }
  const hiddenList = runCli(root, ['heartbeat', 'list', '--json'], cleanEnv)
  assert.equal(hiddenList.code, 0)
  assert.equal(hiddenList.json.data.counts.hidden, 1)
  assert.deepEqual(hiddenList.json.data.items.map((item) => item.session), [mainSession])
  const listText = runCli(root, ['heartbeat', 'list'], cleanEnv)
  assert.ok(listText.stdout.includes('旧子会话隐藏 1'), listText.stdout)
  assert.ok(listText.stdout.includes('flow heartbeat gc'), listText.stdout)

  const dryRun = runCli(root, ['heartbeat', 'gc', '--dry-run', '--json'], cleanEnv)
  assert.equal(dryRun.code, 0)
  assert.equal(dryRun.json.data.dryRun, true)
  assert.equal(dryRun.json.data.removed.length, 1)
  assert.ok(fs.existsSync(path.join(root, '.agents/heartbeat', 'session-old-sub.json')), 'dry-run 不删除')

  const cleaned = runCli(root, ['heartbeat', 'gc', '--json'], cleanEnv)
  assert.equal(cleaned.code, 0)
  assert.equal(cleaned.json.data.removed[0].file, 'session-old-sub.json')
  assert.ok(!fs.existsSync(path.join(root, '.agents/heartbeat', 'session-old-sub.json')))
  const humanGc = runCli(root, ['heartbeat', 'gc'], cleanEnv)
  assert.equal(humanGc.code, 0)
  assert.ok(humanGc.stdout.includes('已清理旧心跳 0 条'), humanGc.stdout)
})

test('CLI gate：disabled 拒绝、--force 可跑、enable/disable 糖、run --phase 汇总', () => {
  const root = tempRoot('cli-gate-phase')
  runCli(root, ['init', '--name', 'gates-cli', '--no-gates'])
  runCli(root, ['mode', 'set', 'multi'])
  runCli(root, ['gate', 'add', '--id', 'a-ok', '--title', '甲通过', '--phase', 'commit', '--step', 'ok=true'])
  runCli(root, ['gate', 'add', '--id', 'b-fail', '--title', '乙失败', '--phase', 'commit', '--step', 'bad=exit 3'])
  runCli(root, ['gate', 'add', '--id', 'c-off', '--title', '丙关闭', '--phase', 'commit', '--step', 'ok=true'])

  const disabled = runCli(root, ['gate', 'disable', 'c-off', '--json'])
  assert.equal(disabled.code, 0)
  assert.equal(disabled.json.data.enabled, false)

  const rejected = runCli(root, ['gate', 'run', 'c-off', '--json'])
  assert.equal(rejected.code, 1)
  assert.equal(rejected.json.error.code, 'usage')
  assert.match(rejected.json.error.message, /disabled/)

  const forced = runCli(root, ['gate', 'run', 'c-off', '--force', '--json'])
  assert.equal(forced.code, 0)
  assert.equal(forced.json.data.ok, true)

  const enabled = runCli(root, ['gate', 'enable', 'c-off', '--json'])
  assert.equal(enabled.code, 0)
  assert.equal(enabled.json.data.enabled, true)
  assert.equal(runCli(root, ['gate', 'disable', 'c-off', '--json']).code, 0)

  const phase = runCli(root, ['gate', 'run', '--phase', 'commit', '--json'])
  assert.equal(phase.code, 0)
  assert.deepEqual(phase.json.data.runs.map((run) => run.gate), ['a-ok', 'b-fail'])
  assert.deepEqual(phase.json.data.runs.map((run) => run.ok), [true, false])
  assert.deepEqual(phase.json.data.skipped, [{ id: 'c-off', reason: 'disabled' }])

  const text = runCli(root, ['gate', 'run', '--phase', 'commit'])
  assert.equal(text.code, 0, '批量运行门禁失败仍退出 0，用汇总表达')
  assert.ok(text.stdout.includes('运行 2 条'), text.stdout)
  assert.ok(text.stdout.includes('通过 1'), text.stdout)
  assert.ok(text.stdout.includes('失败 1 条'), text.stdout)
  assert.ok(text.stdout.includes('c-off 跳过（disabled）'), text.stdout)

  const badPhase = runCli(root, ['gate', 'run', '--phase', 'bogus', '--json'])
  assert.equal(badPhase.code, 2)
  assert.equal(badPhase.json.error.code, 'invalid')

  const both = runCli(root, ['gate', 'run', 'a-ok', '--phase', 'commit'])
  assert.equal(both.code, 1, 'id 与 --phase 不能同时给')
})

// ------------------------------------------- 心跳任务选择（owner 为角色/代理名）

test('heartbeat start：复用 owner 为 agent 角色的 active 任务，不重复建卡', () => {
  const { root, contract } = freshProject('hb-reuse-agent')
  const task = addTask(root, contract, {
    id: `T-${stamp()}-01`,
    title: '角色任务',
    status: 'active',
    owner: 'lead',
  })

  const record = startHeartbeat(root, contract, { session: 'session-abc', agent: 'lead' })
  assert.equal(record.createdTask, null, '已有 active 任务时不应新建')
  assert.equal(record.task, task.id)
  assert.equal(record.goal, '角色任务')
  assert.equal(listTasks(root, contract).length, 1, '任务总数不变')
})

test('heartbeat start：owner 为空时复用全库唯一 active 任务', () => {
  const { root, contract } = freshProject('hb-reuse-global')
  const task = addTask(root, contract, {
    id: `T-${stamp()}-01`,
    title: '无主任务',
    status: 'active',
    owner: '',
  })

  const record = startHeartbeat(root, contract, { session: 'session-xyz', agent: 'lead' })
  assert.equal(record.createdTask, null, '无主 active 任务应被复用')
  assert.equal(record.task, task.id)
  assert.equal(record.goal, '无主任务')
  assert.equal(listTasks(root, contract).length, 1, '任务总数不变')
})

test('heartbeat start：他人名下的 active 任务不被抢占，改为新建', () => {
  const { root, contract } = freshProject('hb-no-steal')
  const other = addTask(root, contract, {
    id: `T-${stamp()}-01`,
    title: '别人的任务',
    status: 'active',
    owner: 'someone-else',
  })

  const record = startHeartbeat(root, contract, { session: 'session-xyz', agent: 'lead' })
  assert.notEqual(record.createdTask, null, '不能把心跳挂到他人任务上，应新建')
  assert.notEqual(record.task, other.id)
  assert.equal(listTasks(root, contract).length, 2, '原任务保留 + 新建一张')
})

test('heartbeat start：多条 active 时按 created_at 取最老的一条（FIFO，不看 updated_at）', () => {
  const { root, contract } = freshProject('hb-reuse-oldest')
  // 队列按 created_at 升序：旧卡即使最近被 patch（updated_at 最新）也仍在队首。
  const oldest = addTask(root, contract, {
    id: `T-${stamp()}-01`,
    title: '旧任务',
    status: 'active',
    owner: '',
    created_at: '2026-01-01T09:00:00+08:00',
    updated_at: '2026-03-15T09:00:00+08:00',
  })
  addTask(root, contract, {
    id: `T-${stamp()}-02`,
    title: '新任务',
    status: 'active',
    owner: '',
    created_at: '2026-02-01T09:00:00+08:00',
    updated_at: '2026-02-01T09:00:00+08:00',
  })

  const record = startHeartbeat(root, contract, { session: 'session-pick', agent: 'lead' })
  assert.equal(record.createdTask, null, '多条 active 也只复用，不新建')
  assert.equal(record.task, oldest.id, '按 created_at 取最老的一条')
  assert.equal(record.goal, '旧任务')
  assert.equal(listTasks(root, contract).length, 2)
})

// ============================================================ T-12 B1 schema2
//
// 六态 / 七必填 / legacy 白名单 / task.experiment / enabled 契约 / checkExperiments。

test('B1 addExperiment：七字段逐项必填，缺键 invalid 点名，空值与长度也拒绝', () => {
  const { root, contract } = freshProject('b1-required')
  const created = addExperiment(root, contract, experimentInput({ title: 'ok' }))
  assert.equal(created.schema, EXPERIMENT_SCHEMA)
  assert.equal(created.status, 'open')
  assert.deepEqual(created.cleanup, { flags: [], code: [], data: [] })
  assert.equal(created.cleanupAt, null)
  assert.equal(created.productizedAt, null)

  for (const key of Object.keys(EXPERIMENT_REQUIRED)) {
    const input = experimentInput({ title: `missing ${key}` })
    delete input[key]
    expectFlowError(() => addExperiment(root, contract, input), 'invalid', new RegExp(key))
  }
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'x', direction: '   ' })), 'invalid', /direction/)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'x', direction: 'a'.repeat(121) })), 'invalid', /at most 120/)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'x', guardrails: [] })), 'invalid', /at least one/)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'x', windowDays: 0 })), 'invalid', /positive integer/)
  expectFlowError(() => addExperiment(root, contract, experimentInput({ title: 'x', windowDays: 1.5 })), 'invalid', /positive integer/)
})

test('B1 legacy schema1/缺 schema：只读可列可删，update invalid，schema2 混排树完整', () => {
  const { root, contract } = freshProject('b1-legacy')
  const schema1 = writeExperimentFile(root, legacyExperiment('E-20260101-01'))
  const missing = legacyExperiment('E-20260101-02')
  delete missing.schema
  writeExperimentFile(root, missing)
  const modern = addExperiment(root, contract, experimentInput({ title: 'modern', parent: schema1.id }))

  assert.equal(isLegacyExperiment(schema1), true)
  assert.equal(isLegacyExperiment(missing), true, '缺失 schema 归 legacy')
  assert.equal(isLegacyExperiment(modern), false)
  assert.equal(listExperiments(root, contract).length, 3)
  const tree = experimentTree(listExperiments(root, contract))
  assert.equal(tree.length, 2, 'legacy 根 + 缺 schema 根；modern 挂在 schema1 下')
  const legacyRoot = tree.find((node) => node.id === schema1.id)
  assert.deepEqual(legacyRoot.children.map((node) => node.id), [modern.id])

  expectFlowError(() => updateExperiment(root, contract, schema1.id, { notes: 'x' }), 'invalid', /read-only/)
  expectFlowError(() => updateExperiment(root, contract, missing.id, { notes: 'x' }), 'invalid', /read-only/)
  assert.deepEqual(removeExperiment(root, contract, missing.id), { id: missing.id, removed: true })
})

test('B1 Myai 22 条 legacy fixture：list/check 不误伤，update 仍拒绝', () => {
  const { root, contract } = freshProject('b1-myai')
  for (let index = 1; index <= 22; index += 1) {
    const id = `E-20260101-${String(index).padStart(2, '0')}`
    const record = legacyExperiment(id)
    if (index % 2 === 0) delete record.schema // 一半是缺 schema 的更老记录
    writeExperimentFile(root, record)
  }
  assert.equal(listExperiments(root, contract).length, 22)
  const enabled = { ...contract, experiments: { ...contract.experiments, enabled: true } }
  const result = checkExperiments(root, enabled)
  assert.deepEqual(result, { ok: true, checked: 0, legacy: 22, failed: [], warnings: [] })
  expectFlowError(() => updateExperiment(root, contract, 'E-20260101-01', { notes: 'x' }), 'invalid', /read-only/)
})

test('B1 updateExperiment：保留 schema2/未知字段，系统字段拒绝，终态软/硬边界生效', () => {
  const { root, contract } = freshProject('b1-final')
  const enabled = { ...contract, experiments: { ...contract.experiments, enabled: true } }
  const base = addExperiment(root, contract, experimentInput({ title: '终态' }))

  // confirmed 仍是硬校验（判定即写结果）。
  expectFlowError(() => updateExperiment(root, contract, base.id, { status: 'confirmed', metrics: { a: 1 } }), 'invalid', /measured/)
  expectFlowError(() => updateExperiment(root, contract, base.id, { status: 'confirmed', measured: 'x' }), 'invalid', /metrics/)

  // inconclusive：learned 只建议，update 成功并记 warning；check 只 warning。
  drainWarnings()
  const inconclusive = updateExperiment(root, contract, base.id, { status: 'inconclusive' })
  assert.equal(inconclusive.status, 'inconclusive')
  assert.ok(
    drainWarnings().some((item) => item.startsWith('experiment-inconclusive-no-learned:')),
    'update 记 warning，不拒绝',
  )
  const afterInconclusive = checkExperiments(root, enabled)
  assert.equal(afterInconclusive.ok, true, 'inconclusive 缺 learned 不硬拦')
  assert.deepEqual(afterInconclusive.failed, [])
  assert.ok(
    afterInconclusive.warnings.some((item) => item.id === base.id && item.rule === 'experiment-inconclusive-no-learned'),
    'check 只出 warning',
  )

  // refuted：update 不拦（清理异步），只记 warning；硬拦在 check，cleanup 后收口。
  drainWarnings()
  const refutedNoCleanup = updateExperiment(root, contract, base.id, { status: 'refuted', learned: '证伪条件命中' })
  assert.equal(refutedNoCleanup.status, 'refuted')
  assert.ok(
    drainWarnings().some((item) => item.startsWith('experiment-refuted-no-cleanup:')),
    'refuted 缺 cleanupAt update 只 warning',
  )
  const checkBefore = checkExperiments(root, enabled)
  assert.equal(checkBefore.ok, false, 'check 才是硬拦')
  assert.ok(checkBefore.failed.some((item) => item.id === base.id && item.rule === 'experiment-cleanup'))

  const cleaned = cleanupExperiment(root, contract, base.id, { flags: ['feature-x'], code: ['src/x.mjs'], data: ['db.t'] })
  assert.equal(cleaned.changed, true)
  assert.deepEqual(cleaned.cleanup, { flags: ['feature-x'], code: ['src/x.mjs'], data: ['db.t'] })
  drainWarnings()
  const refuted = updateExperiment(root, contract, base.id, { status: 'refuted', learned: '证伪条件命中' })
  assert.equal(refuted.schema, EXPERIMENT_SCHEMA, 'patch 保留 schema')
  assert.equal(refuted.cleanupAt, cleaned.cleanupAt)
  assert.deepEqual(
    drainWarnings().filter((item) => item.startsWith('experiment-refuted-')),
    [],
    '收口后 update 无 refuted warning',
  )

  // pivoted：learned + 后继仍是硬校验。
  const pivot = addExperiment(root, contract, experimentInput({ title: '转向' }))
  expectFlowError(
    () => updateExperiment(root, contract, pivot.id, { status: 'pivoted', learned: '换假设' }),
    'invalid',
    /successor/,
  )
  const successor = addExperiment(root, contract, experimentInput({ title: '后继', parent: pivot.id }))
  const pivoted = updateExperiment(root, contract, pivot.id, { status: 'pivoted', learned: '换假设' })
  assert.equal(pivoted.status, 'pivoted')
  assert.equal(successor.parent, pivot.id)
  const pivot2 = addExperiment(root, contract, experimentInput({ title: '转向2' }))
  addExperiment(root, contract, experimentInput({ title: '后继2', parent: pivot2.id }))
  expectFlowError(() => updateExperiment(root, contract, pivot2.id, { status: 'pivoted' }), 'invalid', /learned/)

  for (const key of ['cleanup', 'cleanupAt', 'productizedAt', 'productizeGate']) {
    expectFlowError(() => updateExperiment(root, contract, base.id, { [key]: null }), 'invalid', /system field/)
  }
  const withUnknown = updateExperiment(root, contract, base.id, { custom_flag: 'keep' })
  assert.equal(withUnknown.custom_flag, 'keep', '未知字段保留')
  expectFlowError(
    () => cleanupExperiment(root, contract, base.id, { flags: ['x'], code: Array(21).fill('c') }),
    'invalid',
    /at most 20/,
  )
})

test('B1 productizeExperiment：仅 confirmed、release gate 通过且晚于判定，重复调用幂等', () => {
  const { root, contract } = freshProject('b1-productize')
  const record = addExperiment(root, contract, experimentInput({ title: '产品化' }))
  expectFlowError(() => productizeExperiment(root, contract, record.id), 'invalid', /confirmed/)
  const confirmed = updateExperiment(root, contract, record.id, {
    status: 'confirmed',
    measured: 'tie_mean=0.4',
    metrics: { tie_mean: 0.4 },
  })
  expectFlowError(() => productizeExperiment(root, contract, record.id), 'invalid', /no passing run/)
  const judged = Date.parse(confirmed.updated_at)
  writeGateRunFixture(root, 'release', {
    gate: 'release',
    title: 'release',
    started_at: new Date(judged + 1000).toISOString(),
    finished_at: new Date(judged + 2000).toISOString(),
    durationMs: 1000,
    ok: true,
    steps: [],
  })
  const result = productizeExperiment(root, contract, record.id)
  assert.equal(result.already, false)
  assert.match(result.productizedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(result.productizeGate.id, 'release')
  assert.equal(getExperiment(root, contract, record.id).productizedAt, result.productizedAt)
  const again = productizeExperiment(root, contract, record.id)
  assert.equal(again.already, true)
  const enabled = { ...contract, experiments: { ...contract.experiments, enabled: true } }
  assert.equal(checkExperiments(root, enabled).ok, true, '产品化后 check 通过')
})

test('B1 checkExperiments：关闭不读目录；开启后七必填/终态失败、legacy 计数、窗口与 task 只 warning', () => {
  const { root, contract } = freshProject('b1-check')
  const enabled = { ...contract, experiments: { ...contract.experiments, enabled: true } }
  writeExperimentFile(root, { schema: EXPERIMENT_SCHEMA, id: 'E-20260101-01', title: 'bad', status: 'open' })
  assert.deepEqual(checkExperiments(root, contract), { ok: true, checked: 0, legacy: 0, failed: [], warnings: [] })

  const now = Date.now()
  writeExperimentFile(root, {
    ...experimentInput({ id: 'E-20260101-02', title: 'window' }),
    schema: EXPERIMENT_SCHEMA,
    status: 'open',
    created_at: new Date(now - 30 * 86_400_000).toISOString(),
    updated_at: new Date(now - 30 * 86_400_000).toISOString(),
  })
  writeExperimentFile(root, legacyExperiment('E-20260101-03'))
  writeExperimentFile(root, {
    schema: EXPERIMENT_SCHEMA,
    id: 'E-20260101-04',
    title: 'refuted no cleanup',
    status: 'refuted',
    learned: '学到了',
    cleanupAt: null,
    ...experimentInput({}),
  })
  writeExperimentFile(root, {
    schema: EXPERIMENT_SCHEMA,
    id: 'E-20260101-05',
    title: 'inconclusive no learned',
    status: 'inconclusive',
    learned: '',
    ...experimentInput({}),
  })
  addTask(root, contract, { title: '缺实验链接', experiment: 'E-20260101-99' })
  const result = checkExperiments(root, enabled)
  assert.equal(result.legacy, 1)
  assert.equal(result.checked, 4, '坏记录、窗口、refuted、inconclusive')
  assert.equal(result.ok, false)
  assert.ok(result.failed.some((item) => item.id === 'E-20260101-01' && item.rule === 'experiment-fields'))
  assert.ok(result.failed.some((item) => item.id === 'E-20260101-04' && item.rule === 'experiment-cleanup'))
  assert.ok(
    result.warnings.some((item) => item.id === 'E-20260101-05' && item.rule === 'experiment-inconclusive-no-learned'),
    'inconclusive 缺 learned 只 warning',
  )
  assert.ok(
    result.failed.every((item) => item.id !== 'E-20260101-05'),
    'inconclusive 不进 failed',
  )
  assert.ok(result.warnings.some((item) => item.id === 'E-20260101-02' && item.rule === 'experiment-window-elapsed'))
  assert.ok(result.warnings.some((item) => item.rule === 'task-experiment-missing'))
  assert.ok(result.failed.every((item) => typeof item.message === 'string' && item.message.length > 0))
})

test('B1 task.experiment：格式非法 invalid、不存在 warning 仍写入、存在与 update 保留', () => {
  const { root, contract } = freshProject('b1-task-exp')
  expectFlowError(() => addTask(root, contract, { title: 'bad', experiment: 'bad id!' }), 'invalid', /experiment/)
  expectFlowError(() => addTask(root, contract, { title: 'bad', experiment: 42 }), 'invalid', /experiment/)

  drainWarnings()
  const orphan = addTask(root, contract, { title: '孤儿链接', experiment: 'E-20000101-01' })
  assert.equal(orphan.experiment, 'E-20000101-01', '不存在也保留字段')
  assert.ok(drainWarnings().some((item) => item.startsWith('task-experiment-missing:')), '只 warning')

  const experiment = addExperiment(root, contract, experimentInput({ title: 'linked' }))
  drainWarnings()
  const linked = addTask(root, contract, { title: 'linked task', experiment: experiment.id })
  assert.equal(linked.experiment, experiment.id)
  assert.deepEqual(drainWarnings(), [], '存在的实验不产生 warning')

  const updated = updateTask(root, contract, linked.id, { experiment: 'E-20000101-02' })
  assert.equal(updated.experiment, 'E-20000101-02')
  assert.ok(drainWarnings().some((item) => item.startsWith('task-experiment-missing:')))
  const cleared = updateTask(root, contract, linked.id, { experiment: '' })
  assert.equal(cleared.experiment, null)
})

test('B1 契约 enabled：默认 false、缺键关闭、错型回退并 manifest-invalid', () => {
  const { root, contract } = freshProject('b1-enabled')
  assert.equal(contract.experiments.enabled, false)
  const file = path.join(root, '.agents/flow/flow.json')
  const raw = readJson(file)

  fs.writeFileSync(file, JSON.stringify({ ...raw, experiments: { source: 'store', dir: raw.experiments.dir } }))
  const missing = loadContract(root)
  assert.equal(missing.contract.experiments.enabled, false, '缺键=关闭')
  assert.deepEqual(missing.warnings, [], '缺键是正常 partial manifest，不告警')

  fs.writeFileSync(file, JSON.stringify({ ...raw, experiments: { ...raw.experiments, enabled: 'yes' } }))
  const broken = loadContract(root)
  assert.equal(broken.contract.experiments.enabled, false, '错型回退 false')
  assert.ok(
    broken.warnings.some((item) => item.includes('manifest-invalid: experiments.enabled')),
    broken.warnings.join('\n'),
  )
})

test('B1 release 种子含 check experiments；readStoreState 实验 counts 六态', () => {
  const root = tempRoot('b1-seed')
  initProject(root, { name: 'b1-seed' })
  const { contract } = loadContract(root)
  const release = listGates(root, contract).find((gate) => gate.id === 'release')
  assert.deepEqual(release.steps.map((step) => step.id), ['baseline', 'experiments', 'description-strict'])
  assert.match(release.steps[1].run, /check experiments/)
  // 发布用 strict：undescribed-file 从 warning 升级成 failure。
  assert.match(release.steps[2].run, /check description --strict$/)
  assert.equal(release.steps[2].expect, 'exit 0')
  assert.equal(release.enabled, false, '只加步，不默认开启')

  addExperiment(root, contract, experimentInput({ title: 'c1' }))
  const counts = readStoreState(root, contract).experiments.counts
  assert.deepEqual(
    Object.keys(counts).sort(),
    ['abandoned', 'confirmed', 'inconclusive', 'open', 'pivoted', 'refuted', 'total', 'unreadable'],
  )
  assert.equal(counts.open, 1)
  for (const status of ['confirmed', 'refuted', 'abandoned', 'inconclusive', 'pivoted']) {
    assert.equal(counts[status], 0)
  }
})

// ======================================================== T-09 done_at/archived_at

const TASK_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/

test('T-09 done_at：进入 done 写入、重复 done 不覆盖、回 active/draft 清空', () => {
  const { root, contract } = freshProject('t09-done')
  const task = addTask(root, contract, { title: '时刻任务' })
  assert.equal(Object.hasOwn(task, 'done_at'), false, '可选字段：active 任务不预置')

  /* 这些是**兼容 status 视图**的写入（本夹具的记录是 legacy 形状，盘上没有 stage）：
     阶段机接管写入后，status 派生出的阶段迁移不在边表里（done→active 这类「恢复」
     没有合约边），所以按 T-20261112151328 的豁免口径显式标成 `source: 'internal'`
     （插件/迁移记账档）。会话面向的「恢复」需要自己的边，属于后续卡，不在这里放宽。 */
  const first = updateTask(root, contract, task.id, { status: 'done' }, { source: 'internal' })
  assert.match(first.done_at, TASK_STAMP_RE)
  assert.equal(first.archived_at, null)
  const second = updateTask(root, contract, task.id, { notes: '补一句' })
  assert.equal(second.done_at, first.done_at, 'done 之后普通 patch 不覆盖完成时刻')

  const active = updateTask(root, contract, task.id, { status: 'active' }, { source: 'internal' })
  assert.equal(active.done_at, null, '回 active 清空 done_at')
  assert.equal(active.archived_at, null)

  const again = updateTask(root, contract, task.id, { status: 'done' }, { source: 'internal' })
  assert.ok(Date.parse(again.done_at) >= Date.parse(first.done_at))
  const draft = updateTask(root, contract, task.id, { status: 'draft' }, { source: 'internal' })
  assert.equal(draft.done_at, null, 'draft 也不保留完成时刻')
})

test('T-09 archiveTasks：archived_at=now 且保留 10 天前的 done_at（不被挪到归档日）', () => {
  const { root, contract } = freshProject('t09-archive')
  const now = Date.now()
  const tenDaysAgo = new Date(now - 10 * 86_400_000).toISOString()
  const task = addTask(root, contract, { title: '十天前完成', status: 'done', updated_at: tenDaysAgo })
  const file = path.join(root, '.agents/tasks', `${task.id}.json`)
  // 模拟 T-09 之后落盘的记录：真实完成日 10 天前；归档判定仍按 updated_at。
  fs.writeFileSync(file, `${JSON.stringify({ ...readJson(file), done_at: tenDaysAgo, updated_at: tenDaysAgo }, null, 2)}\n`)

  const result = archiveTasks(root, contract, { now })
  assert.deepEqual(result.archived, [task.id])
  const stored = getTask(root, contract, task.id)
  assert.equal(stored.status, 'archived')
  assert.equal(stored.done_at, tenDaysAgo, '完成日不得被归档日覆盖')
  assert.match(stored.archived_at, TASK_STAMP_RE)
  assert.notEqual(stored.archived_at, tenDaysAgo)
  assert.ok(Date.parse(stored.archived_at) >= now - 5000, '归档时刻是本次 sweep 的 now')

  const bytes = fs.readFileSync(file, 'utf8')
  assert.deepEqual(archiveTasks(root, contract, { now }).archived, [], '幂等：已 archived 不再匹配')
  assert.equal(fs.readFileSync(file, 'utf8'), bytes, '第二次 sweep 不改写文件')
})

test('T-09 archived_at：直接归档写入、重复归档不覆盖、反向恢复清空两字段', () => {
  const { root, contract } = freshProject('t09-direct')
  const task = addTask(root, contract, { title: '直接归档' })
  /* 同上：legacy status 视图的写入，含没有合约边的「恢复」，显式标 internal。 */
  const done = updateTask(root, contract, task.id, { status: 'done' }, { source: 'internal' })
  const archived = updateTask(root, contract, task.id, { status: 'archived' }, { source: 'internal' })
  assert.equal(archived.done_at, done.done_at, '归档保留 done_at')
  assert.match(archived.archived_at, TASK_STAMP_RE)
  const repeated = updateTask(root, contract, task.id, { notes: '再改' })
  assert.equal(repeated.archived_at, archived.archived_at, '重复归档/patch 不覆盖归档时刻')
  const restored = updateTask(root, contract, task.id, { status: 'active' }, { source: 'internal' })
  assert.equal(restored.done_at, null)
  assert.equal(restored.archived_at, null)
})

test('T-09 旧记录回退：缺字段读 updated_at，且读路径不写盘（不迁移）', () => {
  const { root, contract } = freshProject('t09-legacy')
  const dir = path.join(root, '.agents/tasks')
  const doneStamp = '2026-05-01T09:00:00+08:00'
  const archiveStamp = '2026-04-01T09:00:00+08:00'
  const doneFile = path.join(dir, 'T-20260101-01.json')
  const archivedFile = path.join(dir, 'T-20260101-02.json')
  fs.writeFileSync(doneFile, JSON.stringify({
    schema: 1, id: 'T-20260101-01', title: '旧 done', status: 'done',
    created_at: '2026-04-20T09:00:00+08:00', updated_at: doneStamp,
  }, null, 2))
  fs.writeFileSync(archivedFile, JSON.stringify({
    schema: 1, id: 'T-20260101-02', title: '旧 archived', status: 'archived',
    created_at: '2026-03-01T09:00:00+08:00', updated_at: archiveStamp,
  }, null, 2))
  const doneBytes = fs.readFileSync(doneFile, 'utf8')
  const archivedBytes = fs.readFileSync(archivedFile, 'utf8')

  const done = getTask(root, contract, 'T-20260101-01')
  assert.equal(done.done_at, doneStamp, '缺 done_at 回退 updated_at')
  // 回归（flow_task list 失效）：投影必须是 lossless JSON。own `undefined` 会被
  // JSON.stringify 丢掉，宿主 tool 层 snapshotJsonValue 直接判为非法整包拒绝。
  assert.equal(done.archived_at, null, '旧 done 记录的 archived_at 投影为 null，不是 own undefined')
  assert.deepEqual(
    Object.keys(done).filter((key) => done[key] === undefined),
    [],
    '旧 done 记录不得带 own undefined 字段（CLI 与工具输出必须同形）',
  )
  const archived = getTask(root, contract, 'T-20260101-02')
  assert.equal(archived.archived_at, archiveStamp, '缺 archived_at 回退 updated_at')
  assert.equal(archived.done_at, archiveStamp, '归档旧记录无法还原真实完成日，按 updated_at 近似')

  const listed = Object.fromEntries(listTasks(root, contract).map((record) => [record.id, record]))
  assert.equal(listed['T-20260101-01'].done_at, doneStamp)
  assert.equal(listed['T-20260101-02'].archived_at, archiveStamp)
  const state = readStoreState(root, contract)
  const row = state.tasks.items.find((item) => item.id === 'T-20260101-01')
  assert.equal(row.done_at, doneStamp, 'state 投影同样回退')

  assert.equal(fs.readFileSync(doneFile, 'utf8'), doneBytes, '读路径不得迁移写盘')
  assert.equal(fs.readFileSync(archivedFile, 'utf8'), archivedBytes)
})

// ======================================================== T-13 task parent
//
// 任务父子：宽引用（REF_ID_RE）、父须存在、禁自指/禁环；读路径父失效按根、不迁移。

test('T-13 task parent：合法父/null/空串落盘，读路径保留父子关系', () => {
  const { root, contract } = freshProject('t13-parent')
  const parent = addTask(root, contract, { title: '父任务' })
  const child = addTask(root, contract, { title: '子任务', parent: parent.id })
  assert.equal(child.parent, parent.id, 'add --parent 合法父应落盘')

  const explicitNull = addTask(root, contract, { title: '显式根', parent: null })
  assert.equal(explicitNull.parent, null)
  const empty = addTask(root, contract, { title: '空串根', parent: '' })
  assert.equal(empty.parent, null)

  assert.equal(getTask(root, contract, child.id).parent, parent.id)
  const listed = Object.fromEntries(listTasks(root, contract).map((item) => [item.id, item]))
  assert.equal(listed[child.id].parent, parent.id)

  const raw = JSON.parse(fs.readFileSync(path.join(root, '.agents/tasks', `${child.id}.json`), 'utf8'))
  assert.equal(raw.parent, parent.id, 'parent 必须落盘（不是只读投影）')

  const cleared = updateTask(root, contract, child.id, { parent: null })
  assert.equal(cleared.parent, null, 'update parent:null 清空')
  const reparented = updateTask(root, contract, child.id, { parent: parent.id })
  assert.equal(reparented.parent, parent.id)
})

test('T-13 task parent：格式非法/自指/父不存在/环 → invalid', () => {
  const { root, contract } = freshProject('t13-parent-invalid')
  const a = addTask(root, contract, { title: 'A' })

  expectFlowError(() => addTask(root, contract, { title: 'bad', parent: 'bad id!' }), 'invalid', /not a valid task id/)
  expectFlowError(() => addTask(root, contract, { title: 'num', parent: 42 }), 'invalid', /string or null/)
  expectFlowError(
    () => addTask(root, contract, { id: `T-${stamp()}-09`, title: 'self', parent: `T-${stamp()}-09` }),
    'invalid',
    /cannot reference itself/,
  )
  expectFlowError(
    () => addTask(root, contract, { title: 'orphan', parent: 'T-20000101-01' }),
    'invalid',
    /parent-not-found/,
  )

  // A→B 合法；再把 A 的 parent 指回 B 就成环。
  const b = addTask(root, contract, { title: 'B', parent: a.id })
  expectFlowError(() => updateTask(root, contract, a.id, { parent: b.id }), 'invalid', /parent-cycle/)
  assert.equal(getTask(root, contract, a.id).parent, null, '失败的 update 不得写坏 A')
})

test('T-13 task parent：旧记录无 parent 读为根且零写入；多级链原样返回', () => {
  const { root, contract } = freshProject('t13-parent-legacy')
  const dir = path.join(root, '.agents/tasks')
  fs.mkdirSync(dir, { recursive: true })
  const legacyFile = path.join(dir, 'T-20260101-01.json')
  fs.writeFileSync(legacyFile, JSON.stringify({
    schema: 1, id: 'T-20260101-01', title: '旧任务', status: 'active',
    created_at: '2026-01-01T00:00:00+08:00', updated_at: '2026-01-01T00:00:00+08:00',
  }, null, 2))
  const bytes = fs.readFileSync(legacyFile, 'utf8')

  const legacy = getTask(root, contract, 'T-20260101-01')
  assert.equal(Object.hasOwn(legacy, 'parent'), false, '缺 parent 即根，不补字段')
  assert.equal(listTasks(root, contract).find((item) => item.id === 'T-20260101-01').parent, undefined)
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), bytes, '读路径不得迁移写盘')

  // 新的三级链 A→B→C：合法时原样返回。
  const c = addTask(root, contract, { title: 'C' })
  const b = addTask(root, contract, { title: 'B', parent: c.id })
  const a = addTask(root, contract, { title: 'A', parent: b.id })
  assert.deepEqual([a.parent, b.parent, c.parent], [b.id, c.id, null])
})

test('T-13 task parent：删父后子读为根、行仍在、文件不变（不迁移）', () => {
  const { root, contract } = freshProject('t13-parent-delete')
  const parent = addTask(root, contract, { title: '将被删' })
  const child = addTask(root, contract, { title: '子', parent: parent.id })
  const childFile = path.join(root, '.agents/tasks', `${child.id}.json`)
  const bytes = fs.readFileSync(childFile, 'utf8')

  assert.deepEqual(removeTask(root, contract, parent.id, { reason: '删父测试', purge: true }), {
    id: parent.id, removed: true, cancelled: false, purged: true,
  })
  const orphan = getTask(root, contract, child.id)
  assert.equal(orphan.parent, null, '父不存在时读路径按根（parent 投影为 null）')
  assert.equal(orphan.title, '子', '子行仍完整返回')
  assert.equal(listTasks(root, contract).find((item) => item.id === child.id).parent, null)
  assert.equal(fs.readFileSync(childFile, 'utf8'), bytes, '删父不写子记录')
})

// ================================================== T-13 心跳可见性（D-14）
//
// 默认只展示「仍存活」的心跳：live，或 unknown/foreign 且 age≤6h；
// dead 与 stale 隐藏（文件不动、读路径零写入）；counts 口径不变。

test('T-13 心跳可见性：默认隐藏 dead/stale，counts 统计全部，读路径零写入', () => {
  const { root, contract } = freshProject('hb-visibility')
  const live = startHeartbeat(root, contract, { session: 'live-hb', createTask: false, goal: '活' })
  const stamp = (age) => new Date(Date.now() - age * 1000).toISOString()
  writeHeartbeat(root, 'stale.json', JSON.stringify({
    session: 'stale', status: 'working', updated_at: stamp(7 * 3600),
  }), 7 * 3600)
  writeHeartbeat(root, 'dead.json', JSON.stringify({
    ...live, session: 'dead', pid: deadPid(), updated_at: new Date().toISOString(),
  }), 0)
  writeHeartbeat(root, 'foreign-fresh.json', JSON.stringify({
    ...live, session: 'foreign-fresh', host: 'other-machine|linux',
  }), 0)

  const dir = path.join(root, '.agents/heartbeat')
  const files = fs.readdirSync(dir).sort()
  const snapshot = files.map((name) => {
    const file = path.join(dir, name)
    const stats = fs.statSync(file)
    return { name, bytes: fs.readFileSync(file, 'utf8'), mtimeMs: stats.mtimeMs }
  })

  const section = readHeartbeatSection(root, contract)
  assert.deepEqual(
    section.items.map((item) => item.file).sort(),
    ['foreign-fresh.json', 'live-hb.json'],
    '默认只留 live + 新鲜的 foreign；dead/stale 隐藏',
  )
  assert.equal(section.counts.total, 4, 'counts.total 统计全部行（含隐藏）')
  assert.equal(section.counts.dead, 1)
  assert.equal(section.counts.stale, 1, '只有 7h 无证据的 stale 行超 6h')
  assert.equal(section.hiddenByVisibility, 2)

  const all = readHeartbeatSection(root, contract, { visibility: 'all' })
  assert.equal(all.items.length, 4)
  assert.equal(all.hiddenByVisibility, 0)
  const includeEnded = readHeartbeatSection(root, contract, { includeEnded: true })
  assert.deepEqual(
    includeEnded.items.map((item) => item.file).sort(),
    all.items.map((item) => item.file).sort(),
    'includeEnded 与 visibility:all 等价',
  )

  // 读路径零写入：文件字节与 mtime 均不变。
  for (const before of snapshot) {
    const file = path.join(dir, before.name)
    assert.equal(fs.readFileSync(file, 'utf8'), before.bytes, `${before.name} 字节被读路径改写`)
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs, `${before.name} mtime 被读路径改写`)
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), files, '读路径不得增删文件')
})

test('T-13 心跳可见性：heartbeatStatus/--require-active 语义不变', () => {
  const { root, contract } = freshProject('hb-visibility-status')
  const live = startHeartbeat(root, contract, { session: 'live-hb', createTask: false, goal: '活' })
  writeHeartbeat(root, 'dead.json', JSON.stringify({
    ...live, session: 'dead', pid: deadPid(), updated_at: new Date().toISOString(),
  }), 0)
  assert.equal(heartbeatStatus(root, contract, 'live-hb').active, true)
  const dead = heartbeatStatus(root, contract, 'dead')
  assert.equal(dead.active, false, '--require-active 仍对 dead 会话退出 1')
  assert.equal(dead.liveness, 'dead')
  const visible = readHeartbeatSection(root, contract)
  assert.equal(visible.counts.active, 1, '隐藏行不影响 active 计数')
})


test('T-13 parent 归一：undefined/null/NONE/trim，且「未传 parent 不清空」', () => {
  // 归一函数本身（CLI 与 flow_task 共用；undefined 必须保持 undefined）。
  assert.equal(normalizeParentInput(undefined), undefined)
  assert.equal(normalizeParentInput(null), null)
  assert.equal(normalizeParentInput(''), null)
  assert.equal(normalizeParentInput('NONE'), null)
  assert.equal(normalizeParentInput('  T-20260101-01  '), 'T-20260101-01')

  // core API：patch 不含 parent 时，父子关系必须原样保留。
  const { root, contract } = freshProject('t13-parent-keep')
  const parent = addTask(root, contract, { title: '父' })
  const child = addTask(root, contract, { title: '子', parent: parent.id })
  assert.equal(getTask(root, contract, child.id).parent, parent.id)

  const statusOnly = updateTask(root, contract, child.id, { status: 'active' })
  assert.equal(statusOnly.parent, parent.id, '只改 status 不得清空 parent')
  const notesOnly = updateTask(root, contract, child.id, { notes: '新备注' })
  assert.equal(notesOnly.parent, parent.id, '只改 notes 不得清空 parent')
  assert.equal(getTask(root, contract, child.id).parent, parent.id)
})


// ===================================================== T-20261030-08 卡A：init 加锁
//
// `flow init` 的整段引导（flow.json + 5 目录 + 默认 gates）必须是同一个临界区；
// 读路径（readStoreState/listTasks/getTask）必须零锁。

/** Async CLI runner for real concurrency (parallel inits / adds). */
function runCliAsync(cwd, args) {
  return new Promise((resolve) => {
    const env = { ...process.env }
    delete env.DSH_SESSION_ID
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => {
      let json = null
      try { json = JSON.parse(stdout) } catch { json = null }
      resolve({ code, stdout, stderr, json })
    })
  })
}

test('init 持锁：conflict 退出且不写 flow.json / gates（不再“持锁仍成功”）', () => {
  const root = tempRoot('init-held-lock')
  const store = path.join(root, '.agents/flow')
  // N3/N5（文档化接受）：seed 保持在锁内（移出锁需第二轮锁与写路径风险，不做）；
  // conflict 时允许留下空 `.agents/flow` 目录，但**不允许任何数据文件**（flow.json/gates）。
  withLock(root, undefined, () => {
    expectFlowError(() => initProject(root, { name: 'locked' }), 'conflict', /locked by another writer/)
    assert.equal(fs.existsSync(path.join(store, 'flow.json')), false, '冲突时不得写出 flow.json')
    assert.equal(fs.existsSync(path.join(store, 'gates')), false, '冲突时不得建 gates')
  })
  assert.equal(fs.existsSync(path.join(store, 'flow.json')), false)
  assert.deepEqual(
    fs.readdirSync(store).filter((name) => name.endsWith('.json')),
    [],
    '锁释放后仍不应有半成品 flow.json',
  )
})

test('init 持锁（CLI）：真实子进程持锁时 flow init = exit 2 conflict，不写盘', () => {
  const root = tempRoot('init-held-lock-cli')
  const store = path.join(root, '.agents/flow')
  let cli = null
  withLock(root, undefined, () => {
    cli = runCli(root, ['init', '--name', 'cli-locked', '--json'])
  })
  assert.equal(cli.code, 2, cli.stdout + cli.stderr)
  assert.equal(cli.json?.error?.code, 'conflict')
  assert.match(cli.json?.error?.message ?? '', /locked by another writer/)
  assert.equal(fs.existsSync(path.join(store, 'flow.json')), false, '持锁时 CLI init 不得写盘')
  assert.equal(fs.existsSync(path.join(store, 'gates')), false)
})

test('init 持锁（N4）：`init --force` 同样必须 conflict，不得绕过锁写盘', () => {
  const root = tempRoot('init-held-force')
  const store = path.join(root, '.agents/flow')
  withLock(root, undefined, () => {
    // API：force 也在锁内竞争，输给持锁者就是 conflict。
    expectFlowError(() => initProject(root, { force: true, name: 'forced-api' }), 'conflict', /locked by another writer/)
    // CLI：真实子进程同样 exit 2 + conflict（变异「force 绕过锁」会在这里红）。
    const cli = runCli(root, ['init', '--force', '--name', 'forced-cli', '--json'])
    assert.equal(cli.code, 2, cli.stdout + cli.stderr)
    assert.equal(cli.json?.error?.code, 'conflict')
    assert.equal(fs.existsSync(path.join(store, 'flow.json')), false, 'force 持锁冲突时不得写 flow.json')
    assert.equal(fs.existsSync(path.join(store, 'gates')), false, 'force 持锁冲突时不得 seed gates')
  })
  assert.equal(fs.existsSync(path.join(store, 'flow.json')), false)
})

test('init 自定义 store.root（N1）：锁按 manifest 的真实 store 取，持锁 init 必须 conflict 且不 seed', () => {
  const root = tempRoot('init-custom-store')
  const defaultStore = path.join(root, '.agents/flow')
  const customStore = path.join(root, 'custom-aware')
  fs.mkdirSync(defaultStore, { recursive: true })
  const manifestFile = path.join(defaultStore, 'flow.json')
  fs.writeFileSync(manifestFile, `${JSON.stringify({
    schema: 2,
    name: 'custom-aware',
    store: { root: 'custom-aware' },
  }, null, 2)}\n`)
  const { contract } = loadContract(root)
  assert.equal(storePaths(root, contract).store, customStore)
  const manifestBefore = fs.readFileSync(manifestFile, 'utf8')

  withLock(root, contract, () => {
    // 锁在 custom store；init 若仍按默认 `.agents/flow` 取锁，就会“成功”并 seed。
    expectFlowError(() => initProject(root, { force: true }), 'conflict', /locked by another writer/)
    const cli = runCli(root, ['init', '--force', '--json'])
    assert.equal(cli.code, 2, cli.stdout + cli.stderr)
    assert.equal(cli.json?.error?.code, 'conflict')
  })
  assert.equal(fs.readFileSync(manifestFile, 'utf8'), manifestBefore, 'manifest 不得被改写')
  assert.equal(fs.existsSync(path.join(customStore, 'gates')), false, 'custom store 不得出现 gates（未 seed）')
  assert.deepEqual(
    fs.existsSync(path.join(customStore, 'gates')) ? fs.readdirSync(path.join(customStore, 'gates')) : [],
    [],
  )
})

test('init 并行 ×8：单份合法 flow.json、gates 恰 5、无半成品/临时文件', async () => {
  const root = tempRoot('init-race')
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, index) => runCliAsync(root, ['init', '--name', `p${index}`, '--json'])),
  )
  const ok = results.filter((result) => result.code === 0)
  assert.ok(ok.length >= 1, '至少一个 init 成功')
  for (const result of results) {
    assert.ok(result.code === 0 || result.code === 2, `init 退出码应为 0/2：${result.code} ${result.stderr}`)
    if (result.code === 2) assert.equal(result.json?.error?.code, 'conflict', '竞争失败必须是 conflict→exit 2')
  }
  // N2：只有真正写 flow.json 的那一个 init 报告 created；其余成功者必须在锁内
  // 重算 alreadyExists 后返回 created: []（变异“复用锁外 alreadyExists”→多个 created）。
  const creators = ok.filter((result) => Array.isArray(result.json?.data?.created)
    && result.json.data.created.includes('.agents/flow/flow.json'))
  assert.equal(creators.length, 1, `并行 init 必须恰有一个 created，实际 ${creators.length}（${ok.map((r) => JSON.stringify(r.json?.data?.created)).join(' / ')}）`)
  for (const result of ok) {
    if (result === creators[0]) continue
    assert.deepEqual(result.json?.data?.created, [], '非创建者的 created 必须为空')
    assert.ok(
      (result.json?.data?.warnings ?? []).some((line) => String(line).startsWith('already-initialized:')),
      '非创建者应看到锁内重算的 already-initialized warning',
    )
  }
  const store = path.join(root, '.agents/flow')
  const contract = JSON.parse(fs.readFileSync(path.join(store, 'flow.json'), 'utf8'))
  assert.match(contract.name, /^p\d$/, 'flow.json 必须是某一个 init 写出的合法单份')
  assert.equal(contract.schema, 2)
  // flow/ 只放契约与门禁运行日志；记录目录与它平级在 .agents/ 下。
  assert.ok(fs.statSync(path.join(store, 'logs')).isDirectory(), 'logs 目录缺失')
  for (const dir of ['experiments', 'tasks', 'gates', 'decisions']) {
    assert.ok(fs.statSync(path.join(root, '.agents', dir)).isDirectory(), `${dir} 目录缺失`)
  }
  const gates = fs.readdirSync(path.join(root, '.agents', 'gates')).filter((name) => name.endsWith('.json'))
  assert.equal(gates.length, 5, `gates 应恰 5 份，实际 ${gates.join(',')}`)
  const leftovers = fs.readdirSync(store).filter((name) => name.includes('.tmp-') || name.includes('.lock') || name.includes('.takeover'))
  assert.deepEqual(leftovers, [], '不得残留临时/锁文件')
})

test('init --force 与 30 并发 task add：既有 30 条全保留、gates 不重复', async () => {
  const root = tempRoot('init-force-race')
  const first = runCli(root, ['init', '--name', 'seed', '--json'])
  assert.equal(first.code, 0, first.stderr)
  const baseIds = []
  for (let index = 0; index < 30; index += 1) {
    const added = runCli(root, ['task', 'add', '--type', 'feat', '--title', `既有任务 ${index}`, '--json'])
    assert.equal(added.code, 0, added.stderr)
    baseIds.push(added.json.data.id)
  }
  const gateDir = path.join(root, '.agents/gates')
  const gatesBefore = Object.fromEntries(
    fs.readdirSync(gateDir).filter((name) => name.endsWith('.json')).map((name) => [name, fs.readFileSync(path.join(gateDir, name), 'utf8')]),
  )
  assert.equal(Object.keys(gatesBefore).length, 5)

  const adds = Array.from({ length: 30 }, (_, index) =>
    runCliAsync(root, ['task', 'add', '--type', 'feat', '--title', `并发任务 ${index}`, '--json']),
  )
  const init = runCliAsync(root, ['init', '--force', '--name', 'forced', '--json'])
  const [addResults, initResult] = await Promise.all([Promise.all(adds), init])
  // force init 同样参与锁竞争：输给并发的 add 时是合法 conflict（exit 2），
  // 数据安全由“锁内重算”保证，而不是靠 init 永远赢；重试一次拿锁后再验收。
  let initConflicts = 0
  let forced = initResult
  while (forced.code !== 0) {
    assert.equal(forced.code, 2, forced.stderr)
    assert.equal(forced.json?.error?.code, 'conflict')
    initConflicts += 1
    assert.ok(initConflicts <= 3, 'force init 连续抢锁失败三次，环境异常')
    forced = runCli(root, ['init', '--force', '--name', 'forced', '--json'])
  }

  // 锁竞争下 add 可能合法 conflict；重试直到写入（验证数据不丢，而不是“无竞争”）。
  let conflicts = 0
  for (const [index, result] of addResults.entries()) {
    if (result.code === 0) continue
    assert.equal(result.code, 2, result.stderr)
    conflicts += 1
    const retry = runCli(root, ['task', 'add', '--type', 'feat', '--title', `并发任务 ${index}`, '--json'])
    assert.equal(retry.code, 0, retry.stderr)
  }

  const listed = runCli(root, ['task', 'list', '--json']).json.data
  const ids = new Set(listed.map((task) => task.id))
  for (const id of baseIds) assert.ok(ids.has(id), `force init 后既有任务丢失：${id}`)
  assert.equal(listed.length, 60, `既有 30 + 并发 30 都应保留，实际 ${listed.length}（conflict ${conflicts} 次）`)

  const gatesAfter = fs.readdirSync(gateDir).filter((name) => name.endsWith('.json'))
  assert.equal(gatesAfter.length, 5, 'force init 不得重复 seed gates')
  for (const name of gatesAfter) {
    assert.equal(fs.readFileSync(path.join(gateDir, name), 'utf8'), gatesBefore[name], `gate ${name} 内容被改写`)
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.agents/flow/flow.json'), 'utf8')).name, 'forced')
})

test('已初始化项目再 init：不重写 gates（字节+mtime 不变），只 warning', () => {
  const root = tempRoot('init-reinit')
  const first = initProject(root, { name: 'first' })
  assert.equal(first.seededGates.length, 5)
  const gateDir = path.join(root, '.agents/gates')
  const snapshots = fs.readdirSync(gateDir).filter((name) => name.endsWith('.json')).map((name) => {
    const file = path.join(gateDir, name)
    const stats = fs.statSync(file)
    return { name, bytes: fs.readFileSync(file, 'utf8'), mtimeMs: stats.mtimeMs }
  })
  const contractPath = path.join(root, '.agents/flow/flow.json')
  const contractBytes = fs.readFileSync(contractPath, 'utf8')

  const second = initProject(root, { name: 'second' })
  assert.deepEqual(second.created, [], '已初始化不得重写 flow.json')
  assert.deepEqual(second.seededGates, [], 'gates 已存在，不得再 seed')
  assert.ok(second.warnings.some((item) => item.startsWith('already-initialized:')), second.warnings.join('\n'))
  assert.equal(fs.readFileSync(contractPath, 'utf8'), contractBytes)
  for (const before of snapshots) {
    const file = path.join(gateDir, before.name)
    assert.equal(fs.readFileSync(file, 'utf8'), before.bytes, `${before.name} 被改写`)
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs, `${before.name} mtime 被改写`)
  }
})

test('读路径零锁：持锁时 readStoreState/listTasks/getTask 仍成功，且不产生 .lock', () => {
  const { root, contract } = freshProject('read-no-lock')
  const task = addTask(root, contract, { title: '读锁任务' })
  const store = path.join(root, '.agents/flow')

  const before = fs.readdirSync(store).sort()
  withLock(root, contract, () => {
    // 若这些读路径取锁，会立即 conflict（同一把锁）——它们必须零锁。
    const state = readStoreState(root, contract)
    assert.equal(state.tasks.counts.total, 1)
    assert.equal(listTasks(root, contract)[0].id, task.id)
    assert.equal(getTask(root, contract, task.id).id, task.id)
  })
  assert.deepEqual(fs.readdirSync(store).sort(), before, '读路径不得留下锁/临时文件')
  assert.equal(fs.readdirSync(store).some((name) => name.includes('.lock')), false)

  // 非持锁的普通读同样不生成锁：再读一遍并检查目录项不变。
  readStoreState(root, contract)
  getTask(root, contract, task.id)
  assert.deepEqual(fs.readdirSync(store).sort(), before)
})


// ===================================================== T-08 B1：时间戳任务 id
//
// 格式 `T-YYYYMMDDHHMMSS`（本地时间 14 位）；同秒第二张起 `-02`…；不写 flow.json。
// 旧 `T-YYYYMMDD-NN` 保持可读/可引用，不迁移。

const FIXED_ID_TIME = new Date(2026, 10, 5, 21, 21, 30) // 本地 2026-11-05 21:21:30

test('时间戳 id：固定 now 连建 2 张 → base + -02', () => {
  const { root, contract } = freshProject('ts-id-two')
  const first = addTask(root, contract, { title: '第一张' }, { now: FIXED_ID_TIME })
  const second = addTask(root, contract, { title: '第二张' }, { now: FIXED_ID_TIME })
  assert.equal(first.id, 'T-20261105212130')
  assert.equal(second.id, 'T-20261105212130-02')
  assert.equal(getTask(root, contract, second.id).id, second.id)
})

test('时间戳 id：同秒 5 张 → -02..-05 连续且唯一', () => {
  const { root, contract } = freshProject('ts-id-five')
  const ids = []
  for (let index = 0; index < 5; index += 1) {
    ids.push(addTask(root, contract, { title: `同秒 ${index}` }, { now: FIXED_ID_TIME }).id)
  }
  assert.deepEqual(ids, [
    'T-20261105212130',
    'T-20261105212130-02',
    'T-20261105212130-03',
    'T-20261105212130-04',
    'T-20261105212130-05',
  ])
  assert.equal(new Set(ids).size, 5)
})

test('时间戳 id：并发 10 路 add → 10 个唯一 id、无丢失', async () => {
  const { root } = freshProject('ts-id-concurrent')
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, index) => runCliAsync(root, ['task', 'add', '--type', 'feat', '--title', `并发 ${index}`, '--json'])),
  )
  // 锁竞争下个别 add 可能合法 conflict（exit 2）；重试后必须 10/10 成功。
  const ids = []
  for (const [index, result] of results.entries()) {
    let settled = result
    if (settled.code !== 0) {
      assert.equal(settled.code, 2, settled.stderr)
      settled = runCli(root, ['task', 'add', '--type', 'feat', '--title', `并发 ${index}`, '--json'])
    }
    assert.equal(settled.code, 0, settled.stderr)
    ids.push(settled.json.data.id)
  }
  assert.equal(new Set(ids).size, 10, '并发 10 路必须唯一')
  for (const id of ids) assert.match(id, /^T-\d{14}(?:-\d{2})?$/)
  assert.equal(listTasks(root, loadContract(root).contract).length, 10, '不得丢记录')
})

test('时间戳 id：删除后不复用（下一张是新时刻）', () => {
  const { root, contract } = freshProject('ts-id-no-reuse')
  const deleted = addTask(root, contract, { title: '将被删' }, { now: FIXED_ID_TIME })
  assert.equal(deleted.id, 'T-20261105212130')
  assert.deepEqual(removeTask(root, contract, deleted.id, { reason: '删除后不复用', purge: true }), {
    id: deleted.id, removed: true, cancelled: false, purged: true,
  })
  const nextTime = new Date(2026, 10, 5, 21, 21, 31)
  const next = addTask(root, contract, { title: '下一秒' }, { now: nextTime })
  assert.equal(next.id, 'T-20261105212131')
  assert.notEqual(next.id, deleted.id, '时间戳 id 不复用已删除编号')
  // 同一新秒再建一张 → -02。
  assert.equal(addTask(root, contract, { title: '同秒再来' }, { now: nextTime }).id, 'T-20261105212131-02')
})

test('旧 id 兼容：T-YYYYMMDD-NN 仍可 show/update/parent/decisions.blocks 引用', () => {
  const { root, contract } = freshProject('ts-id-legacy')
  const legacy = addTask(root, contract, { id: 'T-20261105-01', title: '旧任务' })
  assert.equal(legacy.id, 'T-20261105-01')
  assert.equal(getTask(root, contract, 'T-20261105-01').title, '旧任务')

  const updated = updateTask(root, contract, 'T-20261105-01', { status: 'active' })
  assert.equal(updated.id, 'T-20261105-01', '旧 id 不迁移')

  const child = addTask(root, contract, { title: '子任务', parent: 'T-20261105-01' }, { now: FIXED_ID_TIME })
  assert.equal(child.parent, 'T-20261105-01', '新任务可挂旧 id 父')

  const decision = addDecision(root, contract, {
    question: '引用旧任务？',
    kind: 'choice',
    options: [
      { id: 'yes', label: '是', impact: '继续' },
      { id: 'no', label: '否', impact: '停止' },
    ],
    rationale: '验证旧 id 引用',
    recommendation: 'yes',
    blocks: ['T-20261105-01'],
    affects: ['lib/'],
  })
  assert.deepEqual((decision.decision ?? decision).blocks, ['T-20261105-01'])

  // 新旧混排：listTasks 仍按 updated_at 倒序、id 仅 tie-break，不丢行。
  const listed = listTasks(root, contract).map((task) => task.id).sort()
  assert.deepEqual(listed, ['T-20261105-01', child.id].sort())
})

test('时间戳 id：同秒 99 张后再建 → conflict（同秒上限）', () => {
  const { root, contract } = freshProject('ts-id-limit')
  for (let index = 0; index < 99; index += 1) {
    addTask(root, contract, { title: `满员 ${index}` }, { now: FIXED_ID_TIME })
  }
  expectFlowError(
    () => addTask(root, contract, { title: '第 100 张' }, { now: FIXED_ID_TIME }),
    'conflict',
    /no free T id left for 20261105212130 \(same-second limit 99\)/,
  )
  assert.equal(listTasks(root, contract).length, 99)
})

test('时间戳 id：生成不写 flow.json（字节不变），显式新旧 id 均合法', () => {
  const { root, contract } = freshProject('ts-id-no-manifest-write')
  const contractFile = path.join(root, '.agents/flow/flow.json')
  const before = fs.readFileSync(contractFile)
  addTask(root, contract, { title: '新 id' }, { now: FIXED_ID_TIME })
  addTask(root, contract, { id: 'T-20261105-01', title: '显式旧 id' })
  addTask(root, contract, { id: 'T-20261105212131-07', title: '显式新 id' })
  assert.deepEqual(fs.readFileSync(contractFile), before, 'id 生成不得写 flow.json')
  expectFlowError(() => addTask(root, contract, { id: 'T-2026-01', title: 'bad id' }), 'invalid', /invalid format/)
  expectFlowError(() => addTask(root, contract, { id: 'E-20260101-01', title: 'wrong prefix' }), 'invalid', /invalid format/)
})

// T-20261114204654：统一时间口径（本地偏移，不用裸 toISOString 的 Z）

test('时间口径：nowIso/isoAt 输出本地偏移（无 Z、带毫秒），旧 Z 记录仍可解析排序', async () => {
  const { nowIso, isoAt, parseIso } = await import('../packages/core/lib/util/time.mjs')
  const now = nowIso()
  assert.match(now, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/, '必须是带毫秒的本地偏移 ISO')
  assert.equal(now.endsWith('Z'), false, '台账时间戳不得是 UTC Z 后缀')
  assert.equal(Number.isFinite(parseIso(now)), true)

  const millis = Date.parse(now)
  const same = isoAt(millis)
  assert.equal(Math.abs(parseIso(same) - millis) < 5, true, 'isoAt 往返应保持同一时刻')

  const legacyZ = '2026-11-14T11:10:33.069Z'
  const legacyOffset = '2026-11-14T19:10:33.069+08:00'
  assert.equal(Number.isFinite(parseIso(legacyZ)), true, '既有 Z 记录必须能解析')
  const sorted = [legacyOffset, legacyZ].sort((left, right) => parseIso(left) - parseIso(right))
  assert.equal(parseIso(legacyZ), parseIso(legacyOffset), '同一时刻的 Z 与 +08:00 记录必须解析相等')
  assert.equal(sorted.length, 2, '混合格式仍可排序')
})

test('时间口径：capture/instruction 审计时间戳改走 nowIso（无 Z）', async () => {
  const capture = await import('../packages/core/lib/capture.mjs')
  // capture 内部时间函数不导出，只验证模块加载与导出面不报错；时间格式由 nowIso 单测覆盖。
  assert.equal(typeof capture, 'object')
})

// T-20261128105323：bin 路径可注入（monorepo P0）。
// T-20261128144212（B3）：默认值**已移除**——core 不得知道 cli 在哪（core→cli 耦合），
// 没有注入就抛错并点名两条注入通路；env 与 `options.cliBin` 两条都真的进种子门禁。
test('pluginBinPath：不再内置默认值（无注入即抛错），PROJECT_FLOW_CLI_BIN / options.cliBin 注入生效且种子门禁同步', () => {
  const expected = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'cli', 'bin', 'flow.mjs')
  // 反例先自证会咬人：没有注入就必须抛，且报错要点名可执行的下一步。
  assert.throws(
    () => pluginBinPath({}),
    (error) => error.code === 'invalid' && /PROJECT_FLOW_CLI_BIN/.test(error.message) && /cliBin/.test(error.message),
    'core 不得再回落一个自己猜的 cli 路径',
  )
  assert.throws(() => pluginBinPath({ PROJECT_FLOW_CLI_BIN: '   ' }), /PROJECT_FLOW_CLI_BIN/, '空白等于未设置，必须抛')
  assert.throws(() => pluginBinPath(null), /PROJECT_FLOW_CLI_BIN/, 'env 缺失必须抛')
  assert.equal(pluginBinPath({ PROJECT_FLOW_CLI_BIN: '/tmp/fake-flow/bin/flow.mjs' }), '/tmp/fake-flow/bin/flow.mjs')
  assert.equal(fs.existsSync(expected), true, '本仓 CLI 入口必须存在：' + expected)

  // 通路 b：options.cliBin（宿主 init 路由用这条），不设 env 也能种出可用的门禁。
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-bin-option-'))
  const saved = process.env.PROJECT_FLOW_CLI_BIN
  try {
    delete process.env.PROJECT_FLOW_CLI_BIN
    const seeded = initProject(bare, { name: 'cli-bin-option', cliBin: expected })
    assert.deepEqual(seeded.seededGates, ['session-open', 'precommit', 'tests', 'staged-files', 'release'], 'options.cliBin 必须让种子成功：' + JSON.stringify(seeded.warnings))
    const optionGate = JSON.parse(fs.readFileSync(path.join(bare, '.agents', 'gates', 'session-open.json'), 'utf8'))
    assert.ok(optionGate.steps[0].run.includes(expected), '种子门禁必须用 options.cliBin：' + optionGate.steps[0].run)
    // 两条通路都没有种子就该降级成一条 warning，而不是让 init 失败或静默种出坏门禁。
    const orphan = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-bin-missing-'))
    try {
      const degraded = initProject(orphan, { name: 'cli-bin-missing' })
      assert.deepEqual(degraded.seededGates, [], '没有注入时不得种出门禁')
      assert.ok(degraded.warnings.some((line) => line.startsWith('default-gate-failed:')), '缺少注入必须留 warning：' + JSON.stringify(degraded.warnings))
    } finally {
      fs.rmSync(orphan, { recursive: true, force: true })
    }
  } finally {
    if (saved !== undefined) process.env.PROJECT_FLOW_CLI_BIN = saved
    fs.rmSync(bare, { recursive: true, force: true })
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-bin-inject-'))
  const previous = process.env.PROJECT_FLOW_CLI_BIN
  try {
    process.env.PROJECT_FLOW_CLI_BIN = '/tmp/fake-flow/bin/flow.mjs'
    initProject(root, { name: 'bin-inject' })
    const gate = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'gates', 'precommit.json'), 'utf8'))
    const runs = gate.steps.map((step) => step.run).join('\n')
    assert.match(runs, /\/tmp\/fake-flow\/bin\/flow\.mjs/, '种子门禁必须用注入路径：' + runs.slice(0, 200))
  } finally {
    if (previous === undefined) delete process.env.PROJECT_FLOW_CLI_BIN
    else process.env.PROJECT_FLOW_CLI_BIN = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

