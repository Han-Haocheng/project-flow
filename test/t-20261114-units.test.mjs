// T-20261114212257：单元模型（sections 派生 + flow unit list/show/verify）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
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

test('unit add：已覆盖文件默认继承切片，注册后 verify 绿且 show 可见', () => {
  const root = makeProject('add-covered', {}, SOURCE)
  const added = run(root, ['unit', 'add', 'lib/a.mjs', '--anchor', 'demo', '--module', 'core', '--from', '// ---- start', '--to', '// ---- end', '--semantics', '演示段'])
  assert.equal(added.code, 0, added.stdout + added.stderr)
  assert.equal(added.json.data.unit.id, 'lib/a.mjs#demo')
  assert.deepEqual(added.json.data.unit.range, { from: 3, to: 3 })
  assert.equal(added.json.data.aspects.verdict, 'inherited')
  assert.deepEqual(added.json.data.aspects.covered, ['sample'])
  assert.deepEqual(added.json.data.aspects.inherited, ['sample'])
  assert.equal(added.json.data.semantics, '演示段')

  assert.equal(run(root, ['unit', 'verify']).code, 0, '注册后 verify 必须绿')
  const shown = run(root, ['unit', 'show', 'lib/a.mjs#demo'])
  assert.equal(shown.code, 0)
  assert.equal(shown.json.data.module, 'core')
})

test('unit add：未覆盖文件提示无法判定切片；module 不覆盖/重复锚点/部分重叠均拒绝', () => {
  const root = makeProject('add-uncovered', { demo: { from: '// ---- start', to: '// ---- end' } }, SOURCE)
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'b.mjs'), '// ---- b-start\nconst c = 1\nconst d = 2\n// ---- b-end\ntail\n')
  const domainFile = path.join(root, 'docs', 'module-domain.json')
  const domain = JSON.parse(fs.readFileSync(domainFile, 'utf8'))
  domain.modules.other = { title: '其他', owns: ['lib/b.mjs'] }
  fs.writeFileSync(domainFile, JSON.stringify(domain, null, 1))

  const uncovered = run(root, ['unit', 'add', 'lib/b.mjs', '--anchor', 'b', '--module', 'other', '--from', '// ---- b-start', '--to', '// ---- b-end'])
  assert.equal(uncovered.code, 0, uncovered.stdout + uncovered.stderr)
  assert.equal(uncovered.json.data.aspects.verdict, 'unassigned')
  assert.match(uncovered.json.data.aspects.note, /无法判定切片/)

  const wrongModule = run(root, ['unit', 'add', 'lib/b.mjs', '--anchor', 'x', '--module', 'core', '--from', '// ---- b-start'])
  assert.equal(wrongModule.code, 2, 'module.owns 不覆盖必须拒绝')
  assert.match(wrongModule.json.error.message, /owns 不覆盖/)

  const dupAnchor = run(root, ['unit', 'add', 'lib/b.mjs', '--anchor', 'b', '--module', 'other', '--from', '// ---- b-start'])
  assert.equal(dupAnchor.code, 2, '同名单元必须拒绝')

  const overlap = run(root, ['unit', 'add', 'lib/b.mjs', '--anchor', 'b2', '--module', 'other', '--from', 'const c = 1'])
  assert.equal(overlap.code, 2, '部分重叠必须拒绝')
  assert.match(overlap.json.error.message, /派生失败|重叠/)
})

test('framework-owner：roles 定义 + framework aspect 引用 + 结构文件归属', () => {
  const domain = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'docs', 'module-domain.json'), 'utf8'))
  const role = domain.roles['framework-owner']
  assert.ok(role, 'roles.framework-owner 必须存在')
  assert.match(role.semantics, /结构判断|审核/)
  assert.ok(Array.isArray(role.modules) && role.modules.includes('framework'))
  const aspect = domain.aspects.framework
  assert.ok(aspect, 'aspects.framework 必须存在')
  assert.equal(aspect.ownerRole, 'framework-owner')
  assert.ok(aspect.files.includes('docs/module-domain.json'))
  assert.ok(aspect.files.includes('packages/core/lib/units/derive.mjs'))
})

