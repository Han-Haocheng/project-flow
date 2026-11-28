// T-20261121193255 · `flow desc plan <T-id> --accept-current --reason <text>`
//
// 背景（真实阻塞）：计划一旦 `implemented` 就冻结，而 `flow desc set` 写记录**没有
// 阶段限制**。两者叠加 → 任何后写的记录都会让冻结计划变成不可修复的
// `plan-unrealized`（`--rebase` 只刷 base、`--rebuild` 退化、`--amend` 只换文件集、
// `desc apply` 幂等），今天已经堵死过两张卡。本用例钉的是这个受控出口：
//   1. 真解阻塞：实现后外部 `desc set` 改坏 → `check description --task` 红
//      （kind=plan-unrealized）→ `--accept-current` → 同一个检查恢复绿；
//   2. 缺 `--reason` 被拒（usage / exit 1）；
//   3. 非 `implemented` 计划被拒（invalid / exit 2，提示 --input 或 --amend）；
//   4. `plan.history` 追加一条，含动作名、reason 与同步摘要；
//   5. 文件集（路径与 op）、`implemented_at`、`base`、`status` 不变；
//   6. 与其它模式互斥（错误信息列出可用模式）；
//   7. `--json` 给 { ok, plan, accepted, synced } 结构化回执。
//
// 全部在 os.tmpdir() 下的一次性项目里跑（真实 CLI，spawnSync）；不写仓库、不写死
// 用例/文件计数。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/* 历史用例验的是描述门而不是派工门：进程级把 claim 门降为 warn，断言语义不变。 */
process.env.PROJECT_FLOW_CLAIM_GATE = 'warn'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

const FILE_SEMANTICS = '文件语义：外部后写的这一版（以记录为准接受现状）。'
const MODULE_SEMANTICS = '模块语义：a 模块在外部后写里的行为描述文本。'
const MODULE_SEMANTICS_NEXT = '模块语义：a 模块被外部改成了另一版描述文本。'
const PLAN_FILE_SEMANTICS = '计划语义：apply 时写进记录的这一版文件语义。'
const PLAN_MODULE_SEMANTICS = '计划语义：apply 时写进记录的 a 模块语义。'
const PROJECT_SEMANTICS = '项目语义：这是一个描述门测试夹具。'
const REASON = '外部 desc set 改写了记录，以记录为准接受现状'

after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响结论
    }
  }
})

// ------------------------------------------------------------------ helpers

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pf-accept-${label}-`))
  TEMP_ROOTS.push(root)
  return root
}

function writeFile(root, relative, content) {
  const absolute = path.join(root, ...relative.split('/'))
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  fs.writeFileSync(absolute, content)
  return absolute
}

function freshProject(label, files = {}) {
  const root = tempRoot(label)
  const init = runCli(root, ['init', '--name', label, '--no-gates', '--json'])
  assert.equal(init.code, 0, init.stdout + init.stderr)
  for (const [relative, content] of Object.entries(files)) writeFile(root, relative, content)
  return root
}

function runCli(cwd, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function addTask(root, title, extra = []) {
  const result = runCli(root, ['task', 'add', '--type', 'feat', '--title', title, ...extra, '--json'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result.json.data
}

function setStage(root, id, stage) {
  const result = runCli(root, ['task', 'update', id, '--stage', stage, '--no-artifact', '描述测试夹具', '--json'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result.json.data
}

function readDescRecords(root) {
  const dir = path.join(root, '.agents', 'description', 'files')
  if (fs.existsSync(dir) === false) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
}

function readRecord(root, relative) {
  return readDescRecords(root).find((record) => record.path === relative)
}

function readPlan(root, id) {
  const file = path.join(root, '.agents', 'description', 'tasks', `${id}.json`)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** `desc set` 单文件补丁（断言写入成功）。 */
function patchRecord(root, patch) {
  const set = runCli(root, ['desc', 'set', '--input', JSON.stringify(patch), '--json'])
  assert.equal(set.code, 0, set.stdout + set.stderr)
}

/** 把台账里所有文件/模块语义填满（`check description` 绿的前提）。 */
function describeAll(root) {
  const patches = readDescRecords(root).map((record) => ({
    path: record.path,
    semantics: FILE_SEMANTICS,
    modules: (Array.isArray(record.modules) ? record.modules : []).map((module) => ({
      id: module.id,
      semantics: MODULE_SEMANTICS,
    })),
  }))
  if (patches.length > 0) patchRecord(root, patches)
  const project = runCli(root, ['desc', 'set', '--project-semantics', PROJECT_SEMANTICS, '--json'])
  assert.equal(project.code, 0, project.stdout + project.stderr)
}

/**
 * implemented 计划夹具：build → 填满语义 → 建计划 → apply 冻结。
 * 计划只覆盖 `lib/a.mjs`（记录里的模块是 build 生成的 `a`，成员 alpha+beta）。
 */
function implementedPlan(label) {
  const root = freshProject(label, {
    'lib/a.mjs': 'export function alpha() { return 1 }\nexport function beta() { return 2 }\n',
  })
  const build = runCli(root, ['desc', 'build', '--json'])
  assert.equal(build.code, 0, build.stdout + build.stderr)
  describeAll(root)
  const record = readRecord(root, 'lib/a.mjs')
  const moduleId = record.modules[0].id
  const task = addTask(root, '接受现状卡', ['--stage', 'analyzing'])
  const input = {
    files: [
      {
        path: 'lib/a.mjs',
        op: 'change',
        semantics: PLAN_FILE_SEMANTICS,
        modules: [
          {
            id: moduleId,
            op: 'change',
            semantics: PLAN_MODULE_SEMANTICS,
            title: '甲（计划）',
            members: [...record.modules[0].members],
          },
        ],
      },
    ],
  }
  const planned = runCli(root, ['desc', 'plan', task.id, '--input', JSON.stringify(input), '--json'])
  assert.equal(planned.code, 0, planned.stdout + planned.stderr)
  setStage(root, task.id, 'queued-implementation')
  setStage(root, task.id, 'implementing')
  const applied = runCli(root, ['desc', 'apply', task.id, '--json'])
  assert.equal(applied.code, 0, applied.stdout + applied.stderr)
  assert.equal(applied.json.data.plan.status, 'implemented')
  return { root, id: task.id, moduleId }
}

/**
 * 外部后写（`flow desc set` 没有阶段限制，这正是死锁的来源）：改文件语义、改 a
 * 模块的标题/语义/成员，并把 beta 声明挪进新模块 b。
 */
function breakRecordOutOfBand(root, moduleId) {
  patchRecord(root, {
    path: 'lib/a.mjs',
    semantics: FILE_SEMANTICS,
    modules: [
      { op: 'change', id: moduleId, title: '甲（外部改）', semantics: MODULE_SEMANTICS_NEXT, members: ['alpha'] },
      { op: 'add', id: 'b', title: '乙（外部改）', semantics: '模块语义：beta 被外部归进新的 b 模块。', members: ['beta'] },
    ],
  })
}

function checkTask(root, id) {
  return runCli(root, ['check', 'description', '--task', id, '--json'])
}

/** 计划核对里失败项的 kind 集合（工程口径：只看 kind，不数总数）。 */
function failedKinds(check) {
  const failed = check.json?.error?.failed ?? check.json?.data?.failed ?? []
  return failed.map((item) => item.kind)
}

function moduleFacts(modules) {
  return (Array.isArray(modules) ? modules : []).map((module) => ({
    id: module.id,
    title: module.title,
    semantics: module.semantics,
    members: module.members,
  }))
}

// ------------------------------------------------------- 1. 真解阻塞（主用例）

test('--accept-current：implemented 计划被外部 desc set 改坏后，plan-unrealized 消失且只动语义/模块', () => {
  const { root, id, moduleId } = implementedPlan('solve')

  // 冻结计划 + 记录一致 → 计划核对绿
  const before = checkTask(root, id)
  assert.equal(before.code, 0, before.stdout + before.stderr)

  breakRecordOutOfBand(root, moduleId)

  // 后写之后：文件语义/模块语义/标题/成员全漂 → plan-unrealized
  const broken = checkTask(root, id)
  assert.equal(broken.code, 1, broken.stdout + broken.stderr)
  assert.equal(broken.json.error.code, 'check-failed')
  assert.ok(
    failedKinds(broken).includes('plan-unrealized'),
    '改坏之后必须报 plan-unrealized：' + JSON.stringify(failedKinds(broken)),
  )

  const frozen = readPlan(root, id)
  assert.deepEqual(frozen.files[0].modules.map((module) => module.id), [moduleId])

  // 受控出口
  const accepted = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', REASON, '--json'])
  assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr)
  const data = accepted.json.data
  assert.equal(data.ok, true)
  assert.equal(data.accepted, true)
  assert.equal(data.amended, true)
  assert.equal(data.plan.status, 'implemented')
  assert.deepEqual(data.synced.files, ['lib/a.mjs'])
  assert.deepEqual(data.synced.modules.slice().sort(), ['lib/a.mjs#a', 'lib/a.mjs#b'])

  // 同步结果 = 记录现状（逐项：存在性/标题/语义/成员）
  const record = readRecord(root, 'lib/a.mjs')
  assert.equal(data.plan.files[0].semantics, record.semantics)
  assert.equal(data.plan.files[0].semantics, FILE_SEMANTICS)
  assert.deepEqual(moduleFacts(data.plan.files[0].modules), moduleFacts(record.modules))
  assert.deepEqual(data.plan.files[0].modules.map((module) => module.id), ['a', 'b'])

  // 解阻塞的证据：同一个检查恢复绿
  const after = checkTask(root, id)
  assert.equal(after.code, 0, after.stdout + after.stderr)
  assert.deepEqual(failedKinds(after), [])

  // 再跑一次仍绿且幂等（同步 0 项）
  const again = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', REASON, '--json'])
  assert.equal(again.code, 0, again.stdout + again.stderr)
  assert.deepEqual(again.json.data.synced, { files: [], modules: [] })
})

// ------------------------------------------- 2. 模块存在性：记录里换掉整个模块

test('--accept-current：计划里已不存在的模块被丢弃、记录新增模块被接受（存在性同步）', () => {
  const { root, id, moduleId } = implementedPlan('existence')
  breakRecordOutOfBand(root, moduleId)
  const first = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', REASON, '--json'])
  assert.equal(first.code, 0, first.stdout + first.stderr)

  // 第二次后写：记录把 a/b 两个模块合并成一个新模块 c（计划的 a、b 都不存在了）
  patchRecord(root, {
    path: 'lib/a.mjs',
    modules: [
      { op: 'remove', id: 'a' },
      { op: 'remove', id: 'b' },
      { op: 'add', id: 'c', title: '合并（外部改）', semantics: '模块语义：两条声明被外部合并进 c 模块。', members: ['alpha', 'beta'] },
    ],
  })
  const broken = checkTask(root, id)
  assert.equal(broken.code, 1, broken.stdout + broken.stderr)
  assert.ok(failedKinds(broken).includes('plan-unrealized'), JSON.stringify(failedKinds(broken)))

  const accepted = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', REASON, '--json'])
  assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr)
  assert.deepEqual(accepted.json.data.synced.modules.slice().sort(), ['lib/a.mjs#a', 'lib/a.mjs#b', 'lib/a.mjs#c'])
  assert.deepEqual(accepted.json.data.plan.files[0].modules.map((module) => module.id), ['c'])
  assert.deepEqual(moduleFacts(accepted.json.data.plan.files[0].modules), moduleFacts(readRecord(root, 'lib/a.mjs').modules))

  const after = checkTask(root, id)
  assert.equal(after.code, 0, after.stdout + after.stderr)
})

// ------------------------------------------------------ 3. 冻结的另一半不变

test('--accept-current：文件集/implemented_at/base/status 不变，history 追加含 reason 的一条', () => {
  const { root, id, moduleId } = implementedPlan('frozen-fields')
  breakRecordOutOfBand(root, moduleId)

  const frozen = readPlan(root, id)
  const historyLength = frozen.history.length
  const accepted = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', REASON, '--json'])
  assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr)

  const plan = readPlan(root, id)
  assert.equal(plan.status, 'implemented')
  assert.equal(plan.implemented_at, frozen.implemented_at, 'implemented_at 不得改动')
  assert.deepEqual(plan.base, frozen.base, 'base 不得改动')
  assert.deepEqual(
    plan.files.map((entry) => ({ path: entry.path, op: entry.op })),
    frozen.files.map((entry) => ({ path: entry.path, op: entry.op })),
    '文件集（路径与 op）不得改动',
  )
  assert.equal(plan.history.length, historyLength + 1)
  const note = plan.history.at(-1).note
  assert.match(note, /accept-current/)
  assert.match(note, new RegExp(REASON))
  assert.match(note, /lib\/a\.mjs/)
  assert.match(note, /lib\/a\.mjs#a/)
  // 记录本身不因这个出口而改（只读记录、只写计划）
  assert.equal(readRecord(root, 'lib/a.mjs').semantics, FILE_SEMANTICS)
})

// ------------------------------------------------------------- 4. 缺 reason

test('--accept-current：缺 --reason 被拒（usage / exit 1），且拒绝发生在写入之前', () => {
  const { root, id, moduleId } = implementedPlan('no-reason')
  breakRecordOutOfBand(root, moduleId)
  const frozen = readPlan(root, id)

  const missing = runCli(root, ['desc', 'plan', id, '--accept-current', '--json'])
  assert.equal(missing.code, 1, missing.stdout + missing.stderr)
  assert.equal(missing.json.error.code, 'usage')
  assert.match(missing.json.error.message, /--accept-current 需要 --reason/)

  const blank = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', '   ', '--json'])
  assert.equal(blank.code, 1, blank.stdout + blank.stderr)
  assert.equal(blank.json.error.code, 'usage')

  // 计划原样（连 history 都没动）
  assert.deepEqual(readPlan(root, id), frozen)
})

// --------------------------------------------------- 5. 非 implemented 计划

test('--accept-current：非 implemented 计划被拒（invalid / exit 2，指向 --input / --amend）', () => {
  const root = freshProject('not-implemented', { 'lib/a.mjs': 'export function alpha() { return 1 }\n' })
  const build = runCli(root, ['desc', 'build', '--json'])
  assert.equal(build.code, 0, build.stdout + build.stderr)
  describeAll(root)
  const task = addTask(root, '还在计划里的卡', ['--stage', 'analyzing'])
  const planned = runCli(root, [
    'desc',
    'plan',
    task.id,
    '--input',
    JSON.stringify({ files: [{ path: 'lib/a.mjs', op: 'change', semantics: PLAN_FILE_SEMANTICS }] }),
    '--json',
  ])
  assert.equal(planned.code, 0, planned.stdout + planned.stderr)

  const rejected = runCli(root, ['desc', 'plan', task.id, '--accept-current', '--reason', REASON, '--json'])
  assert.equal(rejected.code, 2, rejected.stdout + rejected.stderr)
  assert.equal(rejected.json.error.code, 'invalid')
  assert.match(rejected.json.error.message, /还不是 implemented/)
  assert.match(rejected.json.error.message, /--input/)
  assert.match(rejected.json.error.message, /--amend/)

  // 没有计划：也没有「现状」可接受
  const bare = addTask(root, '没有计划的卡', ['--stage', 'analyzing'])
  const noPlan = runCli(root, ['desc', 'plan', bare.id, '--accept-current', '--reason', REASON, '--json'])
  assert.equal(noPlan.code, 2, noPlan.stdout + noPlan.stderr)
  assert.equal(noPlan.json.error.code, 'invalid')
  assert.match(noPlan.json.error.message, /没有计划/)
})

// ------------------------------------------------------------ 6. 模式互斥

test('--accept-current：与其它模式互斥，错误信息列出可用模式', () => {
  const { root, id, moduleId } = implementedPlan('exclusive')
  breakRecordOutOfBand(root, moduleId)
  const frozen = readPlan(root, id)
  const cases = [
    ['--rebase'],
    ['--rebuild'],
    ['--amend', '--files', 'lib/a.mjs'],
    ['--show'],
    ['--input', '{}'],
    ['--no-semantic-change'],
    ['--template', 'lib/a.mjs'],
  ]
  for (const extra of cases) {
    const run = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', REASON, ...extra, '--json'])
    assert.equal(run.code, 1, `${extra.join(' ')}：${run.stdout}${run.stderr}`)
    assert.equal(run.json.error.code, 'usage')
    assert.match(run.json.error.message, /一次只能用一种模式/)
    assert.match(run.json.error.message, /--accept-current/)
  }
  // 计划没被这些拒绝动到
  assert.deepEqual(readPlan(root, id), frozen)
})

// ------------------------------------------------------- 7. 文本回执与只读性

test('--accept-current：文本回执说明同步量；文件记录一个字节都不动', () => {
  const { root, id, moduleId } = implementedPlan('text')
  breakRecordOutOfBand(root, moduleId)
  const recordBefore = readRecord(root, 'lib/a.mjs')

  const text = runCli(root, ['desc', 'plan', id, '--accept-current', '--reason', REASON])
  assert.equal(text.code, 0, text.stdout + text.stderr)
  assert.match(text.stdout, /已接受计划/)
  assert.match(text.stdout, /文件/)
  assert.match(text.stdout, /模块/)

  // 出口只写计划：文件记录（含 updated_at）一个字节都不动
  assert.deepEqual(readRecord(root, 'lib/a.mjs'), recordBefore)
})
