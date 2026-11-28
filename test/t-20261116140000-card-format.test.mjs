// T-20261116：card-format 门禁与 scope 强度（read 建议 / write·deny 强制）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'flow.mjs')
const COMMIT_SCOPE = path.join(REPO, 'scripts', 'commit-scope.mjs')
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

import { initProject } from '../packages/core/lib/core.mjs'
import { checkWriteScope, readScopeSuggestions, validateCard } from '../packages/core/lib/gates/card-format.mjs'

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-cardfmt-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  fs.mkdirSync(path.join(root, '.agents/tasks'), { recursive: true })
  return root
}

function card(overrides = {}) {
  return {
    schema: 1, id: 'T-20261116140000', title: '示例卡目标：让门禁在提交前拦住结构缺陷',
    scope: {
      read: { paths: ['lib/gates/'], reason: '只读门禁实现，供参考' },
      write: { paths: ['lib/gates/card-format.mjs', 'test/t-20261116140000-card-format.test.mjs'], reason: '本卡实现与测试' },
      deny: { paths: ['lib/simple/'], reason: 'simple 卡模板归 host-runtime' },
    },
    analysis: { author: 'writer-a', summary: '分析完成' },
    review: { author: 'reviewer-b', role: 'reviewer', verdict: 'accept' },
    ...overrides,
  }
}

function runCli(root, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args], { cwd: root, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('目标缺失：红，文案给可复制修复命令', () => {
  const root = fresh('goal')
  const bad = card({ goal: '', title: '' })
  fs.writeFileSync(path.join(root, '.agents/tasks', bad.id + '.json'), JSON.stringify(bad, null, 2))
  const run = runCli(root, ['gate', 'card-format'])
  assert.equal(run.code, 1, run.stdout + run.stderr)
  assert.match(run.stdout, /goal-missing|目标为空/)
  assert.match(run.stdout, /修复：flow task show T-20261116140000 --json/)
})

test('scope 三组为空且无 reason：红', () => {
  const issues = validateCard(card({ scope: { read: [], write: [], deny: [] } }))
  assert.ok(issues.some((issue) => issue.code === 'scope-empty-no-reason'))
  const ok = validateCard(card({ scope: { read: [], write: [], deny: [], reason: '本卡不写源码，只读台账' } }))
  assert.equal(ok.some((issue) => issue.code === 'scope-empty-no-reason'), false)
})

test('实现者写 review：红', () => {
  const issues = validateCard(card({ review: { author: 'writer-a', role: 'reviewer' } }))
  assert.ok(issues.some((issue) => issue.code === 'review-self'))
  assert.equal(validateCard(card()).length, 0)
})

test('强度差异：write 越界阻断，read 越界只提示', () => {
  const c = card()
  const writeViolation = checkWriteScope(c, ['lib/host/routes.mjs'])
  assert.equal(writeViolation.length, 1)
  assert.match(writeViolation[0].reason, /不在 write 域/)
  const denyViolation = checkWriteScope(c, ['lib/simple/cards.mjs'])
  assert.equal(denyViolation[0].kind, 'deny')

  // 路径在 write 内、但不在 read 内：read 不应造成阻断。
  const readOnly = card({ scope: { ...c.scope, write: { paths: ['lib/other/'], reason: '写域' }, read: { paths: ['lib/gates/'], reason: '只读建议' } } })
  assert.deepEqual(checkWriteScope(readOnly, ['lib/other/new.mjs']), [], 'read 不参与阻断')
  assert.equal(readScopeSuggestions(readOnly, ['lib/other/new.mjs']).length, 1)
  assert.equal(readScopeSuggestions(c, ['lib/outside.mjs']).length, 1)
})

test('commit-scope --card：write 越界 exit 1 并给修法；read 越界 exit 0', () => {
  const root = fresh('scope')
  const cardFile = path.join(root, 'card.json')
  fs.writeFileSync(cardFile, JSON.stringify(card(), null, 2))

  const bad = spawnSync(process.execPath, [COMMIT_SCOPE, '--stdin', '--card', cardFile], {
    cwd: root, encoding: 'utf8', input: 'lib/host/routes.mjs\n',
  })
  assert.equal(bad.status, 1, bad.stdout + bad.stderr)
  assert.match(bad.stdout, /该路径不在 write 域/)
  assert.match(bad.stdout, /flow task show T-20261116140000 --json/)

  const readCard = card({ scope: { ...card().scope, write: { paths: ['lib/'], reason: '写域' }, read: { paths: ['lib/gates/'], reason: '只读建议' } } })
  const readCardFile = path.join(root, 'card-read.json')
  fs.writeFileSync(readCardFile, JSON.stringify(readCard, null, 2))
  const readOk = spawnSync(process.execPath, [COMMIT_SCOPE, '--stdin', '--card', readCardFile], {
    cwd: root, encoding: 'utf8', input: 'lib/outside/read-only.mjs\n',
  })
  assert.equal(readOk.status, 0, readOk.stdout + readOk.stderr)
  assert.match(readOk.stdout, /scope\.read 建议外路径（不阻断）/)
})
