// 规则互斥只读检测（T-20261121181318 / D-20261121-01）。
// 纪律：测试只读仓库、只写 os.tmpdir()；断言用结构性质，不写死「共 N 条互斥」。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { conflictLevel, detectRuleConflicts, isMutuallyExclusive } from '../packages/core/lib/gates/consistency.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const roots = []
after(() => {
  for (const dir of roots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录清理失败不影响判定 */
    }
  }
})

function tmp(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-rules-' + label + '-'))
  roots.push(root)
  return root
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

/** 建一个最小台账 fixture；sourceRoot 永远指向真实仓库（只读）。 */
function ledgerFixture(label, options = {}) {
  const root = tmp(label)
  writeJson(path.join(root, '.agents', 'flow', 'flow.json'), options.contract ?? {
    schema: 2,
    name: label,
    description: { enabled: true, include: ['**/*.mjs'], exclude: ['test/**'] },
  })
  for (const gate of options.gates ?? []) writeJson(path.join(root, '.agents', 'gates', gate.id + '.json'), gate)
  for (const card of options.cards ?? []) writeJson(path.join(root, '.agents', 'tasks', card.id + '.json'), card)
  return root
}

function snapshot(dir) {
  const entries = []
  const stack = ['']
  while (stack.length > 0) {
    const rel = stack.pop()
    for (const item of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel === '' ? item.name : rel + '/' + item.name
      if (item.isDirectory()) stack.push(child)
      else if (item.isFile()) {
        const bytes = fs.readFileSync(path.join(dir, child))
        entries.push(child + ' ' + bytes.length + ' ' + crypto.createHash('sha256').update(bytes).digest('hex'))
      }
    }
  }
  return entries.sort()
}

test('seed fixture：A/B 作为互斥被检出，C 只作顺序敏感性，来源可定位到 文件:行号', () => {
  // 不读仓库真实 .agents：任何环境（含 CI）都稳定。
  const root = ledgerFixture('seed', {
    gates: [{ id: 'precommit', enabled: true, steps: [{ id: 'description', run: 'node packages/cli/bin/flow.mjs check description' }] }],
  })
  const result = detectRuleConflicts({ root, sourceRoot: REPO_ROOT })
  const ids = result.conflicts.map((conflict) => conflict.id)
  for (const expected of ['A', 'B']) assert.ok(ids.includes(expected), '应检出 ' + expected + '，实际 ' + ids.join(','))
  assert.equal(ids.includes('C'), false, 'C 经实测可绕开，不得判为 hard conflict')
  assert.match(result.scannedAt, /^\d{4}-\d{2}-\d{2}T/)
  for (const conflict of result.conflicts) {
    assert.equal(conflict.rules.length, 2)
    for (const rule of conflict.rules) {
      assert.ok(rule.source.file.endsWith('.mjs'), rule.id + ' 应指向源码文件')
      assert.ok(Number.isInteger(rule.source.line) && rule.source.line > 0, rule.id + ' 应有有效行号')
      assert.ok(['hard', 'warn', 'none'].includes(rule.strength), rule.id + ' strength 取值受控')
      assert.equal(Object.hasOwn(rule, 'statementOfSource'), false, '空诊断字段不得进 JSON')
    }
    assert.ok(['deadlock', 'downgraded', 'latent'].includes(conflict.level))
    assert.ok(conflict.why.length > 0 && conflict.suggestion.length > 0)
    assert.ok(conflict.observed !== undefined)
  }
  // 该 fixture 的 precommit 挂 description 硬档、staged-scope 未挂载：A=deadlock，B=latent。
  const byId = new Map(result.conflicts.map((conflict) => [conflict.id, conflict]))
  assert.equal(byId.get('A').level, 'deadlock')
  assert.equal(byId.get('B').level, 'latent')
  const sequence = result.sequenceSensitivity.find((item) => item.id === 'C')
  assert.ok(sequence !== undefined, 'C 应以顺序敏感性的形式出现')
  assert.equal(sequence.kind, 'sequence-sensitivity')
  assert.ok(sequence.why.includes('重跑'), '措辞必须说明重跑可解开')
  assert.ok(sequence.why.includes('floor 单调前移'), '措辞必须点明 floor 前移风险')
  for (const rule of sequence.rules) assert.ok(Number.isInteger(rule.source.line) && rule.source.line > 0)
  assert.ok(Number.isInteger(sequence.observed.implementedPlans))
  assert.ok(sequence.observed.timeBranchActivePlans >= 0)
})

test('门禁步骤表不可读 → strength 求不出的 A/B 一律 undetermined，不判互斥', () => {
  const root = ledgerFixture('gates-broken', {
    gates: [{ id: 'precommit', enabled: true, steps: [{ id: 'description', run: 'node packages/cli/bin/flow.mjs check description' }] }],
  })
  // 把 gates 目录换成普通文件：readdir 报 ENOTDIR → 门禁表 unreadable。
  fs.rmSync(path.join(root, '.agents', 'gates'), { recursive: true, force: true })
  fs.writeFileSync(path.join(root, '.agents', 'gates'), 'not-a-dir\n')
  const result = detectRuleConflicts({ root, sourceRoot: REPO_ROOT })
  assert.equal(result.conflicts.length, 0, '强度求不出时不得判互斥')
  const undeterminedIds = result.undetermined.map((item) => item.id)
  for (const expected of ['A', 'B']) assert.ok(undeterminedIds.includes(expected), '应报 undetermined：' + expected)
})

test('前提求不出 → undetermined，不判 conflict（规则源整体不可读的 fixture）', () => {
  const root = ledgerFixture('undetermined')
  const missingSource = tmp('no-source')
  const result = detectRuleConflicts({ root, sourceRoot: missingSource })
  assert.equal(result.conflicts.length, 0, '规则源读不到时不得判互斥')
  const ids = result.undetermined.map((item) => item.id)
  for (const expected of ['A', 'B', 'C']) assert.ok(ids.includes(expected), '应报 undetermined：' + expected)
  for (const item of result.undetermined) assert.ok(item.reason.length > 0, 'undetermined 必须给出原因')
})

test('前提不成立（description 关闭）→ 不判互斥、也不报 undetermined', () => {
  const root = ledgerFixture('premise-off', {
    contract: { schema: 2, name: 'off', description: { enabled: false, include: ['**/*.mjs'] } },
  })
  const result = detectRuleConflicts({ root, sourceRoot: REPO_ROOT })
  const ids = result.conflicts.map((conflict) => conflict.id)
  assert.equal(ids.includes('A'), false, '描述门关闭时 A 的前提不成立')
  assert.equal(ids.includes('C'), false, '描述门关闭时 C 的前提不成立')
  assert.equal(result.sequenceSensitivity.length, 0, '描述门关闭时不应报顺序敏感性')
  assert.equal(result.undetermined.length, 0, '前提明确不成立不是 undetermined')
})

test('结构化判定：同对象同 subject 一正一零才互斥，其余组合都不算', () => {
  const base = { objectKey: 'card.scope.write', subject: ['staged-file-in-write-scope'], premise: ['undeclared-write-scope-card'] }
  const require = { ...base, effect: 'require' }
  const forbid = { ...base, effect: 'forbid' }
  const skip = { ...base, effect: 'skip' }
  const permit = { ...base, effect: 'permit' }
  assert.equal(isMutuallyExclusive(require, skip), true)
  assert.equal(isMutuallyExclusive(forbid, skip), true)
  assert.equal(isMutuallyExclusive(require, permit), true)
  assert.equal(isMutuallyExclusive(require, forbid), true)
  assert.equal(isMutuallyExclusive(skip, permit), false, '两侧都豁免不构成互斥')
  assert.equal(isMutuallyExclusive(require, require), false, '同向约束不互斥')
  assert.equal(isMutuallyExclusive(require, { ...skip, subject: ['other-subject'] }), false, '不同 subject 不互斥')
  assert.equal(isMutuallyExclusive(require, { ...skip, objectKey: 'other.key' }), false, '不同对象键不互斥')
  assert.equal(isMutuallyExclusive(require, { ...skip, premise: ['other-premise'] }), false, '前提不重叠不互斥')
  assert.equal(isMutuallyExclusive(null, skip), false)
})

test('强度分级只看约束侧：hard+无条件豁免=deadlock，未挂载约束=latent，硬+警告=downgraded', () => {
  const exemption = { effect: 'skip', strength: 'hard' }
  assert.equal(conflictLevel({ effect: 'require', strength: 'hard' }, exemption), 'deadlock')
  assert.equal(conflictLevel({ effect: 'forbid', strength: 'none' }, { effect: 'permit', strength: 'hard' }), 'latent')
  assert.equal(conflictLevel({ effect: 'require', strength: 'hard' }, { effect: 'forbid', strength: 'warn' }), 'downgraded')
  assert.equal(conflictLevel({ effect: 'require', strength: 'warn' }, exemption), 'downgraded')
})

test('门禁强度从 .agents/gates 台账求值：warn-only 降低 A 的等级，且 B 观测到真实空写域卡', () => {
  const root = ledgerFixture('gates', {
    gates: [
      {
        id: 'precommit',
        enabled: true,
        steps: [{ id: 'description', run: 'node packages/cli/bin/flow.mjs check description --warn-only', expect: 'exit 0' }],
      },
    ],
    cards: [
      { id: 'T-1', title: '空写域卡', scope: { read: [], write: [], deny: [] } },
      { id: 'T-2', title: '有写域卡', scope: { read: [], write: ['lib/'], deny: [] } },
    ],
  })
  const result = detectRuleConflicts({ root, sourceRoot: REPO_ROOT })
  const a = result.conflicts.find((conflict) => conflict.id === 'A')
  assert.equal(a.level, 'downgraded', '--warn-only 应把 A 降为 downgraded')
  assert.equal(a.rules[0].strength, 'warn')
  const b = result.conflicts.find((conflict) => conflict.id === 'B')
  assert.equal(b.observed.cards, 2)
  assert.equal(b.observed.cardsWithEmptyWriteScope, 1)
  assert.deepEqual(b.observed.samples, ['T-1'])
})

test('只读：检测器运行前后目标目录逐字节不变（文件清单 + sha256）', () => {
  const root = ledgerFixture('readonly', {
    gates: [{ id: 'precommit', enabled: true, steps: [{ id: 'description', run: 'node packages/cli/bin/flow.mjs check description' }] }],
    cards: [{ id: 'T-1', scope: { read: [], write: [], deny: [] } }],
  })
  const before = snapshot(root)
  detectRuleConflicts({ root, sourceRoot: REPO_ROOT })
  detectRuleConflicts({ root, sourceRoot: REPO_ROOT })
  const after = snapshot(root)
  assert.deepEqual(after, before, '检测器不得写入任何文件')
})

test('C 顺序敏感性按计划内容分档：只含 lib 文件走时间分支，含 test/** 且文件存在则整体跳过', () => {
  const libOnly = ledgerFixture('plan-lib', {
    gates: [{ id: 'precommit', enabled: true, steps: [{ id: 'description', run: 'node packages/cli/bin/flow.mjs check description' }] }],
  })
  writeJson(path.join(libOnly, '.agents', 'description', 'tasks', 'T-plan-lib.json'), {
    task: 'T-plan-lib',
    status: 'implemented',
    implemented_at: '2026-11-21T18:42:46+08:00',
    files: [{ path: 'lib/x.mjs', op: 'change' }],
  })
  const withTests = ledgerFixture('plan-tests', {
    gates: [{ id: 'precommit', enabled: true, steps: [{ id: 'description', run: 'node packages/cli/bin/flow.mjs check description' }] }],
  })
  fs.mkdirSync(path.join(withTests, 'test'), { recursive: true })
  fs.writeFileSync(path.join(withTests, 'test', 'x.test.mjs'), 'export {}\n')
  writeJson(path.join(withTests, '.agents', 'description', 'tasks', 'T-plan-tests.json'), {
    task: 'T-plan-tests',
    status: 'implemented',
    implemented_at: '2026-11-21T18:42:46+08:00',
    files: [{ path: 'test/x.test.mjs', op: 'add' }],
  })

  const libResult = detectRuleConflicts({ root: libOnly, sourceRoot: REPO_ROOT })
  const libSequence = libResult.sequenceSensitivity.find((item) => item.id === 'C')
  assert.equal(libSequence.observed.timeBranchActivePlans, 1, '计划只含 lib 文件时必须走时间分支')
  assert.equal(libSequence.observed.testsExistSkippedPlans, 0)
  assert.equal(libSequence.level, 'warn')

  const testsResult = detectRuleConflicts({ root: withTests, sourceRoot: REPO_ROOT })
  const testsSequence = testsResult.sequenceSensitivity.find((item) => item.id === 'C')
  assert.equal(testsSequence.observed.testsExistSkippedPlans, 1, '计划含 test/** 且文件存在时必须跳过时间比较')
  assert.equal(testsSequence.observed.timeBranchActivePlans, 0)
  assert.equal(testsSequence.level, 'latent')
  // 两种情形都不是互斥。
  assert.equal(libResult.conflicts.some((conflict) => conflict.id === 'C'), false)
  assert.equal(testsResult.conflicts.some((conflict) => conflict.id === 'C'), false)
})

test('C 前提求不出（计划目录不可读）→ undetermined，不判互斥也不报敏感性', () => {
  const root = ledgerFixture('plan-broken', {
    gates: [{ id: 'precommit', enabled: true, steps: [{ id: 'description', run: 'node packages/cli/bin/flow.mjs check description' }] }],
  })
  // 把 description/tasks 建成普通文件：readdir 会 ENOTDIR，前提求不出。
  fs.mkdirSync(path.join(root, '.agents', 'description'), { recursive: true })
  fs.writeFileSync(path.join(root, '.agents', 'description', 'tasks'), 'not-a-dir\n')
  const result = detectRuleConflicts({ root, sourceRoot: REPO_ROOT })
  assert.equal(result.conflicts.some((conflict) => conflict.id === 'C'), false)
  assert.equal(result.sequenceSensitivity.length, 0)
  assert.ok(result.undetermined.some((item) => item.id === 'C'), '应报 undetermined：C')
})

