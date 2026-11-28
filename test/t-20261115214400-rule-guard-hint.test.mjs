// T-20261115214400：rules 门禁留痕摩擦——红文案给可复制命令；按文件留痕。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

import { initProject, loadContract } from '../packages/core/lib/core.mjs'
import { initRules, readRuleGuard } from '../packages/core/lib/gates/rules.mjs'

function runCli(root, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

const CONTRACT_TEXT = ['# 契约', '', '## 1 总则', '正文一', '', '## 2 门禁', '正文二', '', '## 3 附录', '附录正文', ''].join('\n')

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-rules-hint-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs/module-domain.json'), JSON.stringify({
    schema: 1,
    modules: {},
    sections: { 'CONTRACT.md': { c1: { from: '## 1 总则', to: '## 2 门禁' }, c2: { from: '## 2 门禁', to: '## 3 附录' } } },
  }, null, 2) + '\n')
  fs.writeFileSync(path.join(root, 'CONTRACT.md'), CONTRACT_TEXT)
  const { contract } = loadContract(root)
  initRules(root, contract, { reason: '初始化测试基线（规则留痕摩擦测试）' })
  return { root, contract }
}

function touchDomain(root) {
  fs.appendFileSync(path.join(root, 'docs/module-domain.json'), ' ')
}

test('受控文件改动：红文案含可复制命令；执行命令（无需 --reason）后转绿', () => {
  const { root } = fresh('hint')
  touchDomain(root)
  const red = runCli(root, ['gate', 'rules'])
  assert.equal(red.code, 1, red.stdout + red.stderr)
  assert.match(red.stdout, /✗ 1 处受控文件改动未留痕：docs\/module-domain\.json/)
  assert.match(red.stdout, /留痕：node packages\/cli\/bin\/flow\.mjs gate rules --record --paths docs\/module-domain\.json/)
  assert.match(red.stdout, /不是跳过检查/)

  const record = runCli(root, ['gate', 'rules', '--record', '--paths', 'docs/module-domain.json'])
  assert.equal(record.code, 0, record.stdout + record.stderr)
  const green = runCli(root, ['gate', 'rules'])
  assert.equal(green.code, 0, green.stdout + green.stderr)
  assert.match(green.stdout, /✓ rules/)
})

test('按文件留痕：只推进指定路径，其他受控文件改动仍然红', () => {
  const { root, contract } = fresh('partial')
  touchDomain(root)
  const contractPath = path.join(root, 'CONTRACT.md')
  fs.writeFileSync(contractPath, fs.readFileSync(contractPath, 'utf8').replace('正文二', '正文二改 c2 区段'))
  const record = runCli(root, ['gate', 'rules', '--record', '--paths', 'docs/module-domain.json'])
  assert.equal(record.code, 0, record.stdout + record.stderr)
  const partial = runCli(root, ['gate', 'rules'])
  assert.equal(partial.code, 1)
  assert.match(partial.stdout, /CONTRACT\.md/)
  assert.doesNotMatch(partial.stdout, /docs\/module-domain\.json/)
  const second = runCli(root, ['gate', 'rules', '--record', '--paths', 'CONTRACT.md'])
  assert.equal(second.code, 0, second.stdout + second.stderr)
  assert.equal(runCli(root, ['gate', 'rules']).code, 0)
  const guard = readRuleGuard(root, contract)
  assert.ok(Array.isArray(guard.trail) && guard.trail.length >= 2)
})

test('无关文件改动不影响规则校验；未知 --paths 明确报错', () => {
  const { root } = fresh('unrelated')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src/other.mjs'), 'export const x = 1\n')
  assert.equal(runCli(root, ['gate', 'rules']).code, 0)
  const bad = runCli(root, ['gate', 'rules', '--record', '--paths', 'src/other.mjs'])
  assert.equal(bad.code, 1, bad.stdout + bad.stderr)
  assert.match(bad.stdout + bad.stderr, /不受控/)
})
