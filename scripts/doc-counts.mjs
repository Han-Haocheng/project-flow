#!/usr/bin/env node
// 文档数字同步（2026-11-09，审计项 7）：README 里的「N 用例（M 个文件）」是派生数，
// 以前每加一条测试都要手工改，还写错过一次。这里把「真值推导」收成唯一实现：
//   - `node scripts/doc-counts.mjs`         只读比对，过期 exit 1（可进 CI）
//   - `node scripts/doc-counts.mjs --fix`   就地改写 README 的那一行
//   - `--root <dir>`                        指定目标仓库（默认脚本所在仓库；须有 README.md 与 test/）
// 漂移测试 `test/t-20261106-doc-drift.test.mjs` import 同一个 `countTests()`，两套口径不会再分叉。
//
// 计数口径（与 `node --test` 的用例数逐次吻合）：`test/` 下每个 `*.test.mjs` 里，
// **行首**（无缩进）的 `test(` / `it(` 调用各算一条；helper 里的 `await test(` 不算。

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 默认根在调用时解析，避免模块加载期把 CLI 自身仓库算死。 */
function defaultRoot() {
  return path.resolve(HERE, '..')
}

/** README 的声明形状：「1234 用例（56 个文件）」。 */
const README_COUNTS = /(\d+)\s*用例（(\d+)\s*个文件）/
/** 行首的顶层 `test(` / `it(`。 */
const TEST_CALL = /^(?:test|it)\s*\(/

/**
 * 生成物标记：文档里写「生成物 / 不要手改」的文件是命令产物（例如 flow desc render），
 * 手改会在下次生成时被覆盖，所以派生数判据不查它们。
 */
const GENERATED_MARKERS = ['生成物', '不要手改', '自动生成', 'auto-generated', 'do not edit']

/** 文件内容是否声明了自己是生成物（只看前 12 行）。 */
export function isGeneratedDoc(source) {
  const head = String(source).split('\n').slice(0, 12).join('\n').toLowerCase()
  return GENERATED_MARKERS.some((marker) => head.includes(marker.toLowerCase()))
}

/** 叙述性文档：docs/*.md 与 README.md（CONTRACT 的契约表格与生成物不在范围内）。 */
export function narrativeDocFiles(root) {
  const files = []
  try {
    for (const entry of fs.readdirSync(path.join(root, 'docs'), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) files.push(path.join(root, 'docs', entry.name))
    }
  } catch {
    // 没有 docs/ 就当成没有叙述性文档
  }
  const readme = path.join(root, 'README.md')
  if (fs.existsSync(readme)) files.push(readme)
  return files.sort()
}

const BACKTICK = String.fromCharCode(96)
const FENCE = BACKTICK + BACKTICK + BACKTICK

function lineOf(text, index) {
  let line = 1
  const stop = Math.min(index, text.length)
  for (let i = 0; i < stop; i += 1) if (text[i] === '\n') line += 1
  return line
}

/** 行内代码按反引号成对涂白（长度不变，掩码下标可直接切原文）。 */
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

/** 围栏代码整段涂白，行内代码按反引号成对涂白（示例输出不是声明）。 */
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

/** 会过期的派生数：「N 条命令 / N 步 / N 个用例 / N 个模块 / N 个文件 / N 个测试」。 */
const HARDCODED_COUNT = /(\d+)\s*(条命令|步|个用例|个模块|个文件|个测试)/g
const COUNT_THRESHOLD_CHARS = new Set(['≥', '≤', '<', '>', '≈', '~'])

/** 数字最近的标识符（同一行内），用来给「同一事实」分组。 */
function nearestSubject(masked, index) {
  const lineStart = masked.lastIndexOf('\n', index) + 1
  const head = masked.slice(lineStart, index)
  const before = head.match(/[A-Za-z_][\w.-]*/g)
  if (before !== null && before.length > 0) return before[before.length - 1].toLowerCase()
  const end = masked.indexOf('\n', index)
  const tail = masked.slice(index, end === -1 ? masked.length : end)
  const after = tail.match(/[A-Za-z_][\w.-]*/g)
  return after !== null && after.length > 0 ? after[0].toLowerCase() : ''
}

/**
 * 抽叙述性文档里的硬编码派生数，返回 [{line, value, unit, subject}]。
 * 排除：行内/围栏代码（示例输出）、「第 N 步」（序号不是总数）、≥/≤ 阈值。
 */
export function hardcodedCounts(source, options = {}) {
  const skipLine = options.skipLine ?? null
  const masked = maskMarkdown(source)
  const rawLines = String(source).split('\n')
  const out = []
  HARDCODED_COUNT.lastIndex = 0
  let match = HARDCODED_COUNT.exec(masked)
  while (match !== null) {
    const index = match.index
    const line = lineOf(masked, index)
    const before = masked.slice(Math.max(0, index - 6), index)
    const probe = masked.slice(Math.max(0, index - 2), index).replace(/\s+$/, '')
    const threshold = probe.length > 0 && COUNT_THRESHOLD_CHARS.has(probe[probe.length - 1])
    const skippedByLine = skipLine !== null && skipLine.test(rawLines[line - 1] ?? '')
    if (!/第\s*$/.test(before) && !threshold && !skippedByLine) {
      out.push({ line, value: Number(match[1]), unit: match[2], subject: nearestSubject(masked, index) })
    }
    match = HARDCODED_COUNT.exec(masked)
  }
  return out
}

/** 叙述性文档里的硬编码派生数清单（生成物与 CONTRACT 不查）。 */
export function hardcodedCountViolations(root) {
  const violations = []
  for (const file of narrativeDocFiles(root)) {
    let source
    try {
      source = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (isGeneratedDoc(source)) continue
    const skipLine = path.basename(file) === 'README.md' ? README_COUNTS : null
    const rel = path.relative(root, file).split(path.sep).join('/')
    const seen = new Set()
    for (const hit of hardcodedCounts(source, { skipLine })) {
      const key = rel + ':' + hit.line + ':' + hit.value + ':' + hit.unit
      if (seen.has(key)) continue
      seen.add(key)
      violations.push({ file: rel, line: hit.line, value: hit.value, unit: hit.unit })
    }
  }
  return violations
}


/** `test/` 下的测试文件，按文件名排序（绝对路径）。 */
export function testFiles(root = defaultRoot()) {
  const dir = path.join(root, 'test')
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  return names
    // 与 node --test 的发现规则对齐：`*.test.mjs` 与 `*-test.mjs` 都会被运行。
    // 只认前者会让 `-test.mjs` 文件绕过 README 计数守卫（2026-11-11 审查 P1-4）。
    .filter((name) => /(?:\.test|[-_]test)\.mjs$/.test(name))
    .sort()
    .map((name) => path.join(dir, name))
}

/**
 * 实测用例数与文件数。
 * @returns `{tests, files}`
 */
export function countTests(root = defaultRoot()) {
  const files = testFiles(root)
  let tests = 0
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const line of source.split('\n')) {
      if (TEST_CALL.test(line)) tests += 1
    }
  }
  return { tests, files: files.length }
}

/** README 里声明的数字；没声明时 `null`（不是 0）。 */
export function readmeCounts(root = defaultRoot()) {
  let source
  try {
    source = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
  } catch {
    return null
  }
  const match = README_COUNTS.exec(source)
  return match === null ? null : { tests: Number(match[1]), files: Number(match[2]) }
}

/**
 * 比对（`fix:true` 时就地改写）。
 *
 * @returns `{ok, changed?, reason?, declared, actual}`
 *   `reason`: `no-declaration`（README 没写）| `stale`（只读模式下的不一致）
 */
export function syncReadmeCounts(root = defaultRoot(), options = {}) {
  const fix = options !== null && typeof options === 'object' && options.fix === true
  const actual = countTests(root)
  const declared = readmeCounts(root)
  if (declared === null) return { ok: true, changed: false, reason: 'no-declaration', declared, actual }
  const stale = declared.tests !== actual.tests || declared.files !== actual.files
  if (!stale) return { ok: true, changed: false, declared, actual }
  if (!fix) return { ok: false, reason: 'stale', declared, actual }
  const file = path.join(root, 'README.md')
  const source = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, source.replace(README_COUNTS, `${actual.tests} 用例（${actual.files} 个文件）`))
  return { ok: true, changed: true, declared, actual }
}

function main(argv) {
  const fix = argv.includes('--fix')
  const rootFlag = argv.indexOf('--root')
  let root = defaultRoot()
  if (rootFlag !== -1) {
    const value = argv[rootFlag + 1]
    if (value === undefined || value.startsWith('--')) {
      process.stderr.write('--root 需要一个目录\n')
      return 2
    }
    root = path.resolve(value)
    if (fs.existsSync(path.join(root, 'README.md')) === false) {
      process.stderr.write('该根下没有 README.md（' + root + '）：先确认 --root 或在该目录创建 README\n')
      return 2
    }
    if (fs.existsSync(path.join(root, 'test')) === false) {
      process.stderr.write('该根下没有 test/ 目录（' + root + '）：先确认 --root 或 flow init\n')
      return 2
    }
  }
  const result = syncReadmeCounts(root, { fix })
  const hardcoded = hardcodedCountViolations(root)
  const finish = (code) => {
    if (hardcoded.length === 0) return code
    for (const issue of hardcoded) {
      process.stderr.write(issue.file + ':' + issue.line + ' 硬编码派生数「' + issue.value + ' ' + issue.unit + '」：改为「以 <命令> 输出为准」（别手抄会过期的数字）\n')
    }
    return 1
  }
  const { actual, declared } = result
  if (result.reason === 'no-declaration') {
    process.stdout.write('README 未声明用例数（已允许）：如需固定数字可手动写「N 用例（M 个文件）」，doc-counts 会校验；当前实测 ' + actual.tests + ' 用例（' + actual.files + ' 个文件）\n')
    return finish(0)
  }
  if (result.ok === false) {
    process.stderr.write(
      `README 声明 ${declared.tests} 用例（${declared.files} 个文件），实测 ${actual.tests} 用例（${actual.files} 个文件）\n` +
        '修复：node scripts/doc-counts.mjs --fix\n',
    )
    return finish(1)
  }
  process.stdout.write(
    result.changed
      ? `已同步：${declared.tests} 用例（${declared.files} 个文件）→ ${actual.tests} 用例（${actual.files} 个文件）\n`
      : `一致：${actual.tests} 用例（${actual.files} 个文件）\n`,
  )
  return finish(0)
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) process.exit(main(process.argv.slice(2)))
