// T-20261129202339 · M1 收窄：任务推进必须在线（直接建 issue，无 pending 缓冲）。
//
// 铁律：**不打真网络**。所有远程交互要么是注入的 fake adapter，要么是带假 runner 的
// github adapter（spawn 被替换成函数），要么是 local adapter（只写 .agents/flow/local-issues）。
// 三条最关键的断言（这张卡的核心）：
//   1. add --remote 建成即写卡（remote + syncState=linked），不产生任何 pending 目录/文件；
//   2. 离线/凭据失败一律 exit 4，本地零残留（卡也回滚，不排进任何缓冲）；
//   3. issue 建成但写卡失败 → 关闭该 issue 并评论说明，绝不留孤儿。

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
  issueBodyOf,
  markerUuidOf,
  parseRemoteUrl,
  submitTask,
  taskMarker,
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
 * 假 adapter：内存 issue 表 + 调用计数。`offline` / `authFailed` 切换失败形态，
 * 用来覆盖「离线」与「凭据失败」两条分支，全程零网络。
 */
function fakeRemote(options = {}) {
  const issues = []
  const comments = []
  const state = { issues, comments, creates: 0, finds: 0, offline: options.offline === true, authFailed: options.authFailed === true }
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
      const issue = { number, url: 'https://example.invalid/' + number, title: payload.title, body: payload.body, state: 'open' }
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
      comments.push({ number, body })
      return { id: comments.length, url: 'https://example.invalid/' + number + '/c' }
    },
    closeIssue({ number }) {
      guard()
      issues[number - 1] = { ...issues[number - 1], state: 'closed' }
      return issues[number - 1]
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

/** 假的 `gh`（放进 PATH 最前面）：用真实 github adapter 跑通分类与退出码，但一次网络都不出。 */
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

function initCliRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-' + label + '-'))
  TEMP_ROOTS.push(root)
  const init = runCli(root, ['init', '--name', 'm1-' + label, '--no-gates', '--json'])
  assert.equal(init.code, 0, init.stderr)
  return { root, contract: loadContract(root).contract }
}

const PENDING_DIR = path.join('.agents', 'flow', 'pending')
function pendingExists(root) {
  return fs.existsSync(path.join(root, PENDING_DIR))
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

test('① local adapter：编号自增、按标记查重、update/close 都经 store', () => {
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

test('② github adapter：假 runner 覆盖 create/find 与离线/凭据/缺 gh（零网络）', () => {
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

test('③ 默认路径不变：不带 --remote 的 add 不写 remote/syncState，也不建 pending 目录', () => {
  const { root, contract } = freshProject('legacy')
  const task = addTask(root, contract, { type: 'feat', title: '本地卡' })
  const read = getTask(root, contract, task.id)
  assert.equal(Object.hasOwn(read, 'remote'), false)
  assert.equal(Object.hasOwn(read, 'syncState'), false)
  assert.equal(pendingExists(root), false, '默认路径不建 pending 目录')
})

test('④ 直接建成写卡：submitTask 建 issue 后把 remote+syncState=linked 写进卡（无 pending）', () => {
  const { root, contract } = freshProject('direct')
  const task = addTask(root, contract, { type: 'feat', title: '直连卡', notes: '正文说明' })
  const { adapter, state } = fakeRemote()
  const result = submitTask(root, contract, task, { adapter })
  assert.equal(state.creates, 1, '直接建一条，不做查重重放')
  assert.deepEqual(result.remote, { provider: 'fake', owner: 'acme', repo: 'flow', number: 1 })
  assert.equal(result.url, 'https://example.invalid/1')
  const read = getTask(root, contract, task.id)
  assert.deepEqual(read.remote, { provider: 'fake', owner: 'acme', repo: 'flow', number: 1 }, '编号写进卡')
  assert.equal(read.syncState, 'linked', '建成即 linked')
  assert.equal(state.issues[0].body.includes('<!--'), false, '不再写幂等标记（没有重放）')
  assert.match(state.issues[0].body, /正文说明/)
  assert.match(state.issues[0].body, /- task: /)
  assert.equal(pendingExists(root), false, '不产生 pending 目录')
  assert.equal(issueBodyOf(task).includes('task: ' + task.id), true)
})

test('⑤ 离线：task add --remote exit 4、明说需要联网，本地零残留', () => {
  const { root, contract } = initCliRoot('offline')
  const binDir = fakeGhBin('dial tcp: lookup api.github.com: no such host')
  const added = runCliWithPath(
    root,
    ['task', 'add', '--id', 'T-20990101000000', '--title', '离线卡', '--type', 'feat', '--remote', '--adapter', 'github', '--repo', 'acme/flow'],
    binDir,
  )
  assert.equal(added.code, 4, '离线必须 exit 4（不再排进本地缓冲）')
  assert.match(added.stderr, /需要联网/)
  assert.match(added.stderr, /本地不缓存/)
  assert.equal(pendingExists(root), false, '不建 pending 目录')
  assert.equal(fs.existsSync(path.join(root, '.agents', 'flow', 'local-issues')), false, 'github 路径不写本地 issue')
  let missing = null
  try {
    getTask(root, contract, 'T-20990101000000')
  } catch (error) {
    missing = error
  }
  assert.equal(missing?.code, 'not-found', '失败不留下半成品卡')
})

test('⑥ 补偿：issue 建成但写卡失败 → 关闭该 issue 并评论说明，不留孤儿', () => {
  const { root, contract } = freshProject('orphan')
  const { adapter, state } = fakeRemote()
  // 记录不存在 = 写卡必然失败（recordTaskRemote 找不到记录），但 issue 已经建成。
  assert.throws(
    () => submitTask(root, contract, { id: 'T-20990202020202', title: '孤儿卡', type: 'feat' }, { adapter }),
    (error) => error.kind === 'io' && /已关闭该 issue/.test(error.message),
  )
  assert.equal(state.issues.length, 1, 'issue 只建了一条')
  assert.equal(state.issues[0].state, 'closed', '绝不留孤儿 issue')
  assert.equal(state.comments.length, 1, '关闭前留一条说明')
  assert.match(state.comments[0].body, /写台账失败/)
  assert.match(state.comments[0].body, /T-20990202020202/)
  assert.equal(pendingExists(root), false)
})

test('⑦ 连通性门：断网报「需要联网」而不是空列表；凭据失败单独报', () => {
  const { root, contract } = freshProject('gate')
  assert.throws(() => assertRemoteReachable(root, contract, { adapter: fakeRemote({ offline: true }).adapter }), /需要联网/)
  assert.throws(() => assertRemoteReachable(root, contract, { adapter: fakeRemote({ authFailed: true }).adapter }), /凭据/)
})

test('⑧ CLI：task add --remote --adapter local 落 remote+linked，show 可读', () => {
  const { root } = initCliRoot('localcli')
  const added = runCli(root, ['task', 'add', '--title', 'CLI 远程卡', '--type', 'feat', '--remote', '--adapter', 'local', '--json'])
  assert.equal(added.code, 0, added.stderr)
  assert.equal(added.json.data.syncState, 'linked')
  assert.equal(added.json.data.remote.provider, 'local')
  assert.equal(added.json.data.remote.number, 1)
  const shown = runCli(root, ['task', 'show', added.json.data.id, '--remote', '--adapter', 'local', '--json'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.equal(shown.json.data.remote.number, 1)
  assert.equal(pendingExists(root), false, 'CLI 也不产生 pending 目录')
})

test('⑨ origin 解析：https / ssh / scp 三种写法归一到同一 owner/repo', () => {
  assert.deepEqual(parseRemoteUrl('https://github.com/acme/flow.git'), { provider: 'github', owner: 'acme', repo: 'flow', url: 'https://github.com/acme/flow.git' })
  assert.deepEqual(parseRemoteUrl('git@github.com:acme/flow.git'), { provider: 'github', owner: 'acme', repo: 'flow', url: 'git@github.com:acme/flow.git' })
  assert.deepEqual(parseRemoteUrl('ssh://git@github.com/acme/flow.git'), { provider: 'github', owner: 'acme', repo: 'flow', url: 'ssh://git@github.com/acme/flow.git' })
  assert.equal(parseRemoteUrl('https://gitlab.com/acme/flow.git').provider, 'gitlab.com')
  assert.equal(parseRemoteUrl('not-a-url'), null)
  assert.equal(parseRemoteUrl(''), null)
})
