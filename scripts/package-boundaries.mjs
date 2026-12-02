/**
 * 包方向门禁（scripts/package-boundaries.mjs）——T-20261128134104（B2）/
 * T-20261128162752（方向矩阵）/ T-20261202151302（插件↔CLI 唯一连接，D-20261202-01 = strict）。
 *
 * 为什么存在：core / dsh-plugin / cli 三个包曾经互相深引用（全部是 packages/core/lib/x.mjs
 * 这种直指内部文件的写法），方向全靠人记。T-20261128162752 起这里判的是方向矩阵；
 * T-20261202151302（strict）把插件那一侧再收紧一次：插件与 CLI 之间**只允许经 CLI 连接**，
 * 插件不得再引用 core 的任何东西——包括 packages/core/entry/ 公开面。
 *
 * 包模型（一个包可以有多个根，最长前缀优先）：
 *   - cli  = packages/cli/bin/ + packages/cli/lib/cli/（可执行入口与它的命令实现同属一个包；
 *            互相引用是包内引用，不需要公开面，也不该被塞进 core 的 barrel）
 *   - core = packages/core/
 *   - 其它 = packages/<name>/ 逐个发现（新包落地即自动纳入）
 *
 * 方向矩阵（T-20261202151302，2026-12-02 用户裁定 D-20261202-01 = strict；这是本门禁的规则真源）：
 *   plugin → cli    放行：插件与 CLI 之间只经 CLI 连接，这是插件唯一的合法出口
 *   plugin → core   禁止：含 packages/core/entry/**（strict 下「公开面」不再是插件入口）。
 *                   既有边逐条冻结在 PLUGIN_CORE_DEBT 里，判 allowlisted-debt
 *                   （不红、计入债务数）；清单里没有的一律红。
 *   plugin → plugin 只许目标包 entry/（公开面），深引用红
 *   cli    → core   放行：深引用与 entry 都行（cli 与 core 不要求 0 依赖）
 *   cli    → plugin 禁止
 *   core   → cli    禁止（反向耦合）
 *   core   → plugin 禁止（反向耦合）
 *   包内引用         不判（最长前缀同包即跳过，含 cli 两根互引）
 *
 * 角色不是包名清单，而是三档归类：core = packages/core；cli = packages/cli（bin/ + lib/cli/
 * 两根）；其余包一律按 plugin 角色对待（当前即 packages/dsh-plugin；新包落地自动纳入，一并锁在
 * plugin→cli 唯一出口下）。未在矩阵里登记的方向按禁止处理——新方向必须先在矩阵里表态。
 *
 * 债务清单（PLUGIN_CORE_DEBT，本文件顶部的常量）——既有的 plugin→core 边不能一次清零，但也不许再涨：
 *   条目形状 { file, target, kind, count?, reason? }：
 *     file   仓库相对路径（必须在 packages/ 下）
 *     target 仓库相对路径（必须在 packages/core/ 下；清单只记 plugin→core）
 *     kind   static | reexport | dynamic | non-import（new URL 非 import 耦合）
 *     count  同一文件对同一目标的重复边条数（缺省 1）；还清一条就减 1，减到 0 删条目
 *     reason 仅 non-import 例外写清为什么只能写死路径（当前 0 条：state worker 已改走 flow state --json）
 *   门禁口径：
 *     - 观测到的 plugin→core 边在清单里还有余额 → debtStatus = allowlisted-debt（不红，计入债务数）
 *     - 清单里没有的边 → 红（rule plugin-core-debt）
 *     - 清单里还有、树里已经没了 → stale（不红，但棘轮测试要求删掉：清单只许缩小）
 *   清单为什么是常量而不是独立 JSON：module-domain 要求 scripts/ 下每个文件恰好一个 owns，
 *   新开一个未登记的文件会让 module-domain 红；常量随本脚本一起归 tooling 模块所有。
 *   棘轮（test/t-20261128134104-package-boundaries.test.mjs）：
 *     - 债务集合 ⊆ 清单集合：本仓不得出现未登记的 plugin→core 边
 *     - 清单集合 ⊆ 债务集合：还清一条边必须同时删清单条目，否则 stale 断言红
 *     - 清单总边数 <= PLUGIN_CORE_DEBT_CEILING = 70（= 70 处 import 边；非 import 耦合已清零）：只许下调
 *   还清一条边怎么变绿：改代码（把这条边改写成经 CLI 连接）→ 门禁立刻绿（观测 ⊆ 清单）；
 *   测试会提示清单里那条已 stale → 删掉该条目（或 count 减 1）→ 测试绿；顺手把
 *   PLUGIN_CORE_DEBT_CEILING 下调到新的总边数（额度不缩，下次新增就会吃掉旧额度）。
 *   终态：清单清空 + CEILING 归零，plugin→core 一律红。
 *   cli→core 深引用**不是债务**：allowedCliToCore 只是观测计数（矩阵放行，不判红），
 *   不设预算、不参与 ok 判定。
 *
 * 非 import 耦合（new URL('<相对路径>', import.meta.url)）复用同一张矩阵：scanSource 看不见
 * 这类字符串，所以单独扫一遍。
 *   - 矩阵放行（cli→core）→ 深引用也只计数（allowedCliToCore），不判红、不进债务。
 *   - 矩阵要求走公开面（plugin→plugin）且目标就是 packages/<pkg>/entry/… → 不计：写死公开面
 *     的路径没有泄露内部结构；惰性加载要保留「不进 barrel 就不加载」的语义，只能写成 URL。
 *   - 其余与 import 边同一口径：plugin→core 走清单（含目标就是 entry/ 的），别的方向直接红。
 *
 * 口径：
 *   - 只认静态 import、export … from 与字面量 import('...')，复用
 *     packages/core/lib/source-scan.mjs 的 scanSource（与描述台账同一份扫描器）。
 *   - 仓库根的 test/、scripts/、skills/ 是装配与测试面（组合根），不参与规则 ①。
 *   - --debt <文件> 只给测试夹具用（临时造一份账本验证裁定逻辑）；默认永远读本文件的常量，
 *     不接受环境变量——门禁不能被悄悄放宽。
 *
 * 退出码：0 通过；1 有越界；2 用法/环境错误（含清单格式坏）。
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

/** 清单条目允许的边类型；non-import = new URL(..., import.meta.url) 耦合。 */
const DEBT_KINDS = new Set(['static', 'reexport', 'dynamic', 'non-import'])

/**
 * plugin→core 的冻结债务清单（T-20261202151302 strict 之前是 76 处 import 边 + 1 处 new URL；
 * T-20261202151307 还清了 host/state.mjs 的 6 处 import 与那 1 处 new URL，现为 70 处 import 边）。
 *
 * 这是**只降不升**的账本：每条边都是待还的债，不是许可。门禁对清单内的边判
 * allowlisted-debt（不红，但计入债务数），对清单外的边直接红。
 * 还清一条边 = 把代码改写成经 CLI 连接，然后删掉对应条目（或把 count 减 1）。
 */
export const PLUGIN_CORE_DEBT = [
  // ---- host/：宿主运行时
  { file: 'packages/dsh-plugin/host/enforce.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 2 },
  { file: 'packages/dsh-plugin/host/enforce.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/mode-runtime.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/presets.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/resume.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 2 },
  { file: 'packages/dsh-plugin/host/resume.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/resume.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/routes.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 2 },
  { file: 'packages/dsh-plugin/host/routes.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/routes.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/routes.mjs', target: 'packages/core/entry/records.mjs', kind: 'static', count: 2 },
  { file: 'packages/dsh-plugin/host/session.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 3 },
  { file: 'packages/dsh-plugin/host/session.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/session.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 5 },
  { file: 'packages/dsh-plugin/host/session.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/session.mjs', target: 'packages/core/entry/records.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/session.mjs', target: 'packages/core/entry/records.mjs', kind: 'reexport', count: 1 },
  { file: 'packages/dsh-plugin/host/shared.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/skills.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/team.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 2 },
  { file: 'packages/dsh-plugin/host/team.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/tools.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 5 },
  { file: 'packages/dsh-plugin/host/tools.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/tools.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/host/tools.mjs', target: 'packages/core/entry/records.mjs', kind: 'static', count: 1 },
  // ---- 插件入口
  { file: 'packages/dsh-plugin/index.js', target: 'packages/core/entry/state.mjs', kind: 'static', count: 5 },
  { file: 'packages/dsh-plugin/index.js', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 3 },
  { file: 'packages/dsh-plugin/index.js', target: 'packages/core/entry/records.mjs', kind: 'static', count: 1 },
  // ---- plugin/：清单与挂载面
  { file: 'packages/dsh-plugin/plugin/mount.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/plugin/mount.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/plugin/shared.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/plugin/shared.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  // ---- tools/：工具面
  { file: 'packages/dsh-plugin/tools/edit_unit.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/edit_unit.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/experiments.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/gates.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/gates.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/gates.mjs', target: 'packages/core/entry/records.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/memory.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/simple.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/simple.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/subtasks.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/subtasks.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/subtasks.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/tasks.mjs', target: 'packages/core/entry/state.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/tasks.mjs', target: 'packages/core/entry/backend.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/tasks.mjs', target: 'packages/core/entry/dispatch.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/tasks.mjs', target: 'packages/core/entry/records.mjs', kind: 'static', count: 1 },
  { file: 'packages/dsh-plugin/tools/tasks.mjs', target: 'packages/core/entry/fs.mjs', kind: 'static', count: 1 },
  // ---- 非 import 耦合：当前 0 条。T-20261202151307 把面板状态快照改成 flow state --json 子进程，
  //      host/state.mjs 里 fork core/lib/state-snapshot.mjs 的那条 new URL 已还清；再出现就是未登记、红。
]

/** 角色归类：core / cli 是具名角色，其余包都按 plugin 角色（锁在 plugin→cli 唯一出口下）。 */
function roleOf(pkgName) {
  if (pkgName === 'core') return 'core'
  if (pkgName === 'cli') return 'cli'
  return 'plugin'
}

/**
 * 方向矩阵：角色→角色 的判定。四档：
 *   entry            跨包只能落在目标包 packages/<pkg>/entry/ 下（深引用红）；
 *   allow            放行，深引用也允许（cli→core 只计数，plugin→cli 连计数都不必）；
 *   allowlisted-debt 方向禁止，但清单 PLUGIN_CORE_DEBT 里登记的既有边不红（计入债务）；
 *   deny             该方向完全禁止（即使目标有 entry/ 也不行）。
 * 未登记的方向一律按 deny 处理——新增方向必须先在这里表态。
 */
const DIRECTION_MATRIX = {
  'plugin→cli': {
    verdict: 'allow',
    message: '插件与 CLI 之间只经 CLI 连接（strict 下插件唯一的合法出口）',
  },
  'plugin→core': {
    verdict: 'allowlisted-debt',
    rule: 'plugin-core-debt',
    message:
      '插件不得引用 core（strict：连 packages/core/entry/** 也不行）；既有边只认 PLUGIN_CORE_DEBT 里登记过的，未登记的一律红',
  },
  'plugin→plugin': {
    verdict: 'entry',
    rule: 'deep-import',
    message: '跨包只能走目标包的 entry/（公开面），不得直指内部文件',
  },
  'cli→core': { verdict: 'allow' },
  'cli→plugin': { verdict: 'deny', rule: 'reverse-edge', message: 'cli 不得引用插件包（插件装载面只归宿主）' },
  'core→cli': { verdict: 'deny', rule: 'reverse-edge', message: 'core 是底层，不得反向引用 cli（bin/ 或 lib/cli/）' },
  'core→plugin': { verdict: 'deny', rule: 'reverse-edge', message: 'core 是底层，不得反向引用插件包' },
}

function directionOf(fromPkg, toPkg) {
  const key = roleOf(fromPkg) + '→' + roleOf(toPkg)
  const entry = DIRECTION_MATRIX[key]
  if (entry !== undefined) return entry
  return { verdict: 'deny', rule: 'reverse-edge', message: '方向矩阵未登记 ' + key + '，按禁止处理' }
}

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
 * 它把「别的包的路径」写死在字符串里。这里只负责观测，裁定统一交给 check() 的方向矩阵
 * （与 import 边同一份判定，避免两处口径漂移）。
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
    out.push({
      file: rel,
      line: text.slice(0, match.index).split('\n').length,
      specifier,
      target,
      fromPkg,
      toPkg,
      kind: 'non-import',
    })
  }
  return out
}

/** 清单与观测用同一个键：file|target|kind（count 只表示条数）。 */
function debtKeyOf(edge) {
  return edge.file + '|' + edge.target + '|' + edge.kind
}

/** 清单形状校验（fail-closed：形状不对直接抛，按退出码 2 处理）。 */
function validateDebtEntries(entries, label) {
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') throw new Error(label + ' 的条目必须是对象：' + JSON.stringify(entry))
    if (typeof entry.file !== 'string' || entry.file.startsWith('packages/') === false) {
      throw new Error(label + ' 条目的 file 必须是 packages/ 下的仓库相对路径：' + JSON.stringify(entry))
    }
    if (typeof entry.target !== 'string' || entry.target.startsWith('packages/core/') === false) {
      throw new Error(label + ' 条目的 target 必须在 packages/core/ 下（清单只记 plugin→core）：' + JSON.stringify(entry))
    }
    if (DEBT_KINDS.has(entry.kind) === false) {
      throw new Error(label + ' 条目的 kind 必须是 ' + [...DEBT_KINDS].join(' | ') + '：' + JSON.stringify(entry))
    }
    if (entry.count !== undefined && (Number.isInteger(entry.count) === false || entry.count < 1)) {
      throw new Error(label + ' 条目的 count 必须是正整数：' + JSON.stringify(entry))
    }
  }
}

/**
 * 读清单：debtFile 为 null 时读本文件的 PLUGIN_CORE_DEBT 常量（正式口径）；
 * --debt <文件> 只给测试夹具用，用来验证「登记就绿、删除即红」这套裁定逻辑。
 */
function readDebtBaseline(debtFile) {
  if (debtFile === null) {
    validateDebtEntries(PLUGIN_CORE_DEBT, 'PLUGIN_CORE_DEBT')
    return { entries: PLUGIN_CORE_DEBT, source: 'PLUGIN_CORE_DEBT（脚本内常量）' }
  }
  if (statSync(debtFile, { throwIfNoEntry: false }) === undefined) throw new Error('账本文件不存在：' + debtFile)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(debtFile, 'utf8'))
  } catch (error) {
    throw new Error(debtFile + ' 不是合法 JSON：' + String(error && error.message))
  }
  const entries = Array.isArray(parsed) ? parsed : parsed && parsed.entries
  if (Array.isArray(entries) === false) throw new Error(debtFile + ' 必须是数组，或形如 { entries: [...] }')
  validateDebtEntries(entries, debtFile)
  return { entries, source: debtFile }
}

function check({ root, debtFile = null }) {
  const roots = packageRoots(root)
  const baselineRead = readDebtBaseline(debtFile)
  const baseline = new Map()
  let baselineEdges = 0
  for (const entry of baselineRead.entries) {
    const count = entry.count === undefined ? 1 : entry.count
    const key = debtKeyOf(entry)
    const current = baseline.get(key)
    if (current === undefined) baseline.set(key, { ...entry, count })
    else current.count += count
    baselineEdges += count
  }

  const consumed = new Map()
  const violations = []
  const allowedCliToCore = []
  const pluginCoreDebt = []
  const pendingNonImportCouplings = []
  const scanned = []

  /** 一条 plugin→core 边按清单余额裁定；余额用完就是未登记（红）。 */
  const classifyDebt = (edge) => {
    const key = debtKeyOf(edge)
    const base = baseline.get(key)
    const used = consumed.get(key) ?? 0
    if (base !== undefined && used < base.count) {
      consumed.set(key, used + 1)
      const item = {
        file: edge.file,
        line: edge.line,
        specifier: edge.specifier,
        target: edge.target,
        kind: edge.kind,
        allowed: true,
        debtStatus: 'allowlisted-debt',
      }
      if (typeof base.reason === 'string') item.reason = base.reason
      return item
    }
    return {
      file: edge.file,
      line: edge.line,
      specifier: edge.specifier,
      target: edge.target,
      kind: edge.kind,
      allowed: false,
      debtStatus: 'unregistered',
    }
  }

  for (const scanRoot of SCAN_ROOTS) {
    for (const abs of walk(path.join(root, scanRoot), [])) {
      const rel = posix(path.relative(root, abs))
      const fromPkg = pkgOf(rel, roots)
      if (fromPkg === null) continue
      scanned.push(rel)
      const text = readFileSync(abs, 'utf8')
      const edges = []
      for (const edge of scanSource(rel, text).imports) {
        const { specifier, kind, offset } = edge
        if (specifier.startsWith('.') === false) continue // 裸说明符（node: / 第三方）不是跨包边
        const target = resolveSpecifier(rel, specifier)
        const toPkg = pkgOf(target, roots)
        if (toPkg === fromPkg) continue // 包内引用（含 packages/cli/bin ↔ packages/cli/lib/cli）
        const line = text.slice(0, offset).split('\n').length
        if (toPkg === null) {
          violations.push({ file: rel, line, kind, specifier, target, rule: 'outside-package', message: '指向包外的路径' })
          continue
        }
        edges.push({ file: rel, line, specifier, target, fromPkg, toPkg, kind })
      }
      edges.push(...scanNonImportCouplings(rel, text, roots))

      for (const edge of edges) {
        const direction = directionOf(edge.fromPkg, edge.toPkg)
        const entryPrefix = 'packages/' + edge.toPkg + '/entry/'
        const report = (rule, message) =>
          violations.push({
            file: edge.file,
            line: edge.line,
            kind: edge.kind,
            specifier: edge.specifier,
            target: edge.target,
            rule,
            message,
          })

        if (direction.verdict === 'deny') {
          report(direction.rule, direction.message + '（' + edge.fromPkg + ' → ' + edge.toPkg + '）')
          if (edge.kind === 'non-import') pendingNonImportCouplings.push({ file: edge.file, line: edge.line, specifier: edge.specifier, target: edge.target })
          continue
        }

        if (direction.verdict === 'allow') {
          // 矩阵放行：cli→core 的深引用只计数、不判红；走 entry 的连计数都不必。
          // plugin→cli 是 strict 下的唯一合法出口，不设计数、也不设预算。
          if (edge.fromPkg === 'cli' && edge.toPkg === 'core' && edge.target.startsWith(entryPrefix) === false) {
            allowedCliToCore.push({
              file: edge.file,
              line: edge.line,
              specifier: edge.specifier,
              target: edge.target,
              kind: edge.kind,
            })
          }
          continue
        }

        if (direction.verdict === 'allowlisted-debt') {
          const item = classifyDebt(edge)
          pluginCoreDebt.push(item)
          if (edge.kind === 'non-import') pendingNonImportCouplings.push({ file: edge.file, line: edge.line, specifier: edge.specifier, target: edge.target })
          if (item.allowed !== true) {
            report(
              direction.rule,
              direction.message +
                '（' +
                edge.fromPkg +
                ' → ' +
                edge.toPkg +
                '）。改写成经 CLI 连接即可清掉这条债务；确属过渡期需要，才登记进 PLUGIN_CORE_DEBT（上调额度要评审）',
            )
          }
          continue
        }

        // verdict === 'entry'
        if (edge.target.startsWith(entryPrefix)) continue
        if (edge.kind === 'non-import') {
          pendingNonImportCouplings.push({ file: edge.file, line: edge.line, specifier: edge.specifier, target: edge.target })
          report('non-import-coupling', '写死了别的包的内部文件；走 entry/ 公开面（' + entryPrefix + '）')
          continue
        }
        report(direction.rule, direction.message + '（' + edge.fromPkg + ' → ' + edge.toPkg + ' 只许 ' + entryPrefix + '）')
      }
    }
  }

  const nonImportDebt = violations.filter((item) => item.kind === 'non-import')
  const stalePluginCoreDebt = []
  for (const [key, base] of baseline) {
    const used = consumed.get(key) ?? 0
    if (base.count > used) {
      stalePluginCoreDebt.push({ file: base.file, target: base.target, kind: base.kind, count: base.count - used })
    }
  }
  const staleEdges = stalePluginCoreDebt.reduce((sum, item) => sum + item.count, 0)

  return {
    root,
    checked: scanned.length,
    packages: roots.map((pkg) => pkg.name + ':' + pkg.dir),
    directions: Object.entries(DIRECTION_MATRIX).map(([direction, value]) => ({
      direction,
      verdict: value.verdict,
      rule: value.rule ?? null,
    })),
    debtBaseline: {
      source: baselineRead.source,
      entryCount: baselineRead.entries.length,
      edgeCount: baselineEdges,
    },
    violations,
    pluginCoreDebt,
    unregisteredPluginCoreDebt: pluginCoreDebt.filter((item) => item.allowed !== true),
    stalePluginCoreDebt,
    stalePluginCoreDebtCount: staleEdges,
    allowedCliToCore,
    pendingNonImportCouplings,
    nonImportDebt,
    allowedNonImportCouplings: pluginCoreDebt.filter((item) => item.allowed === true && item.kind === 'non-import'),
  }
}

function usage() {
  return '用法: node scripts/package-boundaries.mjs [--root <dir>] [--json] [--debt <账本 JSON>]'
}

function main(argv) {
  let root = REPO_ROOT
  let json = false
  let debtFile = null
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
    if (token === '--debt') {
      const value = argv[index + 1]
      if (value === undefined) {
        process.stderr.write('--debt 需要账本文件参数\n' + usage() + '\n')
        return 2
      }
      debtFile = path.resolve(value)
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

  let result
  try {
    result = check({ root, debtFile })
  } catch (error) {
    // 账本坏了按环境错误退出（fail-closed：不能把「读不懂账本」当成「没有债务」）。
    process.stderr.write('✗ package-boundaries：' + String(error && error.message) + '\n')
    return 2
  }

  const ok = result.violations.length === 0
  const allowedCli = result.allowedCliToCore.length
  const debtCount = result.pluginCoreDebt.length
  const unregistered = result.unregisteredPluginCoreDebt.length
  const stale = result.stalePluginCoreDebtCount

  if (json) {
    const payload = {
      ok,
      ...result,
      pluginCoreDebtCount: debtCount,
      pluginCoreDebtBaselineEdgeCount: result.debtBaseline.edgeCount,
      pluginCoreDebtBaselineEntryCount: result.debtBaseline.entryCount,
      pluginCoreDebtBaselineSource: result.debtBaseline.source,
      unregisteredPluginCoreDebtCount: unregistered,
      allowedCliToCoreCount: allowedCli,
      pendingNonImportCouplingCount: result.pendingNonImportCouplings.length,
      allowedNonImportCouplingCount: result.allowedNonImportCouplings.length,
      nonImportDebtCount: result.nonImportDebt.length,
    }
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  } else if (ok) {
    process.stdout.write(
      '✓ package-boundaries：' + result.checked + ' 个文件，方向矩阵通过（plugin→core 债务 ' + debtCount + '/' + result.debtBaseline.edgeCount +
        ' 条·allowlisted-debt · 未登记 ' + unregistered + ' · cli→core 深引用 ' + allowedCli + ' 处·矩阵允许不判红 · 非 import 未登记 ' + result.nonImportDebt.length +
        '）\n',
    )
    process.stdout.write('  · 债务清单：' + result.debtBaseline.source + '（' + result.debtBaseline.entryCount + ' 条 / ' + result.debtBaseline.edgeCount + ' 条边）\n')
    if (stale > 0) {
      process.stdout.write('  · 清单里有 ' + stale + ' 条已还清的边（stale），删掉它们——清单只许缩小：\n')
      for (const item of result.stalePluginCoreDebt) {
        process.stdout.write('    - ' + item.file + ' → ' + item.target + '（' + item.kind + ' × ' + item.count + '）\n')
      }
    }
  } else {
    const lines = []
    for (const item of result.violations) {
      lines.push('  ✗ ' + item.file + ':' + item.line + '  ' + item.specifier + ' → ' + item.target)
      lines.push('    规则 ' + item.rule + '：' + item.message)
    }
    process.stdout.write('✗ package-boundaries：' + result.violations.length + ' 处越界（扫描 ' + result.checked + ' 个文件）\n')
    process.stdout.write(lines.join('\n') + '\n')
    if (stale > 0) process.stdout.write('  · 另有清单里 ' + stale + ' 条已还清的边（stale），删掉它们——清单只许缩小\n')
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
