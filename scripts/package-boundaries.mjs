/**
 * 包方向门禁（scripts/package-boundaries.mjs）——T-20261128134104（B2）。
 *
 * 为什么存在：core / dsh-plugin / cli 三个包曾经互相深引用（全部是 packages/core/lib/x.mjs
 * 这种直指内部文件的写法），方向全靠人记。B2 给 core 立了公开面
 * （packages/core/entry/{backend,state,dispatch,fs,records}.mjs），本门禁把「只能从公开面进包」
 * 变成机器可判定的红。
 *
 * 包模型（一个包可以有多个根，最长前缀优先）：
 *   - cli  = bin/ + packages/core/lib/cli/（可执行入口与它的命令实现同属一个包；互相引用是
 *            包内引用，不需要公开面，也不该被塞进 core 的 barrel）
 *   - core = packages/core/（除已归 cli 的子目录）
 *   - 其它 = packages/<name>/ 逐个发现（新包落地即自动纳入）
 *
 * 两条规则：
 *   ① 跨包必须走公开面：文件属于包 P 时，任何解析到 packages/Q（Q≠P）的说明符必须落在
 *      packages/Q/entry/ 下，否则红并给出 文件:行。
 *   ② 方向不许倒灌：core 内出现指向 dsh-plugin / cli 的引用即红；cli 没有公开面，任何包指向
 *      cli（bin/ 或 packages/core/lib/cli/）同样红。
 *
 * 三类 B3 债务（不判红，但计数并由棘轮守着）：cli 的命令实现仍在 core 目录下，
 * lib/cli/*.mjs → lib/*.mjs 目前是跨包深引用；另有非 import 耦合——bin/flow.mjs 的
 * mcp-server / state 两条惰性加载 + host/state.mjs 的 worker 脚本路径。B3 拆包时前者改走
 * packages/core/entry/、后者换掉写死路径。
 *
 * 棘轮（本文件是债务上限的真源，测试里写死同一组数字）：
 *   - pendingCliToCore ≤ 40：只降不升；新增一条 cli→core 深引用就变 41，测试直接红。
 *   - pendingNonImportCouplings === 3：增加是退步、减少是进步，两种都红；改数字必须说明原因。
 *     （B3 收口后两项都应降到 0，那时把这两个上限一起改小。）
 *
 * 口径：
 *   - 只认静态 import、export … from 与字面量 import('...')，复用
 *     packages/core/lib/source-scan.mjs 的 scanSource（与描述台账同一份扫描器）。
 *   - 非 import 耦合单列：new URL('<相对路径>', import.meta.url) 指向别的包的内部文件——
 *     scanSource 看不见这类字符串，所以单独扫一遍，只计数。
 *   - 仓库根的 test/、scripts/、skills/ 是装配与测试面（组合根），不参与规则 ①。
 *
 * 退出码：0 通过；1 有越界；2 用法/环境错误。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { scanSource } from '../packages/core/lib/source-scan.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

/** 一个包的多个根（最长前缀优先）；cli 是唯一的多根包。 */
const MULTI_ROOT_PACKAGES = { cli: ['bin', 'packages/core/lib/cli'] }

/** 不扫描的目录：构建/缓存/独立工作树/台账（台账不是代码）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.agents', '.agents-backups', '.worktrees', 'dist', 'coverage', 'tmp'])

/** 只扫这些根；组合根（test/ scripts/ skills/）不参与。 */
const SCAN_ROOTS = ['bin', 'packages']

const posix = (value) => value.split(path.sep).join('/')

/** 包集合：packages/* 逐个发现 + 多根包（目录不存在就跳过）。 */
function packageRoots(root) {
  const roots = []
  const push = (name, dirs) => {
    for (const dir of dirs) {
      if (statSync(path.join(root, dir), { throwIfNoEntry: false }) === undefined) continue
      roots.push({ name, dir })
    }
  }
  for (const [name, dirs] of Object.entries(MULTI_ROOT_PACKAGES)) push(name, dirs)
  let entries = []
  try {
    entries = readdirSync(path.join(root, 'packages'), { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (entry.isDirectory() === false || SKIP_DIRS.has(entry.name)) continue
    if (Object.prototype.hasOwnProperty.call(MULTI_ROOT_PACKAGES, entry.name)) continue
    push(entry.name, ['packages/' + entry.name])
  }
  return roots
}

/** 最长前缀命中（packages/core/lib/cli/x.mjs 归 cli，不是 core）。 */
function pkgOf(rel, roots) {
  let best = null
  for (const pkg of roots) {
    if (rel === pkg.dir || rel.startsWith(pkg.dir + '/')) {
      if (best === null || pkg.dir.length > best.dir.length) best = pkg
    }
  }
  return best === null ? null : best.name
}

function walk(absDir, out) {
  let entries
  try {
    entries = readdirSync(absDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (SKIP_DIRS.has(entry.name)) continue
    const abs = path.join(absDir, entry.name)
    if (entry.isDirectory()) walk(abs, out)
    else if (entry.isFile() && /\.(mjs|js|cjs)$/.test(entry.name)) out.push(abs)
  }
  return out
}

/** 把相对说明符解析成仓库相对路径（只做词法规范化，不猜扩展名）。 */
function resolveSpecifier(fromRel, specifier) {
  return posix(path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier)))
}

/**
 * 非 import 边的跨包耦合：new URL('<相对路径>', import.meta.url)。
 *
 * 这类写法没有 import 说明符（惰性加载、worker 脚本路径），scanSource 看不见，但耦合是真的：
 * 它把「别的包的内部文件路径」写死在字符串里。按同一套包归属判定，只计数不判红——上限由测试
 * 棘轮守着（=== 3，增减都红）。
 */
const URL_COUPLING = /new URL\(\s*(['"])(\.[^'"]*)\1\s*,\s*import\.meta\.url\s*\)/g

function scanNonImportCouplings(rel, text, roots) {
  const fromPkg = pkgOf(rel, roots)
  const out = []
  for (const match of text.matchAll(URL_COUPLING)) {
    const specifier = match[2]
    const target = resolveSpecifier(rel, specifier)
    const toPkg = pkgOf(target, roots)
    if (toPkg === null || toPkg === fromPkg) continue
    out.push({ file: rel, line: text.slice(0, match.index).split('\n').length, specifier, target })
  }
  return out
}

function check({ root }) {
  const violations = []
  const pendingCliToCore = []
  const pendingNonImportCouplings = []
  const scanned = []
  const roots = packageRoots(root)
  for (const scanRoot of SCAN_ROOTS) {
    for (const abs of walk(path.join(root, scanRoot), [])) {
      const rel = posix(path.relative(root, abs))
      const fromPkg = pkgOf(rel, roots)
      if (fromPkg === null) continue
      scanned.push(rel)
      const text = readFileSync(abs, 'utf8')
      pendingNonImportCouplings.push(...scanNonImportCouplings(rel, text, roots))
      for (const edge of scanSource(rel, text).imports) {
        const { specifier, kind, offset } = edge
        if (!specifier.startsWith('.')) continue // 裸说明符（node: / 第三方）不是跨包边
        const target = resolveSpecifier(rel, specifier)
        const toPkg = pkgOf(target, roots)
        if (toPkg === fromPkg) continue // 包内引用（含 bin ↔ packages/core/lib/cli）
        const line = text.slice(0, offset).split('\n').length
        const report = (rule, message) => violations.push({ file: rel, line, kind, specifier, target, rule, message })
        if (toPkg === null) {
          report('outside-package', '指向包外的路径')
          continue
        }
        if (toPkg === 'cli') {
          report('reverse-edge', 'cli 是可执行入口、没有公开面；其它包不得引用 bin/ 或 packages/core/lib/cli/')
          continue
        }
        if (fromPkg === 'core') {
          report('reverse-edge', 'core 是底层，不得反向引用 ' + toPkg)
          continue
        }
        const entryPrefix = 'packages/' + toPkg + '/entry/'
        if (target.startsWith(entryPrefix)) continue
        if (fromPkg === 'cli' && toPkg === 'core') {
          // B3 债务：cli 的命令实现还在 core 目录下，拆包时统一改走 entry/（棘轮 ≤ 40）。
          pendingCliToCore.push({ file: rel, line, specifier, target })
          continue
        }
        report('deep-import', '跨包只能走 ' + entryPrefix + '（公开面），不得直指内部文件')
      }
    }
  }
  return {
    root,
    checked: scanned.length,
    packages: roots.map((pkg) => pkg.name + ':' + pkg.dir),
    violations,
    pendingCliToCore,
    pendingNonImportCouplings,
  }
}

function usage() {
  return '用法: node scripts/package-boundaries.mjs [--root <dir>] [--json]'
}

function main(argv) {
  let root = REPO_ROOT
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--root') {
      const value = argv[index + 1]
      if (value === undefined) {
        process.stderr.write('--root 需要目录参数\n' + usage() + '\n')
        return 2
      }
      root = path.resolve(value)
      index += 1
      continue
    }
    if (token === '--help' || token === '-h') {
      process.stdout.write(usage() + '\n')
      return 0
    }
    process.stderr.write('未知参数: ' + token + '\n' + usage() + '\n')
    return 2
  }
  if (statSync(root, { throwIfNoEntry: false }) === undefined) {
    process.stderr.write('root 不存在: ' + root + '\n')
    return 2
  }

  const result = check({ root })
  const ok = result.violations.length === 0
  const debt = result.pendingCliToCore.length
  const couplings = result.pendingNonImportCouplings.length
  if (json) {
    process.stdout.write(
      JSON.stringify({ ok, ...result, pendingCliToCoreCount: debt, pendingNonImportCouplingCount: couplings }, null, 2) + '\n',
    )
  } else if (ok) {
    process.stdout.write(
      '✓ package-boundaries：' + result.checked + ' 个文件，跨包引用全部落在 entry/ 公开面（B3 待收口：cli→core ' + debt + ' 处 · 非 import 耦合 ' + couplings + ' 条；上限由 test/t-20261128134104-package-boundaries.test.mjs 的棘轮守着）\n',
    )
    for (const item of result.pendingNonImportCouplings) {
      process.stdout.write('  · 非 import 耦合 ' + item.file + ':' + item.line + '  → ' + item.target + '\n')
    }
  } else {
    process.stdout.write('✗ package-boundaries：' + result.violations.length + ' 处越界（扫描 ' + result.checked + ' 个文件）\n')
    for (const item of result.violations) {
      process.stdout.write('  ✗ ' + item.file + ':' + item.line + '  ' + item.specifier + ' → ' + item.target + '\n')
      process.stdout.write('    规则 ' + item.rule + '：' + item.message + '\n')
    }
  }
  return ok ? 0 : 1
}

// 输出可能被管道提前关闭（node scripts/package-boundaries.mjs | head）：安静退出，别抛 EPIPE。
process.stdout.on('error', (error) => {
  if (error && error.code === 'EPIPE') process.exit(0)
})

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
