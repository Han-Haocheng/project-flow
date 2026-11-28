// T-20261115112256：CLI 解析不变量（先固化现状，再切 parseArgs；本文件只测不改解析器）。
// 全部走真实子进程 + 临时 root；不读真实台账、不写死历史日期。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOTS = []
const BIN = path.resolve('packages/cli/bin/flow.mjs')
after(() => { for (const root of ROOTS) { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } } })

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-parse-' + label + '-'))
  ROOTS.push(root)
  const init = run(root, ['init', '--json'])
  assert.equal(init.code, 0, init.stderr)
  run(root, ['mode', 'set', 'multi'])
  return root
}

function run(root, args) {
  const env = { ...process.env }
  for (const key of ['DSH_SESSION_ID', 'DSH_AGENT', 'DSH_AGENT_ID', 'PROJECT_FLOW_CLAIM_GATE', 'PROJECT_FLOW_DISPATCH_GATE']) delete env[key]
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', timeout: 60000, env })
  let json = null
  try { json = JSON.parse(res.stdout) } catch { /* help/plain output */ }
  return { code: res.status, out: res.stdout ?? '', err: res.stderr ?? '', json }
}

test('布尔 flag：任意位置生效；--flag=false 拒绝', () => {
  const root = fresh('bool')
  assert.equal(run(root, ['status', '--json']).json?.ok, true)
  assert.equal(run(root, ['--json', 'status']).json?.ok, true)
  assert.equal(run(root, ['status', '--json', '--no-health']).json?.ok, true)
  const bad = run(root, ['status', '--json=false'])
  assert.equal(bad.code, 1)
  assert.match(bad.out + bad.err, /不接受值/)
})

test('取值 flag：--k=v 与 --k v 等价', () => {
  const root = fresh('eq')
  const a = run(root, ['task', 'add', '--title', 'T', '--type', 'feat', '--json'])
  const b = run(root, ['task', 'add', '--title=T', '--type=feat', '--json'])
  assert.equal(a.json?.ok, true, a.out + a.err)
  assert.equal(b.json?.ok, true, b.out + b.err)
  assert.equal(a.json.data.title, b.json.data.title)
  assert.equal(a.json.data.type, b.json.data.type)
  assert.equal(run(root, ['trace', 'summary', '--since=24h', '--json']).json?.ok, true)
  assert.equal(run(root, ['trace', 'summary', '--since', '24h', '--json']).json?.ok, true)
})

test('取值 flag 缺值：报「需要一个值」', () => {
  const root = fresh('missing')
  const a = run(root, ['task', 'add', '--title', '--json'])
  assert.equal(a.code, 1)
  assert.match(a.json?.error?.message ?? '', /需要一个值/)
  const b = run(root, ['task', 'add', '--title', '--type', 'feat', '--json'])
  assert.equal(b.code, 1)
  assert.match(b.json?.error?.message ?? '', /需要一个值/)
})

test('未知参数：--nope、--nope value、-x 全部拒绝，value 不得被吞成位置参数', () => {
  const root = fresh('unknown')
  for (const args of [['status', '--nope', '--json'], ['status', '--nope', 'value', '--json'], ['status', '-x', '--json']]) {
    const res = run(root, args)
    assert.equal(res.code, 1, args.join(' '))
    assert.match(res.json?.error?.message ?? '', /未知参数/)
  }
  // value 若被当成子命令会报别的错；这里必须仍是未知参数 --nope
  assert.match(run(root, ['status', '--nope', 'value', '--json']).json?.error?.message ?? '', /--nope/)
})

test('重复 flag：repeat 集保序成数组，非 repeat 后者覆盖', () => {
  const root = fresh('repeat')
  const gate = run(root, ['gate', 'add', '--id', 'g1', '--title', 'G', '--phase', 'manual', '--step', 'a=exit 0', '--step', 'b=exit 0', '--json'])
  assert.equal(gate.json?.ok, true, gate.out + gate.err)
  const show = run(root, ['gate', 'show', 'g1', '--json'])
  assert.deepEqual(show.json?.data?.steps?.map((step) => step.id), ['a', 'b'])
})

test('位置参数顺序：flag 在命令前/后/中间一致', () => {
  const root = fresh('pos')
  const a = run(root, ['config', 'set', 'dispatch.auto', 'true', '--json'])
  const b = run(root, ['--json', 'config', 'set', 'dispatch.auto', 'true'])
  assert.equal(a.json?.ok, true, a.out + a.err)
  assert.equal(b.json?.ok, true, b.out + b.err)
  assert.equal(run(root, ['config', 'get', 'dispatch.auto', '--json']).json?.data?.value, true)
})

test('-h 与 --help 都 exit 0 并输出 usage；单独 - 仍是位置参数', () => {
  const root = fresh('help')
  for (const flag of ['-h', '--help']) {
    const res = run(root, [flag])
    assert.equal(res.code, 0, flag)
    assert.match(res.out, /project-flow CLI/)
  }
  const dash = run(root, ['status', '-'])
  assert.equal(dash.code, 0, '单独 - 现有行为是按位置参数忽略')
})

test('等价快照：固定 argv 的 {code,ok,error} 现状冻结（切 parseArgs 后必须全等）', () => {
  const root = fresh('snapshot')
  const cases = [
    [['status', '--json'], 0, true, ''],
    [['status', '--nope', '--json'], 1, false, '未知参数 --nope'],
    [['status', '--nope', 'value', '--json'], 1, false, '未知参数 --nope'],
    [['status', '-x', '--json'], 1, false, '未知参数 -x'],
    [['task', 'add', '--title', '--json'], 1, false, '--title 需要一个值'],
    [['config', 'set', 'dispatch.auto', 'maybe', '--json'], 1, false, 'dispatch.auto 只接受 true|false（收到 "maybe"）'],
  ]
  const actual = cases.map(([args]) => {
    const res = run(root, args)
    return { args, code: res.code, ok: res.json?.ok ?? false, error: res.json?.error?.message ?? '' }
  })
  const expected = cases.map(([args, code, ok, error]) => ({ args, code, ok, error }))
  assert.deepEqual(actual, expected)
})
