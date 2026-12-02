// T-20261115195135-02：worktree 收尾三件事（粒度 / 回收 / 可见性）。
//
//   1. 粒度：默认仍是一卡一树（task.id.toLowerCase()）；config.dispatch.scoped
//      开启且卡声明 mount 时按 (role, scope) 命名线，并跨卡复用同一条线；
//      mergeAnalysisImplementation 下 analyzer/implementer 共用 builder 线。
//   2. 回收：gcWorktrees / `flow worktree gc [--dry-run]` 清理已合流线或卡全部
//      done 的线；跳过 dirty 与 ahead>0，幂等，dry-run 零写入。
//   3. 可见性：`flow worktree list --stale` 只列「卡已 done 但树还活」的线，
//      并标出有未合流提交的线。
//
// 全部在 os.tmpdir() 的真实 git 仓库里跑；不读本仓库 `.agents`。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { addTask, initProject, loadContract, updateTask } from '../packages/core/lib/core.mjs'
import { dispatchTask, resetScopedAgentsForTests } from '../packages/core/lib/dispatch.mjs'
import { ensureLineWorktree, gcWorktrees, listStaleWorktrees, listWorktrees, scopeLineName } from '../packages/core/lib/worktree.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []
after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-wt-life-' + label + '-'))
  TEMP_ROOTS.push(dir)
  return dir
}

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, 'git ' + args.join(' ') + '：' + (result.stdout ?? '') + (result.stderr ?? ''))
  return String(result.stdout ?? '').trim()
}

function writeFile(rel, text) {
  const file = path.join(rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

/** 真实 git 仓库 + flow 台账；.agents/.worktrees 全程忽略，主树保持 clean。 */
function freshRepo(label) {
  const root = tempDir(label)
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'flow@test'])
  git(root, ['config', 'user.name', 'flow-test'])
  fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\n.worktrees/\n')
  fs.writeFileSync(path.join(root, 'README.md'), '# ' + label + '\n')
  git(root, ['add', '.gitignore', 'README.md'])
  git(root, ['commit', '-qm', 'init'])
  initProject(root, { name: label, noGates: true })
  return root
}

function runNode(root, args) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args, '--json'], { cwd: root, encoding: 'utf8' })
  const json = (() => {
    try {
      return JSON.parse(result.stdout)
    } catch {
      return null
    }
  })()
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function commitInTree(root, line, rel, text, message) {
  writeFile(path.join(root, '.worktrees', line, rel), text)
  git(path.join(root, '.worktrees', line), ['add', rel])
  git(path.join(root, '.worktrees', line), ['commit', '-qm', message])
}

/** 派工夹具：真实 git 仓库 + 宿主 mock + 模块域（mount → layer 映射）。 */
function dispatchFixture(label) {
  resetScopedAgentsForTests()
  const root = freshRepo('dispatch-' + label)
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'docs', 'module-domain.json'),
    JSON.stringify({
      schema: 1,
      layers: {
        foundation: { modules: ['framework'] },
        ledger: { modules: ['tasks', 'heartbeats', 'decisions'] },
        services: { modules: ['store', 'backend'] },
        domain: { modules: ['gates', 'experiments', 'description'] },
        surface: { modules: ['panel', 'cli'] },
        support: { modules: ['backup', 'docs'] },
      },
      modules: { tasks: {}, panel: {}, cli: {} },
    }),
  )
  // 建树要求主树 clean：模块域文件先入库，否则派工会静默跳过 worktree。
  git(root, ['add', 'docs/module-domain.json'])
  git(root, ['commit', '-qm', 'docs: module domain'])
  const { contract } = loadContract(root)
  const main = { id: 'session-main', session: { cwd: root } }
  const agents = { get: (id) => (id === main.id ? main : undefined), roots: () => [main] }
  const calls = []
  const service = {
    async startActivation(spec) {
      calls.push(spec)
      return { childId: 'child-' + calls.length }
    },
    async sendMessage() {
      return true
    },
  }
  const ctx = { get: (name) => (name === 'agents' ? agents : name === 'subagents' ? service : undefined) }
  const make = (title, mount, stage = 'queued-implementation') =>
    addTask(root, contract, { type: 'feat', title, stage, ...(mount === undefined ? {} : { mount }) })
  return { root, contract, main, ctx, calls, make }
}

const scopedContract = (contract, extra = {}) => ({ ...contract, dispatch: { ...contract.dispatch, scoped: true, ...extra } })

test('粒度：默认一卡一树不变；scoped 开启按 (role, scope) 命名线并跨卡复用', async () => {
  assert.equal(scopeLineName('implementer', 'layer:ledger'), 'implementer-layer-ledger')
  assert.equal(scopeLineName('builder', 'aspect:state-machine'), 'builder-aspect-state-machine')
  assert.equal(scopeLineName('implementer', ''), '', '无 scope 必须回落到卡名')
  assert.ok(scopeLineName('implementer', 'module-' + 'x'.repeat(80)).length <= 41)

  const f = dispatchFixture('default')
  const only = f.make('默认卡', { kind: 'module', id: 'tasks' })
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: only, root: f.root, provider: 'spawn', contract: f.contract })
  assert.equal(f.calls.length, 1)
  assert.equal(path.basename(f.calls[0].cwd), only.id.toLowerCase(), '默认必须仍是一卡一树（task.id 线名）')

  const g = dispatchFixture('scoped')
  const a = g.make('卡A', { kind: 'module', id: 'tasks' })
  const b = g.make('卡B', { kind: 'module', id: 'tasks' })
  const scoped = scopedContract(g.contract)
  await dispatchTask({ ctx: g.ctx, agent: g.main, task: a, root: g.root, provider: 'spawn', contract: scoped })
  const second = await dispatchTask({ ctx: g.ctx, agent: g.main, task: b, root: g.root, provider: 'spawn', contract: scoped })
  assert.equal(second.reused, true)
  assert.equal(g.calls.length, 1, '同 (role, scope) 必须复用同一条线与同一个代理')
  assert.equal(path.basename(g.calls[0].cwd), 'implementer-layer-ledger')
  const manifest = JSON.parse(fs.readFileSync(path.join(g.root, '.agents/flow/worktrees.json'), 'utf8'))
  const line = manifest.worktrees.find((item) => item.name === 'implementer-layer-ledger')
  assert.deepEqual(line.cards.sort(), [a.id, b.id].sort(), '作用域线要把复用的卡记进 cards[]')

  const c = g.make('卡C', { kind: 'module', id: 'panel' })
  await dispatchTask({ ctx: g.ctx, agent: g.main, task: c, root: g.root, provider: 'spawn', contract: scoped })
  assert.equal(g.calls.length, 2, '跨 scope 必须各自一条线')
  assert.equal(path.basename(g.calls[1].cwd), 'implementer-layer-surface')
})

test('粒度：mergeAnalysisImplementation 下 analyzer/implementer 共用 builder 线', async () => {
  const f = dispatchFixture('merged')
  const task = f.make('合并卡', { kind: 'module', id: 'tasks' }, 'queued-analysis')
  const contract = scopedContract(f.contract, { mergeAnalysisImplementation: true })
  await dispatchTask({ ctx: f.ctx, agent: f.main, task: task, root: f.root, provider: 'spawn', contract })
  assert.equal(path.basename(f.calls[0].cwd), 'builder-layer-ledger', 'builder 线命名必须与 mergeAnalysisImplementation 对齐')
  const analyzerLine = f.calls[0].cwd

  updateTask(f.root, f.contract, task.id, { stage: 'queued-implementation' }, { source: 'internal' })
  const implementer = await dispatchTask({ ctx: f.ctx, agent: f.main, task: { ...task, stage: 'queued-implementation' }, root: f.root, provider: 'spawn', contract })
  assert.equal(implementer.reused, true, 'implementer 必须复用 analyzer builder')
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].cwd, analyzerLine, 'analyzer/implementer 必须落在同一条 builder 线')
})

test('回收：dry-run 只列清单；跳过 dirty/ahead>0；真清理幂等', () => {
  const root = freshRepo('gc')
  const makeLine = (name, card) => ensureLineWorktree(root, { name, card })
  // 卡已 done、干净、无未合流提交 → 可回收
  assert.ok(makeLine('line-done', 'T-20261115000001-01'))
  // 卡未 done → 跳过
  assert.ok(makeLine('line-open', 'T-20261115000001-02'))
  // 卡 done 但树脏 → 跳过
  assert.ok(makeLine('line-dirty', 'T-20261115000001-03'))
  writeFile(path.join(root, '.worktrees/line-dirty', 'wip.txt'), 'wip\n')
  // 卡 done 但有未合流提交 → 跳过
  assert.ok(makeLine('line-ahead', 'T-20261115000001-04'))
  commitInTree(root, 'line-ahead', 'ahead.txt', 'ahead\n', 'feat: ahead')
  // 已合流线（卡未 done）→ 可回收
  assert.ok(makeLine('line-merged', 'T-20261115000001-05'))
  commitInTree(root, 'line-merged', 'merged.txt', 'm\n', 'feat: merged')
  const merged = runNode(root, ['worktree', 'merge', 'line-merged', '--skip-gates'])
  assert.equal(merged.code, 0, merged.stdout + merged.stderr)

  const cardStates = {
    'T-20261115000001-01': true,
    'T-20261115000001-02': false,
    'T-20261115000001-03': true,
    'T-20261115000001-04': true,
    'T-20261115000001-05': false,
  }
  const manifestFile = path.join(root, '.agents/flow/worktrees.json')
  const manifestBefore = fs.readFileSync(manifestFile)
  const dry = gcWorktrees(root, { dryRun: true, cardStates })
  assert.deepEqual(dry.candidates.map((item) => item.name).sort(), ['line-done', 'line-merged'])
  assert.deepEqual(
    dry.candidates.map((item) => [item.name, item.reason]).sort(),
    [['line-done', 'card-done'], ['line-merged', 'merged']],
    'merged 线必须在 gc 输出里单列 reason=merged，不得混进 stale',
  )
  assert.equal(dry.cleaned.length, 0)
  assert.ok(fs.existsSync(path.join(root, '.worktrees/line-done')), 'dry-run 不得删树')
  assert.equal(
    Buffer.compare(fs.readFileSync(manifestFile), manifestBefore),
    0,
    '--dry-run 必须零写入：worktrees.json 字节不变',
  )

  const real = gcWorktrees(root, { cardStates })
  assert.deepEqual(real.cleaned.map((item) => item.name).sort(), ['line-done', 'line-merged'])
  const skipped = Object.fromEntries(real.skipped.map((item) => [item.name, item.reason]))
  assert.equal(skipped['line-open'], 'card-open')
  assert.equal(skipped['line-dirty'], 'dirty')
  assert.equal(skipped['line-ahead'], 'unmerged')
  assert.equal(fs.existsSync(path.join(root, '.worktrees/line-done')), false)
  assert.equal(fs.existsSync(path.join(root, '.worktrees/line-merged')), false)
  assert.ok(fs.existsSync(path.join(root, '.worktrees/line-open')), '不可回收的树必须保留')

  const again = gcWorktrees(root, { cardStates })
  assert.equal(again.cleaned.length, 0, 'gc 必须幂等：第二次运行不再删任何树')
  assert.equal(fs.existsSync(path.join(root, '.worktrees/line-open')), true)
})

test('幽灵登记：目录缺失 + 无未合流提交 → gc 收成 removed+reason=directory-missing，目录在的不动', () => {
  const root = freshRepo('drift')
  const worktrees = path.join(root, '.worktrees')
  const cardStates = {
    'T-20261115000001-51': true,
    'T-20261115000001-52': true,
    'T-20261115000001-53': true,
    'T-20261115000001-54': true,
  }
  // 态①：目录在 + 已合流 → 既有契约照常回收（不得被新逻辑改口径）
  assert.ok(ensureLineWorktree(root, { name: 'line-merged-live', card: 'T-20261115000001-51' }))
  commitInTree(root, 'line-merged-live', 'merged.txt', 'm\n', 'feat: merged')
  const merged = runNode(root, ['worktree', 'merge', 'line-merged-live', '--skip-gates'])
  assert.equal(merged.code, 0, merged.stdout + merged.stderr)
  // 态②：目录缺 + 无未合流提交（干净线收走树后，分支与目录都不在）
  assert.ok(ensureLineWorktree(root, { name: 'line-ghost', card: 'T-20261115000001-52' }))
  git(root, ['worktree', 'remove', path.join(worktrees, 'line-ghost')])
  // 态③：目录在 + 有未合流提交 → 只提示、不动
  assert.ok(ensureLineWorktree(root, { name: 'line-ahead-live', card: 'T-20261115000001-53' }))
  commitInTree(root, 'line-ahead-live', 'ahead.txt', 'a\n', 'feat: ahead')
  // 态④：目录在但分支已丢（present=false）→ 也不得被当成目录缺失清掉
  assert.ok(ensureLineWorktree(root, { name: 'line-orphan-dir', card: 'T-20261115000001-54' }))
  git(root, ['worktree', 'remove', path.join(worktrees, 'line-orphan-dir')])
  fs.mkdirSync(path.join(worktrees, 'line-orphan-dir'), { recursive: true })
  fs.writeFileSync(path.join(worktrees, 'line-orphan-dir', 'keep.txt'), 'keep\n')

  const dry = gcWorktrees(root, { dryRun: true, cardStates })
  assert.deepEqual(
    Object.fromEntries(dry.candidates.map((item) => [item.name, item.reason])),
    { 'line-merged-live': 'merged', 'line-ghost': 'directory-missing' },
    '目录缺失的候选必须单列 reason=directory-missing',
  )
  assert.deepEqual(
    Object.fromEntries(dry.skipped.map((item) => [item.name, item.reason])),
    { 'line-ahead-live': 'unmerged', 'line-orphan-dir': 'absent' },
    '有未合流提交只提示；目录仍在的登记按 absent 跳过',
  )
  assert.ok(fs.existsSync(path.join(worktrees, 'line-ahead-live')), 'dry-run 不得删树')

  const manifestFile = path.join(root, '.agents/flow/worktrees.json')
  const real = gcWorktrees(root, { cardStates })
  const cleaned = Object.fromEntries(real.cleaned.map((item) => [item.name, item]))
  assert.equal(cleaned['line-merged-live'].removed, true, '目录在 + 已合流的线照旧删树')
  assert.deepEqual(
    { status: cleaned['line-ghost'].status, removed: cleaned['line-ghost'].removed, reason: cleaned['line-ghost'].reason },
    { status: 'removed', removed: false, reason: 'directory-missing' },
    '目录缺失的登记只收状态，不删任何树',
  )

  const next = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const ghost = next.worktrees.find((item) => item.name === 'line-ghost')
  assert.equal(ghost.status, 'removed')
  assert.equal(ghost.reason, 'directory-missing', '审计原因必须落进登记')
  assert.equal(typeof ghost.removed_at, 'string')
  for (const name of ['line-ahead-live', 'line-orphan-dir']) {
    const record = next.worktrees.find((item) => item.name === name)
    assert.equal(record.status, 'active', name + ' 不得被 gc 标 removed')
    assert.equal(record.removed_at, undefined)
    assert.equal(record.reason, undefined)
    assert.ok(fs.existsSync(path.join(worktrees, name)), name + ' 目录仍在，不得清掉')
  }

  const again = gcWorktrees(root, { cardStates })
  assert.equal(again.cleaned.length, 0, 'gc 仍必须幂等：第二次不再动任何登记')
})

test('反例：目录在 + 有未合流提交 → gc 不标 removed，task prune 仍被它保护', () => {
  const root = freshRepo('ahead-protect')
  const { contract } = loadContract(root)
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const card = addTask(root, contract, { type: 'fix', title: '被未合流线保护的草稿', status: 'draft', created_at: old })
  assert.ok(ensureLineWorktree(root, { name: 'line-ahead-keep', card: card.id }))
  commitInTree(root, 'line-ahead-keep', 'keep.txt', 'k\n', 'feat: keep')

  const gc = gcWorktrees(root, { cardStates: { [card.id]: false } })
  assert.equal(gc.cleaned.length, 0, '有未合流提交的线不得回收')
  assert.equal(gc.skipped.find((item) => item.name === 'line-ahead-keep').reason, 'unmerged')
  const manifestFile = path.join(root, '.agents/flow/worktrees.json')
  const record = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).worktrees.find((item) => item.name === 'line-ahead-keep')
  assert.equal(record.status, 'active')
  assert.equal(record.removed_at, undefined)
  assert.ok(fs.existsSync(path.join(root, '.worktrees/line-ahead-keep')), '有未合流提交的树不得删')

  const pruned = runNode(root, ['task', 'prune', '--status', 'draft', '--older-than', '7'])
  assert.equal(pruned.code, 0, pruned.stdout + pruned.stderr)
  const kept = pruned.json.data.kept.find((row) => row.id === card.id)
  assert.ok(kept, '该卡必须仍被这条活登记保护：' + JSON.stringify(pruned.json.data))
  assert.deepEqual(kept.refs, ['worktree:line-ahead-keep'])
  assert.equal(pruned.json.data.removed.length, 0)
  assert.ok(fs.existsSync(path.join(root, '.agents/tasks', card.id + '.json')), 'dry-run 不删卡')
})

test('task prune 引用：目录缺失 / status=removed 的登记不保护卡，目录仍在的树仍保护', () => {
  const root = freshRepo('prune-refs')
  const { contract } = loadContract(root)
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const ghost = addTask(root, contract, { type: 'fix', title: '幽灵引用', status: 'draft', created_at: old })
  const removed = addTask(root, contract, { type: 'fix', title: '已回收引用', status: 'draft', created_at: old })
  const live = addTask(root, contract, { type: 'fix', title: '活树引用', status: 'draft', created_at: old })
  const liveAhead = addTask(root, contract, { type: 'fix', title: '未合流活树引用', status: 'draft', created_at: old })
  const worktrees = path.join(root, '.worktrees')
  for (const name of ['line-live', 'line-live-ahead', 'line-removed']) {
    fs.mkdirSync(path.join(worktrees, name), { recursive: true })
  }
  const manifestFile = path.join(root, '.agents/flow/worktrees.json')
  const manifest = fs.existsSync(manifestFile)
    ? JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    : { schema: 1, worktrees: [] }
  const rowOf = (name, card, status) => ({
    name,
    branch: 'line/' + name,
    path: path.join(worktrees, name),
    card,
    cards: [card],
    base: '',
    status,
    created_at: old,
  })
  manifest.worktrees = [
    rowOf('line-ghost', ghost.id, 'active'),
    rowOf('line-removed', removed.id, 'removed'),
    rowOf('line-live', live.id, 'active'),
    rowOf('line-live-ahead', liveAhead.id, 'active'),
  ]
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2))

  const result = runNode(root, ['task', 'prune', '--status', 'draft', '--older-than', '7'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  const data = result.json.data
  assert.deepEqual(data.removed.map((row) => row.id).sort(), [ghost.id, removed.id].sort(), '目录缺失/已 removed 的登记不得保护卡')
  const keptRefs = Object.fromEntries(data.kept.map((row) => [row.id, row.refs]))
  assert.deepEqual(keptRefs[live.id], ['worktree:line-live'], '目录仍在的活树仍算引用')
  assert.deepEqual(keptRefs[liveAhead.id], ['worktree:line-live-ahead'])
  assert.equal(data.kept.length, 2)

  const applied = runNode(root, ['task', 'prune', '--status', 'draft', '--older-than', '7', '--apply'])
  assert.equal(applied.code, 0, applied.stdout + applied.stderr)
  assert.deepEqual(applied.json.data.removed.map((row) => row.id).sort(), [ghost.id, removed.id].sort())
  for (const id of [live.id, liveAhead.id]) {
    assert.ok(fs.existsSync(path.join(root, '.agents/tasks', id + '.json')), id + ' 被活树引用，真删也不得动')
  }
})

test('可见性：flow worktree list --stale 只列卡已 done 的活线并标出未合流；gc 后清空', () => {
  const root = freshRepo('stale')
  const { contract } = loadContract(root)
  const doneTask = addTask(root, contract, { id: 'T-20261115000001-11', type: 'feat', title: 'done card' })
  updateTask(root, contract, doneTask.id, { status: 'done' }, { source: 'internal' })
  const openTask = addTask(root, contract, { id: 'T-20261115000001-12', type: 'feat', title: 'open card' })

  assert.ok(ensureLineWorktree(root, { name: 'line-stale', card: doneTask.id }))
  assert.ok(ensureLineWorktree(root, { name: 'line-open', card: openTask.id }))
  assert.ok(ensureLineWorktree(root, { name: 'line-stale-ahead', card: doneTask.id }))
  commitInTree(root, 'line-stale-ahead', 'extra.txt', 'extra\n', 'feat: extra')

  const cardStates = { [doneTask.id]: true, [openTask.id]: false }
  const stale = listStaleWorktrees(root, { cardStates })
  assert.deepEqual(stale.map((item) => item.name).sort(), ['line-stale', 'line-stale-ahead'])
  assert.equal(stale.every((item) => item.cardDone === true), true)
  assert.equal(stale.find((item) => item.name === 'line-stale-ahead').unmerged, true, '必须标出有未合流提交')
  assert.equal(stale.find((item) => item.name === 'line-stale').unmerged, false)

  const cliStale = runNode(root, ['worktree', 'list', '--stale'])
  assert.equal(cliStale.code, 0, cliStale.stdout + cliStale.stderr)
  assert.deepEqual(cliStale.json.data.map((item) => item.name).sort(), ['line-stale', 'line-stale-ahead'])

  const dry = runNode(root, ['worktree', 'gc', '--dry-run'])
  assert.equal(dry.code, 0, dry.stdout + dry.stderr)
  assert.deepEqual(dry.json.data.candidates.map((item) => item.name).sort(), ['line-stale'])
  assert.ok(fs.existsSync(path.join(root, '.worktrees/line-stale')), 'dry-run 不得删树')

  const real = runNode(root, ['worktree', 'gc'])
  assert.equal(real.code, 0, real.stdout + real.stderr)
  assert.deepEqual(real.json.data.cleaned.map((item) => item.name), ['line-stale'])
  assert.equal(fs.existsSync(path.join(root, '.worktrees/line-stale')), false)
  assert.ok(fs.existsSync(path.join(root, '.worktrees/line-stale-ahead')), '有未合流提交的线必须保留')

  const after = runNode(root, ['worktree', 'list', '--stale'])
  assert.deepEqual(after.json.data.map((item) => item.name), ['line-stale-ahead'], 'gc 后只剩未合流线')
})

test('P1：merge 后 / gc 后再 ensure 同一条 scope 线都挂回既有分支（分支不变、不新增提交）', () => {
  const root = freshRepo('reattach')
  const line = 'implementer-layer-ledger'
  const first = ensureLineWorktree(root, { name: line, card: 'T-20261115000001-21' })
  assert.ok(first !== null, '首次 ensure 应建树')
  commitInTree(root, line, 'a.txt', 'a\n', 'feat: a')
  const merged = runNode(root, ['worktree', 'merge', line, '--skip-gates'])
  assert.equal(merged.code, 0, merged.stdout + merged.stderr)
  const tipAfterMerge = git(root, ['rev-parse', 'refs/heads/line/' + line])

  // merge 后树还在：ensure 必须直接复用（此前会返回 null，隔离静默丢失）
  const second = ensureLineWorktree(root, { name: line, card: 'T-20261115000001-22' })
  assert.ok(second !== null, 'merge 后 ensure 不得返回 null')
  assert.equal(second.reused, true)
  assert.equal(second.status, 'active', '复用的线必须恢复 active，否则会被 gc 当成已合流线删掉')
  assert.equal(second.branch, 'line/' + line, '分支名不变')
  assert.ok(fs.existsSync(path.join(root, '.worktrees', line)), '树仍在登记路径')
  assert.equal(git(root, ['rev-parse', 'refs/heads/line/' + line]), tipAfterMerge, '复用不得产生新提交')

  // gc 回收树（分支保留）后：ensure 用 worktree add 挂回既有分支
  const gc = gcWorktrees(root, { cardStates: { 'T-20261115000001-21': true, 'T-20261115000001-22': true } })
  assert.deepEqual(gc.cleaned.map((item) => item.name), [line])
  assert.equal(fs.existsSync(path.join(root, '.worktrees', line)), false)

  const third = ensureLineWorktree(root, { name: line, card: 'T-20261115000001-23' })
  assert.ok(third !== null, 'gc 后 ensure 必须挂回既有分支，不得返回 null')
  assert.equal(third.reattached, true)
  assert.equal(third.branch, 'line/' + line, '挂回的是既有分支，不是新建分支')
  assert.equal(git(root, ['rev-parse', 'refs/heads/line/' + line]), tipAfterMerge, '挂回不得新增提交')
  assert.ok(fs.existsSync(path.join(root, '.worktrees', line)))
})

test('P2：--stale 只收 active 线；merged 只在 gc 里以 reason=merged 出现；cancelled 卡不自动回收', () => {
  const root = freshRepo('p2')
  const { contract } = loadContract(root)
  const doneTask = addTask(root, contract, { id: 'T-20261115000001-31', type: 'feat', title: 'done' })
  updateTask(root, contract, doneTask.id, { status: 'done' }, { source: 'internal' })
  const cancelledTask = addTask(root, contract, { id: 'T-20261115000001-32', type: 'feat', title: 'cancelled' })
  updateTask(root, contract, cancelledTask.id, { status: 'cancelled' }, { source: 'internal' })

  assert.ok(ensureLineWorktree(root, { name: 'line-active', card: doneTask.id }))
  assert.ok(ensureLineWorktree(root, { name: 'line-cancelled', card: cancelledTask.id }))
  assert.ok(ensureLineWorktree(root, { name: 'line-merged', card: doneTask.id }))
  commitInTree(root, 'line-merged', 'm.txt', 'm\n', 'feat: m')
  const merged = runNode(root, ['worktree', 'merge', 'line-merged', '--skip-gates'])
  assert.equal(merged.code, 0, merged.stdout + merged.stderr)

  const stale = listStaleWorktrees(root, { cardStates: { [doneTask.id]: true, [cancelledTask.id]: false } })
  assert.deepEqual(stale.map((item) => item.name), ['line-active'], 'merged 线不得进 --stale（卡口径是 active 活线）')

  const gc = gcWorktrees(root, { dryRun: true, cardStates: { [doneTask.id]: true, [cancelledTask.id]: false } })
  assert.deepEqual(
    gc.candidates.map((item) => [item.name, item.reason]).sort(),
    [['line-active', 'card-done'], ['line-merged', 'merged']],
    'merged 线在 gc 里单列 reason=merged',
  )
  assert.equal(
    gc.candidates.some((item) => item.name === 'line-cancelled'),
    false,
    'cancelled 不是完成，不得自动回收（卡 notes 口径：done 后回收）',
  )

  // CLI 同样口径：cancelled 卡不在 stale 清单里。
  const cliStale = runNode(root, ['worktree', 'list', '--stale'])
  assert.equal(cliStale.code, 0, cliStale.stdout + cliStale.stderr)
  assert.deepEqual(cliStale.json.data.map((item) => item.name), ['line-active'])
})

test('P3：旧 manifest 只有 card 字段时可读可写；超长 scope 线名不撞名', () => {
  const root = freshRepo('legacy')
  assert.ok(ensureLineWorktree(root, { name: 'legacy-line', card: 'T-20261115000001-41' }))
  const manifestFile = path.join(root, '.agents/flow/worktrees.json')
  // 模拟旧台账：删掉 cards[]，只留 card。
  const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  for (const record of raw.worktrees) delete record.cards
  fs.writeFileSync(manifestFile, JSON.stringify(raw, null, 2))

  const listed = listWorktrees(root)
  assert.equal(listed.length, 1)
  assert.deepEqual(listed[0].cards, ['T-20261115000001-41'], '旧记录必须能从 card 推导 cards')
  const dry = gcWorktrees(root, { dryRun: true, cardStates: { 'T-20261115000001-41': true } })
  assert.deepEqual(dry.candidates.map((item) => item.name), ['legacy-line'], '旧 manifest 也要能被 gc 判定')

  const reused = ensureLineWorktree(root, { name: 'legacy-line', card: 'T-20261115000001-42' })
  assert.equal(reused.reused, true)
  const next = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const record = next.worktrees.find((item) => item.name === 'legacy-line')
  assert.deepEqual(record.cards, ['T-20261115000001-41', 'T-20261115000001-42'], '旧记录必须写回 cards[]')
  assert.equal(record.card, 'T-20261115000001-41', '旧 card 字段保留')

  // 超长 scope：截断 41 字符 + scope 哈希后缀，两个只差尾部的 scope 不撞名。
  const longA = 'module:' + 'a'.repeat(70) + '-one'
  const longB = 'module:' + 'a'.repeat(70) + '-two'
  const nameA = scopeLineName('implementer', longA)
  const nameB = scopeLineName('implementer', longB)
  assert.notEqual(nameA, nameB, '超长 scope 不得截断成同一条线（必须带哈希后缀）')
  assert.ok(nameA.length <= 41 && nameB.length <= 41, '线名必须 ≤41 字符')
  assert.match(nameA, /^[a-z0-9][a-z0-9-]{1,40}$/)
  assert.match(nameB, /^[a-z0-9][a-z0-9-]{1,40}$/)
})
