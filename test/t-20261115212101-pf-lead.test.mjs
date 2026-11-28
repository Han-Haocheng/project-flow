// T-20261115212101：pf-lead 组合与 pf-worker 同机制：无 bash/ptc/ops/写。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../packages/dsh-plugin/index.js'

function fakeHost() {
  const registered = []
  const presetRegistry = {
    async compositionInventory() {
      return [{ rows: [
        { moduleName: 'dsh-tool-fs' },
        { moduleName: 'dsh-tool-bash' },
        { moduleName: 'dsh-tool-bash-persistent' },
        { moduleName: 'dsh-tool-executor-ptc' },
        { moduleName: 'dsh-ops' },
        { moduleName: 'dsh-tool-flow' },
        { moduleName: 'dsh-tool-subagent' },
      ] }]
    },
    async register(spec) { registered.push(spec); return () => {} },
  }
  const standardPlugins = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'p' } },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: false } },
  ]
  const loader = { tree: { entries: () => [{ options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: standardPlugins } } }] } }
  const tools = { register() { return () => {} }, guard() { return () => {} }, get() { return undefined } }
  let injected
  const makeCtx = (withPresets) => ({
    get(name) {
      if (name === 'tools') return tools
      if (name === 'agentPresets') return withPresets ? presetRegistry : undefined
      if (name === 'loader') return loader
      if (name === 'workingDirectory') return { get: () => '/tmp/pf-lead-test' }
      return undefined
    },
    effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d() } },
    on() { return () => {} },
    logger: { warn() {} },
    inject(deps, callback) { if (Array.isArray(deps) && deps.includes('agentPresets')) injected = callback; return () => {} },
  })
  const ctx = makeCtx(false)
  return { ctx, registered, activate: () => injected(makeCtx(true)) }
}

test('pf-lead：注册组合内无 bash / ptc / ops / fs 写', async () => {
  const { ctx, registered, activate } = fakeHost()
  apply(ctx, {})
  activate()
  for (let i = 0; i < 50 && registered.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5))
  const lead = registered.find((spec) => spec.id === 'pf-lead')
  assert.ok(lead, '必须注册 pf-lead：' + registered.map((s) => s.id).join(','))
  const names = lead.plugins.map((p) => p.name)
  assert.equal(names.some((name) => /dsh-tool-bash|dsh-tool-executor-ptc|dsh-ops/.test(name)), false, '不得含 bash/ptc/ops')
  const fs = lead.plugins.find((p) => /dsh-tool-fs$/.test(p.name))
  assert.deepEqual(fs?.config, { read: true, readImage: true, write: false, edit: false, applyPatch: false })
})

test('pf-lead：agentPresets 延迟就绪也能注册（不再静默跳过）', async () => {
  const { ctx, registered, activate } = fakeHost()
  apply(ctx, {})
  assert.equal(registered.length, 0, '服务未就绪时不得注册')
  activate()
  for (let i = 0; i < 50 && registered.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(registered.map((spec) => spec.id).sort(), ['pf-analyzer', 'pf-implementer', 'pf-lead', 'pf-reviewer', 'pf-worker'])
})
