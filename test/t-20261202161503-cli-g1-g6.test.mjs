// T-20261202161503：G1（flow task update --expected-revision）与 G6（flow contract --json
// 导出阶段表/角色表）的用例。
//
// 为什么两件事一起测：它们共享同一处「只经 CLI 拿内部事实」的边界——G1 让插件拿到
// 任务的并发签名并带它写回，G6 让插件拿到阶段机与角色表。断言都对准真源（core 的
// taskRevisionOf / STAGE_MACHINE / DISPATCH_ROLES），不复制常量表当期望值。
//
// 只使用 os.tmpdir() 下的一次性项目；不碰仓库台账、不跑全量、不写 git。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { initProject, loadContract } from '../packages/core/lib/core.mjs'
import { taskRevisionOf } from '../packages/core/lib/tasks/records.mjs'
import { NEXT_TERMINAL_STAGES, STAGE_IDS, STAGE_MACHINE, STAGE_ZH } from '../packages/core/lib/stage.mjs'
import { AGGREGATE_ROUND, DISPATCH_ROLES, ROLE_ZH, WORKING_STAGE } from '../packages/core/lib/dispatch.mjs'
import { RECORD_SHAPES, commandKeys, validateInvocation } from '../packages/cli/lib/cli/contract.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const BIN = path.join(ROOT, 'packages', 'cli', 'bin', 'flow.mjs')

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

function tempRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-g1g6-' + label + '-'))
  TEMP_ROOTS.push(dir)
  return dir
}

function freshProject(label) {
  const root = tempRoot(label)
  initProject(root, { name: label, noGates: true })
  return root
}

const ENV = { ...process.env }
delete ENV.DSH_SESSION_ID
delete ENV.DSH_AGENT_ID

function run(cwd, args) {
  const result = spawnSync(process.execPath, [BIN, '--root', cwd, ...args], { cwd, encoding: 'utf8', env: ENV })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function addTask(root) {
  const added = run(root, ['task', 'add', '--title', 'CAS 卡', '--type', 'feat', '--json'])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  return added.json.data.id
}

function readRawTask(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
}

// ---------------------------------------------------------------- G1：--expected-revision

test('G1 task.show：data.revision 是磁盘签名（与 updateTask 的 CAS 同源），且不落盘', () => {
  const root = freshProject('show')
  const id = addTask(root)
  const shown = run(root, ['task', 'show', id, '--json'])
  assert.equal(shown.code, 0, shown.stdout + shown.stderr)
  assert.deepEqual(validateInvocation('task.show', shown.json), [])

  const contract = loadContract(root).contract
  assert.match(shown.json.data.revision, /^[0-9a-f]{16}$/)
  assert.equal(shown.json.data.revision, taskRevisionOf(root, contract, id), 'show 的 revision 必须等于磁盘签名')
  assert.equal(Object.hasOwn(readRawTask(root, id), 'revision'), false, 'revision 是读时投影，不得落盘')
})

test('G1 task.update --expected-revision：当前签名可写并返回新签名；过期签名 conflict 且磁盘不动', () => {
  const root = freshProject('cas')
  const id = addTask(root)
  const contract = loadContract(root).contract
  const revision = taskRevisionOf(root, contract, id)

  const first = run(root, ['task', 'update', id, '--notes', 'A', '--expected-revision', revision, '--json'])
  assert.equal(first.code, 0, first.stdout + first.stderr)
  assert.deepEqual(validateInvocation('task.update', first.json), [])
  assert.match(first.json.data.revision, /^[0-9a-f]{16}$/)
  assert.notEqual(first.json.data.revision, revision, '写入后必须换签名')
  assert.equal(first.json.data.revision, taskRevisionOf(root, contract, id), '返回的 revision 必须与磁盘一致')

  // 用旧签名再写：CAS 拒绝，notes 保持 A（不是 B，也不是被静默覆盖）。
  const stale = run(root, ['task', 'update', id, '--notes', 'B', '--expected-revision', revision, '--json'])
  assert.equal(stale.code, 2, 'stale revision 必须 exit 2：' + stale.stdout)
  assert.equal(stale.json.ok, false)
  assert.equal(stale.json.error.code, 'conflict')
  assert.match(stale.json.error.message, /revision mismatch/)
  assert.match(stale.json.error.message, new RegExp('flow task show ' + id), '文案必须给重读入口')
  const afterStale = run(root, ['task', 'show', id, '--json'])
  assert.equal(afterStale.json.data.notes, 'A', '被拒的写入不得落盘')

  // 不带 --expected-revision：行为与旧版一致（无条件写）。
  const unconditional = run(root, ['task', 'update', id, '--notes', 'C', '--json'])
  assert.equal(unconditional.code, 0, unconditional.stdout + unconditional.stderr)
  assert.equal(run(root, ['task', 'show', id, '--json']).json.data.notes, 'C')
})

test('G1 task.update --expected-revision：空值不是「不启用」——invalid，exit 2，不写盘', () => {
  const root = freshProject('cas-empty')
  const id = addTask(root)
  const before = run(root, ['task', 'show', id, '--json']).json.data
  const bad = run(root, ['task', 'update', id, '--notes', 'X', '--expected-revision', '', '--json'])
  assert.equal(bad.code, 2, bad.stdout + bad.stderr)
  assert.equal(bad.json.error.code, 'invalid')
  assert.match(bad.json.error.message, /expectedRevision 必须是非空字符串/)
  const after = run(root, ['task', 'show', id, '--json']).json.data
  assert.equal(after.notes, before.notes, '非法 CAS 入参零写入')
  assert.equal(after.revision, before.revision, '非法 CAS 入参不得换签名')
})

test('G1 帮助面：flow task update --help 列出 --expected-revision', () => {
  const root = freshProject('help')
  const help = run(root, ['task', 'update', '--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /--expected-revision/)
})

// ---------------------------------------------------------------- G6：flow contract --json

test('G6 flow contract --json：阶段表/角色表与 core 真源逐项对拍，且 data 合契约', () => {
  const root = freshProject('contract')
  const result = run(root, ['contract', '--json'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout.trimEnd().split('\n').length, 1, '--json 只允许一行 JSON')
  assert.deepEqual(validateInvocation('contract', result.json), [])

  const data = result.json.data
  // 命令键与记录形状表：与 contract.mjs 注册表一致（插件拿到的就是 CLI 的注册表本身）。
  assert.deepEqual(Object.keys(data.commands).sort(), commandKeys())
  assert.deepEqual(Object.keys(data.records).sort(), Object.keys(RECORD_SHAPES).sort())
  assert.ok(Object.hasOwn(data.commands, 'contract'), '导出面必须登记自己')

  // 阶段表：id 顺序、中文名、默认推进者、终态与出边逐项等于 core/lib/stage.mjs 的 STAGE_MACHINE。
  assert.deepEqual(data.stageIds, [...STAGE_IDS])
  assert.deepEqual(data.stages.map((row) => row.id), [...STAGE_IDS])
  for (const row of data.stages) {
    const node = STAGE_MACHINE[row.id]
    assert.equal(row.zh, STAGE_ZH[row.id], row.id + ' 的中文名')
    assert.equal(row.actor, node.actor === undefined ? null : node.actor, row.id + ' 的默认推进者')
    assert.equal(row.terminal, node.terminal === true, row.id + ' 的 terminal 标记')
    assert.deepEqual(
      row.next,
      node.next.map((edge) => ({ to: edge.to, actor: edge.actor, key: edge.key === undefined ? null : edge.key, back: edge.back === true })),
      row.id + ' 的出边表必须与真源一致',
    )
  }
  assert.deepEqual(data.terminalStages, [...NEXT_TERMINAL_STAGES])

  // 角色表：角色集合、中文名、负责阶段与派工映射（排队入口与 working 阶段同属一个角色）。
  assert.deepEqual(data.roles.map((row) => row.id), Object.keys(ROLE_ZH))
  for (const row of data.roles) {
    assert.equal(row.zh, ROLE_ZH[row.id])
    assert.deepEqual(row.stages, STAGE_IDS.filter((stage) => DISPATCH_ROLES[stage] === row.id), row.id + ' 的负责阶段')
  }
  assert.deepEqual(data.dispatchRoles, { ...DISPATCH_ROLES })
  assert.deepEqual(data.workingStages, { ...WORKING_STAGE })
  assert.equal(data.aggregateRound, AGGREGATE_ROUND)
})

test('G6 flow contract：未初始化目录也能读（不读台账）；未知子命令 exit 1', () => {
  const root = tempRoot('contract-bare')
  // 故意不 initProject：contract 是纯常量导出，零台账依赖。
  const bare = run(root, ['contract', '--json'])
  assert.equal(bare.code, 0, bare.stdout + bare.stderr)
  assert.deepEqual(validateInvocation('contract', bare.json), [])
  assert.deepEqual(fs.readdirSync(root), [], '只读命令不得在目录里留下任何文件')

  const human = run(root, ['contract'])
  assert.equal(human.code, 0)
  assert.match(human.stdout, /契约 v1/)
  assert.equal(human.stdout.includes('"schemaVersion"'), false, '人类输出不掺 JSON 信封')

  const extra = run(root, ['contract', 'stages', '--json'])
  assert.equal(extra.code, 1, extra.stdout + extra.stderr)
  assert.equal(extra.json.error.code, 'usage')
})
