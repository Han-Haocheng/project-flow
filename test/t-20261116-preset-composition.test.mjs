// T-20261116：预设组成从标准行继承 config，只做排除/只读化/按 id 去重。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import {
  buildPresetPlugins,
  duplicateRowKeys,
  findStandardPresetRows,
  parseStandardPresetDocument,
  readDiskStandardPlugins,
  resolvePresetRows,
  resolvePresetRowsAsync,
} from '../packages/dsh-plugin/host/presets.mjs'

const HERE = path.dirname(new URL(import.meta.url).pathname)
const FIXTURE = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/standard-preset-plugins.json'), 'utf8'))
const YAML_FIXTURE = path.join(HERE, 'fixtures/standard.patch.yml')

function flat(rows) {
  const out = []
  for (const row of rows) {
    if (row.group === true) { out.push(...flat(row.config ?? [])); continue }
    out.push(row)
  }
  return out
}

test('真实 standard 快照：必需 config 保留、家族排除、fs 只读、subagent 双行都保留', () => {
  const built = buildPresetPlugins(FIXTURE)
  assert.ok(built)
  for (const plugins of [built.worker, built.lead]) {
    const rows = flat(plugins)
    const byName = new Map(rows.map((row) => [row.name, row]))
    assert.deepEqual(byName.get('@deepseek-ai/dsh-persona').config, { prefix: 'You are a coding agent powered by the {{model}} model.' })
    assert.equal(byName.get('@deepseek-ai/dsh-agent-instructions').config.maxBytes, 65536)
    assert.equal(byName.get('@deepseek-ai/dsh-tool-fs-search').config.sampleOverCapGlobResults, false)
    assert.equal(byName.get('@deepseek-ai/dsh-tool-todo').config.allowParallelInProgress, true)
    assert.equal(byName.get('@deepseek-ai/dsh-plan-mode').config.section.length > 0, true)
    assert.deepEqual(byName.get('@deepseek-ai/dsh-tool-fs').config, { applyPatch: false, read: true, readImage: true, write: false, edit: false })
    const subagents = rows.filter((row) => row.name === '@deepseek-ai/dsh-tool-subagent')
    assert.deepEqual(subagents.map((row) => row.id).sort(), ['tool-subagent', 'tool-subagent-fork'], 'spawn/fork 两行都必须保留')
    const names = rows.map((row) => row.name)
    assert.equal(names.some((name) => /dsh-tool-(bash|pwsh)|dsh-tool-executor|dsh-(tool-)?workflow|dsh-plugin-(manager|market)|dsh-ops/.test(name)), false)
    assert.deepEqual(duplicateRowKeys(plugins), [], '按 id 判重必须为空')
  }
})

test('去重键按行 id：同模块双行合法；同 id 才判重', () => {
  const rows = [
    { id: 'a', name: 'm', config: { x: 1 } },
    { id: 'b', name: 'm', config: { x: 2 } },
    { id: 'c', name: 'm' },
  ]
  const built = buildPresetPlugins(rows)
  assert.equal(flat(built.worker).filter((row) => row.name !== '@deepseek-ai/dsh-tool-subagent-control').length, 3)
  assert.deepEqual(duplicateRowKeys(built.worker), [])
  assert.deepEqual(duplicateRowKeys([{ id: 'dup', name: 'm' }, { id: 'dup', name: 'n' }]).length, 1, '同 id 必须判重')
  assert.equal(flat(buildPresetPlugins([{ id: 'dup', name: 'm' }, { id: 'dup', name: 'n' }]).worker).filter((row) => row.name !== '@deepseek-ai/dsh-tool-subagent-control').length, 1, '同 id 只保留一行')
})

test('多候选 loader：只选 standard，不选 ptc/minimal', () => {
  const entry = (id, plugins) => ({ options: { name: '@deepseek-ai/dsh-agent-preset', config: { id, plugins } } })
  const loader = { tree: { entries: () => [entry('ptc', [{ id: 'p', name: 'ptc-only' }]), entry('standard', [{ id: 's', name: 'standard-only' }]), entry('minimal', [{ id: 'm', name: 'minimal-only' }])] } }
  const rows = findStandardPresetRows({ get: (name) => (name === 'loader' ? loader : undefined) })
  assert.deepEqual(rows.map((row) => row.name), ['standard-only'])
  const noStandard = { tree: { entries: () => [entry('ptc', [{ id: 'p', name: 'ptc-only' }])] } }
  assert.equal(findStandardPresetRows({ get: () => noStandard }), null, '无 standard 时不得退到 ptc')
  assert.equal(resolvePresetRows({ get: () => noStandard }, YAML_FIXTURE).source, 'disk', '无 standard 时应走磁盘 standard')
})

test('边界：loader 行缺 config 时原样保留，不臆造默认值', () => {
  const built = buildPresetPlugins([{ id: 'bare', name: 'some-plugin' }])
  assert.equal(Object.prototype.hasOwnProperty.call(flat(built.worker)[0], 'config'), false)
})

test('三条路径：loader 优先 / loader 缺失用磁盘 fixture / 两者皆无返回 null', () => {
  const loaderCtx = { get: (name) => (name === 'loader' ? { tree: { entries: () => [{ options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: [{ id: 'x', name: 'from-loader' }] } } }] } } : undefined) }
  assert.equal(resolvePresetRows(loaderCtx).source, 'loader')
  const noLoader = { get: () => undefined }
  const disk = resolvePresetRows(noLoader, YAML_FIXTURE)
  assert.equal(disk.source, 'disk')
  assert.equal(disk.rows.length, FIXTURE.length)
  assert.equal(flat(disk.rows).filter((row) => row.name === '@deepseek-ai/dsh-tool-subagent').length, 2)
  assert.equal(resolvePresetRows(noLoader, path.join(HERE, 'fixtures/missing.yml')), null)
  const diskDetail = readDiskStandardPlugins(YAML_FIXTURE)
  assert.equal(JSON.stringify(diskDetail.rows).includes('!!js'), false, '磁盘行 config 不得残留 !!js')
  assert.ok(diskDetail.warnings.length >= 1, '无法求值的 !!js 必须显式 warn 并删键')
})

test('磁盘定义容错：坏 YAML / 不存在文件都返回 null', () => {
  assert.equal(readDiskStandardPlugins(path.join(HERE, 'fixtures/missing.yml')), null)
  assert.equal(parseStandardPresetDocument('not: [valid'), null)
  const parsed = parseStandardPresetDocument(fs.readFileSync(YAML_FIXTURE, 'utf8'))
  assert.equal(Array.isArray(parsed), true)
  assert.equal(parsed.length, FIXTURE.length)
})

test('fixture 与宿主真实 standard.patch.yml 同步（宿主不存在时显式 skip）', (t) => {
  const installed = '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml'
  if (fs.existsSync(installed) === false) {
    t.skip('本机无宿主 standard.patch.yml，无法比对；刷新步骤见 docs/simple-mode.md')
    return
  }
  const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  assert.equal(sha(YAML_FIXTURE), sha(installed), 'fixture 已过期：按 docs/simple-mode.md 刷新')
})

test('权威兜底：loader/磁盘都不可用时用 registry.readDocument(standard)', async () => {
  const content = fs.readFileSync(YAML_FIXTURE, 'utf8')
  const registry = { async readDocument(id) { assert.equal(id, 'standard'); return { agentPreset: 'standard', content } } }
  const result = await resolvePresetRowsAsync({ get: () => undefined }, registry, path.join(HERE, 'fixtures/missing.yml'))
  assert.equal(result.source, 'registry')
  assert.equal(result.rows.length, FIXTURE.length)
})
