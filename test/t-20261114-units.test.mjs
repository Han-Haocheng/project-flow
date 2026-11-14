// T-20261114212257：单元模型（sections 派生 + flow unit list/show/verify）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'flow.mjs')
const TEMP = []

process.on('exit', () => {
  for (const dir of TEMP) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function makeProject(label, sections, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-units-' + label + '-'))
  TEMP.push(root)
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'a.mjs'), source)
  fs.writeFileSync(
    path.join(root, 'docs', 'module-domain.json'),
    JSON.stringify({
      schema: 1,
      modules: { core: { title: '核心', owns: ['lib/a.mjs'] } },
      aspects: { sample: { title: '样例', files: ['lib/a.mjs'] } },
      sections: { 'lib/a.mjs': sections },
    }, null, 1),
  )
  return root
}

function run(root, args) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args, '--json'], { cwd: root, encoding: 'utf8' })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

const SOURCE = 'export const a = 1\n// ---- start\nconst body = 2\n// ---- end\nexport const b = 3\n'
const SECTIONS = { demo: { from: '// ---- start', to: '// ---- end' } }

test('unit list/show/verify：语义 id、派生行范围、module/aspects、生成 docs/units.json', () => {
  const root = makeProject('basic', SECTIONS, SOURCE)
  const listed = run(root, ['unit', 'list'])
  assert.equal(listed.code, 0, listed.stderr)
  assert.equal(listed.json.data.length, 1)
  const unit = listed.json.data[0]
  assert.equal(unit.id, 'lib/a.mjs#demo', 'id 必须用语义锚点')
  assert.equal(unit.file, 'lib/a.mjs')
  assert.equal(unit.anchor, 'demo')
  assert.deepEqual(unit.range, { from: 3, to: 3 })
  assert.equal(unit.module, 'core')
  assert.deepEqual(unit.aspects, ['sample'])

  const shown = run(root, ['unit', 'show', 'lib/a.mjs#demo'])
  assert.equal(shown.code, 0, shown.stderr)
  assert.equal(shown.json.data.id, unit.id)

  const verified = run(root, ['unit', 'verify'])
  assert.equal(verified.code, 0, verified.stderr)
  assert.equal(verified.json.data.ok, true)
  assert.equal(verified.json.data.written, 'docs/units.json')
  const generated = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'units.json'), 'utf8'))
  assert.equal(generated.units[0].id, unit.id)
})

test('unit verify：锚点丢失报可读错误且保留旧 docs/units.json；重构后 id 不变、range 重算', () => {
  const root = makeProject('shift', SECTIONS, SOURCE)
  assert.equal(run(root, ['unit', 'verify']).code, 0)
  const before = fs.readFileSync(path.join(root, 'docs', 'units.json'), 'utf8')

  // 重构：在锚点前插两行 → id 不变，range 下移。
  fs.writeFileSync(path.join(root, 'lib', 'a.mjs'), '// pad\n// pad2\n' + SOURCE)
  const shifted = run(root, ['unit', 'list'])
  assert.equal(shifted.json.data[0].id, 'lib/a.mjs#demo', '锚点不变则 id 不变')
  assert.deepEqual(shifted.json.data[0].range, { from: 5, to: 5 }, '行范围必须重算')

  // 锚点丢失：报错并保留旧生成物字节不变。
  fs.writeFileSync(path.join(root, 'lib', 'a.mjs'), SOURCE.replace('// ---- end\n', ''))
  const broken = run(root, ['unit', 'verify'])
  assert.equal(broken.code, 2, broken.stdout + broken.stderr)
  assert.match(broken.json.error.message, /to 锚点丢失/)
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'units.json'), 'utf8'), before, '派生失败不得覆盖旧值')
})

test('unit verify：部分重叠报错；查看不存在单元是 not-found', () => {
  const root = makeProject('overlap', {
    a: { from: '// ---- start', to: 'export const b = 3' },
    b: { from: 'const body = 2', to: null },
  }, SOURCE)
  const verified = run(root, ['unit', 'verify'])
  assert.equal(verified.code, 2, '部分重叠必须报错')
  assert.match(verified.json.error.message, /部分重叠/)

  const missing = run(root, ['unit', 'show', 'lib/a.mjs#nope'])
  assert.equal(missing.code, 3, '不存在单元是 not-found')
})
