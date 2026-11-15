// T-20261115111549：工具调用自动留痕（与宿主 session 事件同一份埋点，不另造第二套）。
// 只记工具名/agent/会话/参数 key 与长度/状态/耗时/错误码；不记参数内容、不记密钥。

import fs from 'node:fs'
import path from 'node:path'

import { isPlainObject } from '../util.mjs'

export const TRACE_REL = '.agents/flow/tool-trace.jsonl'
const MAX_BYTES = 5 * 1024 * 1024

function enabled() {
  return process.env.FLOW_TOOL_TRACE !== '0'
}

function traceFile(root) {
  return path.join(root, TRACE_REL)
}

function debugEnabled() {
  return process.env.FLOW_TRACE_DEBUG === '1'
}

/** 宿主事件取证：FLOW_TRACE_DEBUG=1 时把实际事件名/形状写到 trace-debug.jsonl。 */
function appendTraceDebug(root, record) {
  if (debugEnabled() === false || typeof root !== 'string' || root === '') return
  try {
    const file = path.join(root, '.agents', 'flow', 'trace-debug.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
  } catch {
    // 取证失败不影响主流程
  }
}

/** 会话事件不一定带 cwd；按 session.cwd → workingDirectory 服务 → process.cwd 依次回落。 */
function rootForEvent(ctx, session) {
  const headerCwd = session !== null && session !== undefined && isPlainObject(session.header) && typeof session.header.cwd === 'string' ? session.header.cwd : ''
  if (headerCwd !== '') return headerCwd
  if (session !== null && session !== undefined && typeof session.cwd === 'string' && session.cwd !== '') return session.cwd
  try {
    const ws = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    const root = ws !== null && ws !== undefined && typeof ws.get === 'function' ? ws.get() : undefined
    if (typeof root === 'string' && root !== '') return root
  } catch {
    // fall through
  }
  /* 根不可判定时返回空串：调用方必须跳过，绝不静默写到 process.cwd()/HOME。 */
  return ''
}

function argSummary(args) {
  /* 真实载荷：tool/call.data.arguments 是 JSON 字符串；解析失败只留总长度，不记内容。 */
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return { keys: [], lengths: { raw: args.length } } }
  }
  if (isPlainObject(args) === false) return { keys: [], lengths: {} }
  const keys = Object.keys(args).sort()
  const lengths = {}
  for (const key of keys) {
    try {
      lengths[key] = JSON.stringify(args[key]).length
    } catch {
      lengths[key] = -1
    }
  }
  return { keys, lengths }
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
    return true
  } catch {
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

/** 注册 session/event 监听：tool/call 记开始，tool/result 落一条。 */
export function registerToolTrace(ctx) {
  if (enabled() === false) return
  try {
    if (typeof ctx.on !== 'function') return
    const pending = new Map()
    ctx.effect(() => {
      const dispose = ctx.on('session/event', (session, event) => {
        try {
          if (isPlainObject(event) === false || typeof event.type !== 'string') return
          const data = isPlainObject(event.data) ? event.data : null
          const debugRoot = rootForEvent(ctx, session)
          if (debugRoot === '') return
          appendTraceDebug(debugRoot, {
            at: new Date().toISOString(),
            type: event.type,
            keys: Object.keys(event).sort(),
            dataKeys: data === null ? [] : Object.keys(data).sort(),
            root: debugRoot,
            sessionCwd: session !== null && session !== undefined ? session.header?.cwd ?? session.cwd ?? null : null,
          })
          if (data === null) return
          const sid = session !== null && session !== undefined && typeof session.id === 'string' ? session.id : ''
          if (event.type === 'tool/call') {
            const key = sid + '|' + String(data.callId ?? data.toolCallId ?? '')
            pending.set(key, { at: Date.now(), name: typeof data.name === 'string' ? data.name : '?', args: argSummary(data.arguments) })
            return
          }
          if (event.type !== 'tool/result') return
          /* 真实载荷：tool/result.data.message.toolCallId；没有 message.callId。 */
          const callId = isPlainObject(data.message) && typeof data.message.toolCallId === 'string' ? data.message.toolCallId : (isPlainObject(data.message) && typeof data.message.callId === 'string' ? data.message.callId : '')
          const key = sid + '|' + callId
          const started = pending.get(key) ?? null
          pending.delete(key)
          const root = rootForEvent(ctx, session)
          if (root === '') return
          const failed = data.message?.isError === true || isPlainObject(data.error)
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
