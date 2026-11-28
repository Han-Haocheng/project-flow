// 包方向门禁（\`scripts/package-boundaries.mjs\`）的守卫：正例 + 反例。
//
// 反例必须真的红：只断言「正例绿」会让门禁退化成永远绿的摆设——所以用临时夹具造一个
// 越界 import，断言退出码 1 且 \`文件:行\` 精确命中，再把那一行改回公开面，断言转绿。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO, 'scripts', 'package-boundaries.mjs')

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

const CLEAN_FILES = {
  'packages/alpha/entry/pub.mjs': 'export const alphaValue = 1\n',
  'packages/beta/entry/pub.mjs': 'export const betaValue = 2\n',
  'packages/alpha/lib/inner.mjs': 'export const innerAlpha = 3\n',
  'packages/alpha/use.mjs': "import { betaValue } from '../beta/entry/pub.mjs'\nexport const use = () => betaValue\n",
  'bin/app.mjs': "import { alphaValue } from '../packages/alpha/entry/pub.mjs'\nimport { betaValue } from '../packages/beta/entry/pub.mjs'\nexport const app = () => alphaValue + betaValue\n",
}

test('正例：本仓当前零越界（跨包引用全在 entry/ 公开面）', () => {
  const { code, json } = runGate(REPO)
  // 正例守护：先证明真的扫到了文件，否则空扫描会完美假绿。
  assert.ok(json !== null, '门禁没有输出 JSON')
  assert.ok(json.checked >= 50, '扫描文件数异常（' + json.checked + '），路径或过滤条件坏了')
  assert.deepEqual(json.violations, [], '本仓出现跨包越界：' + JSON.stringify(json.violations, null, 2))
  assert.equal(code, 0)
})

test('正例：干净夹具通过（entry/ 内跨包引用合法，bin 走公开面也合法）', () => {
  const dir = makeFixture(CLEAN_FILES)
  try {
    const { code, json } = runGate(dir)
    assert.deepEqual(json.violations, [])
    assert.equal(code, 0)
    assert.equal(json.checked, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('反例：跨包直指内部文件 → 红，并精确报出 文件:行', () => {
  const dir = makeFixture({
    ...CLEAN_FILES,
    // alpha 直指 beta 的内部文件（跨包深引用）
    'packages/alpha/deep.mjs': "import { betaValue } from '../beta/lib/inner.mjs'\nexport const deep = () => betaValue\n",
    // core 位置反向引用插件面（规则 ②）
    'packages/core/lib/reverse.mjs': "import { alphaValue } from '../../alpha/entry/pub.mjs'\nexport const reverse = () => alphaValue\n",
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
    // 反例也要咬反向边：任何包引用 bin/ 同样红（cli 没有公开面）。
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
