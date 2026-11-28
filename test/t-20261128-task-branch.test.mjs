// T-20261128085512：建卡即开线（`flow task add --branch`）与既有分支登记（`flow worktree adopt`）。
//
// 三条硬约束，逐条对应验收：
//   a. task add --branch → 分支 + source.line + worktrees.json，且 git-sync 不再判 R1；
//   b. worktree adopt → 记录出现、第二次不重复（只更新 base）；
//   c. 失败路径（坏 base / 登记冲突）→ 无残留分支与卡，退出非 0 且打印已回滚项。
//
// 全部用 os.tmpdir() 下的一次性 git 仓库；真台账不动。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP = []

process.on('exit', () => {
  for (const dir of TEMP) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, 'git ' + args.join(' ') + ': ' + result.stderr)
  return result.stdout.trim()
}

function makeRepo(label) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-branch-' + label + '-'))
  TEMP.push(parent)
  const root = path.join(parent, 'repo')
  fs.mkdirSync(root)
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'branch@example.test'])
  git(root, ['config', 'user.name', 'branch-test'])
  fs.writeFileSync(path.join(root, 'README.md'), '# t\n')
  fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\n.worktrees/\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-qm', 'init'])
  return { parent, root }
}

function run(root, args) {
  const env = { ...process.env }
  for (const key of ['DSH_SESSION_ID', 'DSH_AGENT', 'DSH_AGENT_ID', 'PROJECT_FLOW_CLAIM_GATE', 'PROJECT_FLOW_DISPATCH_GATE']) delete env[key]
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    // 非 JSON 输出（人读模式）
  }
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '', json }
}

function initFlow(root) {
  const result = run(root, ['init', '--name', 'branch-test', '--no-gates', '--multi'])
  assert.equal(result.code, 0, result.out + result.err)
}

function readTask(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, '.agents', 'tasks', id + '.json'), 'utf8'))
}

function readManifest(root) {
  const file = path.join(root, '.agents', 'flow', 'worktrees.json')
  // 没有工作树记录时清单文件不存在（与 lib/worktree.mjs 的 readManifest 同语义）。
  if (fs.existsSync(file) === false) return { schema: 1, worktrees: [] }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function branches(root) {
  return git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean)
}

function messageOf(result) {
  return String(result.json?.error?.message ?? result.err + result.out)
}

test('a) task add --branch：分支 + source.line + worktrees.json，git-sync 不再判 R1', () => {
  const { root } = makeRepo('add')
  initFlow(root)
  const head = git(root, ['rev-parse', 'HEAD'])
  const added = run(root, ['task', 'add', '--type', 'feat', '--title', '开线卡', '--branch', '--json'])
  assert.equal(added.code, 0, added.out + added.err)
  const record = added.json.data
  const branch = 'line/' + record.id.toLowerCase()

  assert.equal(record.source.line.branch, branch, '卡上必须有 source.line.branch')
  assert.equal(record.source.line.base, head, 'source.line.base 取 --base（默认 main）解析出的 sha')
  assert.ok(branches(root).includes(branch), '分支必须真的建出来：' + branch)
  assert.equal(git(root, ['rev-parse', branch]), head, '新分支必须指向 base')

  const manifest = readManifest(root)
  const line = manifest.worktrees.filter((item) => item.branch === branch)
  assert.equal(line.length, 1, 'worktrees.json 必须有且只有一条记录')
  assert.equal(line[0].name, record.id.toLowerCase())
  assert.equal(line[0].card, record.id, '记录必须关联这张卡')
  assert.equal(line[0].base, head)
  assert.equal(line[0].status, 'active')

  // T-20261128105323：--branch 必须把工作树真的建出来，记录里的 status/path 才算成真。
  const linePath = line[0].path
  assert.equal(linePath, path.join(root, '.worktrees', record.id.toLowerCase()), 'path 必须是确定性默认路径')
  assert.equal(fs.existsSync(path.join(linePath, '.git')), true, '工作树目录必须存在：' + linePath)
  assert.equal(git(root, ['worktree', 'list', '--porcelain']).includes('worktree ' + linePath), true, 'git 必须登记该工作树')
  assert.equal(git(linePath, ['rev-parse', '--abbrev-ref', 'HEAD']), branch, '工作树必须 checkout 该分支')
  assert.equal(git(root, ['status', '--porcelain']), '', '建树不得让主树变脏（.worktrees/ 必须被忽略）')

  const sync = run(root, ['check', 'git-sync', '--json'])
  assert.equal(sync.code, 0, 'git-sync 恒 exit 0：' + sync.out + sync.err)
  const findings = Array.isArray(sync.json?.data) ? sync.json.data : []
  assert.equal(
    findings.filter((item) => item.rule === 'R1' && item.subject === branch).length,
    0,
    '已登记的线不能再判 R1 孤儿分支：' + JSON.stringify(findings.filter((item) => item.rule === 'R1')),
  )
  // 只读：git-sync 不得改台账。
  assert.deepEqual(readManifest(root), manifest, 'check git-sync 必须只读')
})

test('a2) 不加 --branch：行为不变（无 source.line、无新分支、无新记录）', () => {
  const { root } = makeRepo('nobranch')
  initFlow(root)
  const before = readManifest(root).worktrees.length
  const branchCount = branches(root).length
  const added = run(root, ['task', 'add', '--type', 'feat', '--title', '普通卡', '--json'])
  assert.equal(added.code, 0, added.out + added.err)
  assert.equal(added.json.data.source, undefined, '默认不写 source')
  assert.equal(readManifest(root).worktrees.length, before, '默认不登记线')
  assert.equal(branches(root).length, branchCount, '默认不开分支')
})

test('b) worktree adopt：登记既有分支；第二次只更新 base、不重复追加', () => {
  const { root } = makeRepo('adopt')
  initFlow(root)
  const task = run(root, ['task', 'add', '--type', 'feat', '--title', '手工开线的卡', '--json'])
  assert.equal(task.code, 0, task.out + task.err)
  const id = task.json.data.id
  git(root, ['branch', 'feat/legacy-one', 'main'])

  const first = run(root, ['worktree', 'adopt', 'feat/legacy-one', '--card', id, '--json'])
  assert.equal(first.code, 0, first.out + first.err)
  assert.equal(first.json.data.adopted, true)
  assert.equal(first.json.data.name, 'legacy-one', '线名由分支末段推导')
  assert.equal(first.json.data.branch, 'feat/legacy-one')
  assert.match(first.json.data.path, /legacy-one$/, '未挂树时给确定性默认路径')
  const bound = readTask(root, id)
  assert.equal(bound.source.line.branch, 'feat/legacy-one', 'adopt 必须给卡补 source.line')
  assert.equal(bound.source.line.base, first.json.data.base)

  const count = readManifest(root).worktrees.filter((item) => item.branch === 'feat/legacy-one').length
  assert.equal(count, 1)

  const totalBefore = readManifest(root).worktrees.length
  const second = run(root, ['worktree', 'adopt', 'feat/legacy-one', '--card', id, '--json'])
  assert.equal(second.code, 0, second.out + second.err)
  assert.equal(second.json.data.alreadyRegistered, true)
  assert.equal(second.json.data.adopted, false)
  assert.equal(
    readManifest(root).worktrees.filter((item) => item.branch === 'feat/legacy-one').length,
    1,
    '第二次不得追加重复记录',
  )
  assert.equal(readManifest(root).worktrees.length, totalBefore, '总数不变（第二次没有追加）')

  // 同一张卡改绑到另一条分支：conflict（记录回滚，卡保持原绑定）。
  git(root, ['branch', 'feat/legacy-two', 'main'])
  const total = readManifest(root).worktrees.length
  const rebind = run(root, ['worktree', 'adopt', 'feat/legacy-two', '--card', id, '--json'])
  assert.equal(rebind.code, 2, '改绑必须 conflict：' + rebind.out)
  assert.match(messageOf(rebind), /已绑定分支/)
  assert.equal(readManifest(root).worktrees.length, total, '失败的 adopt 不得留下记录')
  assert.equal(readTask(root, id).source.line.branch, 'feat/legacy-one', '失败不得改卡')
})

test('c1) 坏 base：无残留分支与卡，退出非 0 并说明没创建', () => {
  const { root } = makeRepo('badbase')
  initFlow(root)
  const before = branches(root).length
  const cards = fs.readdirSync(path.join(root, '.agents', 'tasks')).length
  const result = run(root, ['task', 'add', '--type', 'feat', '--title', '坏 base', '--branch', '--base', 'no-such-rev', '--json'])
  assert.notEqual(result.code, 0)
  assert.match(messageOf(result), /base 不存在/)
  assert.match(messageOf(result), /未创建分支与卡/)
  assert.equal(branches(root).length, before, '不得留下分支')
  assert.equal(fs.readdirSync(path.join(root, '.agents', 'tasks')).length, cards, '不得写卡')
})

test('c2) 第三步登记失败：删分支 + 撤卡（--purge 留审计），打印已回滚项', () => {
  const { root } = makeRepo('rollback')
  initFlow(root)
  const head = git(root, ['rev-parse', 'HEAD'])
  const cardId = 'T-20261128-99'
  // 夹具种一条占住线名 t-20261128-99 的记录（真流程里这张线由 flow worktree new 建）。
  const manifest = readManifest(root)
  manifest.worktrees.push({
    name: 't-20261128-99',
    branch: 'line/other-99',
    path: path.join(root, '.worktrees', 't-20261128-99'),
    card: '',
    cards: [],
    base: head,
    status: 'active',
    created_at: '2026-11-28T09:00:00+08:00',
  })
  fs.writeFileSync(path.join(root, '.agents', 'flow', 'worktrees.json'), JSON.stringify(manifest, null, 2))
  git(root, ['branch', 'line/other-99', 'main'])

  const result = run(root, ['task', 'add', '--type', 'feat', '--title', '补偿卡', '--id', cardId, '--branch', '--json'])
  assert.equal(result.code, 2, '线名冲突按 conflict：' + result.out + result.err)
  assert.match(messageOf(result), /线名已被另一条分支占用/)
  assert.match(messageOf(result), /已回滚/)
  assert.match(messageOf(result), /分支 line\/t-20261128-99/)
  assert.equal(branches(root).includes('line/t-20261128-99'), false, '补偿必须删掉刚建的分支')
  assert.equal(fs.existsSync(path.join(root, '.worktrees', 't-20261128-99')), false, '补偿不得留下工作树目录')
  assert.equal(fs.existsSync(path.join(root, '.agents', 'tasks', cardId + '.json')), false, '补偿必须撤掉卡')
  const after = readManifest(root)
  assert.equal(after.worktrees.length, 1, '只应留下夹具种的那条记录')
  assert.equal(after.worktrees[0].name, 't-20261128-99')
})

test('c3) adopt 前置校验：不存在的分支 / 不存在的卡 → not-found（exit 3）', () => {
  const { root } = makeRepo('adopt-miss')
  initFlow(root)
  const task = run(root, ['task', 'add', '--type', 'feat', '--title', '锚卡', '--json'])
  const id = task.json.data.id
  const noBranch = run(root, ['worktree', 'adopt', 'feat/nope', '--card', id, '--json'])
  assert.equal(noBranch.code, 3, '不存在的分支：' + noBranch.out)
  assert.match(messageOf(noBranch), /分支不存在/)
  git(root, ['branch', 'feat/real-one', 'main'])
  const noCard = run(root, ['worktree', 'adopt', 'feat/real-one', '--card', 'T-20261128-77', '--json'])
  assert.equal(noCard.code, 3, '不存在的卡：' + noCard.out)
  assert.match(messageOf(noCard), /卡不存在/)
  assert.equal(readManifest(root).worktrees.length, 0, '前置失败不得登记')
})
