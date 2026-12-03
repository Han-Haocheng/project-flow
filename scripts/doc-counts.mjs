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
  const { actual, declared } = result
  if (result.reason === 'no-declaration') {
    process.stdout.write('README 未声明用例数（已允许）：如需固定数字可手动写「N 用例（M 个文件）」，doc-counts 会校验；当前实测 ' + actual.tests + ' 用例（' + actual.files + ' 个文件）\n')
    return 0
  }
  if (result.ok === false) {
    process.stderr.write(
      `README 声明 ${declared.tests} 用例（${declared.files} 个文件），实测 ${actual.tests} 用例（${actual.files} 个文件）\n` +
        '修复：node scripts/doc-counts.mjs --fix\n',
    )
    return 1
  }
  process.stdout.write(
    result.changed
      ? `已同步：${declared.tests} 用例（${declared.files} 个文件）→ ${actual.tests} 用例（${actual.files} 个文件）\n`
      : `一致：${actual.tests} 用例（${actual.files} 个文件）\n`,
  )
  return 0
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) process.exit(main(process.argv.slice(2)))
