// T-20261121：verify --suggest 只建议不写回。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.resolve(HERE, '..', 'scripts', 'module-domain.mjs')
const TEMP = []
after(() => { for (const d of TEMP) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
function fresh(registerDesc) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suggest-'))
  TEMP.push(root)
  const modules = { description: { title: '描述模块', owns: [], tests: registerDesc ? ['test/t-20261121-desc-exclude-rules.test.mjs'] : [], shared: [], sections: {}, semantics: '描述台账模块语义足够长' } }
  for (let i = 0; i < 5; i++) modules['dummy' + i] = { title: 'dummy' + i, owns: [], shared: [], sections: {}, tests: [], semantics: '占位模块语义足够长' }
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'module-domain.json'), JSON.stringify({
    schema: 1, modules,
    layers: Object.fromEntries([
      ['foundation', ['description']], ['ledger', ['dummy0']], ['services', ['dummy1']],
      ['domain', ['dummy2']], ['surface', ['dummy3']], ['support', ['dummy4']],
    ].map(([name, list]) => [name, { title: name, modules: list }])),
  }))
  return root
}
function suggest(root, file) {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', root, 'verify', file, '--suggest', '--json'], { cwd: root, encoding: 'utf8' })
  const json = JSON.parse(r.stdout)
  return json.suggestions ?? []
}
test('未登记测试：建议到正确模块并给出关键词', () => {
  const root = fresh(false)
  const list = suggest(root, 'test/t-20261121-desc-exclude-rules.test.mjs')
  assert.equal(list.length, 1)
  assert.equal(list[0].module, 'description')
  assert.match(list[0].reason, /desc/)
})
test('无匹配：明确「无候选」', () => {
  const root = fresh(false)
  const list = suggest(root, 'test/t-20261121-zzzqqq.test.mjs')
  assert.equal(list.length, 1)
  assert.equal(list[0].module, null)
  assert.match(list[0].reason, /无候选/)
})
test('已登记测试：不出现建议', () => {
  const root = fresh(true)
  const list = suggest(root, 'test/t-20261121-desc-exclude-rules.test.mjs')
  assert.deepEqual(list, [])
})
