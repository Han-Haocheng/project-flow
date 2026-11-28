// mode=simple：卡文件是索引，git 是唯一真相（T-simple）。不引入 stage/claim/receipt。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { FlowError, formatIso } from '../util.mjs'
import { writeJsonAtomic } from '../atomic.mjs'
import { newWorktree, resolveMainRoot, removeWorktree } from '../worktree.mjs'

export const CARDS_REL = '.agents/cards'
const LOCK_REL = '.agents/flow/merge.lock'

function cardPath(root, id) {
  return path.join(root, CARDS_REL, id + '.md')
}

function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' }
}

function newId() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const ms = String(now.getMilliseconds()).padStart(3, '0')
  return 'T-' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + '-' + ms
}

function yamlValue(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').trim()
}

export function renderCard(card) {
  const lines = [
    '---',
    'id: ' + card.id,
    'title: ' + yamlValue(card.title),
    'created: ' + card.created,
    'goal: ' + yamlValue(card.goal),
    'acceptance: ' + yamlValue(card.acceptance),
    // T-20261116-card-schema：与 flow_task 同名字段（scope/analysis/review）。
    'scope: ' + JSON.stringify(card.scope ?? { read: [], write: [], deny: [], reason: '' }),
    'analysis: ' + JSON.stringify(card.analysis ?? []),
    'review: ' + JSON.stringify(card.review ?? []),
    'evidence: ' + yamlValue(card.evidence),
    'sha: ' + (card.sha ?? ''),
    'merged_at: ' + (card.merged_at ?? ''),
    'branch: ' + (card.branch ?? ''),
    'worktree: ' + (card.worktree ?? ''),
    '---',
    '',
    '# ' + card.title,
    '',
    '## 目标',
    '',
    card.goal || '（待补）',
    '',
    '## 验收',
    '',
    card.acceptance || '（待补）',
    '',
    '## 证据',
    '',
    card.evidence || '（待补）',
    '',
    '## 分析结果',
    '',
    '（append-only；由 `flow task analysis set` 追加）',
    '',
    '## 审查结果',
    '',
    '（append-only；由 `flow task review set` 追加，author 不得是实现者）',
    '',
  ]
  return lines.join('\n')
}

export function parseCard(text) {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (match === null) throw new FlowError('invalid', '卡文件缺少 front matter')
  const fields = {}
  for (const line of match[1].split('\n')) {
    const at = line.indexOf(':')
    if (at < 0) continue
    fields[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return fields
}

export function readCard(root, id) {
  const file = cardPath(root, id)
  if (fs.existsSync(file) === false) throw new FlowError('not-found', '卡不存在：' + id)
  return { ...parseCard(fs.readFileSync(file, 'utf8')), file }
}

export function writeCard(root, card) {
  fs.mkdirSync(path.join(root, CARDS_REL), { recursive: true })
  const text = renderCard(card)
  fs.writeFileSync(cardPath(root, card.id), text, 'utf8')
  return { ...card, file: cardPath(root, card.id) }
}

/** 状态完全由 git 推导：无 sha=进行中；sha 已进 main=已完成；分支在但未合=待合流。 */
export function deriveState(root, card) {
  const mainRoot = resolveMainRoot(root)
  if (typeof card.sha === 'string' && card.sha !== '') {
    const ancestor = git(mainRoot, ['merge-base', '--is-ancestor', card.sha, 'main'])
    if (ancestor.status === 0) return 'done'
  }
  if (typeof card.branch === 'string' && card.branch !== '') {
    const exists = git(mainRoot, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + card.branch])
    if (exists.status === 0) {
      const ahead = git(mainRoot, ['rev-list', '--count', 'main..' + card.branch])
      if (ahead.status === 0 && Number(ahead.out.trim()) > 0) return 'pending-merge'
    }
  }
  return 'active'
}

export function listCards(root) {
  const dir = path.join(root, CARDS_REL)
  if (fs.existsSync(dir) === false) return []
  return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).sort().map((name) => {
    const card = { ...parseCard(fs.readFileSync(path.join(dir, name), 'utf8')) }
    card.state = deriveState(root, card)
    return card
  })
}

/** 模式：flow.json 的 mode，缺省 simple；非法值按 full 保持可诊断。 */
export function modeOf(root) {
  try {
    const file = path.join(root, '.agents/flow/flow.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (raw.flowMode === 'simple' || raw.flowMode === 'full') return raw.flowMode
    // 兼容旧键（且避免与契约既有的 actor mode 冲突）。
    if (raw.mode === 'simple' || raw.mode === 'full') return raw.mode
    // 未显式设置：有卡（用过 flow new）即 simple；纯 full 旧台账保持 full 兼容。
    return fs.existsSync(path.join(root, CARDS_REL)) ? 'simple' : 'full'
  } catch {
    return fs.existsSync(path.join(root, CARDS_REL)) ? 'simple' : 'full'
  }
}

export function writeMode(root, mode) {
  if (mode !== 'simple' && mode !== 'full') throw new FlowError('usage', 'mode 只接受 simple | full')
  const file = path.join(root, '.agents/flow/flow.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  /* D8：走 store 的原子写（temp+fsync+rename），不再裸 writeFileSync。 */
  const next = { ...raw, flowMode: mode }
  if (next.mode === 'simple' || next.mode === 'full') delete next.mode
  writeJsonAtomic(file, next)
  return { mode }
}

export function createCard(root, input) {
  const mainRoot = resolveMainRoot(root)
  const id = newId()
  const card = { id, title: String(input.title ?? '').trim(), created: formatIso(new Date()), goal: input.goal ?? '', acceptance: input.acceptance ?? '', evidence: '', sha: '', merged_at: '', branch: 'card/' + id, worktree: '' }
  if (card.title === '') throw new FlowError('usage', '用法: flow new <title> [--goal <text>] [--acceptance <text>]')
  const record = newWorktree(mainRoot, { name: id.toLowerCase(), base: 'main' })
  card.branch = record.branch
  card.worktree = record.path
  return writeCard(mainRoot, card)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

function recoverStaleLock(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim()
    const parts = raw.split(/\s+/)
    const pid = Number(parts[0])
    const at = Date.parse(parts[parts.length - 1])
    const stale = pidAlive(pid) === false || (Number.isFinite(at) && Date.now() - at > 30 * 60 * 1000)
    if (stale) { fs.unlinkSync(file); return true }
  } catch { /* 无锁或坏锁 */ }
  return false
}

function withLock(root, fn, options = {}) {
  const file = path.join(root, LOCK_REL)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (options.forceUnlock === true) { try { fs.unlinkSync(file) } catch { /* noop */ } }
  if (fs.existsSync(file) === true && recoverStaleLock(file) === false) {
    throw new FlowError('conflict', '另一张卡的 flow done 正在合并（merge.lock），请稍后重试或 --force-unlock')
  }
  let fd
  try {
    fd = fs.openSync(file, 'wx')
    fs.writeFileSync(fd, String(process.pid) + ' ' + formatIso(new Date()) + '\n')
  } catch {
    throw new FlowError('conflict', '另一张卡的 flow done 正在合并（merge.lock），请稍后重试')
  }
  try { return fn() } finally {
    try { fs.closeSync(fd) } catch { /* noop */ }
    try { fs.unlinkSync(file) } catch { /* noop */ }
  }
}

export function doneCard(root, id, options = {}) {
  const mainRoot = resolveMainRoot(root)
  const card = readCard(mainRoot, id)
  const worktree = card.worktree !== '' ? card.worktree : path.join(mainRoot, '.worktrees', id.toLowerCase())
  if (fs.existsSync(worktree) === false) throw new FlowError('not-found', 'worktree 不存在：' + worktree)
  return withLock(mainRoot, () => {
    const rebase = git(worktree, ['rebase', 'main'])
    if (rebase.status !== 0) {
      git(worktree, ['rebase', '--abort'])
      throw new FlowError('conflict', 'rebase 到 main 失败，已 abort：' + rebase.err.trim())
    }
    const diffCheck = git(worktree, ['diff', '--check', 'main...HEAD'])
    if (diffCheck.status !== 0) throw new FlowError('check-failed', 'git diff --check 未通过：' + diffCheck.out.trim())
    let command = options.testCmd
    if (command === undefined) {
      if (fs.existsSync(path.join(worktree, 'test')) === false) {
        throw new FlowError('usage', '未找到测试目录 test/（CLI 可用 --test-cmd 覆盖；工具面固定默认测试命令）')
      }
      command = 'node --test test/'
    }
    const test = spawnSync('/bin/sh', ['-c', command], { cwd: worktree, encoding: 'utf8', timeout: options.timeoutMs ?? 600000 })
    if (test.status !== 0) throw new FlowError('check-failed', '测试失败，已中止（主线未变）：' + String(test.stderr || test.stdout).slice(-1500))
    const before = git(mainRoot, ['rev-parse', 'main']).out.trim()
    const merge = git(mainRoot, ['merge', '--no-ff', card.branch, '-m', 'merge(card): ' + id + ' ' + card.title])
    if (merge.status !== 0) {
      git(mainRoot, ['merge', '--abort'])
      throw new FlowError('conflict', '合并失败，已 abort（主线未变）：' + merge.err.trim())
    }
    git(mainRoot, ['rebase', '--abort'])
    const sha = git(mainRoot, ['rev-parse', 'HEAD']).out.trim()
    const updated = writeCard(mainRoot, { ...card, sha, merged_at: formatIso(new Date()) })
    if (options.keep !== true) {
      try { removeWorktree(mainRoot, { name: id.toLowerCase(), deleteBranch: false }) } catch { /* 保留现场 */ }
    }
    return { ...updated, before, sha, state: 'done' }
  }, { forceUnlock: options.forceUnlock })
}
