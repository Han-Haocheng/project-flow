// project-flow — 每线一 worktree（A1 接入，T-20261113153750）。
//
// 决策 D-20261114-02：从下一批派工起默认「每条工作线一个 worktree」
//   - 分支 line/<name>，路径默认 <repo>-wt/<name>（可用 base 指定起点）；
//   - 台账（.agents/**）留在主工作区：本模块只写主树的 worktrees.json；
//   - 合流点只有一个：Lead 在主工作区 flow worktree merge <name>（--no-ff + 门禁）；
//   - 失败线可独立回滚：flow worktree remove <name> --delete-branch，主线不动。
//
// 命名：工作树目录放在主工作区同级 .worktrees/<name>，避免与旧 scripts 的 ../wt-<name> 冲突；
// 旧脚本仍可用，但新流程以本模块为准。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { writeJsonAtomic } from './atomic.mjs'
import { resolveProjectRoot } from './store/git-root.mjs'
import { FlowError, formatIso, isPlainObject } from './util.mjs'
import { isAlwaysIgnoredPath } from './ignore.mjs'

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
const MANIFEST_REL = '.agents/flow/worktrees.json'
const WORKTREES_DIR = '.worktrees'
export const WORKTREE_STATUSES = Object.freeze(['active', 'merged', 'removed'])

/** D4：dirty 判定忽略运行时目录（.agents/.worktrees 等，与 desc 扫描共用 lib/ignore.mjs）。 */
export function porcelainDirty(cwd) {
  return git(cwd, ['status', '--porcelain']).stdout.split('\n').filter((line) => {
    if (line.length < 4) return false
    let path = line.slice(3).trim()
    if (path.includes(' -> ')) path = path.split(' -> ').pop()
    // flow init 可能新增 .gitignore；它不阻塞建卡（D4 实测要求 init → new 直接成功）。
    if (path === '.gitignore') return false
    return isAlwaysIgnoredPath(path) === false
  })
}

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  return {
    status: result.status,
    // D4：只去行尾 \r/空行，绝不 trim 整段——porcelain 的 " M path" 前导空格是状态位。
    stdout: String(result.stdout ?? '').replace(/\r/g, '').replace(/\n+$/, ''),
    stderr: String(result.stderr ?? '').trim(),
  }
}

function failGit(cwd, args, result) {
  if (result.status !== 0) {
    throw new FlowError('io', 'git ' + args.join(' ') + ' 失败：' + (result.stderr || result.stdout || 'unknown'))
  }
}

/** 主工作区（linked worktree 会重定向到 worktree list 的第一项）。 */
export function resolveMainRoot(root) {
  const top = git(root, ['rev-parse', '--show-toplevel'])
  if (top.status !== 0) throw new FlowError('usage', 'flow worktree：' + root + ' 不在 git 工作区内')
  const main = top.stdout
  const list = git(main, ['worktree', 'list', '--porcelain'])
  failGit(main, ['worktree', 'list'], list)
  const first = list.stdout.split('\n').find((line) => line.startsWith('worktree '))
  const mainRoot = first === undefined ? main : first.slice('worktree '.length)
  return resolve(mainRoot)
}

function assertMainRoot(root) {
  const top = resolve(root)
  const mainRoot = resolveMainRoot(root)
  if (top !== mainRoot) {
    throw new FlowError('usage', 'flow worktree：只能在主工作区执行（当前 ' + top + '，主工作区 ' + mainRoot + '）')
  }
  return mainRoot
}

const NAME_MAX = 41

function normalizeName(name) {
  const value = String(name ?? '').trim()
  if (NAME_RE.test(value) === false) {
    throw new FlowError('invalid', 'worktree name 只允许小写字母/数字/连字符（2..41 字符）：' + JSON.stringify(value))
  }
  return value
}

/** 名称片段：小写、非字母数字压成单个连字符（scope 的 `layer:ledger` → `layer-ledger`）。 */
function slugPart(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
}

/**
 * T-20261115195135-02：`(role, scope)` 作用域线名。
 *
 * 只在意 scope 非空时使用（一卡一树仍用 task.id.toLowerCase()，默认行为不变）。
 * 返回可过 {@link normalizeName} 的线名；scope 为空返回空串，让调用方回落到卡名。
 * mergeAnalysisImplementation 下 analyzer/implementer 共用一个 builder，
 * 调用方传 role='builder' 即可让它们落在同一条线上。
 *
 * 超长 scope 截断到 41 字符，并**追加 scope 全值的 6 位哈希后缀**：两个只在尾部
 * 不同的长 scope 不会撞成同一条线（审查者 P3 要求）。
 */
export function scopeLineName(role, scope) {
  const scopeSlug = slugPart(scope)
  if (scopeSlug === '') return ''
  const roleSlug = slugPart(role) === '' ? 'line' : slugPart(role)
  const plain = roleSlug + '-' + scopeSlug
  if (plain.length <= NAME_MAX) return normalizeName(plain)
  const suffix = '-' + createHash('sha1').update(String(scope)).digest('hex').slice(0, 6)
  const head = plain.slice(0, NAME_MAX - suffix.length).replace(/-+$/, '')
  return normalizeName(head + suffix)
}

/** 一条线关联的卡（新记录用 cards[]，旧记录只有 card）。 */
function cardsOf(record) {
  const list = []
  if (Array.isArray(record?.cards)) {
    for (const card of record.cards) {
      if (typeof card === 'string' && card !== '' && list.includes(card) === false) list.push(card)
    }
  }
  if (typeof record?.card === 'string' && record.card !== '' && list.includes(record.card) === false) list.push(record.card)
  return list
}

/** manifest 里的线命名开关：默认 task（一卡一树），可选 scope（role-scope）。 */
export function worktreeNaming(root) {
  try {
    return readManifest(resolveMainRoot(root)).config?.naming === 'scope' ? 'scope' : 'task'
  } catch {
    return 'task'
  }
}

/** 线名：默认一卡一树（task.id 小写）；scope 模式下按 (role, scope) 命名。 */
export function lineNameForTask(task, options = {}) {
  const naming = options.naming === 'scope' ? 'scope' : 'task'
  const taskId = task !== null && typeof task === 'object' && typeof task.id === 'string' ? task.id : ''
  if (naming !== 'scope') return taskId.toLowerCase()
  const role = typeof options.role === 'string' ? options.role.trim().toLowerCase() : ''
  const scope = typeof options.scope === 'string' ? options.scope.trim() : ''
  if (role === '' || scope === '') return taskId.toLowerCase()
  const slug = (role + '-' + scope).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return NAME_RE.test(slug) ? slug : taskId.toLowerCase()
}

export function manifestPath(mainRoot) {
  return join(mainRoot, MANIFEST_REL)
}

export function readManifest(mainRoot) {
  const file = manifestPath(mainRoot)
  if (existsSync(file) === false) return { schema: 1, worktrees: [] }
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new FlowError('io', 'worktrees.json 不是合法 JSON：' + error.message)
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.worktrees)) {
    throw new FlowError('io', 'worktrees.json 形状不合法（需要 {schema, worktrees[]}）')
  }
  return raw
}

function writeManifest(mainRoot, manifest) {
  writeJsonAtomic(manifestPath(mainRoot), { schema: 1, ...manifest, updated_at: formatIso() })
}

function recordOf(manifest, name) {
  return manifest.worktrees.find((item) => item.name === name) ?? null
}

function upsertRecord(manifest, record) {
  const index = manifest.worktrees.findIndex((item) => item.name === record.name)
  if (index === -1) manifest.worktrees.push(record)
  else manifest.worktrees[index] = { ...manifest.worktrees[index], ...record }
  return manifest
}

function liveWorktrees(mainRoot) {
  const result = git(mainRoot, ['worktree', 'list', '--porcelain'])
  failGit(mainRoot, ['worktree', 'list'], result)
  const items = []
  let current = null
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), branch: '' }
      items.push(current)
    } else if (current !== null && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).replace('refs/heads/', '')
    }
  }
  return items
}

function aheadCount(mainRoot, branch) {
  const result = git(mainRoot, ['rev-list', '--count', 'HEAD..' + branch])
  return result.status === 0 ? Number(result.stdout) || 0 : 0
}

function branchExists(mainRoot, branch) {
  return git(mainRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch]).status === 0
}

/** 该分支当前挂在哪个工作树（没有则 null）。 */
function liveWorktreeOfBranch(mainRoot, branch) {
  return liveWorktrees(mainRoot).find((item) => item.branch === branch) ?? null
}

function persistRecord(mainRoot, record) {
  const manifest = readManifest(mainRoot)
  upsertRecord(manifest, record)
  writeManifest(mainRoot, manifest)
}

/**
 * 复用记录：把新卡并进 cards[]；线若处于 merged/removed（分支仍在）则恢复 active。
 * 无变化返回 null（不写盘）。
 */
function reactivateRecord(record, card) {
  const cards = cardsOf(record)
  const cardsBefore = JSON.stringify(cards)
  if (typeof card === 'string' && card !== '' && cards.includes(card) === false) cards.push(card)
  const cardsChanged = JSON.stringify(cards) !== cardsBefore
  const statusChanged = record.status !== 'active'
  if (cardsChanged === false && statusChanged === false) return null
  /* 重新激活时丢掉上一次回收的审计原因：reason 只属于 removed 记录。 */
  const next = { ...record, status: 'active', cards }
  delete next.reason
  return next
}

/**
 * P1（审查者裁决）：分支还在、工作树没了（gc 后 / 手工删目录）时，
 * 用 `git worktree add <path> <branch>` **挂回既有分支**——分支是证据，绝不清删。
 * 只有「登记路径已有别的树/别的分支」才报 conflict（ensure 捕获后返回 null）。
 */
function attachWorktree(mainRoot, record, card) {
  const branch = record.branch
  if (branchExists(mainRoot, branch) === false) throw new FlowError('not-found', '分支不存在：' + branch)
  const live = liveWorktreeOfBranch(mainRoot, branch)
  if (live !== null) throw new FlowError('conflict', '分支已被另一工作树占用：' + branch + '（' + live.path + '）')
  if (existsSync(record.path)) throw new FlowError('conflict', 'worktree 目录已存在但未挂到该分支：' + record.path)
  const added = git(mainRoot, ['worktree', 'add', record.path, branch])
  failGit(mainRoot, ['worktree', 'add'], added)
  const next = reactivateRecord(record, card) ?? { ...record, status: 'active' }
  persistRecord(mainRoot, next)
  return { ...next, reused: true, reattached: true }
}

/** 派工用：确保某条线有 worktree；已存在则复用（best-effort，非 git 环境返回 null）。 */
export function ensureLineWorktree(root, { name, card = '' } = {}) {
  let mainRoot
  try {
    mainRoot = assertMainRoot(root)
  } catch {
    return null
  }
  const line = normalizeName(name)
  const manifest = readManifest(mainRoot)
  const existing = recordOf(manifest, line)
  if (existing !== null) {
    const live = liveWorktreeOfBranch(mainRoot, existing.branch)
    try {
      /* 1) 树还在登记路径：直接复用；merged/removed 记录恢复 active，分支与合流证据保留。 */
      if (live !== null && resolve(live.path) === resolve(existing.path) && existsSync(existing.path)) {
        const touched = reactivateRecord(existing, card)
        if (touched !== null) persistRecord(mainRoot, touched)
        return { ...(touched ?? existing), reused: true, reattached: false }
      }
      /* 2) 分支还在但树没了（例如 gc 回收后）：挂回既有分支，不新建分支、不新增提交。 */
      if (live === null && branchExists(mainRoot, existing.branch)) {
        return attachWorktree(mainRoot, existing, card)
      }
      /* 3) 分支已被别的工作树占用 / 目录状态异常：回落 createWorktree → conflict → null。 */
    } catch {
      return null
    }
  }
  try {
    return createWorktree(mainRoot, { name: line, card })
  } catch {
    // 派工不因 worktree 失败而中断（脏树/非 git 都只是 noteWarning 级）。
    return null
  }
}

function createWorktree(mainRoot, options) {
  const name = normalizeName(options.name)
  const dirtyLines = porcelainDirty(mainRoot)
  if (dirtyLines.length > 0) {
    throw new FlowError('invalid', '主工作区有未提交改动，建线前先收口：\n  ' + dirtyLines.slice(0, 8).join('\n  '))
  }
  const branch = 'line/' + name
  const target = resolve(mainRoot, WORKTREES_DIR, name)
  if (existsSync(target)) throw new FlowError('conflict', 'worktree 目录已存在：' + target)
  if (git(mainRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch]).status === 0) {
    throw new FlowError('conflict', '分支已存在：' + branch)
  }
  const base = options.base === undefined || options.base === null || String(options.base).trim() === '' ? 'HEAD' : String(options.base).trim()
  const baseProbe = git(mainRoot, ['rev-parse', '--verify', base])
  if (baseProbe.status !== 0) throw new FlowError('invalid', 'base 不存在：' + base)
  const created = git(mainRoot, ['worktree', 'add', '-b', branch, target, baseProbe.stdout])
  failGit(mainRoot, ['worktree', 'add'], created)
  const record = {
    name,
    branch,
    path: target,
    card: typeof options.card === 'string' ? options.card : '',
    cards: typeof options.card === 'string' && options.card !== '' ? [options.card] : [],
    base: baseProbe.stdout,
    status: 'active',
    created_at: formatIso(),
  }
  const manifest = readManifest(mainRoot)
  upsertRecord(manifest, record)
  writeManifest(mainRoot, manifest)
  return { ...record, reused: false }
}

export function newWorktree(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  return createWorktree(mainRoot, options)
}

/**
 * 分支名 → 可过 {@link normalizeName} 的线名：取最后一段并 slug 化
 * （`feat/T-20261128085512` → `t-20261128085512`）。
 */
export function nameFromBranch(branch) {
  const parts = String(branch ?? '').split('/')
  const slug = slugPart(parts[parts.length - 1] ?? '')
  if (slug === '') return ''
  return slug.length <= NAME_MAX ? slug : slug.slice(0, NAME_MAX).replace(/-+$/, '')
}

/** 未挂树的线记录默认路径：与 createWorktree 同规则（<mainRoot>/.worktrees/<name>）。 */
function canonicalWorktreePath(mainRoot, name) {
  return resolve(mainRoot, WORKTREES_DIR, name)
}

/** `git merge-base <base> <branch>`：分支从 base 长出来的提交（推不出来返回空串）。 */
function mergeBaseOf(mainRoot, base, branch) {
  const result = git(mainRoot, ['merge-base', base, branch])
  return result.status === 0 ? result.stdout.trim() : ''
}

/** `git rev-parse --verify <rev>`：把 ref 解析成 sha（不存在返回空串，不抛）。 */
export function resolveRevision(mainRoot, rev) {
  const result = git(mainRoot, ['rev-parse', '--verify', rev])
  return result.status === 0 ? result.stdout.trim() : ''
}

/**
 * 登记一条**已存在**的 git 线（`flow worktree adopt`，T-20261128085512）。
 *
 * 与 {@link createWorktree} 的分工：adopt 不建分支、不建工作树，只补台账记录；
 * 分支与卡的绑定由调用方随后 `bindTaskLine` 落到任务记录上。`path` 取该分支
 * 当前挂着的工作树，没有则给确定性默认路径（派工时 attachWorktree 可直接挂回）。
 *
 * 幂等契约（验收 b）：同一 branch 已有记录时**只更新 base**——不追加第二条记录、
 * 不改 path/cards/status；base 没变则零写入。同名不同分支报 conflict，避免两条线
 * 共用一个 name 让 list/gc 互相覆盖。
 *
 * T-20261128105323：`materialize: true` 时若该分支没有挂着的工作树，就按确定性默认路径
 * 真的 `git worktree add` 建出来（`flow task add --branch` 用），保证记录里的 status/path
 * 成真；默认 false，`flow worktree adopt` 的既有语义不变。
 */
export function adoptLine(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const branch = String(options.branch ?? '').trim()
  if (branch === '') {
    throw new FlowError('invalid', '分支名为空：用法 flow worktree adopt <branch> --card <T-id> [--base <rev>]')
  }
  if (branchExists(mainRoot, branch) === false) throw new FlowError('not-found', '分支不存在：' + branch)
  const requestedBase = typeof options.base === 'string' ? options.base.trim() : ''
  let baseSha = ''
  if (requestedBase !== '') {
    baseSha = resolveRevision(mainRoot, requestedBase)
    if (baseSha === '') throw new FlowError('invalid', 'base 不存在：' + requestedBase)
  }
  const manifest = readManifest(mainRoot)
  const sameBranch = manifest.worktrees.find((item) => item.branch === branch) ?? null
  if (sameBranch !== null) {
    if (baseSha === '') baseSha = mergeBaseOf(mainRoot, 'main', branch) || String(sameBranch.base ?? '')
    if (baseSha === sameBranch.base) {
      return { ...sameBranch, adopted: false, updated: false, alreadyRegistered: true }
    }
    const next = { ...sameBranch, base: baseSha }
    upsertRecord(manifest, next)
    writeManifest(mainRoot, manifest)
    return { ...next, adopted: false, updated: true, alreadyRegistered: true }
  }
  const name =
    typeof options.name === 'string' && options.name.trim() !== '' ? normalizeName(options.name) : nameFromBranch(branch)
  if (name === '') throw new FlowError('invalid', '无法从分支名推导线名，请用 --name 指定：' + branch)
  const nameTaken = recordOf(manifest, name)
  if (nameTaken !== null) {
    throw new FlowError('conflict', '线名已被另一条分支占用：' + name + '（' + nameTaken.branch + '）')
  }
  if (baseSha === '') {
    baseSha = mergeBaseOf(mainRoot, 'main', branch)
    if (baseSha === '') throw new FlowError('invalid', '推不出 base（分支与 main 没有共同祖先）：请用 --base 指定')
  }
  const live = liveWorktreeOfBranch(mainRoot, branch)
  let livePath = live === null ? '' : resolve(live.path)
  /* T-20261128105323：materialize 把「确定性默认路径」真的建出来——记录里 status=active 的
     path 必须存在，否则派工（dispatch 把 path 当 cwd）会直接把子会话起失败。 */
  let materialized = ''
  if (livePath === '' && options.materialize === true) {
    const target = canonicalWorktreePath(mainRoot, name)
    if (existsSync(target) === true) throw new FlowError('conflict', 'worktree 目录已存在但未挂到该分支：' + target)
    mkdirSync(dirname(target), { recursive: true })
    const added = git(mainRoot, ['worktree', 'add', target, branch])
    if (added.status !== 0) throw new FlowError('io', '创建工作树失败：' + target + '：' + (added.stderr || added.stdout))
    materialized = target
    livePath = target
  }
  const record = {
    name,
    branch,
    path: livePath === '' ? canonicalWorktreePath(mainRoot, name) : livePath,
    card: typeof options.card === 'string' ? options.card : '',
    cards: typeof options.card === 'string' && options.card !== '' ? [options.card] : [],
    base: baseSha,
    status: 'active',
    created_at: formatIso(),
  }
  upsertRecord(manifest, record)
  try {
    writeManifest(mainRoot, manifest)
  } catch (error) {
    /* materialize 的回滚：台账没落盘就不该留下工作树（分支与卡由调用方补偿）。 */
    if (materialized !== '') git(mainRoot, ['worktree', 'remove', '--force', materialized])
    throw error
  }
  return { ...record, adopted: true, updated: false, alreadyRegistered: false }
}

/**
 * 撤销一条**刚登记**的记录（adopt / task add --branch 的补偿步，T-20261128085512）。
 * 只删 name 与 branch 同时匹配的那条；不删分支、不删工作树。返回是否真的删了。
 */
export function dropLineRecord(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const branch = String(options.branch ?? '').trim()
  if (branch === '') throw new FlowError('invalid', 'dropLineRecord 需要 branch')
  const name =
    typeof options.name === 'string' && options.name.trim() !== '' ? normalizeName(options.name) : ''
  const manifest = readManifest(mainRoot)
  const index = manifest.worktrees.findIndex(
    (item) => item.branch === branch && (name === '' || item.name === name),
  )
  if (index === -1) return { dropped: false, name, branch }
  manifest.worktrees.splice(index, 1)
  writeManifest(mainRoot, manifest)
  return { dropped: true, name, branch }
}


/** 台账记录 + git 实时状态（list / stale / gc 共用一份判定）。 */
function inspectWorktrees(mainRoot) {
  const manifest = readManifest(mainRoot)
  const live = new Map(liveWorktrees(mainRoot).map((item) => [item.branch, item]))
  return manifest.worktrees.map((record) => {
    const branch = live.get(record.branch)
    const present = branch !== undefined && existsSync(record.path)
    /* ahead 与 status/present 无关：merged 线合并后再提交也会 >0（那种线不能回收）；
       目录缺失但分支还在时也要能看出「有未合流提交」（T-20261202120340-02）。 */
    const ahead = aheadCount(mainRoot, record.branch)
    const dirty = present ? porcelainDirty(record.path).length > 0 : false
    return { ...record, present, ahead, dirty, cards: cardsOf(record), unmerged: ahead > 0 }
  })
}

export function listWorktrees(root) {
  const mainRoot = assertMainRoot(root)
  return inspectWorktrees(mainRoot)
}

/**
 * T-20261115195135-02：卡已 done/archived 的**活线**（`flow worktree list --stale`）。
 *
 * 口径按卡：只列 `status=active` 的线；merged/removed 不列（已合流线的回收是 gc 的事，
 * 见 gcCandidate 的 `reason=merged`）。cancelled 卡不算完成，因此不会进这条清单。
 */
export function listStaleWorktrees(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const cardStates = isPlainObject(options.cardStates) ? options.cardStates : {}
  return inspectWorktrees(mainRoot)
    .filter((item) => item.present && item.status === 'active')
    .filter((item) => cardsDone(item, cardStates))
    .map((item) => ({ ...item, cardDone: true }))
}

/** 所有关联卡都已被 caller 标记为 done（空卡线不算）。 */
function cardsDone(item, cardStates) {
  const cards = Array.isArray(item.cards) ? item.cards : cardsOf(item)
  if (cards.length === 0) return false
  return cards.every((card) => cardStates[card] === true)
}

/** 回收判定：空串 = 可回收；否则是跳过原因（幂等：任何状态都不会误删活线）。
 *  口径：卡 done 只认 done/archived；**cancelled 不是完成**，不自动回收（卡 notes「done 后回收」）。
 *  merged 线单独可回收（合流完成），在 gcCandidate 里以 reason='merged' 单列，不混进 stale。 */
function gcSkipReason(item, cardStates) {
  if (item.status === 'removed') return 'removed'
  /* 目录缺失（T-20261202120340-02）：有未合流提交只提示、不改登记；否则进候选，
     由 gcWorktrees 把登记收成 removed。目录仍在但不是活树（分支缺失/未挂）一律不动，
     不允许清掉目录仍在的条目。 */
  if (existsSync(item.path) === false) return item.ahead > 0 ? 'unmerged' : ''
  if (item.present === false) return 'absent'
  if (item.ahead > 0) return 'unmerged'
  if (item.dirty) return 'dirty'
  if (item.status === 'merged') return ''
  if (item.status !== 'active') return 'status'
  const cards = Array.isArray(item.cards) ? item.cards : cardsOf(item)
  if (cards.length === 0) return 'no-card'
  if (cardsDone(item, cardStates) === false) return 'card-open'
  return ''
}

function gcCandidate(item) {
  return {
    name: item.name,
    status: item.status,
    /* merged（合流完成）/ card-done（活线卡全 done）/ directory-missing（树已没、只剩登记）。 */
    reason:
      existsSync(item.path) === false ? 'directory-missing' : item.status === 'merged' ? 'merged' : 'card-done',
    branch: item.branch,
    path: item.path,
    ahead: item.ahead,
    dirty: item.dirty,
    cards: item.cards,
  }
}

/** 目录已缺失的幽灵登记：只收状态，不碰任何树（T-20261202120340-02）。 */
function markRecordRemoved(mainRoot, name, reason) {
  const manifest = readManifest(mainRoot)
  const current = recordOf(manifest, name)
  if (current === null) return null
  if (current.status === 'removed') return current
  const next = { ...current, status: 'removed', removed_at: formatIso(), reason }
  upsertRecord(manifest, next)
  writeManifest(mainRoot, manifest)
  return next
}

/**
 * T-20261115195135-02：`flow worktree gc [--dry-run]`。
 *
 * 回收「线已 merge」或「卡全部 done」且 **clean、ahead=0** 的树；分支保留为证据。
 * - 幂等：第二次运行只会看到 removed 记录，不再动任何树；
 * - `--dry-run` 只返回待清理清单（candidates），零写入；
 * - 跳过 dirty 与 ahead>0（有未合流提交）——回收不能丢掉未合流的提交；
 * - 目录缺失且无未合流提交的登记：只把登记收成 removed + reason=directory-missing，
 *   有未合流提交的仍只提示、一个字都不改（T-20261202120340-02）。
 */
export function gcWorktrees(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const dryRun = options.dryRun === true
  const cardStates = isPlainObject(options.cardStates) ? options.cardStates : {}
  const candidates = []
  const cleaned = []
  const skipped = []
  for (const item of inspectWorktrees(mainRoot)) {
    const reason = gcSkipReason(item, cardStates)
    if (reason !== '') {
      skipped.push({ name: item.name, reason })
      continue
    }
    candidates.push(gcCandidate(item))
    if (dryRun) continue
    /* 目录已缺失：没有树可删，只把登记收成 removed（审计 reason 落盘）。 */
    if (existsSync(item.path) === false) {
      try {
        markRecordRemoved(mainRoot, item.name, 'directory-missing')
        cleaned.push({ name: item.name, status: 'removed', removed: false, reason: 'directory-missing' })
      } catch (error) {
        skipped.push({ name: item.name, reason: 'remove-failed', detail: String(error?.message ?? error) })
      }
      continue
    }
    try {
      const result = removeWorktree(mainRoot, { name: item.name })
      cleaned.push({ name: item.name, status: item.status, removed: result.removed })
    } catch (error) {
      skipped.push({ name: item.name, reason: 'remove-failed', detail: String(error?.message ?? error) })
    }
  }
  return { dryRun, candidates, cleaned, skipped }
}

export function setWorktreeNaming(root, naming) {
  const mainRoot = assertMainRoot(root)
  const value = naming === 'scope' ? 'scope' : naming === 'task' ? 'task' : null
  if (value === null) throw new FlowError('invalid', 'worktrees.config.naming 只接受 task | scope')
  const manifest = readManifest(mainRoot)
  manifest.config = { ...(manifest.config ?? {}), naming: value }
  writeManifest(mainRoot, manifest)
  return { naming: value, manifest: manifestPath(mainRoot) }
}

export function removeWorktree(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const name = normalizeName(options.name)
  const manifest = readManifest(mainRoot)
  const record = recordOf(manifest, name)
  if (record === null) throw new FlowError('not-found', 'worktree 线不存在：' + name)
  if (record.status === 'removed') return { ...record, removed: false, alreadyRemoved: true }
  const exists = existsSync(record.path)
  if (exists) {
    const dirty = porcelainDirty(record.path).length > 0
    if (dirty && options.force !== true) {
      throw new FlowError('invalid', 'worktree 有未提交改动：' + record.path + '（确认丢弃请加 --force）')
    }
    const args = ['worktree', 'remove', record.path]
    if (options.force === true) args.push('--force')
    failGit(mainRoot, args, git(mainRoot, args))
  }
  if (options.deleteBranch === true) {
    const deleted = git(mainRoot, ['branch', '-D', record.branch])
    if (deleted.status !== 0) throw new FlowError('io', '删除分支失败：' + (deleted.stderr || deleted.stdout))
  }
  const next = { ...record, status: 'removed', removed_at: formatIso() }
  upsertRecord(manifest, next)
  writeManifest(mainRoot, manifest)
  return { ...next, removed: exists, branchDeleted: options.deleteBranch === true }
}

function runFlowGate(mainRoot, args) {
  // B3（T-20261128144212）：调用方（cli / 宿主）用 PROJECT_FLOW_CLI_BIN 提供自己的入口；
  // core 不再知道 cli 装在哪。回落值仍是「项目内自带 flow」的老约定，与注入无关。
  const injected = typeof process.env.PROJECT_FLOW_CLI_BIN === 'string' ? process.env.PROJECT_FLOW_CLI_BIN.trim() : ''
  const cli = injected !== '' ? injected : join(mainRoot, 'bin', 'flow.mjs')
  if (existsSync(cli) === false) {
    return { label: 'flow ' + args.join(' '), code: 0, ok: true, skipped: true, detail: '找不到 packages/cli/bin/flow.mjs，跳过' }
  }
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: mainRoot, encoding: 'utf8' })
  const detail = String(result.stdout ?? '') + String(result.stderr ?? '')
  const code = result.status ?? 1
  // gate run 的门禁失败以 data.ok=false 表达（命令本身仍 exit 0）；必须读 JSON 判定。
  let ok = code === 0
  if (args.includes('--json')) {
    try {
      const parsed = JSON.parse(String(result.stdout ?? ''))
      ok = code === 0 && parsed.ok === true && (parsed.data === undefined || parsed.data.segments === undefined || parsed.data.segments.ok === true)
      if (parsed.data !== undefined && Array.isArray(parsed.data.runs)) {
        ok = ok && parsed.data.runs.every((run) => run.ok === true)
      }
    } catch {
      ok = false
    }
  }
  return { label: 'flow ' + args.join(' '), code, ok, detail, skipped: false }
}

export function mergeWorktree(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const name = normalizeName(options.name)
  const manifest = readManifest(mainRoot)
  const record = recordOf(manifest, name)
  if (record === null) throw new FlowError('not-found', 'worktree 线不存在：' + name)
  if (record.status === 'merged') throw new FlowError('invalid', '该线已合流：' + name)
  const branch = record.branch
  if (git(mainRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch]).status !== 0) {
    throw new FlowError('not-found', '分支不存在：' + branch)
  }
  const ahead = aheadCount(mainRoot, branch)
  if (ahead === 0) throw new FlowError('invalid', '分支没有新提交，无需合流：' + branch)

  const gates = []
  if (options.skipGates !== true) {
    for (const args of [['check', 'description'], ['gate', 'run', '--phase', 'commit', '--json']]) {
      const result = runFlowGate(mainRoot, args)
      gates.push(result)
      if (result.ok !== true) {
        throw new FlowError('check-failed', '合前门禁失败：' + result.label + '（exit ' + result.code + '）：\n' + result.detail.split('\n').slice(-12).join('\n'))
      }
    }
  }

  const message = typeof options.message === 'string' && options.message.trim() !== '' ? options.message.trim() : 'merge ' + branch + '（worktree 合流）'
  const merged = git(mainRoot, ['merge', '--no-ff', branch, '-m', message])
  if (merged.status !== 0) {
    const conflicts = git(mainRoot, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean)
    if (git(mainRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0) git(mainRoot, ['merge', '--abort'])
    throw new FlowError('conflict', '合流中止（冲突文件 ' + conflicts.length + ' 个）' + (conflicts.length === 0 ? '' : '：\n  ' + conflicts.join('\n  ')) + '\n' + (merged.stderr || merged.stdout))
  }
  const commit = git(mainRoot, ['rev-parse', 'HEAD']).stdout
  const next = { ...record, status: 'merged', merged_at: formatIso(), merge_commit: commit }
  upsertRecord(manifest, next)
  writeManifest(mainRoot, manifest)
  return { ...next, ahead, gates }
}
