// 包方向门禁（scripts/package-boundaries.mjs）的守卫：正例 + 反例 + 债务棘轮。
//
// 2026-11-28 用户裁定：cli 与 core 不要求 0 依赖（cli 可以直接深引用 core 内部文件）；
// dsh 插件必须保持隔离，只能走 packages/core/entry/。门禁据此从「所有跨包都走 entry」
// 改成**方向矩阵**，本文件守的就是这张矩阵。
//
// 反例必须真的红：只断言「正例绿」会让门禁退化成永远绿的摆设——所以用临时夹具造越界 import，
// 断言退出码 1 且 文件:行 精确命中，再把那一行改回公开面，断言转绿。
//
// 包模型（B3，T-20261128144212）：cli 是独立包，两个根 = packages/cli/bin/ + packages/cli/lib/cli/。
// 两根互引是**包内引用**、必须绿。
//
// 棘轮（只降不升）：
//   1）内部文件级非 import 耦合 = 1，且那条必须是登记过的 allowed-exception（worker 脚本路径）。
//      「登记一下就不红」的口子靠这条钉死：清单增减都红，理由必须写在门禁里。
//   2）cli→core 深引用**不是债务**：allowedCliToCore 只是观测计数，不设预算、不参与 ok 判定。
//      本文件绝不写 === 0，否则等于把用户已经放行的方向又打回债务。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO, 'scripts', 'package-boundaries.mjs')

/**
 * 棘轮：允许的「内部文件级非 import 耦合」固定清单（终态 1 条）。
 * 增减都红：增加是退步，减少是进步（真清零后同步删掉这里并改门禁白名单）。
 * 注意：cli 包内（packages/cli/bin ↔ packages/cli/lib/cli）的惰性加载是包内引用，不在此列；
 * 指向公开面（packages/<pkg>/entry/）的惰性加载也不在此列；cli→core 的惰性深引用被矩阵放行，
 * 同样不在此列（只进 allowedCliToCore 观测计数）。
 */
const ALLOWED_NON_IMPORT_COUPLINGS = [
  'packages/dsh-plugin/host/state.mjs → packages/core/lib/state-snapshot.mjs',
]

/** 跑门禁；返回 { code, json }（红也是正常返回值，不是异常）。 */
function runGate(root) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, '--root', root, '--json'], { encoding: 'utf8' })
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

const CLEAN_FILES = {
  'packages/alpha/entry/pub.mjs': 'export const alphaValue = 1\n',
  'packages/beta/entry/pub.mjs': 'export const betaValue = 2\n',
  'packages/alpha/lib/inner.mjs': 'export const innerAlpha = 3\n',
  'packages/alpha/use.mjs': "import { betaValue } from '../beta/entry/pub.mjs'\nexport const use = () => betaValue\n",
  'packages/core/entry/pub.mjs': 'export const coreValue = 3\n',
  'packages/core/lib/inner.mjs': 'export const coreInner = 6\n',
  'packages/cli/lib/cli/impl.mjs': 'export const cmdDemo = 4\n',
  // 同包两根互引：bin（cli 的入口根）→ packages/cli/lib/cli（cli 的实现根），包内引用，必须绿。
  // cli 引插件整条方向禁止（cli→plugin），所以这里只走 core 公开面 + 自己的实现根。
  'packages/cli/bin/app.mjs':
    "import { coreValue } from '../../core/entry/pub.mjs'\n" +
    "import { cmdDemo } from '../lib/cli/impl.mjs'\n" +
    'export const app = () => coreValue + cmdDemo\n',
  // 方向矩阵放行 cli→core 深引用：不得判红，只进 allowedCliToCore 观测计数。
  'packages/cli/lib/cli/deep-core.mjs':
    "import { coreInner } from '../../../core/lib/inner.mjs'\nexport const deepCore = () => coreInner\n",
}

test('正例：本仓当前零越界（方向矩阵全通过），非 import 债务为零、例外已登记', () => {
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
  // 方向矩阵自证：cli→core 放行，插件进 core 仍要 entry，插件碰 cli 仍禁止。
  const matrix = Object.fromEntries((json.directions ?? []).map((item) => [item.direction, item.verdict]))
  assert.equal(matrix['cli→core'], 'allow', 'cli→core 必须放行：' + JSON.stringify(matrix))
  assert.equal(matrix['plugin→core'], 'entry', 'plugin→core 必须只许 entry/：' + JSON.stringify(matrix))
  assert.equal(matrix['plugin→cli'], 'deny', 'plugin→cli 必须禁止：' + JSON.stringify(matrix))
  // 放行的方向只计数、不设预算：输出不得再留 pending/debt 口径的 cli→core 数字。
  assert.equal(typeof json.allowedCliToCoreCount, 'number', 'allowedCliToCoreCount 必须是可观测数字')
  assert.equal('pendingCliToCoreCount' in json, false, 'cli→core 已不是债务，输出不得留 pendingCliToCoreCount')
})

test('正例：干净夹具通过（同包两根互引不红；cli 深引用 core 放行并计数）', () => {
  const dir = makeFixture(CLEAN_FILES)
  try {
    const { code, json } = runGate(dir)
    assert.deepEqual(json.violations, [], '干净夹具被判红：' + JSON.stringify(json.violations, null, 2))
    assert.equal(code, 0)
    assert.equal(json.checked, 9)
    // 夹具里 bin → lib/cli 的深路径是包内引用，不得进任何计数。
    assert.equal(json.allowedCliToCoreCount, 1, 'cli→core 深引用应只计 1 处：' + JSON.stringify(json.allowedCliToCore))
    assert.equal(json.pendingNonImportCouplingCount, 0)
    assert.equal(json.nonImportDebtCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('反例：跨包直指内部文件 → 红，并精确报出 文件:行', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    // ① 插件（alpha）直指 beta 的内部文件
    'packages/alpha/deep.mjs': "import { betaValue } from '../beta/lib/inner.mjs'\nexport const deep = () => betaValue\n",
    // ② 插件（dsh-plugin）直指 core 的内部文件：矩阵里 plugin→core 只许 entry/
    'packages/dsh-plugin/host/probe.mjs':
      "import { coreInner } from '../../core/lib/inner.mjs'\nexport const probe = () => coreInner\n",
    // ③ core 反向引用插件（core→plugin 禁止）
    'packages/core/lib/reverse.mjs': "import { alphaValue } from '../../alpha/entry/pub.mjs'\nexport const reverse = () => alphaValue\n",
    // ④ core 反向引用 cli（core→cli 禁止）
    'packages/core/lib/reverse-cli.mjs':
      "import { cmdDemo } from '../../cli/lib/cli/impl.mjs'\nexport const reverseCli = () => cmdDemo\n",
    // ⑤ 插件引 cli（bin/ 或 lib/cli）都算反向边：cli 没有公开面。
    'packages/alpha/to-cli.mjs': "import { cmdDemo } from '../cli/lib/cli/impl.mjs'\nexport const toCli = () => cmdDemo\n",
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
      keys.includes('packages/dsh-plugin/host/probe.mjs:1 deep-import'),
      '未命中插件深引用 core：' + keys.join(' | '),
    )
    for (const file of [
      'packages/core/lib/reverse.mjs',
      'packages/core/lib/reverse-cli.mjs',
      'packages/alpha/to-cli.mjs',
      'packages/cli/bin/to-plugin.mjs',
    ]) {
      assert.ok(
        json.violations.some((item) => item.file === file && item.rule === 'reverse-edge'),
        '未命中反向边 ' + file + '：' + keys.join(' | '),
      )
    }
    assert.ok(
      json.violations.every((item) => item.rule === 'deep-import' || item.rule === 'reverse-edge'),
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

    // 再绿：只改说明符指向公开面。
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

test('棘轮：内部文件级非 import 耦合 === 1 且必须登记 allowed-exception', () => {
  const { json } = runGate(REPO)
  assert.equal(
    json.pendingNonImportCouplingCount,
    ALLOWED_NON_IMPORT_COUPLINGS.length,
    '非 import 跨包耦合条数变了（' + json.pendingNonImportCouplingCount + ' vs ' + ALLOWED_NON_IMPORT_COUPLINGS.length + '）：' + couplingKeys(json).join(' | '),
  )
  assert.deepEqual(couplingKeys(json), [...ALLOWED_NON_IMPORT_COUPLINGS].sort(), '固定清单漂移：新增是退步（写死路径引别的包内部文件），减少是进步（同步删掉清单项）')
  // 唯一那条必须被门禁判成 allowed 并带理由：否则它就是在裸奔。
  assert.equal(json.nonImportDebtCount, 0, '存在未登记的内部文件级非 import 耦合：' + JSON.stringify(json.nonImportDebt))
  for (const item of json.pendingNonImportCouplings) {
    assert.equal(item.allowed, true, '未标注 allowed：' + item.file)
    assert.ok(typeof item.reason === 'string' && item.reason.length >= 20, 'allowed-exception 必须写明理由：' + item.file)
  }
})

test('自证：非 import 耦合检测不是假绿（内部文件计数→判红；公开面不计）', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    'packages/core/lib/util.mjs': 'export const utilValue = 5\n',
    // alpha 用 new URL 把 core 的内部文件路径写死：scanSource 看不见，检测必须补上，且必须判红。
    'packages/alpha/probe.mjs': "export const probeUrl = new URL('../core/lib/util.mjs', import.meta.url)\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.equal(code, 1, '未登记的内部文件级非 import 耦合必须红')
    assert.equal(json.pendingNonImportCouplingCount, 1)
    assert.equal(json.nonImportDebtCount, 1)
    assert.deepEqual(couplingKeys(json), ['packages/alpha/probe.mjs → packages/core/lib/util.mjs'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自证：指向公开面的惰性加载不计债务；cli→core 的惰性深引用被矩阵放行', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    'packages/core/entry/checks.mjs': "export { coreValue } from '../lib/impl.mjs'\n",
    'packages/core/lib/impl.mjs': 'export const coreValue = 6\n',
    // 惰性加载走公开面：与 import 边同一口径，不是「写死内部文件」。
    'packages/alpha/lazy.mjs': "export const load = () => import(new URL('../core/entry/checks.mjs', import.meta.url).href)\n",
    // 同包内的惰性加载（cli bin → cli lib/cli）也不算。
    'packages/cli/bin/lazy.mjs': "export const load = () => import(new URL('../lib/cli/impl.mjs', import.meta.url).href)\n",
    // cli→core 的惰性深引用：方向矩阵放行，只进 allowedCliToCore，不进债务。
    'packages/cli/lib/cli/lazy-core.mjs':
      "export const load = () => import(new URL('../../../core/lib/inner.mjs', import.meta.url).href)\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.deepEqual(json.violations, [])
    assert.equal(code, 0)
    assert.equal(json.pendingNonImportCouplingCount, 0, '公开面/包内/cli→core 的 new URL 被误计入债务：' + couplingKeys(json).join(' | '))
    // 两条 cli→core 深引用：CLEAN_FILES 的 import 深引用 + 这条惰性深引用。
    assert.equal(json.allowedCliToCoreCount, 2, '惰性深引用未进观测计数：' + JSON.stringify(json.allowedCliToCore))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
