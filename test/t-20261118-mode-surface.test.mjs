// T-20261118：三态模式 → 工具面裁剪（唯一真源 lib/modes/index.mjs）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../index.js'
import { apply as applyTasks } from '../tasks.js'
import { apply as applyGates } from '../gates.js'
import { apply as applyExperiments } from '../experiments.js'
import { roleSurfaceReason } from '../lib/host/enforce.mjs'

function project(label, flowMode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mode-' + label + '-'))
  if (flowMode !== null) {
    fs.mkdirSync(path.join(root, '.agents/flow'), { recursive: true })
    fs.writeFileSync(path.join(root, '.agents/flow/flow.json'), JSON.stringify({ schema: 2, name: label, ...(flowMode === undefined ? {} : { flowMode }) }))
  }
  return root
}

function hostFor(root) {
  const toolNames = []
  const presets = []
  const standardPlugins = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'p' } },
    { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
  ]
  const registry = {
    async compositionInventory() { return [{ id: 'standard', rows: standardPlugins.map((row) => ({ moduleName: row.name })) }] },
    async readDocument() { return { agentPreset: 'standard', content: '[]' } },
    async register(spec) { presets.push(spec); return () => {} },
  }
  const tools = { register(definition) { if (definition?.name) toolNames.push(definition.name); return () => {} }, guard() { return () => {} }, get() { return undefined } }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      if (name === 'agentPresets') return registry
      if (name === 'loader') return { tree: { entries: () => [{ options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: standardPlugins } } }] } }
      if (name === 'workingDirectory') return { get: () => root }
      return undefined
    },
    effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d() } },
    on() { return () => {} },
    logger: { warn() {}, info() {} },
    inject(deps, callback) { if (Array.isArray(deps) && (deps.includes('agentPresets') || deps.includes('tools'))) callback(ctx); return () => {} },
  }
  return { ctx, toolNames, presets }
}

const wait = async (predicate) => { for (let i = 0; i < 100 && predicate() === false; i++) await new Promise((r) => setTimeout(r, 5)) }

test('三模工具面：uninitialized 仅 flow_status；simple 四件套；multi 全量', async () => {
  const cases = [
    ['uninitialized', project('u', null), ['flow_status']],
    ['simple', project('s', 'simple'), ['flow_status', 'flow_new', 'flow_list', 'flow_done']],
    ['multi', project('m', 'multi'), null],
  ]
  for (const [label, root, expected] of cases) {
    const host = hostFor(root)
    try { apply(host.ctx, {}); applyTasks(host.ctx, {}); applyGates(host.ctx, {}); applyExperiments(host.ctx, {}) } catch (error) { assert.fail(label + ': apply threw ' + error.message) }
    await wait(() => host.toolNames.includes('flow_status'))
    const names = [...host.toolNames].sort()
    if (expected === null) {
      assert.ok(names.includes('flow_task') && names.includes('flow_gate') && names.includes('flow_exp') && names.includes('flow_new'), label + ': multi 应全量，实际 ' + names.join(','))
    } else {
      assert.deepEqual(names, [...expected].sort(), label + ' 工具面不符')
    }
    assert.equal(host.toolNames.includes('run_tests'), expected === null, label + ': run_tests 仅 multi')
    assert.equal(host.toolNames.includes('edit_unit'), expected === null, label + ': edit_unit 仅 multi')
  }
})

test('preset 注册成功且组合显式含 tool-subagent-control（send_message 面）', async () => {
  const host = hostFor(project('p', 'multi'))
  apply(host.ctx, {})
  await wait(() => host.presets.length >= 5)
  assert.deepEqual(host.presets.map((spec) => spec.id).sort(), ['pf-analyzer', 'pf-implementer', 'pf-lead', 'pf-reviewer', 'pf-worker'])
  for (const spec of host.presets) {
    const names = spec.plugins.map((row) => row.name)
    assert.equal(names.includes('@deepseek-ai/dsh-tool-subagent-control'), true, spec.id + ' 缺 subagent-control')
    const fsRow = spec.plugins.find((row) => /dsh-tool-fs$/.test(row.name))
    const bash = names.some((name) => /dsh-tool-bash$/.test(name))
    if (spec.id === 'pf-implementer' || spec.id === 'pf-worker') {
      assert.equal(bash, true, spec.id + ' 应有 bash')
      assert.equal(fsRow.config.write, true, spec.id + ' 应可写')
    } else {
      assert.equal(bash, false, spec.id + ' 不得有 bash')
      assert.equal(fsRow.config.write, false, spec.id + ' fs 应只读')
    }
    const skill = spec.plugins.find((row) => row.name === '@deepseek-ai/dsh-skill-filesystem')
    if (skill !== undefined) assert.ok(String(skill.config.customSkillDirs?.[0] ?? '').endsWith('/skills'), spec.id + ' 技能源应指向仓库 skills/')
  }
})

test('最小权限：lead/analyzer/reviewer 禁 terminal/bash，implementer 允许', () => {
  const exec = (preset, name) => ({ name, agent: { session: { header: { agentPreset: preset } } } })
  for (const preset of ['pf-lead', 'pf-analyzer', 'pf-reviewer']) {
    assert.match(String(roleSurfaceReason(exec(preset, 'terminal_open'))), /不提供终端/)
    assert.match(String(roleSurfaceReason(exec(preset, 'bash'))), /不提供终端/)
  }
  assert.equal(roleSurfaceReason(exec('pf-implementer', 'terminal_open')), undefined)
  assert.equal(roleSurfaceReason(exec('pf-worker', 'bash')), undefined)
})
