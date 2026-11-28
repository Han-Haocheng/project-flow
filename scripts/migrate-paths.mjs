#!/usr/bin/env node
// monorepo 路径迁移（T-20261128105323，P0）——**只做 dry-run，不写盘**。
//
// 单仓多包（B）落地时，仓库相对路径要改成包前缀，这一步放到 P1 执行。本脚本先用只读
// 扫描把「将改多少处」量出来，作为 P1 开工依据：
//   R1 docs/module-domain.json 的 modules.*.owns / shared / tests 条目以 `lib/` 开头
//   R2 docs/module-domain.json 的 sections 键（顶层 + modules.*.sections）以 `lib/` 开头
//   R3 test/*.test.mjs 里指向 `lib/` 的相对 import specifier
//
// 用法：
//   node scripts/migrate-paths.mjs          # dry-run：将改 N 处 + 每组前 10 条样例
//   node scripts/migrate-paths.mjs --write  # 预留位：P0 未实现，打印错误并 exit 2
//
// 纪律：本文件只允许 fs.readFileSync / fs.readdirSync；出现任何写盘调用即违约，
// 判据是 `--write` 不落盘 + 全文件只有读调用。

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DATA_FILE = path.join(ROOT, 'docs', 'module-domain.json')
/** P1 包划分未定：dry-run 只报处数，不臆造某个文件属于哪个包。 */
const TARGET_PREFIX = 'packages/<pkg>/'
const SAMPLES_PER_RULE = 10

const RULES = [
  { id: 'R1', title: 'module-domain 的 modules.*.owns / shared / tests 里的 lib/ 条目' },
  { id: 'R2', title: 'module-domain 的 sections 键（顶层 + modules.*.sections）里的 lib/ 路径' },
  { id: 'R3', title: 'test/*.test.mjs 里指向 lib/ 的相对 import' },
]

/** 迁移后的样子：保留 lib/ 之后的尾巴，前缀留给 P1 定包。 */
function targetOf(specifier) {
  const index = specifier.indexOf('lib/')
  return index === -1 ? specifier : TARGET_PREFIX + specifier.slice(index)
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function listTestFiles() {
  const dir = path.join(ROOT, 'test')
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  return names.filter((name) => name.endsWith('.test.mjs')).sort().map((name) => 'test/' + name)
}

function collect() {
  const items = []
  const data = readJson(DATA_FILE)
  const modules = data.modules ?? {}
  for (const [moduleName, mod] of Object.entries(modules)) {
    if (mod === null || typeof mod !== 'object') continue
    for (const group of ['owns', 'shared', 'tests']) {
      const list = Array.isArray(mod[group]) ? mod[group] : []
      for (const entry of list) {
        if (typeof entry !== 'string' || entry.startsWith('lib/') === false) continue
        items.push({ rule: 'R1', where: moduleName + '.' + group, from: entry, to: targetOf(entry) })
      }
    }
    const sections = mod.sections
    if (sections !== null && typeof sections === 'object' && Array.isArray(sections) === false) {
      for (const key of Object.keys(sections)) {
        if (key.startsWith('lib/') === false) continue
        items.push({ rule: 'R2', where: moduleName + '.sections', from: key, to: targetOf(key) })
      }
    }
  }
  const sections = data.sections
  if (sections !== null && typeof sections === 'object' && Array.isArray(sections) === false) {
    for (const key of Object.keys(sections)) {
      if (key.startsWith('lib/') === false) continue
      items.push({ rule: 'R2', where: 'sections', from: key, to: targetOf(key) })
    }
  }
  const SPECIFIER = /['"]((?:\.{1,2}\/)+lib\/[^'"]*)['"]/g
  for (const file of listTestFiles()) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8')
    let match
    while ((match = SPECIFIER.exec(source)) !== null) {
      items.push({ rule: 'R3', where: file, from: match[1], to: targetOf(match[1]), note: '相对深度按 P1 包位置重算' })
    }
  }
  return items
}

function printReport(items) {
  const counts = Object.fromEntries(RULES.map((rule) => [rule.id, 0]))
  for (const item of items) counts[item.rule] = (counts[item.rule] ?? 0) + 1
  const summary = RULES.map((rule) => rule.id + '=' + (counts[rule.id] ?? 0)).join(' ')
  process.stdout.write('migrate-paths（dry-run，未写盘）\n')
  process.stdout.write('数据源：docs/module-domain.json + test/*.test.mjs\n')
  process.stdout.write('将改 ' + items.length + ' 处：' + summary + '\n')
  if (items.length === 0) return
  process.stdout.write('\n按规则样例（每组最多 ' + SAMPLES_PER_RULE + ' 条）\n')
  for (const rule of RULES) {
    const group = items.filter((item) => item.rule === rule.id)
    if (group.length === 0) continue
    process.stdout.write('\n' + rule.id + ' ' + rule.title + '（' + group.length + ' 处）\n')
    for (const item of group.slice(0, SAMPLES_PER_RULE)) {
      const note = item.note === undefined ? '' : '（' + item.note + '）'
      process.stdout.write('  ' + item.where + '：' + item.from + '  →  ' + item.to + note + '\n')
    }
    if (group.length > SAMPLES_PER_RULE) process.stdout.write('  …还有 ' + (group.length - SAMPLES_PER_RULE) + ' 处\n')
  }
}

function main(argv) {
  if (argv.includes('--write')) {
    process.stderr.write('migrate-paths: --write 未实现（P0 只做 dry-run，未写任何文件）\n')
    return 2
  }
  const unknown = argv.filter((arg) => arg !== '--dry-run')
  if (unknown.length > 0) {
    process.stderr.write('用法：node scripts/migrate-paths.mjs [--dry-run]（--write 预留但未实现）\n')
    return 2
  }
  printReport(collect())
  return 0
}

// 被 `| head` 截断时别把 EPIPE 当崩溃（只读报告脚本，exit 0 即可）。
process.stdout.on('error', (error) => {
  if (error !== null && error !== undefined && error.code === 'EPIPE') process.exit(0)
})

process.exitCode = main(process.argv.slice(2))
