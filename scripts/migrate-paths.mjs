#!/usr/bin/env node
// monorepo 路径迁移（T-20261128105323 引入 dry-run；T-20261128111805 实现 --write）。
//
// 本脚本只做「把指向 lib/ 的路径改成指向 packages/core/lib/」这一件事：
//   R1 docs/module-domain.json 的 modules.*.owns / shared / tests 条目以 `lib/` 开头
//   R2 docs/module-domain.json 的 sections 键（顶层 + modules.*.sections）以 `lib/` 开头
//   R2b docs/module-domain.json 的 aspects.*.files 条目以 `lib/` 开头（T-20261128111805 实测新增）
//   R3 test/*.test.mjs 里指向 `lib/` 的相对 import specifier（'../lib/...'）
//   R4 根入口 index.js / tasks.js / gates.js / experiments.js / tui-host.js / tui-panel.js / client.js 的 './lib/...'
//   R5 bin/*.mjs 的 '../lib/...' 与种子 script 字面量（'lib/core.mjs#checkX'）
//   R6 scripts/*.mjs 的 lib 路径引用（本脚本自身除外）
//
// 不在本脚本范围内（P1-1 的「手工收残留」：docs 表格/清单、CONTRACT/README 路径描述、
// docs/units.json、.github/workflows/ci.yml、.selftest、lib/ 内部以仓库根为基准的
// 深度计算）——那些改动各有语义判断，脚本不做。
//
// 用法：
//   node scripts/migrate-paths.mjs           # dry-run：将改 N 处 + 每组前 10 条样例（不写盘）
//   node scripts/migrate-paths.mjs --write   # 真写盘，打印实际改写处数；重复跑为幂等
//
// 纪律：写盘只发生在 --write 分支；dry-run 只有 readFileSync / readdirSync。

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DATA_FILE = path.join(ROOT, 'docs', 'module-domain.json')
/** 迁移目标前缀：整个 lib/ 搬进 packages/core/lib/，树形与深度不变。 */
const TARGET_PREFIX = 'packages/core/lib/'
const SAMPLES_PER_RULE = 10

const RULES = [
  { id: 'R1', title: 'module-domain 的 modules.*.owns / shared / tests 里的 lib/ 条目' },
  { id: 'R2', title: 'module-domain 的 sections 键（顶层 + modules.*.sections）里的 lib/ 路径' },
  { id: 'R2b', title: 'module-domain 的 aspects.*.files 里的 lib/ 条目' },
  { id: 'R3', title: 'test/*.test.mjs 里指向 lib/ 的相对 import' },
  { id: 'R4', title: '根入口的 ./lib/... 引用' },
  { id: 'R5', title: 'bin/*.mjs 的 ../lib/... 引用与种子 script 字面量' },
  { id: 'R6', title: 'scripts/*.mjs 的 lib 路径引用' },
]

/** 引号 + 相对前缀 + lib/：'../lib/x'、'./lib/x'、'../../lib/x'。 */
const SPECIFIER = /(["'`](?:\.{1,2}\/)+)lib\//g
/** 引号里以 lib/ 开头的整串：'lib/x.mjs'、'lib/core.mjs#checkSeed'、'lib/'。 */
const QUOTED_LITERAL = /(["'`])lib\/([^"'`\n]*)\1/g
/**
 * test/ 只改**真正的 import specifier**：fixture 里那些 `'./lib/a.mjs'` 是夹具数据，
 * 改了会让断言与夹具脱钩（T-20261128111805 实测：claims-gate / desc-model 两处被误改）。
 */
const IMPORT_PATTERNS = [
  /(\bfrom\s+["'`](?:\.{1,2}\/)+)lib\//g,
  /(\bimport\s*\(\s*["'`](?:\.{1,2}\/)+)lib\//g,
  /(\brequire\s*\(\s*["'`](?:\.{1,2}\/)+)lib\//g,
]

const ENTRIES = ['index.js', 'tasks.js', 'gates.js', 'experiments.js', 'tui-host.js', 'tui-panel.js', 'client.js']

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function listFiles(dir, suffix) {
  let names = []
  try {
    names = fs.readdirSync(path.join(ROOT, dir))
  } catch {
    return []
  }
  return names.filter((name) => name.endsWith(suffix)).sort().map((name) => dir + '/' + name)
}

/** 收集 module-domain.json 里三类「以 lib/ 开头」的条目（结构化，保证计数与写盘一致）。 */
function collectDomain() {
  const data = readJson(DATA_FILE)
  const items = []
  const modules = data.modules ?? {}
  for (const [moduleName, mod] of Object.entries(modules)) {
    if (mod === null || typeof mod !== 'object') continue
    for (const group of ['owns', 'shared', 'tests']) {
      const list = Array.isArray(mod[group]) ? mod[group] : []
      for (const entry of list) {
        if (typeof entry !== 'string' || entry.startsWith('lib/') === false) continue
        items.push({ rule: 'R1', where: moduleName + '.' + group, from: entry, to: TARGET_PREFIX + entry.slice(4) })
      }
    }
    const sections = mod.sections
    if (sections !== null && typeof sections === 'object' && Array.isArray(sections) === false) {
      for (const key of Object.keys(sections)) {
        if (key.startsWith('lib/') === false) continue
        items.push({ rule: 'R2', where: moduleName + '.sections', from: key, to: TARGET_PREFIX + key.slice(4) })
      }
    }
  }
  const sections = data.sections
  if (sections !== null && typeof sections === 'object' && Array.isArray(sections) === false) {
    for (const key of Object.keys(sections)) {
      if (key.startsWith('lib/') === false) continue
      items.push({ rule: 'R2', where: 'sections', from: key, to: TARGET_PREFIX + key.slice(4) })
    }
  }
  const aspects = data.aspects
  if (aspects !== null && typeof aspects === 'object' && Array.isArray(aspects) === false) {
    for (const [name, aspect] of Object.entries(aspects)) {
      const list = aspect !== null && typeof aspect === 'object' && Array.isArray(aspect.files) ? aspect.files : []
      for (const entry of list) {
        if (typeof entry !== 'string' || entry.startsWith('lib/') === false) continue
        items.push({ rule: 'R2b', where: 'aspects.' + name + '.files', from: entry, to: TARGET_PREFIX + entry.slice(4) })
      }
    }
  }
  return items
}

/** 逐文件跑正则，返回 {rule, where, from, to} 清单。 */
function collectPattern(rule, files, patterns) {
  const items = []
  for (const file of files) {
    let source
    try {
      source = fs.readFileSync(path.join(ROOT, file), 'utf8')
    } catch {
      continue
    }
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        const from = match[0]
        if (from.includes(TARGET_PREFIX)) continue
        items.push({ rule: rule, where: file, from: from, to: from.replace(/lib\//, TARGET_PREFIX) })
      }
    }
  }
  return items
}

function collect() {
  const items = [...collectDomain()]
  items.push(...collectPattern('R3', listFiles('test', '.test.mjs'), IMPORT_PATTERNS))
  items.push(...collectPattern('R4', ENTRIES, [SPECIFIER, QUOTED_LITERAL]))
  items.push(...collectPattern('R5', listFiles('bin', '.mjs'), [SPECIFIER, QUOTED_LITERAL]))
  const scripts = listFiles('scripts', '.mjs').filter((file) => file !== 'scripts/migrate-paths.mjs')
  items.push(...collectPattern('R6', scripts, [SPECIFIER, QUOTED_LITERAL]))
  return items
}

/** 就地替换一段文本，返回 {text, changed}。patterns 决定这一组文件允许被哪几条规则改。 */
function rewrite(text, patterns) {
  let changed = 0
  let next = text
  if (patterns.includes('specifier')) {
    next = next.replace(SPECIFIER, (match, prefix) => {
      changed += 1
      return prefix + TARGET_PREFIX
    })
  }
  if (patterns.includes('import')) {
    for (const pattern of IMPORT_PATTERNS) {
      next = next.replace(pattern, (match, prefix) => {
        changed += 1
        return prefix + TARGET_PREFIX
      })
    }
  }
  if (patterns.includes('quoted')) {
    next = next.replace(QUOTED_LITERAL, (match, quote, tail) => {
      changed += 1
      return quote + TARGET_PREFIX + tail + quote
    })
  }
  return { text: next, changed: changed }
}

/** module-domain.json：只替换「整串命中」的 JSON 字符串字面量，保持原格式化。 */
function rewriteDomain(text, items) {
  const mapping = new Map()
  for (const item of items) mapping.set(item.from, item.to)
  let changed = 0
  const next = text.replace(/"((?:[^"\\]|\\.)*)"/g, (match, body) => {
    if (mapping.has(body) === false) return match
    changed += 1
    return '"' + mapping.get(body) + '"'
  })
  return { text: next, changed: changed }
}

function writeAll(items) {
  const plan = new Map()
  for (const item of items) {
    if (item.rule === 'R1' || item.rule === 'R2' || item.rule === 'R2b') continue
    if (plan.has(item.where) === false) plan.set(item.where, [])
    plan.get(item.where).push(item)
  }
  let changed = 0
  for (const file of plan.keys()) {
    const ruleIds = new Set(plan.get(file).map((item) => item.rule))
    // R3（test/）只改相对 import specifier：测试里还有大量 fixture 自己的 lib/ 字面量，不能碰。
    const patterns = ruleIds.has('R3') ? ['import'] : ['specifier', 'quoted']
    const absolute = path.join(ROOT, file)
    const before = fs.readFileSync(absolute, 'utf8')
    const after = rewrite(before, patterns)
    if (after.text !== before) {
      fs.writeFileSync(absolute, after.text)
      changed += after.changed
    }
  }
  const domainItems = items.filter((item) => item.rule === 'R1' || item.rule === 'R2' || item.rule === 'R2b')
  if (domainItems.length > 0) {
    const before = fs.readFileSync(DATA_FILE, 'utf8')
    const after = rewriteDomain(before, domainItems)
    if (after.text !== before) {
      fs.writeFileSync(DATA_FILE, after.text)
      changed += after.changed
    }
  }
  return changed
}

function printReport(items, mode) {
  const counts = Object.fromEntries(RULES.map((rule) => [rule.id, 0]))
  for (const item of items) counts[item.rule] = (counts[item.rule] ?? 0) + 1
  const summary = RULES.map((rule) => rule.id + '=' + (counts[rule.id] ?? 0)).join(' ')
  process.stdout.write('migrate-paths（' + mode + '）\n')
  process.stdout.write('数据源：docs/module-domain.json + test/*.test.mjs + 根入口 + bin/ + scripts/\n')
  process.stdout.write('将改 ' + items.length + ' 处：' + summary + '\n')
  if (items.length === 0) return
  process.stdout.write('\n按规则样例（每组最多 ' + SAMPLES_PER_RULE + ' 条）\n')
  for (const rule of RULES) {
    const group = items.filter((item) => item.rule === rule.id)
    if (group.length === 0) continue
    process.stdout.write('\n' + rule.id + ' ' + rule.title + '（' + group.length + ' 处）\n')
    for (const item of group.slice(0, SAMPLES_PER_RULE)) {
      process.stdout.write('  ' + item.where + '：' + item.from + '  →  ' + item.to + '\n')
    }
    if (group.length > SAMPLES_PER_RULE) process.stdout.write('  …还有 ' + (group.length - SAMPLES_PER_RULE) + ' 处\n')
  }
}

function main(argv) {
  const unknown = argv.filter((arg) => arg !== '--dry-run' && arg !== '--write')
  if (unknown.length > 0) {
    process.stderr.write('用法：node scripts/migrate-paths.mjs [--dry-run|--write]\n')
    return 2
  }
  const items = collect()
  if (argv.includes('--write') === false) {
    printReport(items, 'dry-run，未写盘')
    return 0
  }
  const changed = writeAll(items)
  process.stdout.write('migrate-paths（--write）\n')
  process.stdout.write('计划 ' + items.length + ' 处，实际改写 ' + changed + ' 处' + (changed === items.length ? '' : '（不一致：同一字面量被多条规则覆盖，或已迁移过）') + '\n')
  return 0
}

// 被 `| head` 截断时别把 EPIPE 当崩溃（只读报告脚本，exit 0 即可）。
process.stdout.on('error', (error) => {
  if (error !== null && error !== undefined && error.code === 'EPIPE') process.exit(0)
})

process.exitCode = main(process.argv.slice(2))
