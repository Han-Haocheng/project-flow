// T-20261201233719 · M3：项目 ↔ 远程仓绑定 + task add 默认走绑定（薄卡模型）。
//
// 铁律：**不打真网络**。组件级用注入 runGit / fake adapter；CLI 级一律 --adapter local，
// 需要「远程失败」时把 PATH 指到空目录让 gh 不可用（spawn ENOENT，零网络）。
//
// 三条最关键的断言：
//   1. 绑定的推导只在 core（两种 origin URL 形态 + --repo 覆盖），探针失败不落文件；
//   2. 有绑定时 task add 写**薄卡**：磁盘字段集合恰好等于白名单，且不含 notes/analysis/review
//      （内容归 issue），issue 正文里带 notes 与卡号；
//   3. 存量行为不变：无绑定 = 厚卡；--local = 厚卡 + syncState=local-only；远程失败零残留。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { addTask, getTask, initProject, loadContract, REMOTE_THIN_CARD_KEYS } from '../packages/core/lib/core.mjs'
import { bindRemote, readRemoteBinding, remoteBindingStatus, unbindRemote } from '../packages/core/lib/remote/index.mjs'
import { createAdapter } from '../packages/core/lib/remote/index.mjs'
import { validateInvocation } from '../packages/cli/lib/cli/contract.mjs'
import { validateCard } from '../packages/core/lib/gates/card-format.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-m3-' + label + '-'))
  TEMP_ROOTS.push(root)
  return root
}

/** 无 git 环境的绑定探针替身：runGit 返回固定 origin（不碰真 git、不碰网络）。 */
function fakeRunGit(url) {
  return (args) => {
    if (args[0] === 'remote' && args[1] === 'get-url' && args[2] === 'origin') {
      return { status: 0, stdout: url + '\n', stderr: '' }
    }
    return { status: 1, stdout: '', stderr: 'no such remote' }
  }
}

function runCli(root, args, options = {}) {
  const env = { ...process.env, ...(options.env ?? {}) }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function initCliRoot(label) {
  const root = tempRoot(label)
  const init = runCli(root, ['init', '--name', 'm3-' + label, '--no-gates', '--json'])
  assert.equal(init.code, 0, init.stderr)
  // gate 命令只在 multi 模式可用（card-format 用例需要）。
  const mode = runCli(root, ['mode', 'set', 'multi'])
  assert.equal(mode.code, 0, mode.stderr)
  return root
}

/** 空 PATH：让 CLI 找不到 gh（createIssue 会 spawn「gh」，ENOENT = unsupported）。 */
function emptyPathEnv() {
  const empty = tempRoot('nopath')
  return { PATH: empty }
}

function taskFiles(root) {
  const dir = path.join(root, '.agents', 'tasks')
  if (fs.existsSync(dir) === false) return []
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
}

function readCard(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
}

function localIssue(root, number) {
  const file = path.join(root, '.agents', 'flow', 'local-issues', String(number) + '.json')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

after(() => {
  for (const root of TEMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
})

// ---------------------------------------------------------------- 绑定与推导

test('① 绑定推导：两种 origin URL 形态都由 core 解析（--no-verify，零网络）', () => {
  for (const [url, owner, repo] of [
    ['git@github.com:acme/flow.git', 'acme', 'flow'],
    ['https://github.com/acme/other.git', 'acme', 'other'],
  ]) {
    const root = tempRoot('derive')
    initProject(root, { name: 'derive', noGates: true })
    const contract = loadContract(root).contract
    const bound = bindRemote(root, contract, { adapterName: 'local', verify: false, runGit: fakeRunGit(url) })
    assert.equal(bound.binding.owner, owner)
    assert.equal(bound.binding.repo, repo)
    assert.equal(bound.binding.provider, 'local', '--adapter local 覆盖 provider')
    assert.equal(bound.verified, false)
    assert.ok(bound.warning.includes('--no-verify'), '强制绑定必须留警告')
    assert.equal(readRemoteBinding(root, contract).owner, owner)
  }
})

test('② remote bind/unbind：落 remote.json、--repo 覆盖、unbind 幂等', () => {
  const root = initCliRoot('bind')
  const bound = runCli(root, ['remote', 'bind', '--adapter', 'local', '--repo', 'acme/flow', '--labels', 'a,b', '--json'])
  assert.equal(bound.code, 0, bound.stderr)
  assert.deepEqual(validateInvocation('remote.bind', bound.json), [])
  assert.equal(bound.json.data.verified, true, '--adapter local 永远可达（不联网）')
  const file = path.join(root, '.agents', 'flow', 'remote.json')
  assert.ok(fs.existsSync(file), '绑定必须落在 .agents/flow/remote.json')
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual([stored.provider, stored.owner, stored.repo], ['local', 'acme', 'flow'])
  assert.deepEqual(stored.labels, ['a', 'b'])
  assert.ok(typeof stored.boundAt === 'string' && stored.boundAt !== '')

  const status = runCli(root, ['remote', 'status', '--json'])
  assert.equal(status.code, 0, status.stderr)
  assert.deepEqual(validateInvocation('remote.status', status.json), [])
  assert.equal(status.json.data.bound, true)
  assert.equal(status.json.data.binding.owner, 'acme')
  assert.deepEqual(status.json.data.tasks, { linked: 0, local: 0, excluded: 0 })

  const first = runCli(root, ['remote', 'unbind', '--json'])
  assert.equal(first.code, 0, first.stderr)
  assert.deepEqual(validateInvocation('remote.unbind', first.json), [])
  assert.equal(first.json.data.removed, true)
  assert.equal(fs.existsSync(file), false)
  const second = runCli(root, ['remote', 'unbind', '--json'])
  assert.equal(second.code, 0)
  assert.equal(second.json.data.removed, false, '没有绑定不算错误')
})

test('③ 探针失败不落文件；--no-verify 才强制绑定（带警告）', () => {
  const root = initCliRoot('probe')
  const env = emptyPathEnv()
  const failed = runCli(root, ['remote', 'bind', '--adapter', 'github', '--repo', 'acme/flow', '--json'], { env })
  assert.equal(failed.code, 4, '可达性探针失败必须 exit 4：' + failed.stdout)
  assert.equal(fs.existsSync(path.join(root, '.agents', 'flow', 'remote.json')), false, '失败不许落绑定文件')

  const forced = runCli(root, ['remote', 'bind', '--adapter', 'github', '--repo', 'acme/flow', '--no-verify', '--json'], { env })
  assert.equal(forced.code, 0, forced.stderr)
  assert.equal(forced.json.data.verified, false)
  assert.ok(forced.json.data.warning.includes('未验证远程可达性'))
  assert.ok(fs.existsSync(path.join(root, '.agents', 'flow', 'remote.json')))
})

// ---------------------------------------------------------------- task add 四种情形

test('④ 无绑定：task add 仍是厚卡（无 remote/syncState，notes/analysis/review 都在）', () => {
  const root = initCliRoot('legacy')
  const added = runCli(root, ['task', 'add', '--title', '本地厚卡', '--type', 'feat', '--notes', '正文', '--json'])
  assert.equal(added.code, 0, added.stderr)
  const card = readCard(root, added.json.data.id)
  assert.equal(Object.hasOwn(card, 'remote'), false)
  assert.equal(Object.hasOwn(card, 'syncState'), false)
  assert.equal(card.notes, '正文')
  assert.deepEqual(card.analysis, [])
  assert.deepEqual(card.review, [])
  assert.equal(taskFiles(root).length, 1)
})

test('⑤ 有绑定：先建 issue 再写薄卡，磁盘字段集合恰到好处（不含 notes/analysis/review）', () => {
  const root = initCliRoot('thin')
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const added = runCli(root, [
    'task', 'add', '--title', '薄卡', '--type', 'feat', '--stage', 'queued-analysis', '--notes', 'issue 正文', '--json',
  ])
  assert.equal(added.code, 0, added.stderr)
  /* JSON 面必须仍是契约登记的 TASK 形状：薄卡磁盘只有白名单字段，返回前要走读投影把
     notes/analysis/review 等必填键补齐，且不许塞 url 之类未登记键（add 曾经直接回原始
     记录，这里就是防回退的那条）。 */
  assert.deepEqual(validateInvocation('task.add', added.json), [])
  const card = readCard(root, added.json.data.id)

  const expected = [
    'acceptance', 'created_at', 'id', 'owner', 'projectedFrom', 'remote', 'schema',
    'scope', 'stage', 'status', 'syncState', 'title', 'type', 'updated_at',
  ]
  assert.deepEqual(Object.keys(card).sort(), expected, '薄卡字段集合必须恰好等于白名单')
  for (const key of Object.keys(card)) assert.ok(REMOTE_THIN_CARD_KEYS.includes(key), '出现白名单外字段：' + key)
  for (const banned of ['notes', 'analysis', 'review']) {
    assert.equal(Object.hasOwn(card, banned), false, '薄卡不许复制 issue 内容：' + banned)
  }
  assert.equal(card.projectedFrom, 'remote')
  assert.equal(card.syncState, 'linked')
  assert.equal(card.remote.number, 1)
  assert.equal(card.remote.provider, 'local')

  const issue = localIssue(root, 1)
  assert.ok(issue.body.includes('issue 正文'), 'notes 必须进 issue 正文')
  assert.ok(issue.body.includes('task: ' + card.id), 'issue 正文必须带卡号')
  assert.equal(issue.title, '薄卡')
})

test('⑥ 有绑定 + --local：显式降级为厚卡，syncState=local-only，不建 issue', () => {
  const root = initCliRoot('local')
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const added = runCli(root, ['task', 'add', '--title', '降级', '--type', 'feat', '--notes', '正文', '--local', '--json'])
  assert.equal(added.code, 0, added.stderr)
  const card = readCard(root, added.json.data.id)
  assert.equal(card.syncState, 'local-only')
  assert.equal(Object.hasOwn(card, 'remote'), false)
  assert.equal(card.notes, '正文')
  assert.equal(fs.existsSync(path.join(root, '.agents', 'flow', 'local-issues')), false, '--local 不许建 issue')

  /* M4（T-20261202131547）：绑定 + --branch 不再要求 --local——薄卡也开线，线名从卡号派生
     （line/<id>，不写 source.line），git 根的成功路径见 M4 用例 ⑭。本夹具不是 git 仓：
     解析不到 base 必须在**建卡之前**拒绝，绝不留下孤儿卡。 */
  const branchAdd = runCli(root, ['task', 'add', '--title', '开线', '--type', 'feat', '--branch', '--json'])
  assert.notEqual(branchAdd.code, 0, '非 git 根不能开线：' + branchAdd.stdout)
  assert.ok(branchAdd.json.error.message.includes('base 不存在'), branchAdd.json.error.message)
  assert.equal(taskFiles(root).length, 1, '被拒绝时不许留下卡')
})

test('⑦ 有绑定但远程失败：exit 4 且本地零残留（薄卡还没写）', () => {
  const root = initCliRoot('fail')
  const env = emptyPathEnv()
  const bound = runCli(root, ['remote', 'bind', '--adapter', 'github', '--repo', 'acme/flow', '--no-verify', '--json'], { env })
  assert.equal(bound.code, 0, bound.stderr)
  const added = runCli(root, ['task', 'add', '--title', '会失败', '--type', 'feat', '--json'], { env })
  assert.equal(added.code, 4, '建 issue 失败必须 exit 4：' + added.stdout)
  assert.deepEqual(taskFiles(root), [], '失败后不许留下任何卡')
  assert.ok(added.json.error.message.includes('本次没有留下任何本地记录'))
})

// ---------------------------------------------------------------- 手动挂载与可见性

test('⑧ task link --issue：先读 issue 再挂；读不到就不改卡（含 not-found）', () => {
  const root = initCliRoot('link')
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const contract = loadContract(root).contract
  const local = createAdapter('local', { root, contract })
  local.createIssue({ title: '已有 issue', body: '旧内容' })
  const added = runCli(root, ['task', 'add', '--title', '待挂载', '--type', 'feat', '--local', '--json'])
  assert.equal(added.code, 0, added.stderr)
  const id = added.json.data.id

  const missing = runCli(root, ['task', 'link', id, '--issue', '9', '--json'])
  assert.equal(missing.code, 3, '不存在的 issue 必须 not-found：' + missing.stdout)
  assert.equal(Object.hasOwn(readCard(root, id), 'remote'), false, '读不到 issue 时卡不许动')

  const linked = runCli(root, ['task', 'link', id, '--issue', '1', '--json'])
  assert.equal(linked.code, 0, linked.stderr)
  const card = readCard(root, id)
  assert.deepEqual([card.remote.number, card.remote.owner, card.remote.repo], [1, 'local', 'local-issues'])
  assert.equal(card.syncState, 'linked')

  const both = runCli(root, ['task', 'link', id, '--issue', '1', '--team', 'BOARD-1', '--json'])
  assert.equal(both.code, 1, '--issue 与 --team 互斥')
})

test('⑨ status / doctor：绑定一行 + 已链接/本地计数（排除 archived/cancelled），origin 不一致 warn', () => {
  const root = initCliRoot('status')
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const thin = runCli(root, ['task', 'add', '--title', '远程卡', '--type', 'feat', '--json'])
  assert.equal(thin.code, 0, thin.stderr)
  const localCard = runCli(root, ['task', 'add', '--title', '本地卡', '--type', 'feat', '--local', '--json'])
  assert.equal(localCard.code, 0, localCard.stderr)
  const cancelled = runCli(root, ['task', 'add', '--title', '撤销卡', '--type', 'feat', '--stage', 'cancelled', '--reason', '测试', '--local', '--json'])
  assert.equal(cancelled.code, 0, cancelled.stderr)

  const status = runCli(root, ['status', '--json'])
  assert.equal(status.code, 0, status.stderr)
  assert.deepEqual(validateInvocation('status', status.json), [])
  assert.equal(status.json.data.remote.bound, true)
  assert.deepEqual(status.json.data.remote.tasks, { linked: 1, local: 1, excluded: 1 })

  const human = runCli(root, ['status', '--no-health'])
  assert.match(human.stdout, /远程\s+local local\/local-issues（已绑定）/, human.stdout)
  assert.match(human.stdout, /远程任务\s+已链接 1 \/ 本地 1/, human.stdout)

  // origin 与绑定不一致：doctor 必须 warn（绑 another/repo，origin 是 acme/flow）。
  const git = (args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0, 'git ' + args.join(' ') + ': ' + result.stderr)
  }
  git(['init', '-q'])
  git(['remote', 'add', 'origin', 'https://github.com/acme/flow.git'])
  const rebound = runCli(root, ['remote', 'bind', '--adapter', 'local', '--repo', 'another/repo', '--no-verify', '--json'])
  assert.equal(rebound.code, 0, rebound.stderr)
  const doctor = runCli(root, ['doctor', '--json'])
  const finding = doctor.json.data.findings.find((item) => item.id === 'remote-binding')
  assert.ok(finding !== undefined, 'doctor 必须报 remote-binding')
  assert.equal(finding.level, 'warn')
  assert.ok(finding.message.includes('不一致'), finding.message)
})

// ---------------------------------------------------------------- card-format 门禁

test('⑩ card-format：远程卡通过并标注 skipped(node=remote)；本地厚卡缺 analysis/review 仍红', () => {
  const root = initCliRoot('cardformat')
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const remoteAdded = runCli(root, ['task', 'add', '--title', '远程卡', '--type', 'feat', '--json'])
  assert.equal(remoteAdded.code, 0, remoteAdded.stderr)
  const remoteAddedId = remoteAdded.json.data.id
  const remotePass = runCli(root, ['gate', 'card-format', '--json'])
  assert.equal(remotePass.code, 0, remotePass.stdout)
  assert.ok(remotePass.stdout.includes('skipped(node=remote)') === false, '--json 输出里是结构化 skipped')
  assert.ok(Array.isArray(remotePass.json.data.skipped) && remotePass.json.data.skipped.length === 2)
  const humanRemote = runCli(root, ['gate', 'card-format'])
  assert.equal(humanRemote.code, 0, humanRemote.stderr)
  assert.ok(humanRemote.stdout.includes('skipped(node=remote)'), humanRemote.stdout)

  // 本地厚卡（无 remote）缺 analysis/review → 仍然红（守卫没被拆掉）。
  const bare = {
    schema: 1,
    id: 'T-20261201999999',
    title: '裸本地卡',
    type: 'feat',
    status: 'draft',
    scope: { read: [], write: [], deny: [] },
    created_at: '2026-12-01T00:00:00+08:00',
    updated_at: '2026-12-01T00:00:00+08:00',
  }
  fs.writeFileSync(path.join(root, '.agents', 'tasks', bare.id + '.json'), JSON.stringify(bare))
  const localFail = runCli(root, ['gate', 'card-format', '--json'])
  assert.equal(localFail.code, 1, '本地厚卡缺 analysis/review 必须红：' + localFail.stdout)
  assert.ok(localFail.json.error.message.includes('卡结构问题'), localFail.json.error.message)
  // 判定细节走模块级：CLI 失败信封只带 code/message（错误载荷不是契约的一部分）。
  const localIssues = validateCard(bare)
  const localCodes = localIssues.map((item) => item.code)
  assert.ok(localCodes.includes('analysis-missing'), JSON.stringify(localCodes))
  assert.ok(localCodes.includes('review-missing'), JSON.stringify(localCodes))
  const remoteSkips = []
  assert.deepEqual(validateCard(readCard(root, remoteAddedId), { skips: remoteSkips }), [])
  assert.deepEqual(remoteSkips.map((item) => item.code).sort(), ['analysis-missing', 'review-missing'])
})

test('⑪ 薄卡读面：list/show 正常显示，且远程卡不把内容写进本地（投影只在读侧）', () => {
  const root = initCliRoot('read')
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const added = runCli(root, ['task', 'add', '--title', '投影卡', '--type', 'feat', '--json'])
  assert.equal(added.code, 0, added.stderr)
  const id = added.json.data.id

  const shown = runCli(root, ['task', 'show', id, '--json'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.deepEqual(validateInvocation('task.show', shown.json), [])
  assert.equal(shown.json.data.notes, '', '读投影给空默认，不代表本地存了内容')
  assert.deepEqual(shown.json.data.analysis, [])

  const listed = runCli(root, ['task', 'list', '--json'])
  assert.equal(listed.code, 0, listed.stderr)
  assert.deepEqual(listed.json.data.map((record) => record.id), [id])

  const human = runCli(root, ['task', 'list'])
  assert.ok(human.stdout.includes('投影卡'), human.stdout)
  // 磁盘上仍然没有 notes/analysis/review（读投影不写回）。
  const card = readCard(root, id)
  assert.equal(Object.hasOwn(card, 'notes'), false)
  assert.equal(Object.hasOwn(card, 'analysis'), false)
})

test('⑫ 无绑定状态：status 显示「未绑定」，remote status 不报错，doctor 给 ok', () => {
  const root = initCliRoot('unbound')
  const status = runCli(root, ['status', '--json'])
  assert.equal(status.code, 0, status.stderr)
  assert.equal(status.json.data.remote.bound, false)
  assert.equal(status.json.data.remote.provider, null)
  assert.deepEqual(status.json.data.remote.tasks, { linked: 0, local: 0, excluded: 0 })
  const human = runCli(root, ['status', '--no-health'])
  assert.match(human.stdout, /远程\s+未绑定（任务只存本地）/, human.stdout)

  const info = runCli(root, ['remote', 'status', '--json'])
  assert.equal(info.code, 0, info.stderr)
  assert.equal(info.json.data.bound, false)
  assert.equal(info.json.data.matchesOrigin, null)

  const doctor = runCli(root, ['doctor', '--json'])
  const finding = doctor.json.data.findings.find((item) => item.id === 'remote-binding')
  assert.equal(finding.level, 'ok')
})

test('⑬ 存量卡不受影响：init 后已有本地卡不因绑定出现而自动建 issue', () => {
  const root = initCliRoot('backfill')
  const added = runCli(root, ['task', 'add', '--title', '存量卡', '--type', 'feat', '--json'])
  assert.equal(added.code, 0, added.stderr)
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  assert.equal(fs.existsSync(path.join(root, '.agents', 'flow', 'local-issues')), false, '绑定不许回填存量卡')
  const card = readCard(root, added.json.data.id)
  assert.equal(Object.hasOwn(card, 'remote'), false)
})
