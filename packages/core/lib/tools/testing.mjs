// T-20261114144117-02：两个窄工具——run_tests 与 git_read。
// 只做白名单操作：spawn 数组参数（不拼 shell）、路径 realpath + test/ containment、固定超时/截断。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const TIMEOUT_MS = 120_000
const TAIL_LIMIT = 4000

function renderResult(name, value) {
  if (value !== null && typeof value === 'object' && value.ok === false) return [{ type: 'text', text: `${name} 失败：` + '执行失败' }]
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function tailOf(result) {
  const text = String(result.stdout ?? '') + (result.stderr ? '\n' + String(result.stderr) : '')
  return text.length <= TAIL_LIMIT ? text : text.slice(-TAIL_LIMIT)
}

function rootOf(args, exec) {
  const requested = typeof args?.root === 'string' && args.root.trim() !== '' ? args.root : ''
  if (requested !== '') return path.resolve(requested)
  const session = exec !== null && exec !== undefined && exec.agent !== undefined ? exec.agent.session : undefined
  return path.resolve(session !== null && session !== undefined && typeof session.cwd === 'string' ? session.cwd : process.cwd())
}

function testTarget(root, requested) {
  const base = fs.realpathSync(path.join(root, 'test'))
  if (requested === undefined || requested === '') return { base, target: base, arg: 'test/' }
  if (typeof requested !== 'string' || requested.trim() === '') throw new Error('run_tests: path must be a relative path inside test/')
  if (path.isAbsolute(requested)) throw new Error('run_tests: absolute paths are not allowed')
  const candidate = path.resolve(root, requested)
  const prefix = base.endsWith(path.sep) ? base : base + path.sep
  if (candidate !== base && candidate.startsWith(prefix) === false) {
    throw new Error('run_tests: path escapes test/ (resolved outside test)')
  }
  const real = fs.realpathSync(candidate)
  if (real !== base && real.startsWith(prefix) === false) throw new Error('run_tests: path escapes test/ (realpath outside test)')
  if (fs.statSync(real).isFile() === false) throw new Error('run_tests: path must be a file inside test/')
  return { base, target: real, arg: path.relative(root, real) }
}

export function buildRunTestsTool() {
  return {
    name: 'run_tests',
    description: 'Run node --test for test/ (optionally one file inside test/). Paths are resolved with realpath and must stay under test/. No shell; output tail is capped.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Optional relative path under test/, e.g. test/t-2025.test.mjs' }, root: { type: 'string' } },
      required: [],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: TIMEOUT_MS,
    output: { schema: { type: 'object' }, render: (args, value) => renderResult('run_tests', value) },
    async execute(args, exec) {
      const root = rootOf(args, exec)
      const { arg } = testTarget(root, typeof args?.path === 'string' ? args.path : '')
      const result = spawnSync(process.execPath, ['--test', arg], { cwd: root, timeout: TIMEOUT_MS, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
      return { ok: result.status === 0, exitCode: result.status, tail: tailOf(result) }
    },
  }
}

const GIT_ACTIONS = {
  status: new Set(['--short', '--porcelain', '--branch', '-s']),
  diff: new Set(['--stat', '--name-only', '--cached', '--staged', '--', 'HEAD']),
  log: new Set(['--oneline', '-n', '--max-count']),
}

function validateGitArgs(action, args) {
  if (Array.isArray(args) === false) throw new Error('git_read: args must be an array')
  const allowed = GIT_ACTIONS[action]
  if (allowed === undefined) throw new Error('git_read: action must be status|diff|log')
  for (const arg of args) {
    if (typeof arg !== 'string' || arg === '') throw new Error('git_read: args must be non-empty strings')
    if (allowed.has(arg)) continue
    if (/^\d{1,3}$/.test(arg) && (action === 'log' || action === 'diff')) continue
    throw new Error('git_read: argument not allowed for ' + action + ': ' + JSON.stringify(arg))
  }
}

export function buildGitReadTool() {
  return {
    name: 'git_read',
    description: 'Read-only git: status/diff/log with a strict argument whitelist. Never runs write commands.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log'] },
        args: { type: 'array', items: { type: 'string' } },
        root: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 30_000,
    output: { schema: { type: 'object' }, render: (args, value) => renderResult('git_read', value) },
    async execute(args, exec) {
      const root = rootOf(args, exec)
      const action = String(args?.action ?? '')
      validateGitArgs(action, Array.isArray(args?.args) ? args.args : [])
      const result = spawnSync('git', [action, ...(args.args ?? [])], { cwd: root, timeout: 30_000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
      return { ok: result.status === 0, exitCode: result.status, tail: tailOf(result) }
    },
  }
}
