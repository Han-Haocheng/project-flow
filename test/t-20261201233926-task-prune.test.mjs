// T-20261201233926：`flow task prune`（物理清理过期任务卡）回归测试。
//
// 只碰 os.tmpdir() 下的一次性 fixture 台账：**绝不在真台账上跑 --apply**。
// 覆盖：默认 dry-run 不写盘 / apply 前强制备份 / 拒绝非终态 / 跳过被引用 /
// 审计 jsonl / 幂等 / --older-than 边界 / docs/cards 不动 / doctor 只读提示。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { addTask as addTaskCore, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { validateInvocation } from '../packages/cli/lib/cli/contract.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const DAY_MS = 86_400_000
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `flow-prune-${label}-`))
  TEMP_ROOTS.push(dir)
  return dir
}

function initRoot(label) {
  const root = tempRoot(label)
  initProject(root, { name: label, noGates: true })
  const { contract } = loadContract(root)
  return { root, contract }
}

/** `created_at` 回填到 `days` 天前（prune 按 created_at 计年龄）。 */
function seed(root, contract, { title, status = 'archived', days = 0, parent = null } = {}) {
  return addTaskCore(root, contract, {
    type: 'feat',
    title,
    status,
    ...(status === 'cancelled' ? { cancelReason: 'fixture 撤销' } : {}),
    ...(parent === null ? {} : { parent }),
    created_at: new Date(Date.now() - days * DAY_MS).toISOString(),
  })
}

function runCli(cwd, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  delete env.DSH_AGENT_ID
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env })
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

function tasksDir(root) {
  return path.join(root, '.agents', 'tasks')
}

function taskIds(root) {
  return fs.readdirSync(tasksDir(root)).filter((name) => name.endsWith('.json')).sort()
}

/** `.agents` 的完整指纹（路径 → 内容）：用来断言「一个字都没写」。 */
function agentsSnapshot(root) {
  const base = path.join(root, '.agents')
  const out = new Map()
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else out.set(path.relative(base, abs), fs.readFileSync(abs, 'utf8'))
    }
  }
  walk(base)
  return out
}

function auditLines(root) {
  const file = path.join(root, '.agents', 'flow', 'task-prune-audit.jsonl')
  if (fs.existsSync(file) === false) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

// --------------------------------------------------------------- 默认 dry-run

test('默认 dry-run：removed 是「将删」清单，counts.removed=0，.agents 一个字都没变', () => {
  const { root, contract } = initRoot('dry')
  const archived = seed(root, contract, { title: '旧归档', status: 'archived' })
  const cancelled = seed(root, contract, { title: '旧撤销', status: 'cancelled' })
  const active = seed(root, contract, { title: '活着', status: 'active' })
  const draft = seed(root, contract, { title: '草稿', status: 'draft' })
  const before = agentsSnapshot(root)

  const result = runCli(root, ['task', 'prune', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(validateInvocation('task.prune', result.json), [])
  const data = result.json.data
  assert.equal(data.dryRun, true)
  assert.deepEqual(data.status, ['cancelled', 'archived'], '缺省状态绝不包含 draft')
  assert.equal(data.days, 0, '--older-than 缺省 0 = 不按年龄过滤')
  assert.equal(data.cutoff, null)
  assert.deepEqual(
    data.removed.map((row) => row.id).sort(),
    [archived.id, cancelled.id].sort(),
  )
  assert.equal(data.counts.removed, 0, 'dry-run 一个都不删')
  assert.deepEqual(data.kept, [])
  assert.equal(data.audit, null, 'dry-run 不写审计')
  assert.equal(data.backup, null, 'dry-run 不备份')

  // 一个字都不写：内容指纹相等、没有备份目录、没有审计文件。
  assert.deepEqual(agentsSnapshot(root), before, '.agents 在 dry-run 下必须逐字节不变')
  assert.equal(fs.existsSync(path.join(root, '.agents-backups')), false, 'dry-run 不建备份目录')
  assert.deepEqual(auditLines(root), [], 'dry-run 不写审计')
  assert.deepEqual(taskIds(root), [active.id, archived.id, cancelled.id, draft.id].map((id) => id + '.json').sort())
})

// -------------------------------------------------------------------- apply

test('--apply：先备份、再删文件、审计一行一条、status 计数同步', () => {
  const { root, contract } = initRoot('apply')
  const archived = seed(root, contract, { title: '旧归档', status: 'archived' })
  const cancelled = seed(root, contract, { title: '旧撤销', status: 'cancelled' })
  const draft = seed(root, contract, { title: '草稿', status: 'draft' })
  const active = seed(root, contract, { title: '活着', status: 'active' })

  const result = runCli(root, ['task', 'prune', '--apply', '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(validateInvocation('task.prune', result.json), [])
  const data = result.json.data
  assert.equal(data.dryRun, false)
  assert.deepEqual(data.removed.map((row) => row.id).sort(), [archived.id, cancelled.id].sort())
  assert.equal(data.counts.removed, 2)
  assert.equal(typeof data.backup, 'string', 'apply 必须留下快照名')
  assert.equal(typeof data.audit, 'string')

  // 备份真的落在 .agents-backups/<stamp>，且快照里还有被删的卡（可回滚）。
  const backupDir = path.join(root, '.agents-backups', data.backup)
  assert.equal(fs.existsSync(backupDir), true, '备份目录必须存在')
  assert.equal(fs.existsSync(path.join(backupDir, 'tasks', archived.id + '.json')), true, '快照里要有被删的卡')

  // 只删这两张；draft / active 一字不动。
  assert.deepEqual(taskIds(root), [active.id, draft.id].map((id) => id + '.json').sort())

  // 审计：一行一条，字段齐全。
  const lines = auditLines(root)
  assert.deepEqual(lines.map((line) => line.id).sort(), [archived.id, cancelled.id].sort())
  for (const line of lines) {
    assert.deepEqual(Object.keys(line).sort(), ['created_at', 'id', 'removedAt', 'status'])
    assert.equal(typeof line.removedAt, 'string')
  }

  // 删除后 status 立即反映（它读同一目录）。
  const status = runCli(root, ['status', '--json', '--no-health'])
  assert.equal(status.code, 0, status.stderr)
  assert.equal(status.json.data.counts.tasks.archived, 0)
  assert.equal(status.json.data.counts.tasks.total, 2)
})

// -------------------------------------------------------- 拒绝非终态（守卫 3）

test('--status 拒绝 active/done/未知值：exit 1 点名该值，且一张不删', () => {
  const { root, contract } = initRoot('reject-status')
  const archived = seed(root, contract, { title: '旧归档', status: 'archived' })
  const before = agentsSnapshot(root)

  for (const value of ['active', 'done', 'archived,active', 'implementing']) {
    const result = runCli(root, ['task', 'prune', '--status', value, '--json'])
    assert.equal(result.code, 1, `--status ${value} 必须 exit 1：` + result.stdout)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.error.code, 'usage')
    assert.match(result.json.error.message, /不是可清理状态|只接受/)
    assert.deepEqual(agentsSnapshot(root), before, `--status ${value} 失败后不得有任何写盘`)
  }
  assert.equal(fs.existsSync(path.join(root, '.agents', 'tasks', archived.id + '.json')), true)
})

test('--status draft 必须显式点名才清理（缺省不含 draft）', () => {
  const { root, contract } = initRoot('draft')
  const draft = seed(root, contract, { title: '草稿卡', status: 'draft' })
  const archived = seed(root, contract, { title: '旧归档', status: 'archived' })

  const first = runCli(root, ['task', 'prune', '--apply', '--json'])
  assert.equal(first.code, 0, first.stderr)
  assert.deepEqual(first.json.data.removed.map((row) => row.id), [archived.id], '缺省只动 cancelled/archived')
  assert.deepEqual(taskIds(root), [draft.id + '.json'])

  const second = runCli(root, ['task', 'prune', '--status', 'draft', '--apply', '--json'])
  assert.equal(second.code, 0, second.stderr)
  assert.deepEqual(second.json.data.removed.map((row) => row.id), [draft.id])
  assert.deepEqual(taskIds(root), [])
})

// ------------------------------------------------------------ 被引用默认跳过

test('被引用默认跳过：决策 blocks / 子卡 parent / 心跳 task；--force 才删并告警', () => {
  const { root, contract } = initRoot('refs')
  const blocked = seed(root, contract, { title: '被决策引用', status: 'archived' })
  const parent = seed(root, contract, { title: '父卡', status: 'archived' })
  // 子卡是 draft（不在缺省清理面）→ 父卡被 parent 引用。
  const child = seed(root, contract, { title: '子卡', status: 'draft', parent: parent.id })
  const beating = seed(root, contract, { title: '被心跳引用', status: 'archived' })
  const free = seed(root, contract, { title: '可清理', status: 'archived' })

  const asked = runCli(root, [
    'decision', 'ask', '--question', 'Q', '--kind', 'choice',
    '--option', 'a=A>>impact-a', '--option', 'b=B>>impact-b',
    '--recommendation', 'a', '--rationale', 'R',
    '--blocks', blocked.id, '--affects', 'lib/x.mjs', '--json',
  ])
  assert.equal(asked.code, 0, asked.stderr)
  const started = runCli(root, ['heartbeat', 'start', '--session', 'prune-s1', '--task', beating.id, '--json'])
  assert.equal(started.code, 0, started.stderr)

  const result = runCli(root, ['task', 'prune', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const data = result.json.data
  assert.deepEqual(data.removed.map((row) => row.id), [free.id], '只有没被引用的卡进 removed')
  const keptById = new Map(data.kept.map((row) => [row.id, row]))
  assert.equal(keptById.size, 3)
  assert.deepEqual(keptById.get(blocked.id).refs, ['decision:' + asked.json.data.decision.id])
  assert.deepEqual(keptById.get(parent.id).refs, ['parent:' + child.id])
  assert.deepEqual(keptById.get(beating.id).refs, ['heartbeat:prune-s1'])

  // 真删同样跳过（引用检查不是只对 dry-run 生效）。
  const applied = runCli(root, ['task', 'prune', '--apply', '--json'])
  assert.equal(applied.code, 0, applied.stderr)
  assert.deepEqual(applied.json.data.removed.map((row) => row.id), [free.id])
  for (const id of [blocked.id, parent.id, beating.id]) {
    assert.equal(fs.existsSync(path.join(tasksDir(root), id + '.json')), true, id + ' 被引用，必须保留')
  }

  // --force 覆盖：删掉并打印警告。
  const forced = runCli(root, ['task', 'prune', '--status', 'archived', '--force', '--json'])
  assert.equal(forced.code, 0, forced.stderr)
  assert.deepEqual(forced.json.data.removed.map((row) => row.id).sort(), [blocked.id, beating.id, parent.id].sort())
  assert.ok(
    forced.json.warnings.some((line) => line.startsWith('task-prune-forced:')),
    '--force 必须留警告：' + JSON.stringify(forced.json.warnings),
  )
  assert.equal(fs.existsSync(path.join(tasksDir(root), child.id + '.json')), true, '子卡不在 archived 清理面')
})

// ------------------------------------------------------------- older-than 边界

test('--older-than 边界：正好 N 天前删、N-1 天前保留；0 = 不按年龄过滤', () => {
  const { root, contract } = initRoot('age')
  const exact = seed(root, contract, { title: '正好 30 天', status: 'archived', days: 30 })
  const fresh = seed(root, contract, { title: '29 天', status: 'archived', days: 29 })
  const younger = seed(root, contract, { title: '今天', status: 'archived', days: 0 })

  const boundary = runCli(root, ['task', 'prune', '--older-than', '30', '--json'])
  assert.equal(boundary.code, 0, boundary.stderr)
  assert.deepEqual(boundary.json.data.removed.map((row) => row.id), [exact.id])
  assert.equal(typeof boundary.json.data.cutoff, 'string')

  const disabled = runCli(root, ['task', 'prune', '--older-than', '0', '--json'])
  assert.equal(disabled.code, 0, disabled.stderr)
  assert.equal(disabled.json.data.cutoff, null)
  assert.deepEqual(
    disabled.json.data.removed.map((row) => row.id).sort(),
    [exact.id, fresh.id, younger.id].sort(),
    '--older-than 0 = 不按年龄过滤',
  )

  const bad = runCli(root, ['task', 'prune', '--older-than', '-1', '--json'])
  assert.equal(bad.code, 1)
  assert.equal(bad.json.error.code, 'usage')
})

// --------------------------------------------------------------------- 幂等

test('幂等：重复 --apply 不报错，第二次 removed 0 且不再新增快照', () => {
  const { root, contract } = initRoot('idem')
  seed(root, contract, { title: '旧归档', status: 'archived' })

  const first = runCli(root, ['task', 'prune', '--apply', '--json'])
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.json.data.counts.removed, 1)
  const backupsAfterFirst = fs.readdirSync(path.join(root, '.agents-backups')).length

  const second = runCli(root, ['task', 'prune', '--apply', '--json'])
  assert.equal(second.code, 0, '重复 apply 必须 exit 0：' + second.stderr)
  assert.equal(second.json.data.counts.removed, 0)
  assert.deepEqual(second.json.data.removed, [])
  assert.equal(fs.readdirSync(path.join(root, '.agents-backups')).length, backupsAfterFirst, '没有候选就不该再拍快照')
  assert.equal(auditLines(root).length, 1, '审计不重复记同一条')
})

// ---------------------------------------------------------- docs/cards 不删

test('docs/cards/*.md 一概不动：只清台账 tasks/*.json', () => {
  const { root, contract } = initRoot('cards')
  const card = seed(root, contract, { title: '有任务书', status: 'archived' })
  const cardFile = path.join(root, 'docs', 'cards', card.id + '.md')
  fs.mkdirSync(path.dirname(cardFile), { recursive: true })
  fs.writeFileSync(cardFile, '# 任务书\n不要删我\n', 'utf8')

  const applied = runCli(root, ['task', 'prune', '--apply', '--json'])
  assert.equal(applied.code, 0, applied.stderr)
  assert.deepEqual(applied.json.data.removed.map((row) => row.id), [card.id])
  assert.equal(fs.existsSync(path.join(tasksDir(root), card.id + '.json')), false, '台账卡片被清')
  assert.equal(fs.existsSync(cardFile), true, 'docs/cards 里的任务书必须留着')
  assert.equal(fs.readFileSync(cardFile, 'utf8'), '# 任务书\n不要删我\n')
})

// ---------------------------------------------------------------- doctor 衔接

test('flow doctor 增加 tasks-prune 只读提示，不自动删', () => {
  const { root, contract } = initRoot('doctor')
  const archived = seed(root, contract, { title: '旧归档', status: 'archived' })
  seed(root, contract, { title: '草稿', status: 'draft' })

  const result = runCli(root, ['doctor', '--json'])
  assert.equal(result.code, 0, result.stderr)
  const finding = result.json.data.findings.find((item) => item.id === 'tasks-prune')
  assert.ok(finding, 'doctor 必须有 tasks-prune 项：' + JSON.stringify(result.json.data.findings))
  assert.equal(finding.level, 'ok', '只提示，不把健康降级')
  assert.match(finding.message, /可清理 1 张/)
  assert.match(finding.hint, /flow task prune --dry-run/)
  assert.equal(fs.existsSync(path.join(tasksDir(root), archived.id + '.json')), true, 'doctor 不自动删')
})

// ------------------------------------------------------------------- 用法守卫

test('用法守卫：未初始化 / --dry-run 与 --apply 同时给 → exit 1 且不建 store', () => {
  const empty = tempRoot('uninit')
  const uninit = runCli(empty, ['task', 'prune', '--json'])
  assert.equal(uninit.code, 1)
  assert.equal(uninit.json.error.code, 'usage')
  assert.equal(fs.existsSync(path.join(empty, '.agents')), false, '未初始化失败前不得创建 store')

  const { root } = initRoot('conflict')
  const before = agentsSnapshot(root)
  const conflict = runCli(root, ['task', 'prune', '--dry-run', '--apply', '--json'])
  assert.equal(conflict.code, 1)
  assert.match(conflict.json.error.message, /--dry-run 与 --apply/)
  assert.deepEqual(agentsSnapshot(root), before)
})
