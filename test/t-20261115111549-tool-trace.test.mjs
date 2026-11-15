// T-20261115111549：工具调用 trace 与 summary。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { initProject } from '../lib/core.mjs'
import { appendToolTrace, readToolTrace, registerToolTrace, summarizeToolTrace, TRACE_REL } from '../lib/host/tool-trace.mjs'

const ROOTS = []
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-trace-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'trace-' + label, noGates: true })
  return root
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

test('registerToolTrace：session/event 的 tool/call+tool/result 落盘；debug 可取证', () => {
  const root = fresh('hook')
  const handlers = new Map()
  const ctx = {
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
    effect(fn) { return fn() },
    get(name) { return name === 'workingDirectory' ? { get: () => undefined } : undefined },
  }
  registerToolTrace(ctx)
  const emit = handlers.get('session/event')
  assert.equal(typeof emit, 'function', '必须注册 session/event 监听')
  /* 真实样本：header.cwd 是根；arguments 是 JSON 字符串；result 用 message.toolCallId。 */
  const session = { id: 's1', header: { cwd: root } }
  emit(session, { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ path: 'x' }) } })
  emit(session, { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false }, error: null } })
  const rows = readToolTrace(root)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].tool, 'read')
  assert.equal(rows[0].status, 'ok')
  assert.deepEqual(rows[0].args.keys, ['path'])

  process.env.FLOW_TRACE_DEBUG = '1'
  try {
    emit(session, { type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: '{}' } })
    emit(session, { type: 'tool/result', data: { message: { toolCallId: 'c2', isError: false }, error: null } })
    const debugFile = path.join(root, '.agents', 'flow', 'trace-debug.jsonl')
    assert.equal(fs.existsSync(debugFile), true, 'FLOW_TRACE_DEBUG=1 必须写 trace-debug.jsonl')
    assert.match(fs.readFileSync(debugFile, 'utf8'), /tool\/call/)
  } finally { delete process.env.FLOW_TRACE_DEBUG }

  /* 根不可判定：不得写到 process.cwd()/HOME。 */
  const before = readToolTrace(root).length
  emit({ id: 's2', header: {} }, { type: 'tool/call', data: { callId: 'c9', name: 'read', arguments: '{}' } })
  emit({ id: 's2', header: {} }, { type: 'tool/result', data: { message: { toolCallId: 'c9', isError: false } } })
  assert.equal(readToolTrace(root).length, before, '根不可判定时必须跳过')
})

test('flow trace summary 可读', () => {
  const root = fresh('cli')
  appendToolTrace(root, { at: new Date().toISOString(), tool: 'read', agent: 'a', session: 'a', args: { keys: [], lengths: {} }, status: 'ok' })
  const bin = path.resolve('bin/flow.mjs')
  const res = spawnSync(process.execPath, [bin, 'trace', 'summary', '--since', '24h', '--json'], { cwd: root, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const body = JSON.parse(res.stdout)
  assert.equal(body.ok, true)
  assert.equal(body.data.total, 1)
  assert.equal(body.data.tools[0].key, 'read')
})
