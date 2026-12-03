// T-20261203134401：去重门禁的机器判据。
//
// 守三件事：
//   ① dup-scan 六类判据真的能看见重复（不是恒 0）；
//   ② 基线棘轮的方向对：计数 > 基线红、< 基线只提示、上调必须 --force 且理由非空；
//   ③ doc-counts 的「禁止手写派生数」抓叙述性文档、放过生成物/行内代码/README 自动同步行。
//
// 全部用 os.tmpdir() 下的一次性仓库，失败也不碰真实台账。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { engineAllowsMajor } from '../scripts/dup-scan.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SCAN = path.join(REPO, 'scripts', 'dup-scan.mjs')
const DOC_COUNTS = path.join(REPO, 'scripts', 'doc-counts.mjs')
const TEMP = []
const EMPTY_BASELINE = { code: 0, symbol: 0, fact: 0, entry: 0, config: 0, recordedAt: '2026-12-03T00:00:00.000Z' }

after(() => {
  for (const dir of TEMP) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
})

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-dup-'))
  TEMP.push(dir)
  return dir
}

function write(root, rel, content) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

const CI_20 = [
  'jobs:',
  '  test:',
  '    steps:',
  '      - uses: actions/setup-node@v4',
  '        with:',
  '          node-version: "20"',
  '      - run: node --test test/',
  '',
].join('\n')

/** 一个自洽的最小仓库：engines/CI/测试脚本三者一致，config 类应为 0。 */
function project(extra = {}) {
  const root = temp()
  write(root, 'package.json', JSON.stringify({ name: 'fixture', engines: { node: '>=20' }, scripts: { test: 'node --test test/' } }, null, 2))
  write(root, '.github/workflows/ci.yml', CI_20)
  write(root, 'test/.keep', '')
  for (const [rel, body] of Object.entries(extra)) write(root, rel, body)
  return root
}

function run(script, args, root) {
  return spawnSync(process.execPath, [script, ...args, '--root', root], { encoding: 'utf8' })
}

function baseline(root, counts) {
  write(root, 'docs/dup-baseline.json', JSON.stringify(counts, null, 2) + '\n')
}

const COPIED = [
  'export function alpha(input) {',
  '  const rows = []',
  '  for (const item of input) {',
  '    if (item === null) continue',
  '    rows.push({ id: item.id, at: item.at })',
  '  }',
  '  rows.sort(function (a, b) { return a.id - b.id })',
  '  return rows',
  '}',
  '',
].join('\n')

test('code：复制函数 → 报相似对；超基线 exit 1', () => {
  const root = project({ 'packages/a.mjs': COPIED, 'packages/b.mjs': COPIED })
  baseline(root, EMPTY_BASELINE)
  const r = run(SCAN, ['check', '--json'], root)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  const report = JSON.parse(r.stdout)
  assert.equal(report.code.count >= 1, true, '复制函数必须被 code 类看见')
  assert.equal(report.code.pairs[0].similarity, 1)
  assert.match(r.stderr, /超过基线/)
})

test('基线棘轮：计数等于基线绿，低于基线只提示推进', () => {
  const root = project({ 'packages/a.mjs': COPIED })
  const scanned = JSON.parse(run(SCAN, ['scan', '--json'], root).stdout)
  baseline(root, Object.assign({}, EMPTY_BASELINE, { code: scanned.code.count, symbol: scanned.symbol.count }))
  const green = run(SCAN, ['check'], root)
  assert.equal(green.status, 0, green.stdout + green.stderr)
  assert.doesNotMatch(green.stdout, /债务下降/)
  baseline(root, Object.assign({}, EMPTY_BASELINE, { code: scanned.code.count + 2, symbol: scanned.symbol.count }))
  const drop = run(SCAN, ['check'], root)
  assert.equal(drop.status, 0)
  assert.match(drop.stdout, /债务下降/)
})

test('基线棘轮：上调必须 --force 且 --reason 非空', () => {
  const root = project({ 'packages/a.mjs': COPIED, 'packages/b.mjs': COPIED })
  baseline(root, EMPTY_BASELINE)
  const noForce = run(SCAN, ['--write-baseline'], root)
  assert.equal(noForce.status, 1, noForce.stdout + noForce.stderr)
  assert.match(noForce.stderr, /拒绝上调基线/)
  const noReason = run(SCAN, ['--write-baseline', '--force'], root)
  assert.equal(noReason.status, 2)
  assert.match(noReason.stderr, /--reason/)
  const ok = run(SCAN, ['--write-baseline', '--force', '--reason', '引入已知重复的兼容层'], root)
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'docs/dup-baseline.json'), 'utf8'))
  const scanned = JSON.parse(run(SCAN, ['scan', '--json'], root).stdout)
  assert.equal(saved.code, scanned.code.count)
  assert.equal(typeof saved.recordedAt, 'string')
})

test('fact：同一事实两处取值不同 → 冲突', () => {
  const root = project({
    'docs/a.md': '命令面共 113 条命令，以 flow --help 为准。\n',
    'docs/b.md': '命令面共 99 条命令，以 flow --help 为准。\n',
  })
  const r = run(SCAN, ['scan', '--json'], root)
  const report = JSON.parse(r.stdout)
  assert.equal(report.fact.count, 1, JSON.stringify(report.fact))
  assert.deepEqual(report.fact.conflicts[0].values, [99, 113])
})

test('fact：生成物与行内代码不算事实声明', () => {
  const root = project({
    'docs/gen.md': '# 生成物：由 flow desc render 生成，不要手改\n\n命令面共 113 条命令\n',
    'docs/sample.md': '示例输出：`共 99 条命令`\n',
    'docs/a.md': '共 113 条命令\n',
    'docs/b.md': '共 113 条命令\n',
  })
  const report = JSON.parse(run(SCAN, ['scan', '--json'], root).stdout)
  assert.equal(report.fact.conflicts.length, 0, JSON.stringify(report.fact.conflicts))
  assert.equal(report.fact.convergent.length, 1, '两处同值报「可收敛」')
})

test('config：engines.node 缺失、CI 版本超出范围各报一条', () => {
  const bare = temp()
  write(bare, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'node --test test/' } }))
  write(bare, '.github/workflows/ci.yml', CI_20)
  write(bare, 'test/.keep', '')
  const missing = JSON.parse(run(SCAN, ['scan', '--json'], bare).stdout)
  assert.deepEqual(missing.config.items.map((item) => item.kind), ['engines-missing'])

  const mismatch = project()
  write(mismatch, 'package.json', JSON.stringify({ name: 'fixture', engines: { node: '^20' }, scripts: { test: 'node --test test/' } }))
  write(mismatch, '.github/workflows/ci.yml', CI_20.replace('node-version: "20"', 'node-version: "22"'))
  const report = JSON.parse(run(SCAN, ['scan', '--json'], mismatch).stdout)
  assert.deepEqual(report.config.items.map((item) => item.kind), ['node-version-mismatch'])
})

test('config：engineAllowsMajor 覆盖 ^ / >= / 复合范围', () => {
  assert.equal(engineAllowsMajor('>=20', 20), true)
  assert.equal(engineAllowsMajor('>=20', 18), false)
  assert.equal(engineAllowsMajor('^20', 22), false)
  assert.equal(engineAllowsMajor('>=20 <21', 20), true)
  assert.equal(engineAllowsMajor('>=20 <21', 22), false)
  assert.equal(engineAllowsMajor('^20 || ^22', 22), true)
})

test('term：废弃别名只 warn，不判红', () => {
  const root = project({
    'docs/glossary.md': [
      '<!-- dup-scan:aliases -->',
      '| 正名 | 废弃别名 | 可扫描 | 定义 |',
      '|---|---|---|---|',
      '| task | card | 是 | 任务 |',
      '',
    ].join('\n'),
    'packages/a.mjs': 'function readCardRecord() {\n  return 1\n}\n',
  })
  baseline(root, EMPTY_BASELINE)
  const r = run(SCAN, ['check', '--json'], root)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const report = JSON.parse(r.stdout)
  assert.equal(report.term.count, 1)
  assert.equal(report.term.warnings[0].alias, 'card')
  assert.equal(report.term.warnings[0].canonical, 'task')
})

test('doc-counts：叙述性文档硬编码派生数红，改成「以命令输出为准」后绿', () => {
  const root = project({ 'docs/a.md': '命令面共 113 条命令。\n' })
  write(root, 'README.md', '# demo\n')
  const bad = run(DOC_COUNTS, [], root)
  assert.equal(bad.status, 1, bad.stdout + bad.stderr)
  assert.match(bad.stderr, /113 条命令/)
  assert.match(bad.stderr, /以 <命令> 输出为准/)
  write(root, 'docs/a.md', '命令面以 `flow --help` 的输出为准。\n')
  const good = run(DOC_COUNTS, [], root)
  assert.equal(good.status, 0, good.stdout + good.stderr)
})

test('doc-counts：生成物/行内代码/README 自动同步行不判', () => {
  const root = project({
    'docs/gen.md': '# 生成物：由 flow desc render 生成，不要手改\n\n共 113 条命令\n',
    'docs/sample.md': '行内示例：`暂存 3 个文件`\n',
    'test/a.test.mjs': "import { test } from 'node:test'\ntest('x', () => {})\n",
  })
  write(root, 'README.md', '# demo\n\n1 用例（1 个文件）\n')
  const r = run(DOC_COUNTS, [], root)
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
