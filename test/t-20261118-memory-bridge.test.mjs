// T-20261118：记忆桥接工具——按角色授面、缺服务报错、回执透传。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildMemoryRecallTool, buildMemoryRememberTool } from '../packages/dsh-plugin/tools/memory.mjs'

function host(withMnemon) {
  const calls = []
  const mnemon = withMnemon === false ? undefined : {
    async recall(sessionId, request) { calls.push(['recall', sessionId, request]); return { ok: true, results: [{ id: 'm1' }] } },
    async remember(sessionId, request) { calls.push(['remember', sessionId, request]); return { ok: true, receipt: { id: 'r1' } } },
  }
  return { ctx: { get: (name) => (name === 'mnemon' ? mnemon : undefined) }, calls }
}

const execAs = (preset) => ({ agent: { session: { id: 's1', header: { agentPreset: preset } } } })

test('analyzer 可 recall + remember，回执透传', async () => {
  const { ctx, calls } = host(true)
  const recalled = await buildMemoryRecallTool(ctx).execute({ query: '已有结论' }, execAs('pf-analyzer'))
  assert.equal(recalled.ok, true)
  const written = await buildMemoryRememberTool(ctx).execute({ content: '结论 A' }, execAs('pf-analyzer'))
  assert.deepEqual(written.receipt, { id: 'r1' }, '必须透传写入回执')
  assert.deepEqual(calls.map((item) => item[0]), ['recall', 'remember'])
  assert.equal(calls[1][2].source, 'agent')
})

test('implementer 只读：remember 被拒绝，recall 可用', async () => {
  const { ctx } = host(true)
  await assert.rejects(() => buildMemoryRememberTool(ctx).execute({ content: 'x' }, execAs('pf-implementer')), /implementer 角色只读/)
  const recalled = await buildMemoryRecallTool(ctx).execute({ query: 'q' }, execAs('pf-implementer'))
  assert.equal(recalled.ok, true)
})

test('记忆服务不可用：明确报错，不静默空结果', async () => {
  const { ctx } = host(false)
  await assert.rejects(() => buildMemoryRecallTool(ctx).execute({ query: 'q' }, execAs('pf-analyzer')), /记忆服务不可用/)
  await assert.rejects(() => buildMemoryRememberTool(ctx).execute({ content: 'x' }, execAs('pf-analyzer')), /记忆服务不可用/)
})
