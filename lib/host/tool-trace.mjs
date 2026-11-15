// T-20261115111549 / T-20261115194806：工具调用自动留痕（与宿主 session 事件同一份埋点，不另造第二套）。
// 只记工具名/agent/会话/参数 key 与长度/状态/耗时/错误码；不记参数内容、不记密钥。
//
// 2026-11-15 真机取证（本会话日志，31 条 tool/call + 30 条 tool/result）：
// - tool/call.data.arguments 是 **JSON 字符串**（不是对象）；
// - tool/result 的 callId 在 data.message.toolCallId（其次 message.source.callId），
//   没有 data.message.callId —— 旧实现按 message.callId 配对，真机 100% 失配；
// - 会话根的可靠证据是 data.cwd（working-directory/change）或 session.cwd；
//   进程 cwd/$HOME 不是项目根，不可作回落（旧实现因此把 826 条写进 $HOME）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveHeartbeatWorkspace } from '../heartbeats/records.mjs'
import { isPlainObject } from '../util.mjs'

export const TRACE_REL = '.agents/flow/tool-trace.jsonl'
export const TRACE_DEBUG_REL = '.agents/flow/trace-debug.jsonl'
const MAX_BYTES = 5 * 1024 * 1024
/** FLOW_TRACE_DEBUG 只记前 20 条事件，避免把整场会话事件灌成第二个日志。 */
const DEBUG_MAX_EVENTS = 20

const stats = { debugEvents: 0, rootSkips: 0, written: 0, dropped: 0 }

/** 观察者可自证：debug 写了几条、因根不可判定跳过了几次。 */
export function traceDiagnostics() {
  return { ...stats }
}

function enabled() {
  return process.env.FLOW_TOOL_TRACE !== '0'
}

function traceFile(root) {
  return path.join(root, TRACE_REL)
}

function debugEnabled() {
  if (process.env.FLOW_TRACE_DEBUG !== '1') {
    // 关闭 debug 即重置计数：下一次开启重新从 0 计，测试与真机都可预期。
    stats.debugEvents = 0
    return false
  }
  return true
}

/** 宿主事件取证：FLOW_TRACE_DEBUG=1 时只把前 20 条事件的 type/dataKeys 写到 trace-debug.jsonl。 */
function appendTraceDebug(root, record) {
  if (debugEnabled() === false || typeof root !== 'string' || root === '') return false
  if (stats.debugEvents >= DEBUG_MAX_EVENTS) return false
  stats.debugEvents += 1
  try {
    const file = path.join(root, TRACE_DEBUG_REL)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
    return true
  } catch {
    // 取证失败不影响主流程
    return false
  }
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** 宿主的 workspace 服务根；没有/抛错就当作没有证据。 */
function workspaceRoot(ctx) {
  try {
    const ws = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    const root = ws !== null && ws !== undefined && typeof ws.get === 'function' ? ws.get() : undefined
    if (nonEmptyText(root)) return root
  } catch {
    // fall through
  }
  return ''
}

function isUndecidableRoot(root) {
  const abs = path.resolve(root)
  if (abs === path.parse(abs).root) return true
  try {
    if (abs === path.resolve(os.homedir())) return true
  } catch {
    // ignore
  }
  return false
}

/**
 * 会话事件的写入根。
 *
 * 证据顺序：session.cwd → 本会话最近的 working-directory/change cwd → workspace 服务。
 * 取到后按台账同一规则重定向到项目主工作区（linked worktree 也写主树）。
 * 根为空、文件系统根或 $HOME 一律判为「不可判定」，返回 '' —— 跳过并记账，
 * 绝不静默落到进程 cwd（那是旧缺陷：826 条写进了 $HOME）。
 */
export function resolveTraceRoot(ctx, candidate) {
  const evidence = nonEmptyText(candidate) ? candidate : workspaceRoot(ctx)
  if (nonEmptyText(evidence) === false) return ''
  let root = evidence
  try {
    const resolved = resolveHeartbeatWorkspace(root)
    if (isPlainObject(resolved) && nonEmptyText(resolved.root)) root = resolved.root
  } catch {
    // 用证据原值
  }
  if (isUndecidableRoot(root)) return ''
  return root
}

function parseArguments(args) {
  if (typeof args !== 'string') return isPlainObject(args) ? args : null
  try {
    const parsed = JSON.parse(args)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 参数摘要：key 列表 + 每个值的 JSON 长度；不记内容。字符串载荷先解析，解析失败退化为 {raw:len}。 */
export function argSummary(args) {
  const input = parseArguments(args)
  if (input === null) {
    if (typeof args === 'string') return { raw: args.length }
    return { keys: [], lengths: {} }
  }
  const keys = Object.keys(input).sort()
  const lengths = {}
  for (const key of keys) {
    try {
      lengths[key] = JSON.stringify(input[key]).length
    } catch {
      lengths[key] = -1
    }
  }
  return { keys, lengths }
}

/** tool/result 的配对键：真机优先 message.toolCallId，其次 message.source.callId，再兼容 message.callId。 */
export function resultCallId(data) {
  const message = isPlainObject(data) && isPlainObject(data.message) ? data.message : null
  if (message !== null) {
    if (nonEmptyText(message.toolCallId)) return message.toolCallId
    const source = isPlainObject(message.source) ? message.source : null
    if (source !== null && nonEmptyText(source.callId)) return source.callId
    if (nonEmptyText(message.callId)) return message.callId
  }
  if (isPlainObject(data) && nonEmptyText(data.callId)) return data.callId
  return ''
}

/** 追加一条；超过 5MB 先轮转为 .1。 */
export function appendToolTrace(root, record) {
  if (enabled() === false) return false
  try {
    const file = traceFile(root)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1')
    } catch {
      // 首次写入
    }
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
    stats.written += 1
    return true
  } catch {
    stats.dropped += 1
    return false
  }
}

/** 读全部（含轮转文件）。 */
export function readToolTrace(root) {
  const out = []
  for (const name of ['tool-trace.jsonl.1', 'tool-trace.jsonl']) {
    const file = path.join(root, '.agents', 'flow', name)
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
      }
    } catch {
      // 不存在
    }
  }
  return out
}

/** 按工具/agent 汇总次数与失败率；sinceMs 为毫秒时间窗。 */
export function summarizeToolTrace(root, options = {}) {
  const since = Number.isFinite(options.sinceMs) ? Date.now() - options.sinceMs : null
  const rows = readToolTrace(root).filter((row) => since === null || Date.parse(row.at ?? '') >= since)
  const byTool = new Map()
  const byAgent = new Map()
  const bump = (map, key, failed) => {
    const cur = map.get(key) ?? { key, count: 0, failed: 0 }
    cur.count += 1
    if (failed) cur.failed += 1
    map.set(key, cur)
  }
  for (const row of rows) {
    const failed = row.status === 'error'
    bump(byTool, String(row.tool ?? '?'), failed)
    bump(byAgent, String(row.agent ?? '?'), failed)
  }
  const finish = (map) => [...map.values()].map((item) => ({ ...item, failureRate: item.count === 0 ? 0 : item.failed / item.count }))
  return { total: rows.length, tools: finish(byTool), agents: finish(byAgent) }
}

/** 根不可判定的记账：只 warn 一次，不写任何文件（尤其不写进程 cwd）。 */
let rootSkipWarned = false
function noteRootSkip(ctx) {
  stats.rootSkips += 1
  if (rootSkipWarned === true) return
  rootSkipWarned = true
  try {
    ctx?.logger?.warn?.('project-flow: tool trace skipped — 会话根不可判定（无 session.cwd / working-directory 事件 / workspace 服务，或根是 $HOME）')
  } catch {
    // 记账失败不影响主流程
  }
}

/** 注册 session/event 监听：tool/call 记开始，tool/result 落一条。 */
export function registerToolTrace(ctx) {
  if (enabled() === false) return
  try {
    if (typeof ctx.on !== 'function') return
    const pending = new Map()
    const sessionCwds = new Map()
    ctx.effect(() => {
      const dispose = ctx.on('session/event', (session, event) => {
        try {
          if (isPlainObject(event) === false || typeof event.type !== 'string') return
          const data = isPlainObject(event.data) ? event.data : null
          // 宿主可能传 class 实例而不是字面对象：只要求是对象，不要求 plain。
          const sessionObject = session !== null && typeof session === 'object' ? session : null
          const sid = sessionObject !== null && typeof sessionObject.id === 'string' ? sessionObject.id : ''
          const sessionCwd = sessionObject !== null && nonEmptyText(sessionObject.cwd) ? sessionObject.cwd : ''
          const eventCwd = data !== null && nonEmptyText(data.cwd) ? data.cwd : ''
          if (event.type === 'working-directory/change' && eventCwd !== '') sessionCwds.set(sid, eventCwd)
          const candidate = sessionCwd !== '' ? sessionCwd : (sessionCwds.get(sid) ?? '')
          const root = resolveTraceRoot(ctx, candidate)
          appendTraceDebug(root, {
            at: new Date().toISOString(),
            type: event.type,
            keys: Object.keys(event).sort(),
            dataKeys: data === null ? [] : Object.keys(data).sort(),
            root,
            sessionCwd: sessionCwd === '' ? null : sessionCwd,
          })
          if (root === '') {
            noteRootSkip(ctx)
            return
          }
          if (data === null) return
          if (event.type === 'tool/call') {
            const callId = typeof data.callId === 'string' ? data.callId : ''
            pending.set(sid + '|' + callId, {
              at: Date.now(),
              name: typeof data.name === 'string' ? data.name : '?',
              args: argSummary(data.arguments),
            })
            return
          }
          if (event.type !== 'tool/result') return
          const callId = resultCallId(data)
          const key = sid + '|' + callId
          const started = pending.get(key) ?? null
          pending.delete(key)
          const message = isPlainObject(data.message) ? data.message : null
          const failed = (message !== null && message.isError === true) || isPlainObject(data.error)
          const code = isPlainObject(data.error) && typeof data.error.code === 'string'
            ? data.error.code
            : isPlainObject(data.error) && typeof data.error.name === 'string' ? data.error.name : ''
          appendToolTrace(root, {
            at: new Date().toISOString(),
            tool: started?.name ?? '?',
            agent: sid,
            session: sid,
            args: started?.args ?? { keys: [], lengths: {} },
            status: failed ? 'error' : 'ok',
            durationMs: started === null ? null : Date.now() - started.at,
            ...(code === '' ? {} : { errorCode: code }),
          })
        } catch {
          // 观察者不得影响宿主
        }
      })
      return () => { if (typeof dispose === 'function') dispose() }
    })
  } catch {
    // 宿主无事件能力时静默降级
  }
}
