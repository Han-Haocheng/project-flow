// T-20261202131547 · M4：薄卡阶段由 GitHub 事实派生（issue/评论/PR/checks/合并 + 人工审查）。
//
// 铁律：**零真网络**。派生是纯函数（直接喂事实表）；同步/评论/人工验证走注入的 fake adapter
// 或 local provider（.agents/flow/local-issues 文件）；CLI 级一律 --adapter local。
//
// 三条最关键的断言：
//   1. 六条派生规则表驱动，含两个反直觉情形：PR merged 但 issue 仍 open → done；
//      issue closed 且无关联 PR → cancelled（有 PR 的 closed 不判 cancelled）；
//   2. manual 审查：没有 pass 记录时 reviewing(manual)，done 必须拒绝；--manual-pass 缺
//      --evidence 是 usage；同一 PR 多次记录以最后一条为准（fail 覆盖 pass、pass 也能覆盖 fail）；
//   3. 薄卡不能手写 stage（core 拒绝）；收口事实记 syncState=closed；开线命名从卡号派生。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  addTask,
  deriveStage,
  derivedViewOf,
  doneGateOf,
  factsOf,
  getTask,
  initProject,
  loadContract,
  manualReviewOfComments,
  manualReviewTaskRemote,
  noteTaskRemote,
  reviewPendingOf,
  syncTaskRemote,
  updateTask,
} from '../packages/core/lib/core.mjs'
import { RemoteError } from '../packages/core/lib/remote/index.mjs'
import { validateInvocation } from '../packages/cli/lib/cli/contract.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-m4-' + label + '-'))
  TEMP_ROOTS.push(root)
  return root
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

function freshProject(label) {
  const root = tempRoot(label)
  initProject(root, { name: 'm4-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

/** fake adapter：所有事实都在内存里，零网络。 */
function fakeRemote(state = {}) {
  const store = {
    issueState: 'open',
    issueComments: [],
    prComments: [],
    pr: null,
    checks: 'pending',
    reviewRequested: false,
    labels: [],
    closed: false,
    ...state,
  }
  const calls = []
  const adapter = {
    name: 'fake',
    provider: 'fake',
    describe: () => ({ provider: 'fake', owner: 'acme', repo: 'flow' }),
    createIssue: () => ({ number: 1, url: 'fake://1' }),
    findIssue: () => null,
    getIssue: ({ number }) => ({ number, state: store.issueState, url: 'fake://' + number, title: 'issue', labels: [] }),
    listIssueComments: ({ number }) => (store.pr !== null && number === store.pr.number ? store.prComments : store.issueComments),
    getPullRequest: ({ number }) => ({
      number,
      state: store.pr?.state ?? 'open',
      merged: store.pr?.merged === true,
      mergedAt: store.pr?.mergedAt ?? null,
      title: 'PR',
      headSha: 'sha-' + String(number),
      requestedReviewers: store.reviewRequested === true ? ['reviewer'] : [],
    }),
    getChecks: () => ({ conclusion: store.checks, total: 1, completed: 1 }),
    commentIssue: ({ number, body }) => {
      calls.push({ number, body })
      const target = store.pr !== null && number === store.pr.number ? store.prComments : store.issueComments
      target.push({ id: target.length + 1, body, createdAt: '2026-12-02T00:00:00+08:00' })
      return { id: target.length, url: 'fake://' + number + '/comment-' + target.length }
    },
    closeIssue: ({ number }) => {
      store.closed = true
      store.issueState = 'closed'
      return { number, state: 'closed' }
    },
    addLabels: ({ labels }) => {
      store.labels = labels
      return labels
    },
  }
  return { adapter, store, calls }
}

/** 建一张薄卡：remote + projectedFrom，内容不落本地。 */
function thinCard(root, contract, options = {}) {
  const { adapter } = fakeRemote()
  const created = addTask(
    root,
    contract,
    {
      title: 'M4 薄卡',
      type: 'feat',
      remote: { provider: 'fake', owner: 'acme', repo: 'flow', number: 1 },
      syncState: 'linked',
      projectedFrom: 'remote',
      ...(options.reviewMode === undefined ? {} : { reviewMode: options.reviewMode }),
    },
    { thin: true },
  )
  assert.equal(created.projectedFrom, 'remote')
  assert.equal(adapter !== null, true)
  return created.id
}

/** 磁盘上的卡（读投影会补空默认键，薄卡形状必须看磁盘）。 */
function diskCard(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
}

function facts(overrides = {}) {
  return {
    issueState: 'open',
    hasAnalysisComment: false,
    reviewMode: 'remote',
    manualReview: null,
    pr: null,
    ...overrides,
  }
}

function prFact(overrides = {}) {
  return { number: 9, state: 'open', merged: false, mergedAt: '', checksConclusion: 'pending', reviewRequested: false, ...overrides }
}

// ---------------------------------------------------------------- 派生规则（纯函数，表驱动）

test('① 派生规则表：六条规则逐条钉住（含两个反直觉情形）', () => {
  const table = [
    // [名称, facts, 期望阶段]
    ['issue open 无评论 → created', facts(), 'created'],
    ['issue open 有分析评论 → analyzing', facts({ hasAnalysisComment: true }), 'analyzing'],
    ['PR 未合并 + checks 未完成 → implementing', facts({ pr: prFact() }), 'implementing'],
    ['PR 未合并 + checks 已结束 → reviewing', facts({ pr: prFact({ checksConclusion: 'success' }) }), 'reviewing'],
    ['PR 未合并 + checks 失败 → reviewing', facts({ pr: prFact({ checksConclusion: 'failure' }) }), 'reviewing'],
    ['PR 未合并 + 有待 review 请求 → reviewing', facts({ pr: prFact({ reviewRequested: true }) }), 'reviewing'],
    // 反直觉一：合并优先于 issue 状态。
    ['PR merged 但 issue 仍 open → done', facts({ issueState: 'open', hasAnalysisComment: true, pr: prFact({ merged: true, mergedAt: '2026-12-02T01:00:00+08:00' }) }), 'done'],
    // 反直觉二：closed 且无 PR 才是撤销。
    ['issue closed 且无 PR → cancelled', facts({ issueState: 'closed' }), 'cancelled'],
    // 边界：有 PR 的 closed issue 按 PR 规则判，不撤销。
    ['issue closed 但有未合 PR → reviewing', facts({ issueState: 'closed', pr: prFact({ checksConclusion: 'success' }) }), 'reviewing'],
    ['issue closed 但 PR 未合且 checks 未完成 → implementing', facts({ issueState: 'closed', pr: prFact() }), 'implementing'],
  ]
  for (const [name, input, expected] of table) {
    assert.equal(deriveStage(input), expected, name)
  }
})

test('② 待审项：remote / manual 两类各自清空，两者都清空才审查完成', () => {
  /* remote：checks 未绿或待 review 都算待审。 */
  assert.deepEqual(reviewPendingOf(facts({ pr: prFact({ checksConclusion: 'failure' }) })), ['remote'])
  assert.deepEqual(reviewPendingOf(facts({ pr: prFact({ checksConclusion: 'pending' }) })), ['remote'])
  assert.deepEqual(reviewPendingOf(facts({ pr: prFact({ checksConclusion: 'success' }) })), [])
  /* manual：声明了 manual 但没有 pass 记录 → 待审；pass 后清空。 */
  assert.deepEqual(reviewPendingOf(facts({ reviewMode: 'manual', pr: prFact({ checksConclusion: 'success' }) })), ['manual'])
  assert.deepEqual(
    reviewPendingOf(facts({ reviewMode: 'manual', manualReview: { verdict: 'pass' }, pr: prFact({ checksConclusion: 'success' }) })),
    [],
  )
  /* fail 不算通过。 */
  assert.deepEqual(
    reviewPendingOf(facts({ reviewMode: 'manual', manualReview: { verdict: 'fail' }, pr: prFact({ checksConclusion: 'success' }) })),
    ['manual'],
  )
  /* both：任一未清都列出来。 */
  assert.deepEqual(
    reviewPendingOf(facts({ reviewMode: 'both', manualReview: null, pr: prFact({ checksConclusion: 'failure' }) })),
    ['remote', 'manual'],
  )
  /* 合并后没有待审项（阶段已 done）。 */
  assert.deepEqual(reviewPendingOf(facts({ pr: prFact({ merged: true, mergedAt: 'x' }) })), [])
})

test('③ 收口门：merged 之外，manual 卡还要 pass（缺什么就报什么）', () => {
  const merged = prFact({ merged: true, mergedAt: '2026-12-02T01:00:00+08:00' })
  assert.deepEqual(doneGateOf(facts({ pr: null })).missing, ['pr'])
  assert.deepEqual(doneGateOf(facts({ pr: prFact() })).missing, ['merge'])
  assert.deepEqual(doneGateOf(facts({ reviewMode: 'manual', pr: merged })).missing, ['manual'])
  assert.deepEqual(doneGateOf(facts({ reviewMode: 'manual', manualReview: { verdict: 'fail' }, pr: merged })).missing, ['manual'])
  assert.equal(doneGateOf(facts({ reviewMode: 'manual', manualReview: { verdict: 'pass' }, pr: merged })).ok, true)
  assert.equal(doneGateOf(facts({ pr: merged })).ok, true)
})

test('④ 人工验证评论解析：同一 PR 以最后一条为准', () => {
  const comments = [
    { body: 'flow:manual-review=fail\n\n证据：黑屏', createdAt: 'a' },
    { body: 'flow:manual-review=pass\n\n证据：截图 /tmp/x.png', createdAt: 'b' },
    { body: '普通评论，不参与判定', createdAt: 'c' },
  ]
  assert.deepEqual(manualReviewOfComments(comments), { verdict: 'pass', at: 'b' })
  assert.deepEqual(
    manualReviewOfComments([comments[1], comments[0]]),
    { verdict: 'fail', at: 'a' },
  )
  assert.equal(manualReviewOfComments([{ body: '没有标记' }]), null)
})

// ---------------------------------------------------------------- 核心动作（注入 fake adapter）

test('⑤ sync：拉事实写 lastKnown，逐卡 old → new；离线保持上一次快照且不写盘', () => {
  const { root, contract } = freshProject('sync')
  const id = thinCard(root, contract)
  const { adapter } = fakeRemote({
    issueState: 'open',
    issueComments: [{ id: 1, body: '分析：拆成三步', createdAt: '2026-12-02T00:00:00+08:00' }],
    pr: { number: 9, state: 'open' },
    checks: 'pending',
  })
  const synced = syncTaskRemote(root, contract, id, { adapter, pr: 9 })
  assert.equal(synced.offline, false)
  assert.equal(synced.before, 'created')
  assert.equal(synced.after, 'implementing')
  const card = getTask(root, contract, id)
  assert.equal(card.remote.issue, 1)
  assert.deepEqual(card.remote.pr, { number: 9, state: 'open', checksConclusion: 'pending', mergedAt: null })
  assert.equal(card.lastKnown.hasAnalysisComment, true)
  assert.equal(card.lastKnown.issueState, 'open')
  assert.equal(typeof card.lastKnown.syncedAt, 'string')
  /* 薄卡仍保持薄：内容字段不因为一次 sync 长回来（磁盘为准；读投影会补空默认键）。 */
  for (const banned of ['notes', 'analysis', 'review']) {
    assert.equal(Object.hasOwn(diskCard(root, id), banned), false, '薄卡不许复制 issue 内容：' + banned)
  }

  /* checks 结束 → reviewing。 */
  const second = fakeRemote({ pr: { number: 9, state: 'open' }, checks: 'success' })
  assert.equal(syncTaskRemote(root, contract, id, { adapter: second.adapter }).after, 'reviewing')

  /* 离线：保持上一次快照，不写新时间戳。 */
  const before = getTask(root, contract, id).lastKnown.syncedAt
  const offline = {
    ...second.adapter,
    getIssue: () => {
      throw new RemoteError('offline', '远程不可达：dial tcp: i/o timeout')
    },
  }
  const result = syncTaskRemote(root, contract, id, { adapter: offline })
  assert.equal(result.offline, true)
  assert.equal(result.after, result.before)
  assert.equal(getTask(root, contract, id).lastKnown.syncedAt, before, '离线不许写 lastKnown')
})

test('⑥ note：评论落 issue，本地不留副本，阶段随事实变 analyzing', () => {
  const { root, contract } = freshProject('note')
  const id = thinCard(root, contract)
  const { adapter, calls } = fakeRemote()
  const noted = noteTaskRemote(root, contract, id, '分析：先看派生规则', { adapter })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].number, 1, '评论必须发到 issue（不是 PR）')
  assert.equal(calls[0].body.includes('派生规则'), true)
  assert.equal(noted.stage, 'analyzing')
  const card = getTask(root, contract, id)
  assert.equal(card.lastKnown.hasAnalysisComment, true)
  assert.equal(Object.hasOwn(diskCard(root, id), 'notes'), false, '评论落 issue，本地不留副本')
})

test('⑦ 人工验证：evidence 必填；记录落 PR 评论并打标签；失败覆盖之前的 pass', () => {
  const { root, contract } = freshProject('manual')
  const id = thinCard(root, contract, { reviewMode: 'manual' })
  const { adapter, store, calls } = fakeRemote({ pr: { number: 9, state: 'open' } })
  syncTaskRemote(root, contract, id, { adapter, pr: 9 })

  assert.throws(() => manualReviewTaskRemote(root, contract, id, { verdict: 'pass', evidence: '   ' }, { adapter }), /--evidence/)

  const passed = manualReviewTaskRemote(root, contract, id, { verdict: 'pass', evidence: '真机截图 /tmp/pic.png' }, { adapter })
  assert.equal(passed.verdict, 'pass')
  assert.equal(calls[0].number, 9, '人工验证记录必须落在 PR 上')
  assert.match(calls[0].body, /^flow:manual-review=pass/)
  assert.deepEqual(store.labels, ['flow:manual-review', 'flow:manual-review-pass'])
  assert.equal(getTask(root, contract, id).lastKnown.manualReview.verdict, 'pass')

  /* 同一 PR 再记 fail：以最后一条为准。 */
  manualReviewTaskRemote(root, contract, id, { verdict: 'fail', evidence: '复测黑屏，截图 /tmp/pic2.png' }, { adapter })
  assert.equal(getTask(root, contract, id).lastKnown.manualReview.verdict, 'fail')
  const synced = syncTaskRemote(root, contract, id, { adapter })
  assert.equal(synced.record.lastKnown.manualReview.verdict, 'fail')
  assert.deepEqual(synced.reviewPending, ['remote', 'manual'], 'checks 没结束 + manual 失败 → 两类待审')
})

test('⑧ 薄卡不能手写 stage（九段状态机不在薄卡上复活）；厚卡照旧', () => {
  const { root, contract } = freshProject('no-stage')
  const id = thinCard(root, contract)
  assert.throws(() => updateTask(root, contract, id, { stage: 'reviewing' }), /薄卡的 stage 由 GitHub 事实派生/)
  /* 厚卡（无 remote/projectedFrom）继续能写 stage。 */
  const thick = addTask(root, contract, { title: '厚卡', type: 'feat' })
  const moved = updateTask(root, contract, thick.id, { stage: 'queued-analysis' })
  assert.equal(moved.stage, 'queued-analysis')
})

test('⑨ 派生视图：薄卡 derived=true，厚卡 derived=false（不误伤九段状态机）', () => {
  const { root, contract } = freshProject('view')
  const id = thinCard(root, contract, { reviewMode: 'both' })
  const view = derivedViewOf(getTask(root, contract, id))
  assert.equal(view.derived, true)
  assert.equal(view.stage, 'created')
  assert.equal(view.reviewMode, 'both')
  const thick = addTask(root, contract, { title: '厚卡', type: 'feat' })
  assert.equal(derivedViewOf(getTask(root, contract, thick.id)).derived, false)
  assert.equal(factsOf(getTask(root, contract, id)).reviewMode, 'both')
})

// ---------------------------------------------------------------- CLI 级（local provider，零网络）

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

function cliThinProject(label) {
  const root = tempRoot(label)
  assert.equal(runCli(root, ['init', '--name', 'm4-cli', '--no-gates', '--json']).code, 0)
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const added = runCli(root, ['task', 'add', '--title', '薄卡 CLI', '--type', 'feat', '--review', 'manual', '--json'])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  return { root, id: added.json.data.id, added }
}

test('⑩ CLI：show 打印派生阶段 + 待审项；list 标（派生）；note 后变 analyzing', () => {
  const { root, id } = cliThinProject('show')
  const shown = runCli(root, ['task', 'show', id, '--json'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.deepEqual(validateInvocation('task.show', shown.json), [])
  assert.equal(shown.json.data.derived.stage, 'created')
  assert.equal(shown.json.data.reviewMode, 'manual')
  const text = runCli(root, ['task', 'show', id])
  assert.match(text.stdout, /阶段 created（派生；reviewMode=manual/)

  const noted = runCli(root, ['task', 'note', id, '--text', '分析：先拆三步', '--json'])
  assert.equal(noted.code, 0, noted.stdout + noted.stderr)
  assert.deepEqual(validateInvocation('task.note', noted.json), [])
  assert.equal(noted.json.data.stage, 'analyzing')
  assert.match(noted.json.data.url, /^local:\/\//)

  const listed = runCli(root, ['task', 'list'])
  assert.match(listed.stdout, /analyzing（派生）/)
})

test('⑪ CLI：sync 输出 old → new；done 对薄卡必须 PR merged（无 PR → exit 4）', () => {
  const { root, id } = cliThinProject('sync')
  const synced = runCli(root, ['task', 'sync', id, '--json'])
  assert.equal(synced.code, 0, synced.stdout + synced.stderr)
  assert.deepEqual(validateInvocation('task.sync', synced.json), [])
  assert.equal(synced.json.data.cards.length, 1)
  assert.equal(synced.json.data.cards[0].before, 'created')
  assert.equal(synced.json.data.cards[0].after, 'created')

  const done = runCli(root, ['task', 'done', id])
  assert.equal(done.code, 4, '薄卡没有 PR：收口必须 exit 4')
  assert.match(done.stderr, /没有关联 PR|未合并/)
  /* 卡没有动：syncState 仍是 linked。 */
  const card = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
  assert.equal(card.syncState, 'linked')
})

test('⑫ CLI：人工验证缺 --evidence 是 usage；薄卡不写 source.line（开线命名从卡派生）', () => {
  const { root, id } = cliThinProject('manual')
  const missing = runCli(root, ['task', 'review', id, '--manual-pass'])
  assert.notEqual(missing.code, 0)
  assert.match(missing.stderr, /--evidence/)
  const both = runCli(root, ['task', 'review', id, '--manual-pass', '--manual-fail', '--evidence', 'x'])
  assert.notEqual(both.code, 0)
  assert.match(both.stderr, /互斥/)
  const card = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
  assert.equal(Object.hasOwn(card, 'source'), false, '薄卡不存 source.line')
})

// ---------------------------------------------------------------- 开线缺口（git 临时仓，零网络）

function gitRepo(label) {
  const root = tempRoot(label)
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  git(['init', '-b', 'main'])
  git(['config', 'user.email', 't@example.invalid'])
  git(['config', 'user.name', 't'])
  git(['commit', '--allow-empty', '-m', 'init'])
  assert.equal(runCli(root, ['init', '--name', 'm4-git', '--no-gates', '--json']).code, 0)
  return { root, git }
}

test('⑬ 开线缺口：worktree new --card 省略 name 时按卡号派生命名（不再要求 source.line）', () => {
  const { root, git } = gitRepo('worktree')
  const made = runCli(root, ['worktree', 'new', '--card', 'T-20261202131547', '--json'])
  assert.equal(made.code, 0, made.stdout + made.stderr)
  assert.equal(made.json.data.name, 't-20261202131547')
  assert.equal(made.json.data.branch, 'line/t-20261202131547')
  assert.equal(git(['show-ref', '--verify', 'refs/heads/line/t-20261202131547']).status, 0)
})

test('⑭ 开线缺口：绑定后的薄卡 task add --branch 也能开线（line/<id> 派生，卡里不存 source.line）', () => {
  const { root, git } = gitRepo('branch')
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const added = runCli(root, ['task', 'add', '--title', '薄卡开线', '--type', 'feat', '--branch', '--json'])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  const id = added.json.data.id
  assert.equal(git(['show-ref', '--verify', 'refs/heads/line/' + id.toLowerCase()]).status, 0)
  const card = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
  assert.equal(Object.hasOwn(card, 'source'), false, '薄卡不存 source.line：线名从卡号派生')
  assert.equal(card.projectedFrom, 'remote')
})

test('⑮ CLI：sync --all 逐卡输出 old → new（changed 只数真变了的卡）', () => {
  const root = tempRoot('sync-all')
  assert.equal(runCli(root, ['init', '--name', 'm4-all', '--no-gates', '--json']).code, 0)
  assert.equal(runCli(root, ['remote', 'bind', '--adapter', 'local', '--json']).code, 0)
  const first = runCli(root, ['task', 'add', '--title', '甲', '--type', 'feat', '--json'])
  const second = runCli(root, ['task', 'add', '--title', '乙', '--type', 'feat', '--json'])
  assert.equal(first.code, 0, first.stdout + first.stderr)
  assert.equal(second.code, 0, second.stdout + second.stderr)
  /* 直接在伪 issue 上种一条分析评论：这是「远端已有分析」的事实，本地 lastKnown 还没同步过
     （note 会顺手把 hasAnalysisComment 置真，就用不出 old → new 了）。 */
  const firstCard = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', first.json.data.id + '.json'), 'utf8'))
  const issueFile = path.join(root, '.agents', 'flow', 'local-issues', String(firstCard.remote.number) + '.json')
  const issue = JSON.parse(fs.readFileSync(issueFile, 'utf8'))
  issue.comments = [{ id: 1, body: '分析：先拆三步', createdAt: '2026-12-02T00:00:00+08:00' }]
  fs.writeFileSync(issueFile, JSON.stringify(issue, null, 1))
  const synced = runCli(root, ['task', 'sync', '--all', '--json'])
  assert.equal(synced.code, 0, synced.stdout + synced.stderr)
  assert.deepEqual(validateInvocation('task.sync', synced.json), [])
  assert.equal(synced.json.data.cards.length, 2, '两张薄卡都要逐卡输出 old → new')
  const byId = new Map(synced.json.data.cards.map((item) => [item.id, item]))
  assert.equal(byId.get(first.json.data.id).before, 'created')
  assert.equal(byId.get(first.json.data.id).after, 'analyzing')
  assert.equal(byId.get(second.json.data.id).after, 'created')
  assert.equal(synced.json.data.changed, 1, 'changed 只数 before !== after 的卡')
  assert.equal(synced.json.data.offline, 0)
})
