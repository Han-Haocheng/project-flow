#!/usr/bin/env node
// dup-scan.mjs — 六类重复扫描 + 基线棘轮（零依赖，Node 20）。
//
// 判据只有一条：同一事实是否存在两个可写的副本；同一概念是否有两个正名；
// 同一动作是否有两个非薄包装入口。
//
// 六类：
//   1 code   函数体复制：规范化（去注释/去字符串/统一空白）后取 3 行 shingle 的
//            Jaccard >= 0.7，且函数声明块 >= 8 行（签名行到闭合括号）；按相似度排序。
//   2 symbol 同名导出在多文件重复定义；同实现异名（Jaccard = 1 且名字不同）。
//   3 fact   docs/*.md + README.md + CONTRACT.md 里的 "N 条命令 / N 步 / N 个用例 /
//            N 个模块 / N 个文件"：同一事实（单位 + 最近标识符）多处出现 -> 取值不同报冲突，
//            取值相同报 "可收敛"。生成物不计。
//   4 entry  scripts/*.mjs 与 CLI 子命令同义（脚本名 token 命中 SPEC 动词），且脚本
//            import 了 packages/core 或 packages/cli 的实现 -> 非薄包装入口。
//   5 config .github/workflows/*.yml 的 node 版本 / 测试命令 与 package.json 的
//            engines.node / scripts.test 比对；engines.node 缺失即报。
//   6 term   读 docs/glossary.md 的废弃别名表（第三列为可扫描），扫 packages/** 的
//            声明名是否用了废弃别名；warn 档，不参与退出码。
//
// 基线 docs/dup-baseline.json：{code, symbol, fact, entry, config, recordedAt}。
//   - 默认 check：任一计数 > 基线 -> exit 1；< 基线 -> 提示推进基线但不红；
//   - --write-baseline 落/推进基线；上调必须 --force 且 --reason 非空。
//
// 用法：
//   node scripts/dup-scan.mjs [check] [--root <dir>] [--json]
//   node scripts/dup-scan.mjs --write-baseline [--force --reason "..."] [--json]
//   node scripts/dup-scan.mjs --help
//
// 退出码：0 正常 / 1 超过基线或基线缺失 / 2 用法错误。

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isGeneratedDoc } from './doc-counts.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(HERE, '..')
const BASELINE_REL = path.join('docs', 'dup-baseline.json')
const BASELINE_KEYS = ['code', 'symbol', 'fact', 'entry', 'config']
const SCAN_DIRS = ['packages', 'test', 'scripts', '.selftest']
const SKIP_DIRS = new Set(['node_modules', '.git', '.agents', '.worktrees', '.dsh-ops', '.agents-backups', 'coverage'])
const CODE_EXTS = new Set(['.mjs', '.js'])

// 反引号用 charCode 造，避免本文件自身被 shell/编辑器模板化时踩到。
const BACKTICK = String.fromCharCode(96)
const FENCE = BACKTICK + BACKTICK + BACKTICK
const SEP = '\u0001'
const SHINGLE_LINES = 3
const SIMILARITY_MIN = 0.7
const MIN_BODY_LINES = 8 // 声明块行数（见 collectFunctions 的 spanLines）
const SHINGLE_ID_CAP = 80

const FACT_UNITS = '(条命令|步|个用例|个模块|个文件|个测试)'
const FACT_RE = new RegExp('(\\d+)\\s*' + FACT_UNITS, 'g')
const THRESHOLD_CHARS = new Set(['≥', '≤', '<', '>', '≈', '~'])
const EXPORT_DECL_RE = /(?:^|\n)export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g
const DECL_NAME_RE = /(?:^|\n)(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g
const FN_DECL_RE = /(?:^|\n)(?:export\s+default\s+)?(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g
const FN_ARROW_RE = /(?:^|\n)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^()]*(?:\([^()]*\)[^()]*)*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g

// ------------------------------------------------------------------ 文本工具

/** 读文本；读不到返回 null（调用方自己决定算不算问题）。 */
function readTextSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** 下标所在行号（1 起）。 */
function lineAt(text, index) {
  let line = 1
  const stop = Math.min(index, text.length)
  for (let i = 0; i < stop; i += 1) if (text[i] === '\n') line += 1
  return line
}

function toRel(root, file) {
  return path.relative(root, file).split(path.sep).join('/')
}

/** 斜杠是否开启正则字面量（而不是除号）。 */
function regexAllowed(source, i) {
  let j = i - 1
  while (j >= 0 && (source[j] === ' ' || source[j] === '\t' || source[j] === '\n' || source[j] === '\r')) j -= 1
  if (j < 0) return true
  const prev = source[j]
  if ('(,=:[!&|?{};+-*%<>~^'.includes(prev)) return true
  const word = /([A-Za-z_$][\w$]*)$/.exec(source.slice(Math.max(0, j - 9), j + 1))
  if (word === null) return false
  return ['return', 'typeof', 'case', 'in', 'of', 'await', 'void', 'delete', 'new'].includes(word[1])
}

/** 正则字面量结束位置；不是正则返回 -1。 */
function skipRegex(source, i) {
  let j = i + 1
  let inClass = false
  while (j < source.length) {
    const c = source[j]
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === '\n') return -1
    if (c === '[') inClass = true
    else if (c === ']') inClass = false
    else if (c === '/' && !inClass) return j + 1
    j += 1
  }
  return -1
}

/**
 * 把注释、字符串、模板、正则字面量整体涂成空格（换行保留），长度不变。
 * 长度不变是关键：掩码上的正则下标可以直接切原文。
 */
export function maskSource(source) {
  const chars = source.split('')
  const n = chars.length
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) if (chars[k] !== '\n') chars[k] = ' '
  }
  let i = 0
  while (i < n) {
    const c = source[i]
    if (c === '/' && source[i + 1] === '/') {
      let j = i
      while (j < n && source[j] !== '\n') j += 1
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      blank(i, stop)
      i = stop
      continue
    }
    if (c === '/' && regexAllowed(source, i)) {
      const end = skipRegex(source, i)
      if (end > i) {
        blank(i, end)
        i = end
        continue
      }
    }
    if (c === "'" || c === '"' || c === BACKTICK) {
      let j = i + 1
      while (j < n) {
        if (source[j] === '\\') {
          j += 2
          continue
        }
        if (source[j] === c) {
          j += 1
          break
        }
        j += 1
      }
      blank(i, j)
      i = j
      continue
    }
    i += 1
  }
  return chars.join('')
}

/** 掩码上的配对扫描（字符串/注释已被涂白，直接数括号）。 */
function findClosing(masked, openIndex, openChar, closeChar) {
  let depth = 0
  for (let i = openIndex; i < masked.length; i += 1) {
    if (masked[i] === openChar) depth += 1
    else if (masked[i] === closeChar) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

// ------------------------------------------------------------------ 源文件

/** 递归收集源码文件（跳过 .git/.agents/node_modules 等）。 */
function walkSourceFiles(dir, out) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walkSourceFiles(full, out)
    } else if (entry.isFile() && CODE_EXTS.has(path.extname(entry.name))) {
      out.push(full)
    }
  }
}

function readSources(root) {
  const files = []
  for (const dir of SCAN_DIRS) walkSourceFiles(path.join(root, dir), files)
  const sources = []
  for (const file of files.sort()) {
    const text = readTextSafe(file)
    if (text === null) continue
    sources.push({ file, rel: toRel(root, file), text, masked: maskSource(text) })
  }
  return sources
}

// ------------------------------------------------------------------ 1 code / 2 symbol

/** 函数体规范化：掩码掉注释/字符串，压空白，回非空行数组。 */
function normalizeBody(body) {
  return maskSource(body)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
}

function shinglesOf(lines) {
  const set = new Set()
  if (lines.length < SHINGLE_LINES) {
    set.add(lines.join(SEP))
    return set
  }
  for (let i = 0; i + SHINGLE_LINES <= lines.length; i += 1) {
    set.add(lines.slice(i, i + SHINGLE_LINES).join(SEP))
  }
  return set
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 1
  let shared = 0
  for (const item of a) if (b.has(item)) shared += 1
  const union = a.size + b.size - shared
  return union === 0 ? 0 : shared / union
}

/** 抽函数：声明式 function name(...) 与 const name = (...) => {（仅模块级）。 */
export function collectFunctions(document) {
  const funcs = []
  const masked = document.masked
  const text = document.text

  const push = (name, declIndex, bodyOpen) => {
    const bodyClose = findClosing(masked, bodyOpen, '{', '}')
    if (bodyClose === -1) return
    const declLine = lineAt(masked, declIndex)
    const spanLines = lineAt(masked, bodyClose) - declLine + 1
    // 判据「函数体 >= 8 行」按声明块算：从 function/=> 那行到闭合 }（含签名）。
    // 只数花括号内的行会把 8 行的 expectFlowError 这种复制漏掉（体内 6 行）。
    if (spanLines < MIN_BODY_LINES) return
    const lines = normalizeBody(text.slice(bodyOpen + 1, bodyClose))
    funcs.push({
      file: document.rel,
      name,
      line: declLine,
      lines,
      shingles: shinglesOf(lines),
      size: lines.length,
      span: spanLines,
    })
  }

  FN_DECL_RE.lastIndex = 0
  let match = FN_DECL_RE.exec(masked)
  while (match !== null) {
    const openParen = match.index + match[0].length - 1
    const closeParen = findClosing(masked, openParen, '(', ')')
    if (closeParen !== -1) {
      const bodyOpen = masked.indexOf('{', closeParen + 1)
      const between = bodyOpen === -1 ? '' : masked.slice(closeParen + 1, bodyOpen)
      if (bodyOpen !== -1 && between.length < 200 && !between.includes(';')) push(match[1], match.index, bodyOpen)
    }
    match = FN_DECL_RE.exec(masked)
  }

  FN_ARROW_RE.lastIndex = 0
  match = FN_ARROW_RE.exec(masked)
  while (match !== null) {
    push(match[1], match.index, match.index + match[0].length - 1)
    match = FN_ARROW_RE.exec(masked)
  }
  return funcs
}

export function codeFindings(funcs) {
  const index = new Map()
  funcs.forEach((fn, id) => {
    for (const shingle of fn.shingles) {
      if (!index.has(shingle)) index.set(shingle, [])
      index.get(shingle).push(id)
    }
  })

  const sharedCounts = new Map()
  for (const ids of index.values()) {
    if (ids.length < 2 || ids.length > SHINGLE_ID_CAP) continue
    for (let a = 0; a < ids.length; a += 1) {
      for (let b = a + 1; b < ids.length; b += 1) {
        const left = Math.min(ids[a], ids[b])
        const right = Math.max(ids[a], ids[b])
        const key = left + ':' + right
        sharedCounts.set(key, (sharedCounts.get(key) ?? 0) + 1)
      }
    }
  }

  const pairs = []
  for (const key of sharedCounts.keys()) {
    const [left, right] = key.split(':').map(Number)
    const a = funcs[left]
    const b = funcs[right]
    const similarity = jaccard(a.shingles, b.shingles)
    if (similarity < SIMILARITY_MIN) continue
    pairs.push({
      a: { file: a.file, line: a.line, name: a.name, lines: a.size },
      b: { file: b.file, line: b.line, name: b.name, lines: b.size },
      similarity: Math.round(similarity * 1000) / 1000,
      identical: similarity === 1,
    })
  }
  pairs.sort((x, y) => y.similarity - x.similarity || x.a.file.localeCompare(y.a.file) || x.a.line - y.a.line)
  return { count: pairs.length, pairs }
}

export function symbolFindings(sources, codePairs) {
  const declared = new Map()
  for (const document of sources) {
    EXPORT_DECL_RE.lastIndex = 0
    let match = EXPORT_DECL_RE.exec(document.masked)
    while (match !== null) {
      const name = match[1]
      if (!declared.has(name)) declared.set(name, [])
      declared.get(name).push({ file: document.rel, line: lineAt(document.masked, match.index) })
      match = EXPORT_DECL_RE.exec(document.masked)
    }
  }
  const groups = []
  for (const [name, sites] of declared) {
    const files = [...new Set(sites.map((site) => site.file))]
    if (files.length < 2) continue
    groups.push({ name, files, sites })
  }
  groups.sort((x, y) => x.name.localeCompare(y.name))

  const sameImpl = codePairs
    .filter((pair) => pair.identical && pair.a.name !== pair.b.name)
    .map((pair) => ({
      nameA: pair.a.name,
      nameB: pair.b.name,
      fileA: pair.a.file,
      fileB: pair.b.file,
      lineA: pair.a.line,
      lineB: pair.b.line,
      similarity: pair.similarity,
    }))
  return { count: groups.length + sameImpl.length, groups, sameImpl }
}

// ------------------------------------------------------------------ 3 fact

/** 行内代码按反引号成对涂白。 */
function maskInlineCode(line) {
  const chars = line.split('')
  let inCode = false
  let i = 0
  while (i < line.length) {
    if (line[i] === BACKTICK) {
      let j = i
      while (j < line.length && line[j] === BACKTICK) j += 1
      for (let k = i; k < j; k += 1) chars[k] = ' '
      inCode = !inCode
      i = j
      continue
    }
    if (inCode) chars[i] = ' '
    i += 1
  }
  return chars.join('')
}

export function maskMarkdown(source) {
  const lines = source.split('\n')
  const out = []
  let fence = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith(FENCE) || trimmed.startsWith('~~~')) {
      fence = !fence
      out.push(' '.repeat(line.length))
      continue
    }
    if (fence) {
      out.push(' '.repeat(line.length))
      continue
    }
    out.push(maskInlineCode(line))
  }
  return out.join('\n')
}

function sameLineEnd(text, index) {
  const end = text.indexOf('\n', index)
  return end === -1 ? text.length : end
}

function nearestSubject(masked, index) {
  const lineStart = masked.lastIndexOf('\n', index) + 1
  const head = masked.slice(lineStart, index)
  const before = head.match(/[A-Za-z_][\w.-]*/g)
  if (before !== null && before.length > 0) return before[before.length - 1].toLowerCase()
  const lineEnd = sameLineEnd(masked, index)
  const after = masked.slice(index, lineEnd).match(/[A-Za-z_][\w.-]*/g)
  return after !== null && after.length > 0 ? after[0].toLowerCase() : ''
}

function narrativeDocs(root) {
  const files = []
  let entries = []
  try {
    entries = fs.readdirSync(path.join(root, 'docs'), { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.md')) files.push(path.join(root, 'docs', entry.name))
  }
  for (const name of ['README.md', 'CONTRACT.md']) {
    const file = path.join(root, name)
    if (fs.existsSync(file)) files.push(file)
  }
  return files.sort()
}

export function factFindings(root) {
  const occurrences = []
  for (const file of narrativeDocs(root)) {
    const source = readTextSafe(file)
    if (source === null) continue
    const rel = toRel(root, file)
    if (rel !== 'CONTRACT.md' && isGeneratedDoc(source)) continue
    const masked = maskMarkdown(source)
    FACT_RE.lastIndex = 0
    let match = FACT_RE.exec(masked)
    while (match !== null) {
      const index = match.index
      const digits = match[1]
      const unit = match[2]
      const before = masked.slice(Math.max(0, index - 6), index)
      const thresholdProbe = masked.slice(Math.max(0, index - 2), index).replace(/\s+$/, '')
      const skipByThreshold = thresholdProbe.length > 0 && THRESHOLD_CHARS.has(thresholdProbe[thresholdProbe.length - 1])
      if (!/第\s*$/.test(before) && !skipByThreshold) {
        const subject = nearestSubject(masked, index)
        occurrences.push({
          key: (subject.length > 0 ? subject : '-') + '|' + unit,
          file: rel,
          line: lineAt(masked, index),
          value: Number(digits),
          unit,
          subject,
        })
      }
      match = FACT_RE.exec(masked)
    }
  }

  // 同一行同一事实可能出现多次（表格里并列两列），按 文件:行:值:单位 去重。
  const unique = []
  const seen = new Set()
  for (const hit of occurrences) {
    const siteKey = hit.file + ':' + hit.line + ':' + hit.value + ':' + hit.unit
    if (seen.has(siteKey)) continue
    seen.add(siteKey)
    unique.push(hit)
  }
  const byKey = new Map()
  for (const hit of unique) {
    if (!byKey.has(hit.key)) byKey.set(hit.key, [])
    byKey.get(hit.key).push(hit)
  }
  const conflicts = []
  const convergent = []
  for (const [key, hits] of byKey) {
    if (hits.length < 2) continue
    const distinct = [...new Set(hits.map((hit) => hit.value))].sort((a, b) => a - b)
    const sites = hits.map((hit) => ({ file: hit.file, line: hit.line, value: hit.value }))
    if (distinct.length > 1) conflicts.push({ key, unit: hits[0].unit, values: distinct, sites })
    else convergent.push({ key, unit: hits[0].unit, value: distinct[0], sites })
  }
  conflicts.sort((x, y) => x.key.localeCompare(y.key))
  convergent.sort((x, y) => x.key.localeCompare(y.key))
  return { count: conflicts.length + convergent.length, conflicts, convergent, occurrences: occurrences.length }
}

// ------------------------------------------------------------------ 4 entry

function cliVerbs(root) {
  const file = path.join(root, 'packages', 'cli', 'bin', 'flow.mjs')
  const source = readTextSafe(file)
  if (source === null) return new Set()
  const verbs = new Set()
  for (const match of source.matchAll(/^  ([a-z][a-z0-9-]*):\s/gm)) verbs.add(match[1])
  return verbs
}

function scriptImports(source) {
  const imports = []
  for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
    const spec = match[1]
    if (!/(^|\/)(packages\/(core|cli))\//.test(spec)) continue
    imports.push(spec)
  }
  return imports
}

export function entryFindings(root) {
  const verbs = cliVerbs(root)
  const dir = path.join(root, 'scripts')
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort()
  } catch {
    names = []
  }
  const items = []
  for (const name of names) {
    const base = name.replace(/\.mjs$/, '')
    const tokens = base.split('-')
    const commands = tokens.filter((token) => verbs.has(token))
    if (commands.length === 0) continue
    const source = readTextSafe(path.join(dir, name))
    if (source === null) continue
    const imports = scriptImports(source)
    if (imports.length === 0) continue
    items.push({ script: 'scripts/' + name, commands, imports })
  }
  return { count: items.length, items, verbs: verbs.size }
}

// ------------------------------------------------------------------ 5 config

function majorOf(version) {
  const match = /^v?(\d+)/.exec(String(version).trim())
  return match === null ? null : Number(match[1])
}

/** engines 范围是否允许某主版本（支持 ^ ~ >= <= > < = 与空格复合、||）。 */
export function engineAllowsMajor(range, major) {
  const text = String(range).trim()
  if (text.length === 0) return true
  if (text.includes('||')) return text.split('||').some((part) => engineAllowsMajor(part, major))
  const parts = text.split(/\s+/).filter(Boolean)
  for (const part of parts) {
    const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/.exec(part)
    if (match === null) continue
    const op = match[1] ?? ''
    const bound = Number(match[2])
    if (op === '>=' && !(major >= bound)) return false
    if (op === '>' && !(major > bound)) return false
    if (op === '<=' && !(major <= bound)) return false
    if (op === '<' && !(major < bound)) return false
    if ((op === '^' || op === '~') && major !== bound) return false
    if ((op === '=' || op === '') && major !== bound) return false
  }
  return true
}

export function configFindings(root) {
  const items = []
  let pkg = null
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  } catch {
    pkg = null
  }
  if (pkg === null) {
    items.push({ kind: 'package-json-missing', file: 'package.json', detail: '读不到 package.json' })
    return { count: items.length, items, engines: null }
  }
  const engines = typeof pkg.engines === 'object' && pkg.engines !== null ? pkg.engines.node : undefined
  if (typeof engines !== 'string' || engines.trim().length === 0) {
    items.push({ kind: 'engines-missing', file: 'package.json', detail: '缺 engines.node（CI 的 node 版本没有可比对的真源）' })
  }

  const workflowDir = path.join(root, '.github', 'workflows')
  let workflows = []
  try {
    workflows = fs.readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name)).sort()
  } catch {
    workflows = []
  }
  const testScript = typeof pkg.scripts === 'object' && pkg.scripts !== null ? pkg.scripts.test : undefined
  const declaredTargets = new Set()
  if (typeof testScript === 'string') {
    for (const match of testScript.matchAll(/node\s+--test\s+([^\s'"]+)/g)) declaredTargets.add(match[1])
  }
  for (const name of workflows) {
    const rel = '.github/workflows/' + name
    const source = readTextSafe(path.join(workflowDir, name)) ?? ''
    // YAML 注释里出现的命令不是真跑的（解释某步为何这样写），先剔掉。
    const body = source.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
    for (const match of body.matchAll(/node-version:\s*['"]?([0-9][0-9a-zA-Z.*x-]*)['"]?/g)) {
      const major = majorOf(match[1])
      if (major === null) continue
      if (typeof engines === 'string' && engines.trim().length > 0 && !engineAllowsMajor(engines, major)) {
        items.push({
          kind: 'node-version-mismatch',
          file: rel,
          detail: 'CI node-version=' + match[1] + ' 不在 package.json engines.node=' + engines + ' 允许的范围内',
        })
      }
    }
    for (const match of body.matchAll(/node\s+--test\s+([A-Za-z0-9_./-]+)/g)) {
      const target = match[1]
      if (declaredTargets.size === 0) {
        items.push({
          kind: 'test-script-missing',
          file: rel,
          detail: 'CI 跑 node --test ' + target + '，但 package.json 没有 scripts.test 声明',
        })
      } else if (!declaredTargets.has(target)) {
        items.push({
          kind: 'test-target-mismatch',
          file: rel,
          detail: 'CI 跑 node --test ' + target + '，package.json scripts.test 声明的是 ' + [...declaredTargets].join(' '),
        })
      }
    }
  }
  return { count: items.length, items, engines: typeof engines === 'string' ? engines : null }
}

// ------------------------------------------------------------------ 6 term

function glossaryAliases(root) {
  const file = path.join(root, 'docs', 'glossary.md')
  const source = readTextSafe(file)
  if (source === null) return { aliases: [], found: false }
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line.includes('dup-scan:aliases'))
  const aliases = []
  if (start !== -1) {
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i].trim()
      if (line.startsWith('## ')) break
      if (!line.startsWith('|')) {
        if (line.length === 0 && aliases.length > 0) break
        continue
      }
      const cells = line.split('|').map((cell) => cell.trim())
      if (cells.length < 5) continue
      const canonical = cells[1]
      const aliasCell = cells[2]
      const scannable = cells[3]
      if (!/^[A-Za-z][\w-]*$/.test(canonical)) continue
      if (!/^(是|yes|true)$/i.test(scannable)) continue
      for (const alias of aliasCell.split(/[,，、]/).map((item) => item.trim()).filter(Boolean)) {
        aliases.push({ alias: alias.toLowerCase(), canonical })
      }
    }
  }
  return { aliases, found: true }
}

function nameWords(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean)
}

export function termFindings(root, sources) {
  const glossary = glossaryAliases(root)
  const warnings = []
  if (glossary.aliases.length > 0) {
    for (const document of sources) {
      if (!document.rel.startsWith('packages/')) continue
      DECL_NAME_RE.lastIndex = 0
      let match = DECL_NAME_RE.exec(document.masked)
      while (match !== null) {
        const name = match[1]
        const words = nameWords(name)
        for (const entry of glossary.aliases) {
          if (words.includes(entry.alias)) {
            warnings.push({
              file: document.rel,
              line: lineAt(document.masked, match.index),
              name,
              alias: entry.alias,
              canonical: entry.canonical,
            })
          }
        }
        match = DECL_NAME_RE.exec(document.masked)
      }
    }
  }
  warnings.sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line)
  return { count: warnings.length, warnings, aliases: glossary.aliases.length, glossary: glossary.found }
}

// ------------------------------------------------------------------ 汇总

export function scan(root) {
  const sources = readSources(root)
  const funcs = []
  for (const document of sources) funcs.push(...collectFunctions(document))
  const code = codeFindings(funcs)
  const symbol = symbolFindings(sources, code.pairs)
  return {
    code,
    symbol,
    fact: factFindings(root),
    entry: entryFindings(root),
    config: configFindings(root),
    term: termFindings(root, sources),
  }
}

export function dupCounts(report) {
  return {
    code: report.code.count,
    symbol: report.symbol.count,
    fact: report.fact.count,
    entry: report.entry.count,
    config: report.config.count,
  }
}

function readBaseline(root) {
  const file = path.join(root, BASELINE_REL)
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const numbers = {}
  for (const key of BASELINE_KEYS) {
    if (!Number.isInteger(parsed[key]) || parsed[key] < 0) return null
    numbers[key] = parsed[key]
  }
  numbers.recordedAt = typeof parsed.recordedAt === 'string' ? parsed.recordedAt : ''
  return numbers
}

// ------------------------------------------------------------------ 输出

function printJson(report, baseline, ratchet) {
  const payload = Object.assign({}, report, { baseline, ratchet: ratchet ?? null })
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
}

function formatCount(value, baseline) {
  const label = String(value).padStart(3, ' ')
  return baseline === null || baseline === undefined ? label + '（无基线）' : label + '（基线 ' + baseline + '）'
}

function printHuman(root, report, baseline, ratchet) {
  const out = []
  out.push('dup-scan（根：' + root + '）')
  const labels = { code: 'code  ', symbol: 'symbol', fact: 'fact  ', entry: 'entry ', config: 'config' }
  for (const key of BASELINE_KEYS) {
    const count = report[key].count
    const base = baseline === null ? null : baseline[key]
    const verdict = baseline === null ? '？' : count > base ? '✗ 超基线' : count < base ? '↓ 债务下降' : '✓'
    out.push('  ' + labels[key] + ' ' + formatCount(count, base) + '  ' + verdict)
  }
  out.push('  term   ' + String(report.term.count).padStart(3, ' ') + '（warn 档，不判红）')
  if (report.code.pairs.length > 0) {
    out.push('')
    out.push('复制最相似的 5 对：')
    for (const pair of report.code.pairs.slice(0, 5)) {
      out.push('  ' + pair.similarity.toFixed(2) + '  ' + pair.a.file + ':' + pair.a.line + ' ' + pair.a.name + '  <->  ' + pair.b.file + ':' + pair.b.line + ' ' + pair.b.name)
    }
  }
  if (report.symbol.groups.length > 0) {
    out.push('')
    out.push('同名导出：' + report.symbol.groups.slice(0, 5).map((group) => group.name + '（' + group.files.join('、') + '）').join('；'))
  }
  if (report.fact.conflicts.length > 0) {
    out.push('')
    out.push('事实冲突：')
    for (const conflict of report.fact.conflicts.slice(0, 5)) {
      out.push('  ' + conflict.key + ' = ' + conflict.values.join(' / ') + '   ' + conflict.sites.map((site) => site.file + ':' + site.line + '=' + site.value).join('，'))
    }
  }
  if (report.entry.items.length > 0) {
    out.push('')
    out.push('非薄包装入口：')
    for (const item of report.entry.items) out.push('  ' + item.script + '  ~ flow ' + item.commands.join('/') + '   import: ' + item.imports.join(', '))
  }
  if (report.config.items.length > 0) {
    out.push('')
    out.push('配置不一致：')
    for (const item of report.config.items) out.push('  [' + item.kind + '] ' + item.file + ' — ' + item.detail)
  }
  if (report.term.warnings.length > 0) {
    out.push('')
    out.push('废弃别名 warn（前 8 条）：')
    for (const warning of report.term.warnings.slice(0, 8)) {
      out.push('  ' + warning.file + ':' + warning.line + ' ' + warning.name + ' 用了废弃别名 ' + warning.alias + '（正名 ' + warning.canonical + '）')
    }
  }
  if (ratchet !== null && ratchet !== undefined && ratchet.drift.length > 0) {
    out.push('')
    out.push('✗ 超过基线：' + ratchet.drift.map((key) => key + ' ' + report[key].count + ' > ' + baseline[key]).join('，'))
  }
  process.stdout.write(out.join('\n') + '\n')
}

// ------------------------------------------------------------------ 主流程

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { root: '', json: false, writeBaseline: false, force: false, reason: '', help: false, command: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--root') {
      opts.root = argv[i + 1] ?? ''
      if (opts.root.length === 0 || opts.root.startsWith('--')) throw new UsageError('--root 需要一个目录')
      i += 1
    } else if (arg === '--reason') {
      opts.reason = argv[i + 1] ?? ''
      if (opts.reason.startsWith('--')) throw new UsageError('--reason 需要一段说明')
      i += 1
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--write-baseline') {
      opts.writeBaseline = true
    } else if (arg === '--force') {
      opts.force = true
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg.startsWith('-')) {
      throw new UsageError('未知参数：' + arg)
    } else if (opts.command.length === 0) {
      opts.command = arg
    } else {
      throw new UsageError('多余的位置参数：' + arg)
    }
  }
  if (opts.command.length > 0 && opts.command !== 'check' && opts.command !== 'scan') {
    throw new UsageError('未知子命令：' + opts.command + '（可用 check / scan）')
  }
  return opts
}

function printUsage() {
  process.stdout.write([
    'dup-scan：六类重复扫描 + 基线棘轮（零依赖）',
    '',
    '  node scripts/dup-scan.mjs [check|scan] [--root <dir>] [--json]',
    '  node scripts/dup-scan.mjs --write-baseline [--force --reason "..."] [--json]',
    '',
    '六类：code（函数体复制）/ symbol（同名导出、同实现异名）/ fact（文档派生数冲突）/',
    '      entry（非薄包装入口）/ config（CI 与 package.json）/ term（废弃别名，warn）',
    '',
    '基线：docs/dup-baseline.json 的 {code,symbol,fact,entry,config}。',
    '  计数 > 基线 -> exit 1；< 基线 -> 提示推进基线但不红；上调基线必须 --force 且 --reason 非空。',
    '',
    '退出码：0 正常 / 1 超基线或基线缺失 / 2 用法错误',
  ].join('\n') + '\n')
}

function runCheck(root, report, opts) {
  const counts = dupCounts(report)
  const baseline = readBaseline(root)
  if (baseline === null) {
    if (opts.json) printJson(report, null, null)
    else printHuman(root, report, null, null)
    process.stderr.write('缺少 ' + BASELINE_REL + '：先运行 node scripts/dup-scan.mjs --write-baseline\n')
    return 1
  }
  const drift = BASELINE_KEYS.filter((key) => counts[key] > baseline[key])
  const drops = BASELINE_KEYS.filter((key) => counts[key] < baseline[key])
  if (opts.json) printJson(report, baseline, { ok: drift.length === 0, drift, drops })
  else printHuman(root, report, baseline, { drift, drops })
  if (drift.length > 0) {
    process.stderr.write('超过基线：' + drift.map((key) => key + ' ' + counts[key] + ' > ' + baseline[key]).join('，') + '\n')
    process.stderr.write('确认是合理债务才上调：node scripts/dup-scan.mjs --write-baseline --force --reason "..."\n')
    return 1
  }
  if (drops.length > 0) {
    process.stdout.write('债务下降，请推进基线：node scripts/dup-scan.mjs --write-baseline（' + drops.map((key) => key + ' ' + baseline[key] + ' -> ' + counts[key]).join('，') + '）\n')
  }
  process.stdout.write('dup-scan OK\n')
  return 0
}

function runWriteBaseline(root, report, opts) {
  const counts = dupCounts(report)
  const existing = readBaseline(root)
  const raise = existing === null ? [] : BASELINE_KEYS.filter((key) => counts[key] > existing[key])
  if (raise.length > 0 && !opts.force) {
    process.stderr.write('拒绝上调基线：' + raise.map((key) => key + ' ' + existing[key] + ' -> ' + counts[key]).join('，') + '\n')
    process.stderr.write('确需上调请加 --force 并写 --reason "为什么债务变大"\n')
    return 1
  }
  if (raise.length > 0 && opts.reason.trim().length === 0) {
    process.stderr.write('--force 上调基线必须配非空的 --reason "..."\n')
    return 2
  }
  const data = {
    code: counts.code,
    symbol: counts.symbol,
    fact: counts.fact,
    entry: counts.entry,
    config: counts.config,
    recordedAt: new Date().toISOString(),
  }
  const file = path.join(root, BASELINE_REL)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
  if (opts.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n')
  else process.stdout.write('已写入 ' + BASELINE_REL + '：' + JSON.stringify(counts) + '\n')
  return 0
}

function main(argv) {
  let opts
  try {
    opts = parseArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(error.message + '\n')
      return 2
    }
    throw error
  }
  if (opts.help) {
    printUsage()
    return 0
  }
  const root = opts.root.length > 0 ? path.resolve(opts.root) : DEFAULT_ROOT
  let stat = null
  try {
    stat = fs.statSync(root)
  } catch {
    process.stderr.write('根目录不存在：' + root + '\n')
    return 2
  }
  if (!stat.isDirectory()) {
    process.stderr.write('--root 必须是目录：' + root + '\n')
    return 2
  }
  const report = scan(root)
  if (opts.writeBaseline) return runWriteBaseline(root, report, opts)
  if (opts.command === 'scan') {
    if (opts.json) printJson(report, null, null)
    else printHuman(root, report, null, null)
    return 0
  }
  return runCheck(root, report, opts)
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) process.exit(main(process.argv.slice(2)))
