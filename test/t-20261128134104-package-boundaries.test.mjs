// 包方向门禁（scripts/package-boundaries.mjs）的守卫：正例 + 反例 + 债务棘轮。
//
// 2026-11-28 用户裁定：cli 与 core 不要求 0 依赖（cli 可以直接深引用 core 内部文件），
// dsh 插件必须保持隔离。2026-12-02 用户裁定 D-20261202-01 = strict，把插件那一侧再收紧
// 一次：插件与 CLI 之间**只允许经 CLI 连接**，插件不得再 import packages/core 的任何东西
// ——连 packages/core/entry/ 公开面也不行。本文件守的就是 strict 之后的矩阵：
// plugin→cli 放行（唯一出口）、plugin→core 一律红，既有 69 处 import 边（非 import 耦合已在
// T-20261202151307 清零，B5/T-20261202162544 又还清 1 处）冻结在门禁脚本自己的 PLUGIN_CORE_DEBT
// 常量里判 allowlisted-debt。
//
// 反例必须真的红：只断言「正例绿」会让门禁退化成永远绿的摆设——所以用临时夹具造越界 import，
// 断言退出码 1 且 文件:行 精确命中，再把那一行改回公开面，断言转绿。
//
// 包模型（B3，T-20261128144212）：cli 是独立包，两个根 = packages/cli/bin/ + packages/cli/lib/cli/。
// 两根互引是**包内引用**、必须绿。
//
// 债务棘轮（只降不升）：
//   1）债务集合 ⊆ 清单集合：本仓不得出现未登记的 plugin→core 边（门禁红，这里也红）。
//   2）清单集合 ⊆ 债务集合：还清一条边必须同时删清单条目，否则 stale 断言红（清单只许缩小）。
//   3）清单总边数 <= PLUGIN_CORE_DEBT_CEILING（69 处 import 边；非 import 耦合 0 条）：额度只许下调。
//   还清一条边怎么变绿：改代码（把这条边改写成经 CLI 连接）→ 门禁立刻绿（观测 ⊆ 清单）；
//   本文件会报「清单里有已还清的边」→ 删掉那条（或 count 减 1）→ 测试绿；顺手把
//   PLUGIN_CORE_DEBT_CEILING 下调到新的总边数（额度不缩，下次新增就会吃掉旧额度）。
//   终态：清单清空 + CEILING 归零。清单为什么是脚本内常量而不是独立 JSON：module-domain 要求
//   scripts/ 下每个文件恰好一个 owns，新开未登记文件会让 module-domain 红。
//
//   注意：cli 包内（packages/cli/bin ↗ packages/cli/lib/cli）的惰性加载是包内引用，不在清单里；
//   指向公开面（packages/<pkg>/entry/）的惰性加载只对 plugin→plugin 免计；cli→core 的惰性深引用
//   被矩阵放行，只进 allowedCliToCore 观测计数。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { PLUGIN_CORE_DEBT } from '../scripts/package-boundaries.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO, 'scripts', 'package-boundaries.mjs')

/**
 * 棘轮额度：清单最多允许这么多条 plugin→core 边（69 处 import 边；非 import 耦合 0 条）。
 * 只许下调——还清一条边就把它减 1；不许上调（新增耦合必须改写代码，而不是扩大额度）。
 */
const PLUGIN_CORE_DEBT_CEILING = 69
/** 其中非 import（new URL）耦合的条数：T-20261202151307 把 state worker 改成 flow state --json 子进程后归零。 */
const PLUGIN_CORE_NON_IMPORT_DEBT = 0

/** 跑门禁；返回 { code, json }（红也是正常返回值，不是异常）。extraArgs 只给夹具用（--debt <临时账本>）。 */
function runGate(root, extraArgs = []) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, '--root', root, '--json', ...extraArgs], { encoding: 'utf8' })
    return { code: 0, json: JSON.parse(stdout) }
  } catch (error) {
    const stdout = String(error.stdout ?? '')
    return { code: typeof error.status === 'number' ? error.status : 2, json: stdout === '' ? null : JSON.parse(stdout) }
  }
}

/** 造临时夹具：files 是 仓库相对路径 → 内容。 */
function makeFixture(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pkg-bounds-'))
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, text)
  }
  return dir
}

/** 非 import 耦合的可读指纹（文件 → 目标），便于固定名字断言。 */
function couplingKeys(json) {
  return (json.pendingNonImportCouplings ?? []).map((item) => item.file + ' → ' + item.target).sort()
}

/** 债务条目的可读指纹（文件 → 目标 [kind]）。 */
function debtKeys(items) {
  return (items ?? []).map((item) => item.file + ' → ' + item.target + ' [' + item.kind + ']').sort()
}

const CLEAN_FILES = {
  'packages/alpha/entry/pub.mjs': 'export const alphaValue = 1\n',
  'packages/beta/entry/pub.mjs': 'export const betaValue = 2\n',
  'packages/alpha/lib/inner.mjs': 'export const innerAlpha = 3\n',
  'packages/alpha/use.mjs': "import { betaValue } from '../beta/entry/pub.mjs'\nexport const use = () => betaValue\n",
  'packages/core/entry/pub.mjs': 'export const coreValue = 3\n',
  'packages/core/lib/inner.mjs': 'export const coreInner = 6\n',
  'packages/cli/lib/cli/impl.mjs': 'export const cmdDemo = 4\n',
  // 同包两根互引：bin（cli 的入口根）→ packages/cli/lib/cli（cli 的实现根），包内引用，必须绿。
  'packages/cli/bin/app.mjs':
    "import { coreValue } from '../../core/entry/pub.mjs'\n" +
    "import { cmdDemo } from '../lib/cli/impl.mjs'\n" +
    'export const app = () => coreValue + cmdDemo\n',
  // 方向矩阵放行 cli→core 深引用：不得判红，只进 allowedCliToCore 观测计数。
  'packages/cli/lib/cli/deep-core.mjs':
    "import { coreInner } from '../../../core/lib/inner.mjs'\nexport const deepCore = () => coreInner\n",
}

test('正例：本仓零越界，plugin→core 边全部登记为 allowlisted-debt', () => {
  const { code, json } = runGate(REPO)
  // 正例守护：先证明真的扫到了文件，否则空扫描会完美假绿。
  assert.ok(json !== null, '门禁没有输出 JSON')
  assert.ok(json.checked >= 50, '扫描文件数异常（' + json.checked + '），路径或过滤条件坏了')
  assert.deepEqual(json.violations, [], '本仓出现跨包越界：' + JSON.stringify(json.violations, null, 2))
  assert.equal(code, 0)
  // 包模型自证：cli 有两个根，且 packages/cli/lib/cli 归 cli 而不是别的包。
  assert.ok(json.packages.includes('cli:packages/cli/bin'), 'cli 的 bin 根缺失：' + json.packages.join(','))
  assert.ok(json.packages.includes('cli:packages/cli/lib/cli'), 'cli 的 lib/cli 根缺失：' + json.packages.join(','))
  assert.ok(json.packages.some((item) => item === 'core:packages/core'), 'core 根缺失：' + json.packages.join(','))
  // 方向矩阵自证（strict）：plugin→cli 是唯一出口，plugin→core 只剩清单里的债务。
  const matrix = Object.fromEntries((json.directions ?? []).map((item) => [item.direction, item.verdict]))
  assert.equal(matrix['plugin→cli'], 'allow', 'plugin→cli 必须放行（strict 下唯一出口）：' + JSON.stringify(matrix))
  assert.equal(matrix['plugin→core'], 'allowlisted-debt', 'plugin→core 必须判 allowlisted-debt：' + JSON.stringify(matrix))
  assert.equal(matrix['plugin→plugin'], 'entry', 'plugin→plugin 仍只许 entry/：' + JSON.stringify(matrix))
  assert.equal(matrix['cli→core'], 'allow', 'cli→core 必须放行：' + JSON.stringify(matrix))
  assert.equal(matrix['cli→plugin'], 'deny', 'cli→plugin 必须禁止：' + JSON.stringify(matrix))
  assert.equal(matrix['core→cli'], 'deny', 'core→cli 必须禁止：' + JSON.stringify(matrix))
  assert.equal(matrix['core→plugin'], 'deny', 'core→plugin 必须禁止：' + JSON.stringify(matrix))
  // 债务口径：本仓的 plugin→core 边必须全部在清单里，且每条都标 allowlisted-debt。
  assert.equal(typeof json.pluginCoreDebtCount, 'number', 'pluginCoreDebtCount 必须是可观测数字')
  assert.ok(json.pluginCoreDebtCount > 0, '本仓应当还有 plugin→core 债务（69 处 import 边）')
  assert.deepEqual(json.unregisteredPluginCoreDebt, [], '出现未登记的 plugin→core 边：' + debtKeys(json.unregisteredPluginCoreDebt).join(' | '))
  for (const item of json.pluginCoreDebt) {
    assert.equal(item.debtStatus, 'allowlisted-debt', '债务条目状态漂移：' + item.file + ' → ' + item.target + '（' + item.debtStatus + '）')
  }
  // 门禁默认读脚本内常量（不允许被环境变量/默认参数悄悄换成外部账本）。
  assert.match(String(json.pluginCoreDebtBaselineSource), /PLUGIN_CORE_DEBT/, '默认清单必须是脚本内常量：' + json.pluginCoreDebtBaselineSource)
  // 放行的方向只计数、不设预算：输出不得再留 pending/debt 口径的 cli→core 数字。
  assert.equal(typeof json.allowedCliToCoreCount, 'number', 'allowedCliToCoreCount 必须是可观测数字')
  assert.equal('pendingCliToCoreCount' in json, false, 'cli→core 已不是债务，输出不得留 pendingCliToCoreCount')
})

test('棘轮：债务 ⊆ 清单、清单 ⊆ 债务（无 stale），总边数 <= 69 且只许缩小', () => {
  const { json } = runGate(REPO)
  const baseline = PLUGIN_CORE_DEBT
  assert.ok(Array.isArray(baseline) && baseline.length > 0, '清单 PLUGIN_CORE_DEBT 必须是非空数组')
  let total = 0
  let nonImport = 0
  for (const entry of baseline) {
    const label = JSON.stringify(entry)
    assert.ok(typeof entry.file === 'string' && entry.file.startsWith('packages/dsh-plugin/'), '清单条目的 file 必须在 packages/dsh-plugin/ 下（清单只记插件→core）：' + label)
    assert.ok(typeof entry.target === 'string' && entry.target.startsWith('packages/core/'), '清单条目的 target 必须在 packages/core/ 下（清单只记插件→core）：' + label)
    assert.ok(['static', 'reexport', 'dynamic', 'non-import'].includes(entry.kind), '清单条目的 kind 漂移：' + label)
    const count = entry.count === undefined ? 1 : entry.count
    assert.ok(Number.isInteger(count) && count >= 1, '清单条目的 count 必须是正整数：' + label)
    total += count
    if (entry.kind === 'non-import') nonImport += count
  }
  // ① 债务 ⊆ 清单：本仓不得出现未登记的 plugin→core 边。
  assert.deepEqual(json.unregisteredPluginCoreDebt, [], '出现未登记的 plugin→core 边（先改写代码；确需过渡才登记并评审）：' + debtKeys(json.unregisteredPluginCoreDebt).join(' | '))
  // ② 清单 ⊆ 债务：还清一条边必须同时删清单条目（否则清单虚高，额度被占）。
  assert.deepEqual(json.stalePluginCoreDebt, [], '清单里有已还清的边（stale），删掉它们——清单只许缩小：' + debtKeys(json.stalePluginCoreDebt).join(' | '))
  assert.equal(json.pluginCoreDebtCount, total, '观测到的债务数与清单总边数不一致（' + json.pluginCoreDebtCount + ' vs ' + total + '）')
  assert.equal(json.pluginCoreDebtBaselineEdgeCount, total, '门禁算出的清单边数与测试读到的不一致')
  assert.equal(json.pluginCoreDebtBaselineEntryCount, baseline.length, '清单条目数漂移')
  // ③ 额度只许下调：新增等宽边必须先还旧债，否则这里红。
  assert.ok(
    total <= PLUGIN_CORE_DEBT_CEILING,
    '清单总边数 ' + total + ' 超过上限 ' + PLUGIN_CORE_DEBT_CEILING + '：新增 plugin→core 边必须先把代码改写为经 CLI 连接；确需上调额度请同步改本测试的 CEILING 并在卡上说明理由',
  )
  assert.equal(nonImport, PLUGIN_CORE_NON_IMPORT_DEBT, '非 import 债务条数变了（' + nonImport + ' vs ' + PLUGIN_CORE_NON_IMPORT_DEBT + '）')
})

test('正例：干净夹具通过（同包两根互引不红；cli 深引用 core 放行并计数；plugin→cli 合法）', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    // strict 下插件唯一的合法出口：经 CLI 连接。这条必须绿，且不设计数/预算。
    'packages/alpha/to-cli.mjs': "import { cmdDemo } from '../cli/lib/cli/impl.mjs'\nexport const toCli = () => cmdDemo\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.deepEqual(json.violations, [], '干净夹具被判红：' + JSON.stringify(json.violations, null, 2))
    assert.equal(code, 0)
    assert.equal(json.checked, 10)
    // 夹具里 bin → lib/cli 的深路径是包内引用，不得进任何计数。
    assert.equal(json.allowedCliToCoreCount, 1, 'cli→core 深引用应只计 1 处：' + JSON.stringify(json.allowedCliToCore))
    assert.equal(json.pendingNonImportCouplingCount, 0)
    assert.equal(json.nonImportDebtCount, 0)
    assert.equal(json.pluginCoreDebtCount, 0, '夹具里没有 plugin→core 边：' + debtKeys(json.pluginCoreDebt).join(' | '))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('反例：plugin→core 连 entry/ 也红（strict）；其余跨包越界照旧红', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    // ① 插件（alpha）直指 beta 的内部文件
    'packages/alpha/deep.mjs': "import { betaValue } from '../beta/lib/inner.mjs'\nexport const deep = () => betaValue\n",
    // ② 插件直指 core 公开面：strict 下也禁止（entry/ 不再是插件入口）
    'packages/dsh-plugin/host/probe.mjs':
      "import { coreValue } from '../../core/entry/pub.mjs'\nexport const probe = () => coreValue\n",
    // ③ 插件直指 core 内部文件
    'packages/dsh-plugin/host/probe-lib.mjs':
      "import { coreInner } from '../../core/lib/inner.mjs'\nexport const probeLib = () => coreInner\n",
    // ④ core 反向引用插件（core→plugin 禁止）
    'packages/core/lib/reverse.mjs': "import { alphaValue } from '../../alpha/entry/pub.mjs'\nexport const reverse = () => alphaValue\n",
    // ⑤ core 反向引用 cli（core→cli 禁止）
    'packages/core/lib/reverse-cli.mjs':
      "import { cmdDemo } from '../../cli/lib/cli/impl.mjs'\nexport const reverseCli = () => cmdDemo\n",
    // ⑥ cli 引插件：即使目标写的是 entry/ 也禁止（cli→plugin 整条方向禁）。
    'packages/cli/bin/to-plugin.mjs':
      "import { alphaValue } from '../../alpha/entry/pub.mjs'\nexport const toPlugin = () => alphaValue\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.equal(code, 1, '越界必须红（退出码 1）')
    assert.equal(json.ok, false)
    const keys = json.violations.map((item) => item.file + ':' + item.line + ' ' + item.rule)
    assert.ok(keys.includes('packages/alpha/deep.mjs:1 deep-import'), '未命中深引用：' + keys.join(' | '))
    assert.ok(
      keys.includes('packages/dsh-plugin/host/probe.mjs:1 plugin-core-debt'),
      '未命中「插件引 core 公开面」：strict 下 entry/ 也必须红：' + keys.join(' | '),
    )
    assert.ok(
      keys.includes('packages/dsh-plugin/host/probe-lib.mjs:1 plugin-core-debt'),
      '未命中「插件引 core 内部文件」：' + keys.join(' | '),
    )
    for (const file of [
      'packages/core/lib/reverse.mjs',
      'packages/core/lib/reverse-cli.mjs',
      'packages/cli/bin/to-plugin.mjs',
    ]) {
      assert.ok(
        json.violations.some((item) => item.file === file && item.rule === 'reverse-edge'),
        '未命中反向边 ' + file + '：' + keys.join(' | '),
      )
    }
    assert.ok(
      json.violations.every((item) => ['deep-import', 'reverse-edge', 'plugin-core-debt'].includes(item.rule)),
      '规则名漂移：' + keys.join(' | '),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('反例：把越界改成公开面后转绿（同一夹具，红→绿可复现）', () => {
  const dir = makeFixture(CLEAN_FILES)
  try {
    // 先红：制造越界。
    mkdirSync(path.join(dir, 'packages/beta/lib'), { recursive: true })
    writeFileSync(path.join(dir, 'packages/beta/lib/inner.mjs'), 'export const betaValue = 2\n')
    writeFileSync(
      path.join(dir, 'packages/alpha/deep.mjs'),
      "import { betaValue } from '../beta/lib/inner.mjs'\nexport const deep = () => betaValue\n",
    )
    const red = runGate(dir)
    assert.equal(red.code, 1)
    assert.equal(red.json.violations.length, 1)

    // 再绿：只改说明符指向公开面（plugin→plugin 方向仍要求 entry/）。
    writeFileSync(
      path.join(dir, 'packages/alpha/deep.mjs'),
      "import { betaValue } from '../beta/entry/pub.mjs'\nexport const deep = () => betaValue\n",
    )
    const green = runGate(dir)
    assert.deepEqual(green.json.violations, [])
    assert.equal(green.code, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('方向矩阵：cli→core 深引用与 entry 都绿，只计数、不设 0 预算', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    'packages/cli/lib/cli/mixed.mjs':
      "import { coreInner } from '../../../core/lib/inner.mjs'\n" +
      "import { coreValue } from '../../../core/entry/pub.mjs'\n" +
      'export const mixed = () => coreInner + coreValue\n',
  })
  try {
    const { code, json } = runGate(dir)
    assert.equal(code, 0, 'cli→core 必须放行：' + JSON.stringify(json.violations))
    assert.deepEqual(json.violations, [])
    // 只数「没走 entry」的深引用：CLEAN_FILES 的 deep-core + mixed 的深层一条 = 2；entry 那条不算。
    assert.equal(json.allowedCliToCoreCount, 2, '深引用计数口径漂移：' + JSON.stringify(json.allowedCliToCore))
    assert.equal(json.nonImportDebtCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自证：清单能放行（allowlisted-debt 转绿），删掉登记立刻红', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    'packages/dsh-plugin/host/probe.mjs':
      "import { coreValue } from '../../core/entry/pub.mjs'\nexport const probe = () => coreValue\n",
  })
  const ledger = path.join(dir, 'test-ledger.json')
  try {
    // --debt 只给夹具用：临时账本登记同一条边，门禁必须放行并标 allowlisted-debt。
    writeFileSync(
      ledger,
      JSON.stringify([{ file: 'packages/dsh-plugin/host/probe.mjs', target: 'packages/core/entry/pub.mjs', kind: 'static' }], null, 2),
    )
    const green = runGate(dir, ['--debt', ledger])
    assert.equal(green.code, 0, '已登记的 plugin→core 边必须不红：' + JSON.stringify(green.json.violations, null, 2))
    assert.equal(green.json.pluginCoreDebtCount, 1)
    assert.equal(green.json.unregisteredPluginCoreDebtCount, 0)
    assert.equal(green.json.stalePluginCoreDebtCount, 0)
    assert.equal(green.json.pluginCoreDebt[0].debtStatus, 'allowlisted-debt')

    // 删掉登记：同一条边立刻变红——证明清单不是摆设，也不是「登记一下就永久免检」。
    writeFileSync(ledger, '[]')
    const red = runGate(dir, ['--debt', ledger])
    assert.equal(red.code, 1, '清单删掉后必须红')
    assert.equal(red.json.unregisteredPluginCoreDebtCount, 1)
    assert.equal(red.json.violations.length, 1)
    assert.equal(red.json.violations[0].rule, 'plugin-core-debt')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自证：清单里多出来的条目报 stale（不红，但棘轮要求删除）', () => {
  const dir = makeFixture(CLEAN_FILES)
  const ledger = path.join(dir, 'test-ledger.json')
  try {
    writeFileSync(
      ledger,
      JSON.stringify([{ file: 'packages/dsh-plugin/host/gone.mjs', target: 'packages/core/entry/state.mjs', kind: 'static' }], null, 2),
    )
    const { code, json } = runGate(dir, ['--debt', ledger])
    assert.equal(code, 0, 'stale 不判红（只有未登记才红）：' + JSON.stringify(json.violations))
    assert.deepEqual(json.violations, [])
    assert.equal(json.stalePluginCoreDebtCount, 1, '已还清的清单条目必须报 stale')
    assert.deepEqual(debtKeys(json.stalePluginCoreDebt), ['packages/dsh-plugin/host/gone.mjs → packages/core/entry/state.mjs [static]'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自证：插件的 new URL 耦合不是假绿（core 内部文件与公开面都判 plugin-core-debt）', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    'packages/core/lib/util.mjs': 'export const utilValue = 5\n',
    'packages/core/entry/checks.mjs': "export { coreValue } from '../lib/inner.mjs'\n",
    // alpha 用 new URL 把 core 的内部文件路径写死：scanSource 看不见，检测必须补上，且必须判红。
    'packages/alpha/probe-lib.mjs': "export const probeUrl = new URL('../core/lib/util.mjs', import.meta.url)\n",
    // strict 下写死公开面路径也算 plugin→core：entry/ 不再是插件入口。
    'packages/alpha/probe-entry.mjs': "export const probeEntry = new URL('../core/entry/checks.mjs', import.meta.url)\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.equal(code, 1, '未登记的 plugin→core 非 import 耦合必须红')
    assert.equal(json.pendingNonImportCouplingCount, 2)
    assert.equal(json.nonImportDebtCount, 2)
    assert.equal(json.unregisteredPluginCoreDebtCount, 2)
    assert.deepEqual(couplingKeys(json), [
      'packages/alpha/probe-entry.mjs → packages/core/entry/checks.mjs',
      'packages/alpha/probe-lib.mjs → packages/core/lib/util.mjs',
    ])
    for (const item of json.violations) assert.equal(item.rule, 'plugin-core-debt', '非 import 债务的规则名漂移：' + item.rule)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自证：包内惰性加载与 cli→core 惰性深引用不计债务', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    'packages/core/entry/checks.mjs': "export { coreValue } from '../lib/impl.mjs'\n",
    'packages/core/lib/impl.mjs': 'export const coreValue = 6\n',
    // 同包内的惰性加载（cli bin → cli lib/cli）不算跨包边。
    'packages/cli/bin/lazy.mjs': "export const load = () => import(new URL('../lib/cli/impl.mjs', import.meta.url).href)\n",
    // cli→core 的惰性深引用：方向矩阵放行，只进 allowedCliToCore，不进债务。
    'packages/cli/lib/cli/lazy-core.mjs':
      "export const load = () => import(new URL('../../../core/lib/inner.mjs', import.meta.url).href)\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.deepEqual(json.violations, [])
    assert.equal(code, 0)
    assert.equal(json.pendingNonImportCouplingCount, 0, '包内/cli→core 的 new URL 被误计入债务：' + couplingKeys(json).join(' | '))
    // 两条 cli→core 深引用：CLEAN_FILES 的 import 深引用 + 这条惰性深引用。
    assert.equal(json.allowedCliToCoreCount, 2, '惰性深引用未进观测计数：' + JSON.stringify(json.allowedCliToCore))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('反例：清单格式坏 → 退出码 2（不能把「读不懂清单」当成「没有债务」）', () => {
  const dir = makeFixture(CLEAN_FILES)
  const ledger = path.join(dir, 'test-ledger.json')
  try {
    writeFileSync(
      ledger,
      JSON.stringify([{ file: 'packages/dsh-plugin/a.mjs', target: 'packages/core/entry/state.mjs', kind: 'bogus' }]),
    )
    const { code, json } = runGate(dir, ['--debt', ledger])
    assert.equal(code, 2, '清单条目非法必须按环境错误退出（2）')
    assert.equal(json, null, '清单坏时不得输出「通过」的 JSON')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
