/**
 * 包方向门禁（scripts/package-boundaries.mjs）——T-20261128134104（B2）/ T-20261128144212（B3）/
 * T-20261128162752（方向矩阵）。
 *
 * 为什么存在：core / dsh-plugin / cli 三个包曾经互相深引用（全部是 packages/core/lib/x.mjs
 * 这种直指内部文件的写法），方向全靠人记。B2 给 core 立了公开面
 * （packages/core/entry/*.mjs）；T-20261128162752 起，这里判的不再是「所有跨包都走公开面」，
 * 而是**方向矩阵**：谁可以引用谁、哪个方向必须走公开面。
 *
 * 包模型（一个包可以有多个根，最长前缀优先）：
 *   - cli  = packages/cli/bin/ + packages/cli/lib/cli/（可执行入口与它的命令实现同属一个包；
 *            互相引用是包内引用，不需要公开面，也不该被塞进 core 的 barrel）
 *   - core = packages/core/
 *   - 其它 = packages/<name>/ 逐个发现（新包落地即自动纳入）
 *
 * 方向矩阵（T-20261128162752，2026-11-28 用户裁定；这是本门禁的规则真源）：
 *   plugin → core   只许 packages/core/entry/（公开面），深引用红
 *   cli    → core   放行：深引用与 entry 都行（cli 与 core 不要求 0 依赖）
 *   plugin → plugin 只许目标包 entry/（公开面），深引用红
 *   plugin → cli    禁止
 *   core   → cli    禁止（反向耦合）
 *   core   → plugin 禁止（反向耦合）
 *   cli    → plugin 禁止
 *   包内引用         不判（最长前缀同包即跳过，含 cli 两根互引）
 *
 * 角色不是包名清单，而是三档归类：core = packages/core；cli = packages/cli（bin/ + lib/cli/
 * 两根）；其余包一律按 plugin 角色对待（当前即 packages/dsh-plugin；新包落地自动纳入，锁在
 * core 公开面外）。未在矩阵里登记的方向按禁止处理——新方向必须先在矩阵里表态。
 *
 * 非 import 耦合（new URL('<相对路径>', import.meta.url)）复用同一张矩阵：scanSource 看不见
 * 这类字符串，所以单独扫一遍。
 *   - 方向被矩阵放行（cli→core）→ 深引用也只计数（allowedCliToCore），不判红、不进债务。
 *   - 方向要求走公开面、且目标就是 packages/Q/entry/… → 不计：写死公开面的路径没有泄露内部
 *     结构；惰性加载要保留「不进 barrel 就不加载」的语义，只能写成 URL。
 *   - 否则（目标是内部文件，或方向被禁止）→ 计一条债务；唯一的例外登记在
 *     ALLOWED_NON_IMPORT_COUPLINGS 里并写明理由，判决结果标 allowed: true。
 *
 * 棘轮（只降不升）：
 *   - 内部文件级非 import 耦合 = 1，即 host/state.mjs 的 worker 脚本路径（allowed-exception：
 *     worker 入口必须是实现文件本身，走 barrel 会改变 worker 的加载语义）。
 *   - cli→core 深引用**不再是债务**：allowedCliToCore 只是观测计数（矩阵放行，不判红），
 *     不设预算、不参与 ok 判定。B3 改写过的 40 条不回退。
 *
 * 口径：
 *   - 只认静态 import、export … from 与字面量 import('...')，复用
 *     packages/core/lib/source-scan.mjs 的 scanSource（与描述台账同一份扫描器）。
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
const MULTI_ROOT_PACKAGES = { cli: ['packages/cli/bin', 'packages/cli/lib/cli'] }

/** 不扫描的目录：构建/缓存/独立工作树/台账（台账不是代码）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.agents', '.agents-backups', '.worktrees', 'dist', 'coverage', 'tmp'])

/** 只扫这些根；组合根（test/ scripts/ skills/）不参与。 */
const SCAN_ROOTS = ['packages']

/** 角色归类：core / cli 是具名角色，其余包都按 plugin 角色（锁在 core 公开面外）。 */
function roleOf(pkgName) {
  if (pkgName === 'core') return 'core'
  if (pkgName === 'cli') return 'cli'
  return 'plugin'
}

/**
 * 方向矩阵：`角色→角色` 的判定。三档：
 *   entry  跨包只能落在目标包 packages/<pkg>/entry/ 下（深引用红）；
 *   allow  放行，深引用也允许（只计数，不判红）；
 *   deny   该方向完全禁止（即使目标有 entry/ 也不行）。
 * 未登记的方向一律按 deny 处理——新增方向必须先在这里表态。
 */
const DIRECTION_MATRIX = {
  'plugin→core': {
    verdict: 'entry',
    rule: 'deep-import',
    message: '插件包只能从 packages/core/entry/ 进 core（公开面），不得直指内部文件',
  },
  'plugin→plugin': {
    verdict: 'entry',
    rule: 'deep-import',
    message: '跨包只能走目标包的 entry/（公开面），不得直指内部文件',
  },
  'cli→core': { verdict: 'allow' },
  'plugin→cli': {
    verdict: 'deny',
    rule: 'reverse-edge',
    message: 'cli 是可执行入口、没有公开面；插件包不得引用 packages/cli/（bin/ 或 lib/cli/）',
  },
  'core→cli': { verdict: 'deny', rule: 'reverse-edge', message: 'core 是底层，不得反向引用 cli（bin/ 或 lib/cli/）' },
  'core→plugin': { verdict: 'deny', rule: 'reverse-edge', message: 'core 是底层，不得反向引用插件包' },
  'cli→plugin': { verdict: 'deny', rule: 'reverse-edge', message: 'cli 不得引用插件包（插件装载面只归宿主）' },
}

function directionOf(fromPkg, toPkg) {
  const key = roleOf(fromPkg) + '→' + roleOf(toPkg)
  const entry = DIRECTION_MATRIX[key]
  if (entry !== undefined) return entry
  return { verdict: 'deny', rule: 'reverse-edge', message: '方向矩阵未登记 ' + key + '，按禁止处理' }
}

/**
 * 无法走公开面的非 import 耦合白名单（终态只有这一条）。
 *
 * 判据：目标必须是**实现文件本身**，且换成 entry/ 会改变语义。除此之外一律不登记——
 * 「登记一下就不红」是本门禁最容易被滥用的口子。
 */
const ALLOWED_NON_IMPORT_COUPLINGS = [
  {
    file: 'packages/dsh-plugin/host/state.mjs',
    target: 'packages/core/lib/state-snapshot.mjs',
    reason:
      'state worker 的入口必须是 state-snapshot 实现文件本身：worker 以独立线程加载、只吃位置参数，' +
      '走 entry/ barrel 会把 public 面的整棵 re-export 图拖进 worker，并让「没有 core 也要能降级」的' +
      'worker 语义失效（该文件同时也是降级网关）。宿主侧已用 PF_STATE_WORKER_SCRIPT 留了注入位。',
  },
]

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

/** 最长前缀命中（packages/cli/lib/cli/x.mjs 归 cli 的第二个根，不是 packages/cli 以外的包）。 */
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
 * 它把「别的包的路径」写死在字符串里。判法和 import 边共用同一张方向矩阵：
 *   - 矩阵放行（cli→core）→ 深引用也只记进 allowedCliToCore，不判红；
 *   - 要求走公开面（plugin→core / plugin→plugin）且目标就是 entry/ → 不计；
 *   - 其余（内部文件，或方向被禁止）→ 计一条债务，再按白名单判决并标 allowed。
 */
const URL_COUPLING = /new URL\(\s*(['"])(\.[^'"]*)\1\s*,\s*import\.meta\.url\s*\)/g

/** allowedCliToCore 是调用方传入的观测计数桶（矩阵放行的方向不判红，只数）。 */
function scanNonImportCouplings(rel, text, roots, allowedCliToCore) {
  const fromPkg = pkgOf(rel, roots)
  const out = []
  for (const match of text.matchAll(URL_COUPLING)) {
    const specifier = match[2]
    const target = resolveSpecifier(rel, specifier)
    const toPkg = pkgOf(target, roots)
    if (toPkg === null || toPkg === fromPkg) continue
    const direction = directionOf(fromPkg, toPkg)
    const line = text.slice(0, match.index).split('\n').length
    const entryPrefix = 'packages/' + toPkg + '/entry/'
    if (direction.verdict === 'allow') {
      if (!target.startsWith(entryPrefix)) {
        allowedCliToCore.push({ file: rel, line, specifier, target, kind: 'non-import' })
      }
      continue
    }
    if (direction.verdict === 'entry' && target.startsWith(entryPrefix)) continue
    const allowed = ALLOWED_NON_IMPORT_COUPLINGS.find((item) => item.file === rel && item.target === target)
    out.push({
      file: rel,
      line,
      specifier,
      target,
      rule: direction.verdict === 'deny' ? 'reverse-edge' : 'non-import-coupling',
      allowed: allowed !== undefined,
      ...(allowed === undefined ? {} : { reason: allowed.reason }),
    })
  }
  return out
}

function check({ root }) {
  const violations = []
  const allowedCliToCore = []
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
      pendingNonImportCouplings.push(...scanNonImportCouplings(rel, text, roots, allowedCliToCore))
      for (const edge of scanSource(rel, text).imports) {
        const { specifier, kind, offset } = edge
        if (!specifier.startsWith('.')) continue // 裸说明符（node: / 第三方）不是跨包边
        const target = resolveSpecifier(rel, specifier)
        const toPkg = pkgOf(target, roots)
        if (toPkg === fromPkg) continue // 包内引用（含 packages/cli/bin ↔ packages/cli/lib/cli）
        const line = text.slice(0, offset).split('\n').length
        const report = (rule, message) => violations.push({ file: rel, line, kind, specifier, target, rule, message })
        if (toPkg === null) {
          report('outside-package', '指向包外的路径')
          continue
        }
        const direction = directionOf(fromPkg, toPkg)
        if (direction.verdict === 'deny') {
          report(direction.rule, direction.message + '（' + fromPkg + ' → ' + toPkg + '）')
          continue
        }
        const entryPrefix = 'packages/' + toPkg + '/entry/'
        if (direction.verdict === 'allow') {
          // 矩阵放行（cli→core）：深引用只计数，不判红；走 entry 的连计数都不必。
          if (!target.startsWith(entryPrefix)) {
            allowedCliToCore.push({ file: rel, line, specifier, target, kind })
          }
          continue
        }
        if (target.startsWith(entryPrefix)) continue
        report(direction.rule, direction.message + '（' + fromPkg + ' → ' + toPkg + ' 只许 ' + entryPrefix + '）')
      }
    }
  }
  const nonImportDebt = pendingNonImportCouplings.filter((item) => item.allowed !== true)
  return {
    root,
    checked: scanned.length,
    packages: roots.map((pkg) => pkg.name + ':' + pkg.dir),
    directions: Object.entries(DIRECTION_MATRIX).map(([direction, value]) => ({
      direction,
      verdict: value.verdict,
      rule: value.rule ?? null,
    })),
    violations,
    allowedCliToCore,
    pendingNonImportCouplings,
    nonImportDebt,
    allowedNonImportCouplings: pendingNonImportCouplings.filter((item) => item.allowed === true),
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
  const ok = result.violations.length === 0 && result.nonImportDebt.length === 0
  const allowedCli = result.allowedCliToCore.length
  const allowed = result.allowedNonImportCouplings.length
  if (json) {
    const payload = {
      ok,
      ...result,
      allowedCliToCoreCount: allowedCli,
      pendingNonImportCouplingCount: result.pendingNonImportCouplings.length,
      allowedNonImportCouplingCount: allowed,
      nonImportDebtCount: result.nonImportDebt.length,
    }
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  } else if (ok) {
    process.stdout.write(
      '✓ package-boundaries：' + result.checked + ' 个文件，方向矩阵全部通过（cli→core 深引用 ' + allowedCli + ' 处·矩阵允许不判红 · 内部文件级非 import 耦合 ' + result.nonImportDebt.length + ' 条 · 已登记例外 ' + allowed + ' 条）\n',
    )
    for (const item of result.pendingNonImportCouplings) {
      process.stdout.write(
        '  · ' + (item.allowed === true ? 'allowed-exception' : '非 import 耦合') + ' ' + item.file + ':' + item.line + '  → ' + item.target + '\n',
      )
      if (item.allowed === true) process.stdout.write('    理由：' + item.reason + '\n')
    }
  } else {
    const lines = []
    for (const item of result.violations) {
      lines.push('  ✗ ' + item.file + ':' + item.line + '  ' + item.specifier + ' → ' + item.target)
      lines.push('    规则 ' + item.rule + '：' + item.message)
    }
    for (const item of result.nonImportDebt) {
      lines.push('  ✗ ' + item.file + ':' + item.line + '  new URL(' + item.specifier + ') → ' + item.target)
      lines.push('    规则 non-import-coupling：写死了别的包的内部文件；走 entry/ 公开面，或在 ALLOWED_NON_IMPORT_COUPLINGS 登记理由')
    }
    process.stdout.write('✗ package-boundaries：' + (result.violations.length + result.nonImportDebt.length) + ' 处越界（扫描 ' + result.checked + ' 个文件）\n')
    process.stdout.write(lines.join('\n') + '\n')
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
