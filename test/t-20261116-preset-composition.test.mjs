// T-20261116：预设组成从标准行继承 config；不得有重复模块。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildInventoryPlugins, buildPresetPlugins, duplicateModuleNames, filterPresetPlugins, findStandardPresetRows } from '../lib/host/presets.mjs'

const STANDARD_ROWS = [
  { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a coding agent.' } },
  { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
  { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
  { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh' },
  { id: 'tool-bash-persistent', name: '@deepseek-ai/dsh-tool-bash-persistent' },
  { id: 'tool-pwsh-persistent', name: '@deepseek-ai/dsh-tool-pwsh-persistent' },
  { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
  { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: false } },
  { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn' } },
  { id: 'workflow-ptc', name: '@deepseek-ai/dsh-tool-executor-ptc' },
  { name: '@deepseek-ai/dsh-ops' },
  {
    id: 'planning', name: 'cordis:group', group: true, config: [
      { id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: 'Plan first.' } },
    ],
  },
]

test('组合测试：每行保留必需 config，禁止模块被移除，fs 只读，无重复模块', () => {
  const built = buildPresetPlugins(STANDARD_ROWS)
  assert.ok(built)
  for (const plugins of [built.worker, built.lead]) {
    const byName = new Map(plugins.filter((row) => row.group !== true).map((row) => [row.name, row]))
    assert.deepEqual(byName.get('@deepseek-ai/dsh-persona').config, { prefix: 'You are a coding agent.' })
    assert.deepEqual(byName.get('@deepseek-ai/dsh-agent-instructions').config, { maxBytes: 65536 })
    assert.deepEqual(byName.get('@deepseek-ai/dsh-tool-fs-search').config, { sampleOverCapGlobResults: false })
    assert.deepEqual(byName.get('@deepseek-ai/dsh-tool-todo').config, { allowParallelInProgress: false })
    assert.deepEqual(byName.get('@deepseek-ai/dsh-tool-subagent').config, { provider: 'spawn' })
    assert.deepEqual(byName.get('@deepseek-ai/dsh-tool-fs').config, { applyPatch: false, read: true, readImage: true, write: false, edit: false })
    const group = plugins.find((row) => row.name === 'cordis:group')
    assert.deepEqual(group.config[0].config, { section: 'Plan first.' }, 'group 子行 config 必须保留')
    const names = plugins.flatMap((row) => row.group === true ? row.config.map((child) => child.name) : [row.name])
    assert.equal(names.some((name) => /dsh-tool-bash|dsh-tool-pwsh|dsh-tool-executor-ptc|dsh-ops/.test(name)), false)
    assert.deepEqual(duplicateModuleNames(plugins), [], '组合内不得有重复模块名')
  }
})

test('组合测试：无 loader 时 findStandardPresetRows 返回 null，不注册残缺预设', () => {
  assert.equal(findStandardPresetRows({ get: () => undefined }), null)
  assert.equal(buildPresetPlugins(null), null)
})

test('组合测试：从 loader 的 dsh-agent-preset 行读取 plugins（保留 config）', () => {
  const entry = { options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: STANDARD_ROWS } } }
  const loader = { tree: { entries: () => [entry] } }
  const rows = findStandardPresetRows({ get: (name) => (name === 'loader' ? loader : undefined) })
  assert.equal(rows.length, STANDARD_ROWS.length)
  assert.deepEqual(rows[0].config, { prefix: 'You are a coding agent.' })
})

test('降级回退：无 loader 时 roster 名字保底，仍过滤 bash/ptc/ops 并只读化 fs', () => {
  const built = buildInventoryPlugins([
    { moduleName: 'dsh-agent-core' },
    { moduleName: 'dsh-tool-bash' },
    { moduleName: 'dsh-tool-executor-ptc' },
    { moduleName: 'dsh-tool-fs' },
    { moduleName: 'dsh-tool-fs-search' },
  ])
  assert.deepEqual(built.worker.map((row) => row.name), ['dsh-agent-core', 'dsh-tool-fs', 'dsh-tool-fs-search'])
  assert.deepEqual(built.worker.find((row) => row.name === 'dsh-tool-fs').config, { read: true, readImage: true, write: false, edit: false, applyPatch: false })
})
