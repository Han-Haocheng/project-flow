// T-20261121：doc-counts --root 运行时解析，缺 README/test 明确报错。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SCRIPT = path.join(REPO, 'scripts', 'doc-counts.mjs')
const TEMP = []
after(() => { for (const d of TEMP) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} } })
function temp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-counts-')); TEMP.push(d); return d }
function run(args, cwd) { return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: cwd ?? REPO, encoding: 'utf8' }) }
test('--root <tmp> 只统计 tmp 下的测试文件', () => {
  const root = temp()
  fs.mkdirSync(path.join(root, 'test'))
  fs.writeFileSync(path.join(root, 'test', 'a.test.mjs'), "import { test } from 'node:test'\ntest('a', () => {})\ntest('b', () => {})\n")
  fs.writeFileSync(path.join(root, 'README.md'), '共 99 用例（9 个文件）\n')
  const r = run(['--root', root, '--fix'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /2 用例（1 个文件）/)
})
test('--root 下没有 README：明确报错非 0', () => {
  const root = temp()
  fs.mkdirSync(path.join(root, 'test'))
  const r = run(['--root', root])
  assert.notEqual(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stderr, /没有 README\.md/)
})
test('不带 --root：仍按仓库默认根，README 无声明时 exit 0', () => {
  const r = run([])
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
