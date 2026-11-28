/**
 * 包方向门禁（\`scripts/package-boundaries.mjs\`）——T-20261128134104（B2）。
 *
 * 为什么存在：core / dsh-plugin / cli 三个包曾经互相深引用（128 条跨包边全是
 * \`packages/core/lib/x.mjs\` 这种直指内部文件的写法），方向全靠人记。B2 给 core 立了
 * 公开面（\`packages/core/entry/{backend,state,dispatch,fs,records}.mjs\`），本门禁把
 * 「只能从公开面进包」变成机器可判定的红。
 *
 * 两条规则：
 *   ① 跨包必须走公开面：文件属于包 P 时，任何解析到 \`packages/Q\`（Q≠P）的说明符必须落在
 *      \`packages/Q/entry/\` 下，否则红并给出 \`文件:行\`。
 *   ② 方向不许倒灌：core 内出现指向 dsh-plugin 或 bin/（cli）的引用即红。cli 没有公开面
 *      （它是可执行入口），因此任何包指向 \`bin/\` 的引用同样红。
 *
 * 口径：
 *   - 只认静态 \`import\`、\`export … from\` 与字面量 \`import('...')\`，复用
 *     \`packages/core/lib/source-scan.mjs\` 的 \`scanSource\`（与描述台账同一份扫描器，
 *     不另造第二套解析）。
 *   - 包归属按路径前缀：\`packages/core/\`、\`packages/dsh-plugin/\`、\`bin/\`。仓库根的
 *     \`test/\`、\`scripts/\`、\`skills/\` 是装配与测试面（组合根），不参与规则 ①；
 *     对它们的引用也不构成跨包边。
 *   - 已知盲区（有意不判）：\`new URL('../x.mjs', import.meta.url)\` 与变量形式的
 *     \`import()\` 没有字面量说明符，\`scanSource\` 不产生模块边，故本门禁也看不见它们。
 *     这类惰性加载点（\`bin/flow.mjs\` 的 mcp-server / state）是有意的懒加载，见 CONTRACT §1.1。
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

/**
 * 包根：`bin/` 是 cli 包的可执行入口；包集合本身从 `packages/*` 目录实时发现（不写死
 * core/dsh-plugin 名单——新包一落地就自动纳入门禁，夹具也因此能造任意包名）。
 */
function packageRoots(root) {
  const roots = []
  let entries = []
  try {
    entries = readdirSync(path.join(root, 'packages'), { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name) === false) {
      roots.push({ name: entry.name, dir: 'packages/' + entry.name })
    }
  }
  roots.push({ name: 'cli', dir: 'bin' })
  return roots
}

/** 不扫描的目录：构建/缓存/独立工作树/台账（台账不是代码）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.agents', '.agents-backups', '.worktrees', 'dist', 'coverage', 'tmp'])

/** 只扫这些包的根；组合根（test/ scripts/ skills/）不参与。 */
const SCAN_ROOTS = ['bin', 'packages']

const posix = (value) => value.split(path.sep).join('/')

function pkgOf(rel, roots) {
  for (const pkg of roots) {
    if (rel === pkg.dir || rel.startsWith(pkg.dir + '/')) return pkg.name
  }
  return null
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

function check({ root }) {
  const violations = []
  const scanned = []
  const roots = packageRoots(root)
  for (const scanRoot of SCAN_ROOTS) {
    for (const abs of walk(path.join(root, scanRoot), [])) {
      const rel = posix(path.relative(root, abs))
      const fromPkg = pkgOf(rel, roots)
      if (fromPkg === null) continue
      scanned.push(rel)
      const text = readFileSync(abs, 'utf8')
      for (const edge of scanSource(rel, text).imports) {
        const { specifier, kind, offset } = edge
        if (!specifier.startsWith('.')) continue // 裸说明符（node: / 第三方）不是跨包边
        const target = resolveSpecifier(rel, specifier)
        const toPkg = pkgOf(target, roots)
        if (toPkg === fromPkg) continue
        const line = text.slice(0, offset).split('\n').length
        if (toPkg === null) {
          violations.push({ file: rel, line, kind, specifier, target, rule: 'outside-package', message: '指向包外的路径' })
          continue
        }
        if (toPkg === 'cli') {
          violations.push({ file: rel, line, kind, specifier, target, rule: 'reverse-edge', message: 'cli 是可执行入口，没有公开面；其它包不得引用 bin/' })
          continue
        }
        if (fromPkg === 'core' && toPkg !== 'core') {
          violations.push({ file: rel, line, kind, specifier, target, rule: 'reverse-edge', message: 'core 是底层，不得反向引用 dsh-plugin' })
          continue
        }
        const entryPrefix = 'packages/' + toPkg + '/entry/'
        if (target.startsWith(entryPrefix) === false) {
          violations.push({ file: rel, line, kind, specifier, target, rule: 'deep-import', message: '跨包只能走 ' + entryPrefix + '（公开面），不得直指内部文件' })
        }
      }
    }
  }
  return { root, checked: scanned.length, packages: roots.map((p) => p.name), violations }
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
  if (json) {
    process.stdout.write(JSON.stringify({ ok, ...result }, null, 2) + '\n')
  } else if (ok) {
    process.stdout.write('✓ package-boundaries：' + result.checked + ' 个文件，跨包引用全部落在 entry/ 公开面\n')
  } else {
    process.stdout.write('✗ package-boundaries：' + result.violations.length + ' 处越界（扫描 ' + result.checked + ' 个文件）\n')
    for (const item of result.violations) {
      process.stdout.write('  ✗ ' + item.file + ':' + item.line + '  ' + item.specifier + ' → ' + item.target + '\n')
      process.stdout.write('    规则 ' + item.rule + '：' + item.message + '\n')
    }
  }
  return ok ? 0 : 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
