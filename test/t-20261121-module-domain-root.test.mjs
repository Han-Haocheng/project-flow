// T-20261121：--root 必须重算 DATA_FILE；--data 不得越出 root。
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
function temp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'md-root-')); TEMP.push(d); return d }
function writeLedger(root, marker) {
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'module-domain.json'), JSON.stringify({
    schema: 1,
    modules: { [marker]: { title: marker, owns: ['lib/a.mjs'], shared: [], sections: {}, tests: [], semantics: '临时台账模块语义足够长' } },
    layers: { foundation: { title: 'F', modules: [marker] } },
  }))
}
function run(args, cwd) { return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: cwd ?? process.cwd(), encoding: 'utf8' }) }
test('--root <tmp> 校验 tmp 自己的台账', () => {
  const root = temp()
  writeLedger(root, 'tmpmodule')
  const r = run(['matrix', '--root', root])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /tmpmodule/)
  assert.doesNotMatch(r.stdout, /host-runtime|module-domain/, '不得读插件自身台账')
})
test('--root 下没有台账：明确报错，不回落到插件自身', () => {
  const root = temp()
  const r = run(['matrix', '--root', root])
  assert.equal(r.status, 2, r.stdout + r.stderr)
  assert.match(r.stderr, /该根下无模块台账/)
})
test('--data 越出 --root：拒绝', () => {
  const root = temp()
  writeLedger(root, 'tmpmodule')
  const outside = path.join(temp(), 'docs', 'module-domain.json')
  const r = run(['matrix', '--root', root, '--data', outside])
  assert.equal(r.status, 2, r.stdout + r.stderr)
  assert.match(r.stderr, /--data 必须位于 --root 之内/)
})
