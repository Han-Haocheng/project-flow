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
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { writeJsonAtomic } from './atomic.mjs'
import { resolveProjectRoot } from './store/git-root.mjs'
import { FlowError, formatIso, isPlainObject } from './util.mjs'

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
const TERMINAL_TASK_STATUSES = new Set(['done', 'archived', 'cancelled'])
const MANIFEST_REL = '.agents/flow/worktrees.json'
const WORKTREES_DIR = '.worktrees'
export const WORKTREE_STATUSES = Object.freeze(['active', 'merged', 'removed'])

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  return {
    status: result.status,
    stdout: String(result.stdout ?? '').trim(),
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

function normalizeName(name) {
  const value = String(name ?? '').trim()
  if (NAME_RE.test(value) === false) {
    throw new FlowError('invalid', 'worktree name 只允许小写字母/数字/连字符（2..41 字符）：' + JSON.stringify(value))
  }
  return value
}

/** manifest 里的线命名开关：默认 task（一卡一树），可选 scope（role-scope）。 */
export function worktreeNaming(root) {
  try {
    return readManifest(resolveMainRoot(root)).config?.naming === 'scope' ? 'scope' : 'task'
  } catch {
    return 'task'
  }
}

/**
 * 线名：默认一卡一树（task.id 小写）；scope 模式下按 (role, scope) 命名，
 * 与 dispatch.scoped / merge builder 的复用键对齐（同 role+scope 共线）。
 */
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

function taskStatuses(mainRoot) {
  const dir = join(mainRoot, '.agents', 'tasks')
  const map = new Map()
  if (existsSync(dir) === false) return map
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.json') === false) continue
    try {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (record !== null && typeof record === 'object' && typeof record.id === 'string') map.set(record.id, record.status ?? '')
    } catch {
      // 坏记录不影响清单
    }
  }
  return map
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
  if (!isPlainObject(raw.config)) raw.config = {}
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
  if (existing !== null && existing.status === 'active' && existsSync(existing.path)) {
    return { ...existing, reused: true }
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
  const clean = git(mainRoot, ['status', '--porcelain'])
  failGit(mainRoot, ['status'], clean)
  if (clean.stdout !== '') {
    throw new FlowError('invalid', '主工作区有未提交改动，建线前先收口：\n  ' + clean.stdout.split('\n').slice(0, 8).join('\n  '))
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

export function listWorktrees(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const manifest = readManifest(mainRoot)
  const live = new Map(liveWorktrees(mainRoot).map((item) => [item.branch, item]))
  const statuses = taskStatuses(mainRoot)
  const items = manifest.worktrees.map((record) => {
    const branch = live.get(record.branch)
    const status = record.card !== '' ? statuses.get(record.card) ?? '' : ''
    return {
      ...record,
      taskStatus: status,
      present: branch !== undefined && existsSync(record.path),
      ahead: record.status === 'active' ? aheadCount(mainRoot, record.branch) : 0,
      dirty: branch !== undefined ? git(record.path, ['status', '--porcelain']).stdout !== '' : false,
    }
  })
  if (options.stale !== true) return items
  return items.filter((item) => item.status === 'active' && TERMINAL_TASK_STATUSES.has(item.taskStatus))
}

/**
 * 回收：只清理「已经不值得保留」的线——卡已 done/archived/cancelled 且分支无新提交（ahead=0），
 * 或已合流（status=merged）。跳过有未提交改动、ahead>0、非 active 的线；幂等。
 */
export function gcWorktrees(root, options = {}) {
  const mainRoot = assertMainRoot(root)
  const dryRun = options.dryRun === true
  const items = listWorktrees(root)
  const candidates = items.filter((item) => item.status === 'active' && item.present)
  const plan = []
  for (const item of candidates) {
    if (item.dirty) {
      plan.push({ ...item, removable: false, reason: 'dirty' })
      continue
    }
    if (item.ahead > 0) {
      plan.push({ ...item, removable: false, reason: 'ahead' })
      continue
    }
    if (TERMINAL_TASK_STATUSES.has(item.taskStatus) === false) {
      plan.push({ ...item, removable: false, reason: 'task-active' })
      continue
    }
    plan.push({ ...item, removable: true, reason: 'task-done' })
  }
  for (const item of items) {
    if (item.status === 'merged' && item.present) {
      plan.push({ ...item, removable: true, reason: 'merged' })
    }
  }
  if (dryRun) return plan
  const removed = []
  for (const item of plan) {
    if (item.removable !== true) continue
    try {
      removeWorktree(root, { name: item.name, force: false, deleteBranch: item.status === 'merged' })
      removed.push({ name: item.name, reason: item.reason, removed: true })
    } catch (error) {
      removed.push({ name: item.name, reason: item.reason, removed: false, error: error?.message || String(error) })
    }
  }
  return removed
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
    const dirty = git(record.path, ['status', '--porcelain']).stdout !== ''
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
  const cli = join(mainRoot, 'bin', 'flow.mjs')
  if (existsSync(cli) === false) {
    return { label: 'flow ' + args.join(' '), code: 0, ok: true, skipped: true, detail: '找不到 bin/flow.mjs，跳过' }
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
