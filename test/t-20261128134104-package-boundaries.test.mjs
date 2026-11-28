// 包方向门禁（scripts/package-boundaries.mjs）的守卫：正例 + 反例 + 两道债务棘轮。
//
// 反例必须真的红：只断言「正例绿」会让门禁退化成永远绿的摆设——所以用临时夹具造越界 import，
// 断言退出码 1 且 文件:行 精确命中，再把那一行改回公开面，断言转绿。
//
// 包模型是「一个包可以有多个根」：cli = bin/ + packages/core/lib/cli/。所以
// bin/app.mjs → ../packages/core/lib/cli/impl.mjs 是包内引用、必须绿；这正是本卡治的「混杂」
// ——CLI 的内部实现不该为了过门禁而被塞进 core 的公开面。
//
// 棘轮（只降不升）：三类 B3 债务的条数在本文件里写死。新增一条就红——要么改代码，要么把上限
// 改小并在提交说明里写原因。B3 收口到 0 后，这两组数字应一起改成 0。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO, 'scripts', 'package-boundaries.mjs')

/** 棘轮 1：cli→core 的 import 深引用上限（只降不升）。B3 拆包后应为 0。 */
const CLI_TO_CORE_BUDGET = 40

/**
 * 棘轮 2：跨包「非 import 耦合」的固定清单（new URL('<其它包的内部文件>', import.meta.url)）。
 * 增减都红：增加是退步，减少是进步（B3 收口后这里应为空数组）。
 * 注意：bin/flow.mjs 里那两条 mcp-server / state 的惰性加载在多根模型下是 **cli 包内引用**，
 * 不算跨包耦合，故不在此列。
 */
const NON_IMPORT_COUPLINGS = [
  'packages/core/lib/cli/check.mjs → packages/core/lib/checks.mjs',
  'packages/core/lib/cli/decisions.mjs → packages/core/lib/veto.mjs',
  'packages/core/lib/cli/desc.mjs → packages/core/lib/desc.mjs',
  'packages/core/lib/cli/health.mjs → packages/core/lib/tasks/records.mjs',
  'packages/core/lib/cli/heartbeat.mjs → packages/core/lib/capture.mjs',
  'packages/core/lib/cli/tasks.mjs → packages/core/lib/stage.mjs',
  'packages/core/lib/cli/tasks.mjs → packages/core/lib/tasks/records.mjs',
  'packages/core/lib/cli/tasks.mjs → packages/core/lib/team-sync.mjs',
  'packages/core/lib/core.mjs → bin/flow.mjs',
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
  'packages/core/lib/cli/impl.mjs': 'export const cmdDemo = 4\n',
  // 同包两根互引：bin（cli 的入口根）→ packages/core/lib/cli（cli 的实现根），包内引用，必须绿。
  'bin/app.mjs':
    "import { alphaValue } from '../packages/alpha/entry/pub.mjs'\n" +
    "import { betaValue } from '../packages/beta/entry/pub.mjs'\n" +
    "import { cmdDemo } from '../packages/core/lib/cli/impl.mjs'\n" +
    'export const app = () => alphaValue + betaValue + cmdDemo\n',
}

test('正例：本仓当前零越界（跨包引用全在 entry/ 公开面），债务计数可见', () => {
  const { code, json } = runGate(REPO)
  // 正例守护：先证明真的扫到了文件，否则空扫描会完美假绿。
  assert.ok(json !== null, '门禁没有输出 JSON')
  assert.ok(json.checked >= 50, '扫描文件数异常（' + json.checked + '），路径或过滤条件坏了')
  assert.deepEqual(json.violations, [], '本仓出现跨包越界：' + JSON.stringify(json.violations, null, 2))
  assert.equal(code, 0)
  // 包模型自证：cli 有两个根，且 packages/core/lib/cli 归 cli 而不是 core。
  assert.ok(json.packages.includes('cli:bin'), 'cli 的 bin 根缺失：' + json.packages.join(','))
  assert.ok(json.packages.includes('cli:packages/core/lib/cli'), 'cli 的 lib/cli 根缺失：' + json.packages.join(','))
})

test('正例：干净夹具通过（bin ↔ packages/core/lib/cli 同包互引不红）', () => {
  const dir = makeFixture(CLEAN_FILES)
  try {
    const { code, json } = runGate(dir)
    assert.deepEqual(json.violations, [], '干净夹具被判红：' + JSON.stringify(json.violations, null, 2))
    assert.equal(code, 0)
    assert.equal(json.checked, 7)
    // 夹具里 bin → lib/cli 的深路径是包内引用，不得进 cli→core 债务。
    assert.equal(json.pendingCliToCoreCount, 0)
    assert.equal(json.pendingNonImportCouplingCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('反例：跨包直指内部文件 → 红，并精确报出 文件:行', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    // alpha 直指 beta 的内部文件（跨包深引用）
    'packages/alpha/deep.mjs': "import { betaValue } from '../beta/lib/inner.mjs'\nexport const deep = () => betaValue\n",
    // core 位置反向引用别的包（规则 ②）
    'packages/core/lib/reverse.mjs': "import { alphaValue } from '../../alpha/entry/pub.mjs'\nexport const reverse = () => alphaValue\n",
    // 任何包引 cli（bin/ 或 lib/cli）都算反向边：cli 没有公开面。
    'packages/alpha/to-cli.mjs': "import { cmdDemo } from '../core/lib/cli/impl.mjs'\nexport const toCli = () => cmdDemo\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.equal(code, 1, '越界必须红（退出码 1）')
    assert.equal(json.ok, false)
    const keys = json.violations.map((item) => item.file + ':' + item.line + ' ' + item.rule)
    assert.ok(keys.includes('packages/alpha/deep.mjs:1 deep-import'), '未命中深引用：' + keys.join(' | '))
    assert.ok(
      json.violations.some((item) => item.file === 'packages/core/lib/reverse.mjs' && item.rule === 'reverse-edge'),
      '未命中反向边（core 引用 packages/alpha）：' + keys.join(' | '),
    )
    assert.ok(
      json.violations.some((item) => item.file === 'packages/alpha/to-cli.mjs' && item.rule === 'reverse-edge'),
      '未命中「别的包引用 cli」反向边：' + keys.join(' | '),
    )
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

test('棘轮：cli→core 深引用 ≤ 40（只降不升）', () => {
  const { json } = runGate(REPO)
  assert.ok(
    json.pendingCliToCoreCount <= CLI_TO_CORE_BUDGET,
    'cli→core 深引用从 ' + CLI_TO_CORE_BUDGET + ' 涨到 ' + json.pendingCliToCoreCount + '：新增的 cli 深引用必须改走 entry/，不许加进债务',
  )
  // 降了不判红（那是进步），但要在同一提交里把 CLI_TO_CORE_BUDGET 改小：上限是硬顶，
  // 不许「降下来又被加回去」。B3 把 cli 拆成独立包后，这里应直接归零。
})

test('棘轮：非 import 跨包耦合 === 10（固定名字，增减都红）', () => {
  const { json } = runGate(REPO)
  assert.equal(
    json.pendingNonImportCouplingCount,
    NON_IMPORT_COUPLINGS.length,
    '非 import 跨包耦合条数变了（' + json.pendingNonImportCouplingCount + ' vs ' + NON_IMPORT_COUPLINGS.length + '）：' + couplingKeys(json).join(' | '),
  )
  assert.deepEqual(
    couplingKeys(json),
    [...NON_IMPORT_COUPLINGS].sort(),
    '非 import 跨包耦合的固定清单漂移：新增是退步（写死路径引别的包内部文件），减少是进步（同步删掉清单项）',
  )
})

test('自证：非 import 耦合检测不是假绿（夹具造一条即计数）', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    'packages/core/lib/util.mjs': 'export const utilValue = 5\n',
    // alpha 用 new URL 把 core 的内部文件路径写死：scanSource 看不见，检测必须补上。
    'packages/alpha/probe.mjs': "export const probeUrl = new URL('../core/lib/util.mjs', import.meta.url)\n",
  })
  try {
    const { code, json } = runGate(dir)
    assert.equal(code, 0, '非 import 耦合当前只计数不判红')
    assert.equal(json.pendingNonImportCouplingCount, 1)
    assert.deepEqual(couplingKeys(json), ['packages/alpha/probe.mjs → packages/core/lib/util.mjs'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
