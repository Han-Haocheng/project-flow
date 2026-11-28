// T-20261115111549 / T-20261115194806：工具调用 trace 与 summary。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { initProject } from '../packages/core/lib/core.mjs'
import {
  appendToolTrace,
  argSummary,
  readToolTrace,
  registerToolTrace,
  resolveTraceRoot,
  resultCallId,
  summarizeToolTrace,
  traceDiagnostics,
  TRACE_DEBUG_REL,
  TRACE_REL,
} from '../packages/core/lib/tool-trace.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-trace-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'trace-' + label, noGates: true })
  return root
}

/**
 * 真机样本：2026-11-15 本会话日志（seq 24 / 27）逐字抠出，只截短了 content。
 * 关键形态：call.arguments 是 JSON **字符串**；result 的 callId 只在
 * data.message.toolCallId 与 data.message.source.callId —— 没有 message.callId。
 */
const REAL_CALL = {
  type: 'tool/call',
  seq: 24,
  time: 1794745595888,
  data: {
    turn: 1,
    step: 1,
    callId: 'call_00_50kjicsfk0v75fh8613swqoy',
    name: 'bash',
    arguments: '{"command":"git status --porcelain=v1 && git branch --show-current","description":"git status/log in worktree"}',
  },
}
const REAL_RESULT = {
  type: 'tool/result',
  seq: 27,
  time: 1794745596187,
  data: {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId: 'call_00_50kjicsfk0v75fh8613swqoy' },
      toolCallId: 'call_00_50kjicsfk0v75fh8613swqoy',
      content: [{ type: 'text', text: ' M CONTRACT.md' }],
      isError: false,
      id: 'msg_1',
    },
    meta: { durationMs: 299 },
  },
}
const REAL_FLOW_CALL = {
  type: 'tool/call',
  data: { turn: 1, step: 2, callId: 'call_00_flow0001', name: 'flow_task', arguments: '{"action":"show","id":"T-1"}' },
}
const REAL_FLOW_RESULT = {
  type: 'tool/result',
  data: {
    turn: 1,
    step: 2,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId: 'call_00_flow0001' },
      toolCallId: 'call_00_flow0001',
      content: [{ type: 'text', text: '{"ok":true}' }],
      isError: false,
      id: 'msg_2',
    },
  },
}

function ctxDouble(root, { sessionCwd = '', logger } = {}) {
  const handlers = new Map()
  return {
    handlers,
    ctx: {
      on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
      effect(fn) { return fn() },
      get(name) { return name === 'workingDirectory' && root !== undefined ? { get: () => root } : undefined },
      ...(logger === undefined ? {} : { logger }),
    },
    emit(session) { return handlers.get('session/event') },
    session: sessionCwd === '' ? { id: 's1' } : { id: 's1', cwd: sessionCwd },
  }
}

test('trace：只记参数 key/长度，summary 按工具/agent 统计失败率', () => {
  const root = fresh('summary')
  const at = new Date().toISOString()
  appendToolTrace(root, { at, tool: 'read', agent: 'a', session: 'a', args: { keys: ['path'], lengths: { path: 8 } }, status: 'ok', durationMs: 3 })
  appendToolTrace(root, { at, tool: 'read', agent: 'a', session: 'a', args: { keys: ['path'], lengths: { path: 8 } }, status: 'error', durationMs: 1, errorCode: 'ENOENT' })
  appendToolTrace(root, { at, tool: 'bash', agent: 'b', session: 'b', args: { keys: ['command'], lengths: { command: 12 } }, status: 'ok', durationMs: 5 })
  const rows = readToolTrace(root)
  assert.equal(rows.length, 3)
  assert.deepEqual(Object.keys(rows[0]).sort(), ['agent', 'args', 'at', 'durationMs', 'session', 'status', 'tool'])
  assert.equal(JSON.stringify(rows).includes('"content"'), false, '不得记录参数内容')
  const summary = summarizeToolTrace(root, { sinceMs: 24 * 3600 * 1000 })
  assert.equal(summary.total, 3)
  const readRow = summary.tools.find((row) => row.key === 'read')
  assert.equal(readRow.count, 2)
  assert.equal(readRow.failed, 1)
  assert.equal(readRow.failureRate, 0.5)
})

test('trace：FLOW_TOOL_TRACE=0 关闭；超过 5MB 轮转', () => {
  const root = fresh('rotate')
  const file = path.join(root, TRACE_REL)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'x'.repeat(5 * 1024 * 1024 + 1))
  const at = new Date().toISOString()
  appendToolTrace(root, { at, tool: 't', agent: 'a', session: 'a', args: { keys: [], lengths: {} }, status: 'ok' })
  assert.equal(fs.existsSync(file + '.1'), true, '超过 5MB 必须轮转')
  process.env.FLOW_TOOL_TRACE = '0'
  try { assert.equal(appendToolTrace(root, { at, tool: 't', agent: 'a', session: 'a', args: { keys: [], lengths: {} }, status: 'ok' }), false) } finally { delete process.env.FLOW_TOOL_TRACE }
})

test('argSummary：真机 JSON 字符串解析成 keys；解析失败退化为 {raw:len}；对象仍兼容', () => {
  assert.deepEqual(argSummary(REAL_CALL.data.arguments).keys, ['command', 'description'])
  assert.equal(argSummary(REAL_CALL.data.arguments).lengths.command > 0, true)
  assert.deepEqual(argSummary('not-json'), { raw: 8 })
  assert.deepEqual(argSummary('null'), { raw: 4 })
  assert.deepEqual(argSummary({ path: 'x' }).keys, ['path'])
  assert.deepEqual(argSummary(undefined), { keys: [], lengths: {} })
})

test('resultCallId：真机载荷优先 message.toolCallId，其次 source.callId，再兼容 message.callId', () => {
  assert.equal(resultCallId(REAL_RESULT.data), 'call_00_50kjicsfk0v75fh8613swqoy')
  assert.equal(resultCallId({ message: { source: { callId: 'c_src' } } }), 'c_src')
  assert.equal(resultCallId({ message: { callId: 'c_legacy' } }), 'c_legacy')
  assert.equal(resultCallId({ message: {} }), '')
})

test('registerToolTrace：真机 tool/call+tool/result 载荷配对出 tool/agent/status/durationMs', () => {
  const root = fresh('real')
  const { ctx, emit, session } = ctxDouble(root)
  registerToolTrace(ctx)
  const fire = emit(session)
  assert.equal(typeof fire, 'function', '必须注册 session/event 监听')
  fire(session, { type: 'working-directory/change', data: { cwd: root } })
  fire(session, REAL_CALL)
  fire(session, REAL_RESULT)
  fire(session, REAL_FLOW_CALL)
  fire(session, REAL_FLOW_RESULT)
  const rows = readToolTrace(root)
  assert.equal(rows.length, 2, '两条真机样本都必须落盘')
  assert.equal(rows[0].tool, 'bash', 'tool/call.arguments 是字符串也必须给出工具名')
  assert.equal(rows[0].agent, 's1')
  assert.equal(rows[0].session, 's1')
  assert.equal(rows[0].status, 'ok')
  assert.equal(typeof rows[0].durationMs, 'number', '配对成功必须有耗时')
  assert.deepEqual(rows[0].args.keys, ['command', 'description'], '字符串 arguments 解析后取 keys')
  assert.equal(rows[1].tool, 'flow_task', 'flow_* 工具同样能进 trace')
  assert.equal(rows[1].status, 'ok')
  assert.equal(typeof rows[1].durationMs, 'number')
  assert.equal(JSON.stringify(rows).includes('git status'), false, '不得记录参数内容')
})

test('registerToolTrace：isError 结果记 status=error，且可按 source.callId 配对', () => {
  const root = fresh('err')
  const { ctx, emit, session } = ctxDouble(root)
  registerToolTrace(ctx)
  const fire = emit(session)
  fire(session, { type: 'tool/call', data: { callId: 'c_err', name: 'bash', arguments: '{"command":"false"}' } })
  fire(session, { type: 'tool/result', data: { message: { source: { callId: 'c_err' }, toolCallId: 'c_err', isError: true } } })
  const rows = readToolTrace(root)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'error')
  assert.equal(rows[0].tool, 'bash')
  assert.equal(typeof rows[0].durationMs, 'number')
})

test('registerToolTrace：FLOW_TRACE_DEBUG=1 只记前 20 条事件的 type+dataKeys', () => {
  const root = fresh('debug')
  const { ctx, emit, session } = ctxDouble(root)
  registerToolTrace(ctx)
  const fire = emit(session)
  process.env.FLOW_TRACE_DEBUG = '1'
  try {
    for (let i = 0; i < 25; i++) fire(session, { type: 'tool/call', data: { callId: 'c' + i, name: 'bash', arguments: '{}' } })
    const debugFile = path.join(root, TRACE_DEBUG_REL)
    assert.equal(fs.existsSync(debugFile), true, 'FLOW_TRACE_DEBUG=1 必须写 trace-debug.jsonl')
    const lines = fs.readFileSync(debugFile, 'utf8').trim().split('\n')
    assert.equal(lines.length, 20, 'debug 只记前 20 条')
    const first = JSON.parse(lines[0])
    assert.equal(first.type, 'tool/call')
    assert.deepEqual(first.dataKeys, ['arguments', 'callId', 'name'])
    assert.equal(first.root, root, 'debug 必须记录实际写入根')
    assert.equal(traceDiagnostics().debugEvents, 20)
  } finally { delete process.env.FLOW_TRACE_DEBUG }
})

test('根判定：$HOME/文件系统根/无证据 → 空根，跳过且不写进程 cwd', () => {
  assert.equal(resolveTraceRoot({}, os.homedir()), '', '$HOME 不是项目根')
  assert.equal(resolveTraceRoot({}, path.parse(process.cwd()).root), '', '文件系统根不是项目根')
  assert.equal(resolveTraceRoot({}, ''), '', '没有任何证据时根不可判定')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-trace-skip-'))
  ROOTS.push(root)
  const warnings = []
  const { ctx, emit, session } = ctxDouble(undefined, { logger: { warn: (message) => warnings.push(message) } })
  registerToolTrace(ctx)
  const fire = emit(session)
  const cwd = process.cwd()
  process.chdir(root)
  try {
    fire(session, REAL_CALL)
    fire(session, REAL_RESULT)
  } finally {
    process.chdir(cwd)
  }
  assert.equal(fs.existsSync(path.join(root, TRACE_REL)), false, '根不可判定时不得落到进程 cwd')
  assert.equal(traceDiagnostics().rootSkips > 0, true, '跳过必须记账')
  assert.equal(warnings.length, 1, '记账只 warn 一次')
  assert.match(warnings[0], /根不可判定/)
})

test('取根：session.cwd 与 working-directory/change 都能定根，linked worktree 重定向主树', () => {
  const root = fresh('cwd')
  const { ctx, emit, session } = ctxDouble(root)
  registerToolTrace(ctx)
  const fire = emit(session)
  fire(session, REAL_CALL)
  fire(session, REAL_RESULT)
  assert.equal(readToolTrace(root).length, 1, 'workspace 服务给出的根也要用')

  const other = fresh('cwd-event')
  const second = ctxDouble(undefined)
  registerToolTrace(second.ctx)
  const fireSecond = second.emit(second.session)
  fireSecond(second.session, { type: 'working-directory/change', data: { cwd: other } })
  fireSecond(second.session, REAL_CALL)
  fireSecond(second.session, REAL_RESULT)
  assert.equal(readToolTrace(other).length, 1, 'working-directory/change 的 cwd 必须能定根')
})

test('flow trace summary 可读', () => {
  const root = fresh('cli')
  appendToolTrace(root, { at: new Date().toISOString(), tool: 'read', agent: 'a', session: 'a', args: { keys: [], lengths: {} }, status: 'ok' })
  const bin = path.resolve('packages/cli/bin/flow.mjs')
  const res = spawnSync(process.execPath, [bin, 'trace', 'summary', '--since', '24h', '--json'], { cwd: root, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const body = JSON.parse(res.stdout)
  assert.equal(body.ok, true)
  assert.equal(body.data.total, 1)
  assert.equal(body.data.tools[0].key, 'read')
})
