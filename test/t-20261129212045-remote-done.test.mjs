// T-20261129212045 · M2-lite：`task done` 校验远端（issue 关闭 / PR merged）+ `check issue-drift`。
//
// 铁律：**零真网络**。github 侧要么注入 runner，要么把 PATH 里的 `gh` 指到一个假实现；
// local 侧只写临时目录里的 `.agents/flow/local-issues`。三条核心断言：
//   1. 读与关闭一律 `gh api` REST —— 没有 `gh issue close` 这种 GraphQL 子命令；
//   2. PR 的 merged 只认 REST 布尔字段：`state=closed` 却没合并不算合并，必须 exit 4；
//   3. 远端失败（504 / 离线）统一 exit 4 且**卡一字不动**；`check issue-drift` 只报告不改卡。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { getTask, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { OfflineError, RemoteError, createAdapter } from '../packages/core/lib/remote/index.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_DIRS = []

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-m2-' + label + '-'))
  TEMP_DIRS.push(dir)
  return dir
}

after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true })
})

function freshProject(label) {
  const root = tempDir(label)
  initProject(root, { name: 'm2-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

function runCli(root, args, options = {}) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  if (typeof options.pathPrefix === 'string') env.PATH = options.pathPrefix + path.delimiter + env.PATH
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function addTask(root, args = [], options = {}) {
  const added = runCli(root, ['task', 'add', '--type', 'feat', '--title', 'T1 卡', '--json', ...args], options)
  assert.equal(added.code, 0, added.stdout + added.stderr)
  return added.json.data
}

/** 把卡从 created 直接种到 reviewing：`task done` 的写路径与 `--stage done` 同门，只测收口本身。 */
function seedReviewing(root, id) {
  const file = path.join(root, '.agents', 'tasks', id + '.json')
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  record.stage = 'reviewing'
  record.status = 'active'
  fs.writeFileSync(file, JSON.stringify(record, null, 1))
}

function seedLocalIssue(root, number, patch) {
  const file = path.join(root, '.agents', 'flow', 'local-issues', String(number) + '.json')
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  Object.assign(record, patch)
  fs.writeFileSync(file, JSON.stringify(record, null, 1))
  return file
}

/** 台账快照（.agents 全文件的 bytes），用来断言「只报告不改卡」。 */
function snapshotLedger(root) {
  const base = path.join(root, '.agents')
  const rows = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else rows.push(path.relative(base, full) + ':' + fs.statSync(full).size + ':' + fs.readFileSync(full, 'utf8'))
    }
  }
  walk(base)
  return rows.sort().join('\n')
}

// ---------------------------------------------------------------- github adapter（注入 runner）

test('adapter github：getIssue/getPullRequest/closeIssue 全走 gh api REST（含 504 归类）', () => {
  const calls = []
  const answers = {
    issue: { number: 7, state: 'open', html_url: 'https://example.invalid/7', title: '远端标题', labels: [{ name: 'bug' }, 'flow'] },
    prMerged: { number: 9, state: 'closed', merged: true, title: 'PR', merged_at: '2026-11-29T12:00:00Z' },
    prClosed: { number: 9, state: 'closed', merged: false, title: 'PR', merged_at: null },
  }
  let reply = (args) => ({ status: 0, stdout: JSON.stringify(answers.issue), stderr: '' })
  const runner = (args, options = {}) => {
    calls.push({ args, input: options.input })
    return reply(args)
  }
  const adapter = createAdapter('github', { owner: 'acme', repo: 'flow', runner })

  const issue = adapter.getIssue({ number: 7 })
  assert.deepEqual(calls[0].args, ['api', '--method', 'GET', 'repos/acme/flow/issues/7'])
  assert.deepEqual(
    { number: issue.number, state: issue.state, title: issue.title, url: issue.url, labels: issue.labels },
    { number: 7, state: 'open', title: '远端标题', url: 'https://example.invalid/7', labels: ['bug', 'flow'] },
  )

  reply = () => ({ status: 0, stdout: JSON.stringify(answers.prMerged), stderr: '' })
  const merged = adapter.getPullRequest({ number: 9 })
  assert.deepEqual(calls[1].args, ['api', '--method', 'GET', 'repos/acme/flow/pulls/9'])
  assert.equal(merged.merged, true)
  assert.equal(merged.mergedAt, '2026-11-29T12:00:00Z')

  reply = () => ({ status: 0, stdout: JSON.stringify(answers.prClosed), stderr: '' })
  const closed = adapter.getPullRequest({ number: 9 })
  assert.equal(closed.state, 'closed')
  assert.equal(closed.merged, false, 'state=closed 绝不等于已合并')
  assert.equal(closed.mergedAt, null)

  reply = () => ({ status: 0, stdout: JSON.stringify({ ...answers.issue, state: 'closed' }), stderr: '' })
  const closedIssue = adapter.closeIssue({ number: 7 })
  const last = calls[calls.length - 1]
  assert.deepEqual(last.args, ['api', '--method', 'PATCH', 'repos/acme/flow/issues/7', '--input', '-'])
  assert.deepEqual(JSON.parse(last.input), { state: 'closed' })
  assert.equal(closedIssue.state, 'closed')
  for (const call of calls) {
    assert.equal(call.args[0], 'api', '必须走 `gh api`，不许用 gh issue close 这类 GraphQL 子命令')
    assert.equal(call.args.includes('close'), false)
  }

  // 504：REST 也能被 shim 拦，必须归类成 RemoteError('io') 并保留原始文案。
  reply = () => ({ status: 1, stdout: '', stderr: 'HTTP 504: Gateway Timeout (https://api.github.com)' })
  assert.throws(() => adapter.getIssue({ number: 7 }), (error) => {
    assert.ok(error instanceof RemoteError)
    assert.equal(error.kind, 'io')
    assert.match(error.message, /504/)
    return true
  })

  // 真离线（ETIMEDOUT）：必须是 OfflineError，与凭据失败分得开。
  reply = () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) })
  assert.throws(() => adapter.getIssue({ number: 7 }), (error) => {
    assert.ok(error instanceof OfflineError)
    assert.equal(error.kind, 'offline')
    return true
  })
})

test('adapter local：getIssue 带 labels，getPullRequest 明确「未合并」而不是假装成功', () => {
  const { root } = freshProject('local-adapter')
  const adapter = createAdapter('local', { root })
  const issue = adapter.createIssue({ title: '本地卡', body: 'b', labels: ['x'] })
  assert.deepEqual(adapter.getIssue({ number: issue.number }).labels, ['x'])
  const pr = adapter.getPullRequest({ number: 3 })
  assert.deepEqual(pr, { number: 3, state: 'unknown', merged: false, title: '', mergedAt: null, unsupported: true })
})

// ---------------------------------------------------------------- 假 gh（PATH 前置，零网络）

function fakeGh(binDir, mode = 'ok') {
  fs.mkdirSync(binDir, { recursive: true })
  const dirLiteral = JSON.stringify(binDir)
  const source = [
    "import fs from 'node:fs'",
    'const DIR = ' + dirLiteral,
    'const args = process.argv.slice(2)',
    "fs.appendFileSync(DIR + '/calls.log', args.join(' ') + '\\n')",
    "const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : ''",
    "const target = args.find((item) => item.startsWith('repos/')) ?? ''",
    "const modeFile = DIR + '/mode'",
    "const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : 'ok'",
    'const fail = (message) => { process.stderr.write(message + \'\\n\'); process.exit(1) }',
    "if (mode === 'offline') fail('dial tcp 140.82.1.1:443: i/o timeout')",
    "if (mode === 'get-504' && method === 'GET' && target.includes('/issues/')) fail('HTTP 504: Gateway Timeout')",
    "if (mode === 'patch-504' && method === 'PATCH') fail('HTTP 504: Gateway Timeout')",
    "if (method === 'POST') { process.stdout.write(JSON.stringify({ number: 7, html_url: 'https://example.invalid/acme/flow/issues/7', state: 'open', title: '远端', labels: [] })); process.exit(0) }",
    "if (target.includes('/pulls/')) { process.stdout.write(JSON.stringify({ number: 9, state: 'closed', merged: mode !== 'unmerged', merged_at: mode === 'unmerged' ? null : '2026-11-29T12:00:00Z', title: 'PR' })); process.exit(0) }",
    "if (method === 'PATCH') { process.stdout.write(JSON.stringify({ number: 7, state: 'closed', html_url: 'https://example.invalid/acme/flow/issues/7', title: '远端', labels: [] })); process.exit(0) }",
    "process.stdout.write(JSON.stringify({ number: 7, state: mode === 'issue-closed' ? 'closed' : 'open', html_url: 'https://example.invalid/acme/flow/issues/7', title: '远端', labels: [] }))",
  ].join('\n')
  const script = path.join(binDir, 'gh-runner.mjs')
  fs.writeFileSync(script, source + '\n')
  const gh = path.join(binDir, 'gh')
  fs.writeFileSync(gh, '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n')
  fs.chmodSync(gh, 0o755)
  if (mode !== 'ok') fs.writeFileSync(path.join(binDir, 'mode'), mode)
  return { binDir, callsFile: path.join(binDir, 'calls.log'), calls: () => (fs.existsSync(path.join(binDir, 'calls.log')) ? fs.readFileSync(path.join(binDir, 'calls.log'), 'utf8') : '') }
}

/** 换假 gh 的失败形态（同一个 binDir，不必重建）。 */
function setGhMode(gh, mode) {
  fs.writeFileSync(path.join(gh.binDir, 'mode'), mode)
}

// ---------------------------------------------------------------- task done

test('task done：无 remote 走旧路径（等价 --stage done），一次网络都不打', () => {
  const { root } = freshProject('done-plain')
  const gh = fakeGh(tempDir('gh-plain'))
  const card = addTask(root)
  seedReviewing(root, card.id)
  const done = runCli(root, ['task', 'done', card.id, '--no-artifact', '用例', '--no-dispatch', '--reason', '契约覆盖', '--json'], { pathPrefix: gh.binDir })
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.equal(done.json.data.status, 'done')
  assert.equal(done.json.data.stage, 'done')
  assert.deepEqual(done.json.data.remoteCheck, {}, '无 remote 时只有空回执，不假装校验过')
  assert.equal(gh.calls(), '', '无 remote 不该调用 gh')
})

test('task done --pr：PR 已合并且 issue 开着 → REST 关闭并打印「已关闭 issue #7」', () => {
  const { root } = freshProject('done-merged')
  const gh = fakeGh(tempDir('gh-merged'))
  const card = addTask(root, ['--remote', '--adapter', 'github', '--repo', 'acme/flow'], { pathPrefix: gh.binDir })
  assert.equal(card.remote.number, 7)
  seedReviewing(root, card.id)
  const done = runCli(root, ['task', 'done', card.id, '--pr', '9', '--no-artifact', '用例', '--no-dispatch', '--reason', '契约覆盖', '--json'], { pathPrefix: gh.binDir })
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.deepEqual(done.json.data.remoteCheck.issue, { number: 7, state: 'closed', closed: true })
  assert.deepEqual(done.json.data.remoteCheck.pr, { number: 9, state: 'closed', merged: true })
  const calls = gh.calls()
  assert.match(calls, /api --method GET repos\/acme\/flow\/issues\/7/)
  assert.match(calls, /api --method GET repos\/acme\/flow\/pulls\/9/)
  assert.match(calls, /api --method PATCH repos\/acme\/flow\/issues\/7 --input -/)
  assert.equal(calls.includes('issues close') || calls.includes('--method DELETE'), false)
})

test('task done：人类输出打印「已关闭 issue #N」（github adapter + 假 gh，真实 PATCH 关闭 issue）', () => {
  /* M4（T-20261202131547）：薄卡收口必须 PR merged，local adapter 没有真 PR（getPullRequest 恒未合并），
     所以这条「人类输出」用例改用假 gh 的 github adapter——断言意图不变：收口时真的关闭 issue 并打印。 */
  const { root } = freshProject('done-print')
  const gh = fakeGh(tempDir('gh-print'))
  const card = addTask(root, ['--remote', '--adapter', 'github', '--repo', 'acme/flow'], { pathPrefix: gh.binDir })
  seedReviewing(root, card.id)
  const done = runCli(root, ['task', 'done', card.id, '--pr', '9', '--no-artifact', '用例', '--no-dispatch', '--reason', '契约覆盖'], { pathPrefix: gh.binDir })
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.match(done.stdout, /已关闭 issue #7/)
  assert.match(done.stdout, /已完成任务 T-\d+/)
  assert.match(gh.calls(), /api --method PATCH repos\/acme\/flow\/issues\/7 --input -/)
})

test('task done：issue 已 CLOSED → 跳过关闭（不重复 PATCH），仍收口本地卡', () => {
  /* M4：薄卡收口要有 merged PR，故用假 gh 的 github adapter（mode=issue-closed：GET issue 返回 closed）。 */
  const { root } = freshProject('done-closed')
  const gh = fakeGh(tempDir('gh-closed'), 'issue-closed')
  const card = addTask(root, ['--remote', '--adapter', 'github', '--repo', 'acme/flow'], { pathPrefix: gh.binDir })
  seedReviewing(root, card.id)
  const done = runCli(root, ['task', 'done', card.id, '--pr', '9', '--no-artifact', '用例', '--no-dispatch', '--reason', '契约覆盖'], { pathPrefix: gh.binDir })
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.match(done.stdout, /issue #7 已是 closed（跳过）/)
  assert.equal(gh.calls().includes('PATCH'), false, 'issue 已关闭时不许重复 PATCH')
  assert.equal(fs.existsSync(path.join(root, '.agents', 'tasks', card.id + '.json')), true)
})

test('task done --pr：PR 未合并（state=closed 但 merged=false）→ exit 4 且卡未动', () => {
  const { root, contract } = freshProject('done-unmerged')
  const gh = fakeGh(tempDir('gh-unmerged'), 'unmerged')
  const card = addTask(root, ['--remote', '--adapter', 'github', '--repo', 'acme/flow'], { pathPrefix: gh.binDir })
  seedReviewing(root, card.id)
  const done = runCli(root, ['task', 'done', card.id, '--pr', '9', '--no-artifact', '用例', '--no-dispatch', '--reason', '契约覆盖', '--json'], { pathPrefix: gh.binDir })
  assert.equal(done.code, 4, done.stdout + done.stderr)
  assert.equal(done.json.error.code, 'io')
  assert.match(done.json.error.message, /PR #9 未合并（state=closed）/)
  const after = getTask(root, contract, card.id)
  assert.equal(after.stage, 'reviewing', '校验失败不放行：阶段不回退也不前进')
  assert.equal(gh.calls().includes('PATCH'), false, 'PR 没合并之前绝不关闭 issue')
})

test('task done：远端 504 → exit 4（kind=io 进文案），卡未动', () => {
  const { root, contract } = freshProject('done-504')
  const gh = fakeGh(tempDir('gh-504'), 'get-504')
  const card = addTask(root, ['--remote', '--adapter', 'github', '--repo', 'acme/flow'], { pathPrefix: gh.binDir })
  seedReviewing(root, card.id)
  const done = runCli(root, ['task', 'done', card.id, '--no-artifact', '用例', '--no-dispatch', '--reason', '契约覆盖', '--json'], { pathPrefix: gh.binDir })
  assert.equal(done.code, 4, done.stdout + done.stderr)
  assert.match(done.json.error.message, /远端校验失败（io）/)
  assert.match(done.json.error.message, /504/)
  assert.equal(getTask(root, contract, card.id).stage, 'reviewing')
})

test('task done：离线读不到远端 → exit 4 且区分 offline；--pr 在无 remote 的卡上是用法/IO 错误', () => {
  const { root, contract } = freshProject('done-offline')
  const gh = fakeGh(tempDir('gh-offline'), 'ok')
  const card = addTask(root, ['--remote', '--adapter', 'github', '--repo', 'acme/flow'], { pathPrefix: gh.binDir })
  seedReviewing(root, card.id)
  setGhMode(gh, 'offline')
  const offline = runCli(root, ['task', 'done', card.id, '--no-artifact', '用例', '--no-dispatch', '--reason', '契约覆盖', '--json'], { pathPrefix: gh.binDir })
  assert.equal(offline.code, 4, offline.stdout + offline.stderr)
  assert.match(offline.json.error.message, /（offline）/)
  assert.equal(getTask(root, contract, card.id).stage, 'reviewing')

  const plain = addTask(root)
  const noRemote = runCli(root, ['task', 'done', plain.id, '--pr', '3', '--json'])
  assert.equal(noRemote.code, 4)
  assert.match(noRemote.json.error.message, /没有 remote/)
})

// ---------------------------------------------------------------- check issue-drift

test('check issue-drift：无漂移 exit 0，state/title 漂移 exit 1，只报告不改卡', () => {
  const { root } = freshProject('drift')
  const card = addTask(root, ['--remote', '--adapter', 'local'])
  const clean = runCli(root, ['check', 'issue-drift', '--json'])
  assert.equal(clean.code, 0, clean.stdout + clean.stderr)
  assert.equal(clean.json.data.scanned, 1)
  assert.deepEqual(clean.json.data.drift, [])

  /* M4（T-20261202131547）：薄卡「issue closed 且无 PR」派生 cancelled，不在漂移范围——
     要给这张薄卡补一个**未合并的关联 PR**，派生才落在 implementing（closed 但有 PR 按 PR 规则走），
     state 漂移这条路仍可判定（本地 status 仍是 draft）。 */
  const cardFile = path.join(root, '.agents', 'tasks', card.id + '.json')
  const seeded = JSON.parse(fs.readFileSync(cardFile, 'utf8'))
  seeded.remote = { ...seeded.remote, pr: { number: 9, state: 'open', checksConclusion: 'pending', mergedAt: null } }
  fs.writeFileSync(cardFile, JSON.stringify(seeded, null, 1))
  seedLocalIssue(root, 1, { state: 'closed' })
  const stateDrift = runCli(root, ['check', 'issue-drift'])
  assert.equal(stateDrift.code, 1, stateDrift.stdout + stateDrift.stderr)
  assert.match(stateDrift.stdout, /drift T-[0-9]+ #1: state local=draft remote=closed/)
  assert.match(stateDrift.stdout, /issue-drift: 扫描 1 张 · drift 1 条 · 错误 0 条/)

  seedLocalIssue(root, 1, { state: 'open', title: '远端改过的标题' })
  const before = snapshotLedger(root)
  const titleDrift = runCli(root, ['check', 'issue-drift', '--json'])
  assert.equal(titleDrift.code, 1, titleDrift.stdout + titleDrift.stderr)
  // 检查失败的 --json 走 error 信封（与 check tasks 同族），漂移行在 error.drift。
  const row = titleDrift.json.error.drift[0]
  assert.deepEqual(row, { id: card.id, number: 1, field: 'title', local: 'T1 卡', remote: '远端改过的标题' })
  assert.equal(snapshotLedger(root), before, 'check 只报告：台账必须字节不变')
})

test('check issue-drift：done/cancelled 的卡不在范围，远程读不到是 exit 4 而不是「干净」', () => {
  const { root } = freshProject('drift-scope')
  const card = addTask(root, ['--remote', '--adapter', 'local'])
  /* M4：薄卡的 cancelled 是**派生**的（issue closed 且无关联 PR），不再靠手写 stage——
     core 也会拒绝给薄卡写 stage。这里先断言派生结论，再断言它不进漂移范围。 */
  seedLocalIssue(root, 1, { state: 'closed' })
  /* 派生用**远端读到的事实**（show 只用本地 lastKnown，不联网，这里没 sync 过所以仍是 created）。 */
  const skipped = runCli(root, ['check', 'issue-drift', '--json'])
  assert.equal(skipped.code, 0, '派生 cancelled 的卡不参与漂移检查')
  assert.equal(skipped.json.data.scanned, 0)

  const { root: root2 } = freshProject('drift-err')
  const card2 = addTask(root2, ['--remote', '--adapter', 'local'])
  fs.rmSync(path.join(root2, '.agents', 'flow', 'local-issues', '1.json'))
  const broken = runCli(root2, ['check', 'issue-drift', '--json'])
  assert.equal(broken.code, 4, broken.stdout + broken.stderr)
  assert.equal(broken.json.error.code, 'check-io')
  assert.match(broken.json.error.message, /无法判定漂移|远程读取失败/)
  assert.equal(broken.json.error.errors[0].kind, 'not-found')
  assert.equal(broken.json.error.errors[0].id, card2.id)
})
