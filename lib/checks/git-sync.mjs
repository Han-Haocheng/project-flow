// git-sync：任务卡 ↔ git 分支 ↔ worktree 记录的一致性检查（T-20261128083341）。
//
// 只读铁律：本模块只跑 git 只读子命令（for-each-ref / merge-base --is-ancestor /
// cherry / rev-parse / worktree list）与 readFileSync/readdirSync，绝不写 .agents/**；
// 命令恒 exit 0（只报不红），级别是报告级别而不是退出码。
//
// 为什么单独一个文件：core.mjs 已是 2000+ 行的 barrel，把 11 条规则的推导塞进去会让
// 「谁改了什么」不可见；这里只依赖 node 内置，core 可以安全再导出，也不形成
// checks.mjs ← core 的反向依赖。
//
// 台账根与仓根是两个概念：worktree 里的会话看不到 .agents（台账只在主工作区），
// 所以台账一律从 git worktree list 的第一项（主工作区）读，git 数据仍用 root 跑。

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 台账相对路径（与 lib/worktree.mjs 的 MANIFEST_REL、simple 卡的 CARDS_REL 一致）。 */
const MANIFEST_REL = '.agents/flow/worktrees.json'
const TASKS_REL = '.agents/tasks'
const CARDS_REL = '.agents/cards'
const REGISTRY_REL = '.agents/worktrees'

/** 卡已终态：不再需要「在途」证据。 */
const TERMINAL_STAGES = new Set(['done', 'archived', 'cancelled'])
/** 在途：必须有活分支的阶段（实现中 / 待审 / 审阅中）。 */
const IN_FLIGHT_STAGES = new Set(['queued-review', 'reviewing', 'implementing'])

/**
 * 白名单前缀：这些分支不是任务卡线，不进 R1 黄项，单列成「白名单」计数。
 * dsh-* 是宿主会话临时线，backup/* 与 merge/* 是工具链的动作线。
 */
const WHITELIST_PREFIXES = ['dsh-', 'backup/', 'merge/']

function git(cwd, args) {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout: String(stdout).replace(/\r/g, '').replace(/\n+$/, '') }
  } catch (error) {
    return {
      status: typeof error?.status === 'number' ? error.status : 1,
      stdout: String(error?.stdout ?? '').replace(/\r/g, '').replace(/\n+$/, ''),
    }
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function listDir(dir, suffix) {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(suffix)).sort()
  } catch {
    return []
  }
}

/** 「是祖先」= merge-base --is-ancestor 退 0；git 失败（非仓/坏 ref）按「不是」处理。 */
function isAncestor(repo, ancestor, descendant) {
  if (typeof ancestor !== 'string' || ancestor === '' || typeof descendant !== 'string' || descendant === '') return false
  return git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]).status === 0
}

/**
 * patch-id 等价：git cherry main branch 全部为负（或零提交）视为已合流。
 * 这是「cherry-pick 过、但没走 merge 提交」的补丁，is-ancestor 判不出来。
 */
function cherryAllMerged(repo, main, branch) {
  const result = git(repo, ['cherry', main, branch])
  if (result.status !== 0) return false
  const lines = result.stdout.split('\n').filter((line) => line !== '')
  return lines.every((line) => line.startsWith('-'))
}

/** 分支 tip（短 sha 用于证据行）。 */
function tipOf(repo, branch) {
  const result = git(repo, ['rev-parse', '--short=7', branch])
  return result.status === 0 ? result.stdout.trim() : ''
}

function isWhitelisted(branch) {
  return WHITELIST_PREFIXES.some((prefix) => branch.startsWith(prefix))
}

/**
 * worktree 记录里的卡集合：老记录只有 card，新记录用 cards[]；空串不算卡
 * （历史上存在 card: "" 的记录）。按记录顺序去重。
 */
function cardsOfRecord(record) {
  const ids = []
  if (typeof record.card === 'string' && record.card !== '') ids.push(record.card)
  if (Array.isArray(record.cards)) {
    for (const id of record.cards) if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** 主工作区路径（台账所在）：git worktree list --porcelain 的第一项；不在仓里返回 null。 */
function mainWorktreePath(repo) {
  const result = git(repo, ['worktree', 'list', '--porcelain'])
  if (result.status !== 0) return null
  const first = result.stdout.split('\n').find((line) => line.startsWith('worktree '))
  return first === undefined ? null : first.slice('worktree '.length)
}

/** 现存 worktree 路径集合（R10 用）。 */
function worktreePaths(repo) {
  const result = git(repo, ['worktree', 'list', '--porcelain'])
  const paths = new Set()
  if (result.status !== 0) return paths
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('worktree ')) paths.add(line.slice('worktree '.length))
  }
  return paths
}

/**
 * 一次检查需要的全部只读事实。
 * 返回对象里的 merged() 实现三路择一，R6 只依赖它，别在调用点重复判定。
 */
function collect(root) {
  const notes = []
  const top = git(root, ['rev-parse', '--show-toplevel'])
  if (top.status !== 0) {
    return { ok: false, notes: ['root 不在 git 工作区内：' + root], repo: '', main: '', branches: new Map(), records: [], tasks: new Map(), cardFiles: new Set(), registered: new Set(), merged: () => false }
  }
  const repo = top.stdout.trim()
  const mainPath = mainWorktreePath(repo)
  // 台账根：主工作区优先；主工作区没有 .agents 而 root 有（root 即主工作区）时回落 repo。
  const ledgerRoot = mainPath !== null && existsSync(join(mainPath, '.agents')) ? mainPath : repo
  if (ledgerRoot !== repo) notes.push('台账根 ' + ledgerRoot + '（主工作区；git 数据根 ' + repo + '）')

  const branchResult = git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  const branches = new Map()
  for (const name of branchResult.stdout.split('\n')) if (name !== '') branches.set(name, name)

  const manifest = readJson(join(ledgerRoot, MANIFEST_REL))
  const records = manifest !== null && Array.isArray(manifest.worktrees) ? manifest.worktrees : []
  if (manifest === null) notes.push('缺少台账 ' + MANIFEST_REL + '（未初始化或不是 multi 台账）')

  const tasks = new Map()
  for (const name of listDir(join(ledgerRoot, TASKS_REL), '.json')) {
    const record = readJson(join(ledgerRoot, TASKS_REL, name))
    if (record === null || typeof record !== 'object') continue
    const id = typeof record.id === 'string' && record.id !== '' ? record.id : name.slice(0, -'.json'.length)
    tasks.set(id, record)
  }
  // simple 卡：文件名即卡号（.agents/cards/<id>.md）。
  const cardFiles = new Set(listDir(join(ledgerRoot, CARDS_REL), '.md').map((name) => name.slice(0, -'.md'.length)))
  const registered = new Set(listDir(join(ledgerRoot, REGISTRY_REL), ''))

  const main = branches.has('main') ? 'main' : ''

  /** 三路择一：①分支已是 main 的祖先（合流进了 main）②cherry 全负 ③记录 merged 且 merge_commit 是 main 祖先。 */
  const merged = (record, branch) => {
    if (branch === '' || !branches.has(branch)) return false
    if (main !== '' && isAncestor(repo, branch, main)) return true
    if (main !== '' && cherryAllMerged(repo, main, branch)) return true
    const mergeCommit = typeof record.merge_commit === 'string' ? record.merge_commit : ''
    if (record.status === 'merged' && mergeCommit !== '' && main !== '' && isAncestor(repo, mergeCommit, main)) return true
    return false
  }

  return {
    ok: true,
    notes,
    repo,
    main,
    branches,
    records,
    tasks,
    cardFiles,
    registered,
    ledgerRoot,
    merged,
    tipOf: (branch) => tipOf(repo, branch),
  }
}

function finding(level, rule, subject, detail, evidence) {
  return { level, rule, subject, detail, evidence }
}

/**
 * 11 条规则（R1–R11）。返回 {level, rule, subject, detail, evidence} 数组；
 * 另在数组上挂 whitelist / notes（只给人读模式用，JSON.stringify 会丢掉数组自定义属性）。
 *
 * @param {string} root 项目根（worktree 也可）
 * @param {object} [contract] flow 契约（本轮不使用；保留与其它 check 同签名）
 * @param {{strict?: boolean}} [options] --strict 参数位，默认不启用（本轮只报不红）
 */
export function checkGitSync(root, contract, options = {}) {
  const facts = collect(root)
  const findings = []
  if (!facts.ok) {
    findings.notes = facts.notes
    return findings
  }
  const { branches, records, tasks, cardFiles, registered, merged } = facts
  const whitelist = []
  const presented = new Set(records.map((record) => record.branch))
  const activeRecords = records.filter((record) => record.status !== 'removed')

  // R1 孤儿分支：非 main 分支在记录里找不到；白名单（dsh-*/backup/*/merge/*）单列。
  for (const branch of [...branches.keys()].sort()) {
    if (branch === 'main' || presented.has(branch)) continue
    if (isWhitelisted(branch)) {
      const where = registered.has(branch) ? '已登记 .agents/worktrees/' : '未登记 .agents/worktrees/'
      whitelist.push(finding('白', 'R1', branch, '白名单豁免（dsh-*/backup/*/merge/*，' + where + '）', MANIFEST_REL))
      continue
    }
    findings.push(finding('黄', 'R1', branch, '孤儿分支：worktrees.json 里没有任何记录', MANIFEST_REL))
  }

  // R2 幽灵记录：记录说不是 removed，分支却不存在。
  for (const record of records) {
    if (record.status === 'removed') continue
    if (typeof record.branch === 'string' && record.branch !== '' && !branches.has(record.branch)) {
      findings.push(finding('红', 'R2', record.branch, '幽灵记录：status=' + record.status + ' 但分支已不存在', MANIFEST_REL))
    }
  }

  // R3 记录指向不存在的卡：tasks/<id>.json 与 cards/<id>.md 都不存在。
  for (const record of records) {
    for (const id of cardsOfRecord(record)) {
      if (tasks.has(id) || cardFiles.has(id)) continue
      findings.push(finding('红', 'R3', id, '记录 ' + (record.name ?? record.branch) + ' 指向不存在的卡（tasks/ 与 cards/ 都没有）', MANIFEST_REL))
    }
  }

  // R4 在途无分支：卡在实现中/待审/审阅中，却没有非 removed 记录。
  for (const [id, record] of [...tasks.entries()].sort()) {
    const stage = typeof record.stage === 'string' ? record.stage : ''
    if (!IN_FLIGHT_STAGES.has(stage)) continue
    if (activeRecords.some((item) => cardsOfRecord(item).includes(id))) continue
    findings.push(finding('黄', 'R4', id, '卡在途（stage=' + stage + '）但没有任何非 removed 的 worktree 记录', TASKS_REL + '/' + id + '.json'))
  }

  // R5 记录 active 但卡已终态。
  for (const record of records) {
    if (record.status !== 'active') continue
    for (const id of cardsOfRecord(record)) {
      const task = tasks.get(id)
      const stage = typeof task?.stage === 'string' ? task.stage : ''
      if (task === undefined || !TERMINAL_STAGES.has(stage)) continue
      findings.push(finding('黄', 'R5', record.branch, '记录 active 但卡 ' + id + ' 已终态（stage=' + stage + '）', MANIFEST_REL))
    }
  }

  // R6 卡 done 但分支未合流：三路择一全不成立、记录也没标 merged。
  for (const record of records) {
    if (record.status === 'removed') continue
    for (const id of cardsOfRecord(record)) {
      const task = tasks.get(id)
      const stage = typeof task?.stage === 'string' ? task.stage : ''
      if (stage !== 'done') continue
      if (record.status === 'merged') continue
      const branch = typeof record.branch === 'string' ? record.branch : ''
      if (branch === '' || !branches.has(branch)) continue
      if (merged(record, branch)) continue
      findings.push(finding('红', 'R6', id, '卡 done 但分支 ' + branch + ' 未合流（非 main 祖先、cherry 无全负、记录未标 merged）', 'tip ' + facts.tipOf(branch)))
    }
  }

  // R7 merge_commit 不成立：sha 既不是 main 祖先，也不是分支 tip 祖先。
  for (const record of records) {
    const mergeCommit = typeof record.merge_commit === 'string' ? record.merge_commit : ''
    if (record.status !== 'merged' || mergeCommit === '') continue
    const branch = typeof record.branch === 'string' ? record.branch : ''
    const onMain = facts.main !== '' && isAncestor(facts.repo, mergeCommit, facts.main)
    const onBranch = branch !== '' && branches.has(branch) && isAncestor(facts.repo, mergeCommit, branch)
    if (onMain || onBranch) continue
    findings.push(finding('黄', 'R7', record.name ?? branch, 'merge_commit ' + mergeCommit.slice(0, 7) + ' 既不是 main 祖先也不是分支 tip 祖先', MANIFEST_REL))
  }

  // R8 空分支：分支 tip 就是记录的 base（零提交）。
  for (const record of records) {
    if (record.status === 'removed') continue
    const branch = typeof record.branch === 'string' ? record.branch : ''
    const base = typeof record.base === 'string' ? record.base : ''
    if (branch === '' || base === '' || !branches.has(branch)) continue
    const tip = git(facts.repo, ['rev-parse', branch]).stdout.trim()
    if (tip !== base) continue
    findings.push(finding('黄', 'R8', branch, '空分支：tip 与记录 base 相同（零提交）', 'tip ' + tip.slice(0, 7)))
  }

  // R9 一卡多分支：同一张卡有多条非 removed 记录。
  const byCard = new Map()
  for (const record of activeRecords) {
    for (const id of cardsOfRecord(record)) {
      if (!byCard.has(id)) byCard.set(id, [])
      byCard.get(id).push(String(record.branch ?? record.name ?? ''))
    }
  }
  for (const [id, list] of [...byCard.entries()].sort()) {
    if (list.length < 2) continue
    findings.push(finding('黄', 'R9', id, '一卡多分支：' + list.join(' / '), MANIFEST_REL))
  }

  // R10 已 merged 但工作树未回收。
  const livePaths = worktreePaths(facts.repo)
  for (const record of records) {
    if (record.status !== 'merged') continue
    const dir = typeof record.path === 'string' ? record.path : ''
    if (dir === '' || !existsSync(dir) || !livePaths.has(dir)) continue
    findings.push(finding('黄', 'R10', record.name ?? record.branch, '已 merged 但工作树仍在 git worktree list 里（未回收）', dir))
  }

  // R11 removed 但分支仍在：removed 的语义本身待定，只报不判。
  for (const record of records) {
    if (record.status !== 'removed') continue
    const branch = typeof record.branch === 'string' ? record.branch : ''
    if (branch === '' || !branches.has(branch)) continue
    findings.push(finding('黄', 'R11', branch, '记录 removed 但分支仍在（semantics 待定：回收工作树 ≠ 删分支）', MANIFEST_REL))
  }

  const order = { 红: 0, 黄: 1, 白: 2 }
  findings.sort((left, right) => order[left.level] - order[right.level] || left.rule.localeCompare(right.rule) || String(left.subject).localeCompare(String(right.subject)))
  findings.whitelist = whitelist
  findings.notes = facts.notes
  return findings
}

/** 汇总：红 / 黄 / 白名单 三个计数（白名单单列，不计入黄）。 */
export function summarizeGitSync(findings) {
  const red = findings.filter((item) => item.level === '红').length
  const yellow = findings.filter((item) => item.level === '黄').length
  const whitelist = Array.isArray(findings.whitelist) ? findings.whitelist.length : 0
  return { red, yellow, whitelist }
}
