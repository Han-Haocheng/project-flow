// T-20261129191458 · M1：任务真源搬到远程 issue（adapter + pending + flow sync）。
//
// 铁律：**不打真网络**。所有远程交互要么是注入的 fake adapter，要么是带假 runner 的
// github adapter（spawn 被替换成函数），要么是 local adapter（只写 .agents/flow/local-issues）。
// 三条最关键的断言（也是这张卡踩过的坑）：
//   1. create 之前先按幂等标记查；重放只 create 一次；
//   2. 离线只保留 pending、任务卡 syncState 仍 pending，不阻塞；
//   3. 断网时 list/show 的连通性门明确报「需要联网」，不返回空列表。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { addTask, getTask, initProject, loadContract } from '../packages/core/lib/core.mjs'
import {
  OfflineError,
  RemoteError,
  assertRemoteReachable,
  createAdapter,
  describeSyncFailures,
  enqueueTask,
  formatAge,
  listPending,
  markerUuidOf,
  parseRemoteUrl,
  pendingStatusOf,
  submitTask,
  syncPending,
  taskMarker,
  writePending,
} from '../packages/core/lib/remote/index.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-t' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: 'm1-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

/**
 * 假 adapter：内存 issue 表 + 调用计数。`offline`/ `authFailed` 切换失败形态，
 * 用来覆盖「离线」与「凭据失败」两条分支，全程零网络。
 */
function fakeRemote(options = {}) {
  const issues = []
  const state = { issues, creates: 0, finds: 0, offline: options.offline === true, authFailed: options.authFailed === true }
  const guard = () => {
    if (state.offline) throw new OfflineError('fake: network unreachable')
    if (state.authFailed) throw new RemoteError('auth', 'fake: bad credentials')
  }
  const adapter = {
    name: 'fake',
    provider: 'fake',
    describe() {
      return { provider: 'fake', owner: 'acme', repo: 'flow' }
    },
    createIssue(payload) {
      guard()
      state.creates += 1
      const number = issues.length + 1
      const issue = { number, url: 'https://example.invalid/' + number, title: payload.title, body: payload.body }
      issues.push(issue)
      return issue
    },
    findIssue({ uuid }) {
      guard()
      state.finds += 1
      const hit = issues.find((issue) => markerUuidOf(issue.body) === uuid)
      return hit === undefined ? null : hit
    },
    getIssue({ number }) {
      guard()
      return issues[number - 1]
    },
    updateIssue({ number, body }) {
      guard()
      issues[number - 1] = { ...issues[number - 1], body }
      return issues[number - 1]
    },
    commentIssue({ number, body }) {
      guard()
      return { id: number, url: 'https://example.invalid/' + number + '/c' }
    },
    closeIssue({ number }) {
      guard()
      return { ...issues[number - 1], state: 'closed' }
    },
  }
  return { adapter, state }
}

function runCli(root, args) {
  const env = { ...process.env }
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

/**
 * 假的 `gh`（放进 PATH 最前面）：用真实 github adapter 跑通「分类 → 退出码 → stderr 汇总」
 * 全链路，但一次网络都不出。
 */
function fakeGhBin(stderrText, status = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ghbin-'))
  TEMP_ROOTS.push(dir)
  const file = path.join(dir, 'gh')
  fs.writeFileSync(file, '#!/bin/sh\necho "' + stderrText + '" >&2\nexit ' + String(status) + '\n')
  fs.chmodSync(file, 0o755)
  return dir
}

/** 带 PATH 覆盖的 CLI 调用（gh 指向假实现）。 */
function runCliWithPath(root, args, binDir) {
  const env = { ...process.env, PATH: binDir + path.delimiter + String(process.env.PATH ?? '') }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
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

test('① 幂等标记：issue body 必带 <!-- flow:task=<uuid> -->，建成后 pending 删干净', () => {
  const { root, contract } = freshProject('marker')
  const { adapter, state } = fakeRemote()
  const task = addTask(root, contract, { type: 'feat', title: '远程真源卡', notes: '任务正文' })
  const result = submitTask(root, contract, task, { adapter })
  assert.equal(result.state, 'linked')
  assert.equal(result.replay, false)
  assert.equal(state.creates, 1, '第一次提交只 create 一次')
  assert.equal(state.issues.length, 1)
  assert.equal(markerUuidOf(state.issues[0].body), result.uuid, 'body 里必须有这次提交的 uuid')
  assert.ok(state.issues[0].body.includes(taskMarker(result.uuid)))
  const read = getTask(root, contract, task.id)
  assert.deepEqual(read.remote, { provider: 'fake', owner: 'acme', repo: 'flow', number: 1 })
  assert.equal(read.syncState, 'linked')
  assert.equal(pendingStatusOf(root, contract).count, 0, '拿到编号并写卡后必须删 pending')
})

test('② 重放：同一 pending 跑三次只 create 一次（建成但删失败也能收敛）', () => {
  const { root, contract } = freshProject('replay')
  const { adapter, state } = fakeRemote()
  const task = addTask(root, contract, { type: 'feat', title: '重放卡' })
  const entry = enqueueTask(root, contract, task, { uuid: '11111111-1111-4111-8111-111111111111' })

  const first = syncPending(root, contract, { adapter })
  assert.equal(first.created, 1)
  assert.equal(first.kept, 0)
  assert.equal(state.creates, 1)

  // 模拟「create 成功但删 pending 失败」：把同一条 pending 再放回去，重放两次。
  writePending(root, contract, entry)
  const second = syncPending(root, contract, { adapter })
  assert.equal(second.created, 0, '第二次必须靠幂等标记命中，不能重建')
  assert.equal(second.existing, 1)

  writePending(root, contract, entry)
  const third = syncPending(root, contract, { adapter })
  assert.equal(third.created, 0)
  assert.equal(third.existing, 1)

  assert.equal(state.creates, 1, '三次重放总计只 create 一次')
  assert.ok(state.finds >= 3, '每次重放都必须先查')
  assert.equal(getTask(root, contract, task.id).remote.number, 1)
  assert.equal(pendingStatusOf(root, contract).count, 0)
})

test('③ 离线：pending 保留、任务卡 syncState=pending、submitTask 不抛也不阻塞', () => {
  const { root, contract } = freshProject('offline')
  const { adapter, state } = fakeRemote({ offline: true })
  const task = addTask(root, contract, { type: 'feat', title: '离线卡' })
  const result = submitTask(root, contract, task, { adapter })
  assert.equal(result.state, 'pending')
  assert.match(result.message, /已存本地.*flow sync/)
  assert.equal(state.creates, 0)
  const status = pendingStatusOf(root, contract)
  assert.equal(status.count, 1, '离线必须留下 pending')
  assert.equal(status.oldest.id, task.id)
  assert.equal(getTask(root, contract, task.id).syncState, 'pending')
  // 恢复网络后同一份 pending 直接建成并删掉。
  state.offline = false
  const synced = syncPending(root, contract, { adapter })
  assert.equal(synced.created, 1)
  assert.equal(pendingStatusOf(root, contract).count, 0)
  assert.equal(getTask(root, contract, task.id).syncState, 'linked')
})

test('④ 断网：连通性门报「需要联网」而不是空列表；凭据失败单独报', () => {
  const { root, contract } = freshProject('probe')
  const offline = fakeRemote({ offline: true }).adapter
  assert.throws(
    () => assertRemoteReachable(root, contract, { adapter: offline }),
    (error) => error.code === 'io' && /需要联网/.test(error.message),
  )
  const auth = fakeRemote({ authFailed: true }).adapter
  assert.throws(
    () => assertRemoteReachable(root, contract, { adapter: auth }),
    (error) => error.code === 'io' && /凭据/.test(error.message),
  )
})

test('⑤ --status：pending 数量与最老一条时长', () => {
  const { root, contract } = freshProject('status')
  const older = addTask(root, contract, { type: 'feat', title: '最老卡' })
  const newer = addTask(root, contract, { type: 'feat', title: '较新卡' })
  enqueueTask(root, contract, older, { createdAt: new Date(Date.now() - 3600 * 1000).toISOString() })
  enqueueTask(root, contract, newer, { createdAt: new Date().toISOString() })
  const status = pendingStatusOf(root, contract)
  assert.equal(status.count, 2)
  assert.equal(status.oldest.id, older.id, '最老一条按 createdAt 升序排在首位')
  assert.match(status.oldest.ageText, /^\d+[smhd]/)
  assert.ok(status.oldest.ageMs >= 3600 * 1000 - 5000)
  assert.equal(status.items.length, 2)
  assert.equal(formatAge(0), '0s')
  assert.equal(formatAge(3600 * 1000), '1h')
})

test('⑥ local adapter：编号自增、按标记查重、update/close 都经 store', () => {
  const { root, contract } = freshProject('local')
  const local = createAdapter('local', { root, contract })
  const one = local.createIssue({ title: '第一张', body: 'b1 ' + taskMarker('22222222-2222-4222-8222-222222222222') })
  const two = local.createIssue({ title: '第二张', body: 'b2' })
  assert.deepEqual([one.number, two.number], [1, 2], '编号从 1 自增')
  assert.equal(local.getIssue({ number: 2 }).title, '第二张')
  assert.equal(local.findIssue({ uuid: '33333333-3333-4333-8333-333333333333' }), null)
  assert.equal(local.findIssue({ uuid: '22222222-2222-4222-8222-222222222222' }).number, 1)
  assert.equal(local.updateIssue({ number: 2, title: '第二张（改）' }).title, '第二张（改）')
  assert.equal(local.closeIssue({ number: 2 }).state, 'closed')
  assert.equal(local.commentIssue({ number: 1, body: '评论' }).id, 1)
  const files = fs.readdirSync(path.join(root, '.agents', 'flow', 'local-issues')).sort()
  assert.deepEqual(files, ['1.json', '2.json'])
})

test('⑦ github adapter：假 runner 覆盖 create/find 与离线/凭据/缺 gh（零网络）', () => {
  const calls = []
  const okRunner = (args, options) => {
    calls.push({ args, input: options === undefined ? '' : options.input })
    if (args[0] === 'issue' && args[1] === 'list') {
      return {
        status: 0,
        stdout: JSON.stringify([
          { number: 1, url: 'https://github.com/acme/flow/issues/1', body: '只是正文提到 44444444-4444-4444-8444-444444444444' },
          { number: 2, url: 'https://github.com/acme/flow/issues/2', body: taskMarker('44444444-4444-4444-8444-444444444444') },
        ]),
        stderr: '',
      }
    }
    return { status: 0, stdout: JSON.stringify({ number: 2, html_url: 'https://github.com/acme/flow/issues/2', title: 'T', body: 'B', state: 'open' }), stderr: '' }
  }
  const gh = createAdapter('github', { owner: 'acme', repo: 'flow', runner: okRunner })
  const created = gh.createIssue({ title: '远程卡', body: 'x ' + taskMarker('44444444-4444-4444-8444-444444444444') })
  assert.equal(created.number, 2)
  const post = calls.find((call) => call.args.includes('POST') && call.args.includes('repos/acme/flow/issues'))
  assert.ok(post !== undefined, 'createIssue 必须走 gh api POST repos/<owner>/<repo>/issues')
  assert.equal(JSON.parse(post.input).title, '远程卡')
  const found = gh.findIssue({ uuid: '44444444-4444-4444-8444-444444444444' })
  assert.equal(found.number, 2, '只认 body 里的标记，正文里偶然出现的 uuid 不算')

  const offlineGh = createAdapter('github', {
    owner: 'acme',
    repo: 'flow',
    runner: () => ({ status: 1, stdout: '', stderr: 'dial tcp: lookup api.github.com: no such host' }),
  })
  assert.throws(() => offlineGh.createIssue({ title: 'x', body: 'y' }), (error) => error.kind === 'offline')
  const authGh = createAdapter('github', {
    owner: 'acme',
    repo: 'flow',
    runner: () => ({ status: 1, stdout: '', stderr: 'gh: Bad credentials (HTTP 401)' }),
  })
  assert.throws(() => authGh.findIssue({ uuid: '44444444-4444-4444-8444-444444444444' }), (error) => error.kind === 'auth')
  const noGh = createAdapter('github', {
    owner: 'acme',
    repo: 'flow',
    runner: () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) }),
  })
  assert.throws(() => noGh.createIssue({ title: 'x', body: 'y' }), (error) => error.kind === 'unsupported')
})

test('⑧ 默认路径不变：不带远程的 add 不产生 pending，记录没有 remote/syncState', () => {
  const { root, contract } = freshProject('legacy')
  const task = addTask(root, contract, { type: 'feat', title: '本地卡' })
  const read = getTask(root, contract, task.id)
  assert.equal(Object.hasOwn(read, 'remote'), false)
  assert.equal(Object.hasOwn(read, 'syncState'), false)
  assert.equal(pendingStatusOf(root, contract).count, 0)
  assert.equal(fs.existsSync(path.join(root, '.agents', 'flow', 'pending')), false, '默认路径不建 pending 目录')
})

test('⑨ dry-run：只查不建、pending 保留', () => {
  const { root, contract } = freshProject('dry')
  const { adapter, state } = fakeRemote()
  const task = addTask(root, contract, { type: 'feat', title: '预览卡' })
  enqueueTask(root, contract, task)
  const planned = syncPending(root, contract, { adapter, dryRun: true })
  assert.equal(planned.dryRun, true)
  assert.equal(planned.created, 1)
  assert.equal(planned.items[0].action, 'create')
  assert.equal(state.creates, 0, 'dry-run 不许 create')
  assert.equal(pendingStatusOf(root, contract).count, 1, 'dry-run 不许删 pending')
})

test('⑩ CLI：task add --remote --adapter local 落 remote+linked；sync --status 归零', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-tcli-'))
  TEMP_ROOTS.push(root)
  const init = runCli(root, ['init', '--name', 'm1-cli', '--no-gates', '--json'])
  assert.equal(init.code, 0, init.stderr)
  const added = runCli(root, ['task', 'add', '--title', 'CLI 远程卡', '--type', 'feat', '--remote', '--adapter', 'local', '--json'])
  assert.equal(added.code, 0, added.stderr)
  assert.equal(added.json.data.syncState, 'linked')
  assert.equal(added.json.data.remote.provider, 'local')
  assert.equal(added.json.data.remote.number, 1)
  const status = runCli(root, ['sync', '--status', '--json'])
  assert.equal(status.code, 0, status.stderr)
  assert.equal(status.json.data.count, 0)
  const shown = runCli(root, ['task', 'show', added.json.data.id, '--remote', '--adapter', 'local', '--json'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.equal(shown.json.data.remote.number, 1)
})

test('⑪ origin 解析：https / ssh / scp 三种写法归一到同一 owner/repo', () => {
  assert.deepEqual(parseRemoteUrl('https://github.com/acme/flow.git'), { provider: 'github', owner: 'acme', repo: 'flow', url: 'https://github.com/acme/flow.git' })
  assert.deepEqual(parseRemoteUrl('git@github.com:acme/flow.git'), { provider: 'github', owner: 'acme', repo: 'flow', url: 'git@github.com:acme/flow.git' })
  assert.deepEqual(parseRemoteUrl('ssh://git@github.com/acme/flow.git'), { provider: 'github', owner: 'acme', repo: 'flow', url: 'ssh://git@github.com/acme/flow.git' })
  assert.equal(parseRemoteUrl('https://gitlab.com/acme/flow.git').provider, 'gitlab.com')
  assert.equal(parseRemoteUrl('not-a-url'), null)
  assert.equal(parseRemoteUrl(''), null)
})

test('⑫ 失败分桶：离线不算致命，auth/io 计入 describeSyncFailures', () => {
  const off = freshProject('bucket-offline')
  const offTask = addTask(off.root, off.contract, { type: 'feat', title: '离线桶' })
  enqueueTask(off.root, off.contract, offTask)
  const offRun = syncPending(off.root, off.contract, { adapter: fakeRemote({ offline: true }).adapter })
  assert.deepEqual(offRun.failures, { offline: 1, auth: 0, invalid: 0, unsupported: 0, io: 0, other: 0 })
  assert.deepEqual(describeSyncFailures(offRun.failures), { total: 1, text: 'offline 1', fatal: 0 })

  const au = freshProject('bucket-auth')
  const auTask = addTask(au.root, au.contract, { type: 'feat', title: '凭据桶' })
  enqueueTask(au.root, au.contract, auTask)
  const auRun = syncPending(au.root, au.contract, { adapter: fakeRemote({ authFailed: true }).adapter })
  assert.equal(auRun.failures.auth, 1)
  assert.deepEqual(describeSyncFailures(auRun.failures), { total: 1, text: 'auth 1', fatal: 1 })
  assert.deepEqual(describeSyncFailures({}), { total: 0, text: '', fatal: 0 })
})

test('⑬ CLI 退出码：offline→0、auth→4、io→4；--status 与 --dry-run 恒 0', () => {
  const syncCase = (label, ghStderr, ghStatus, extraArgs = []) => {
    const { root, contract } = freshProject('rc-' + label)
    const task = addTask(root, contract, { type: 'feat', title: 'rc ' + label })
    enqueueTask(root, contract, task)
    const binDir = fakeGhBin(ghStderr, ghStatus)
    const result = runCliWithPath(root, ['sync', '--adapter', 'github', '--repo', 'acme/flow', ...extraArgs], binDir)
    return { ...result, root, pending: listPending(root, contract).length }
  }

  const offline = syncCase('offline', 'dial tcp: lookup api.github.com: no such host')
  assert.equal(offline.code, 0, '离线只排队：exit 0')
  assert.equal(offline.pending, 1, '离线 pending 必须保留')
  assert.doesNotMatch(offline.stderr, /条待同步失败/)

  const auth = syncCase('auth', 'HTTP 401: Bad credentials')
  assert.equal(auth.code, 4, '凭据失败必须非 0')
  assert.match(auth.stderr, /1 条待同步失败（原因：auth 1）/)
  assert.equal(auth.pending, 1, '失败也要保留 pending')

  const io = syncCase('io', 'unexpected transport failure')
  assert.equal(io.code, 4, 'io 失败必须非 0')
  assert.match(io.stderr, /（原因：io 1）/)

  const statusRoot = freshProject('rc-status')
  const status = runCli(statusRoot.root, ['sync', '--status'])
  assert.equal(status.code, 0, '--status 只读，恒 0')

  const dry = syncCase('dry', 'HTTP 401: Bad credentials', 1, ['--dry-run'])
  assert.equal(dry.code, 0, '--dry-run 只查不建，恒 0（即使遇到 auth）')
  assert.equal(dry.pending, 1, '--dry-run 不删 pending')
})
