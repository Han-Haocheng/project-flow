// done 前置条件一致性检查：规则互斥的**只读事实层**（T-20261121181318 / D-20261121-01）。
//
// 职责边界（Lead 裁决，实现必须遵守）：
// - 只读：读规则源 / 契约 / 台账，绝不修改规则、不写任何业务数据、不做自动修复。
// - 不设硬档：调用方（`flow doctor`）按 warn 呈现，检测结果不影响退出码。
// - 结构化对表：规则以 objectKey / subject / premise / effect / strength / source
//   结构化登记；只有「同一对象键 + 同一 subject + 前提可重叠」才判互斥，
//   不做规则语义的字符串匹配（source 里的 anchor 只用来定位**行号**）。
// - 前提求不出 → 报 undetermined（宁漏报不误报），绝不当成 conflict。
//
// 判定模型：
//   Rule = { id, objectKey, subject[], premise[], effect, strength, source{file,line}, statement }
//   effect  polarity：require=+1（要求满足）、forbid=-1（禁止）、permit/skip=0（豁免/不判）
//   互斥条件：同 objectKey ∧ subject 交集非空 ∧ premise 交集非空 ∧ 极性一正一负或
//             一正一零（有约束 vs 无条件豁免）。
//   强度分级：两侧都 hard → deadlock；hard + warn → downgraded；其余 → latent。
//   skip/permit 规则的 strength 表示「豁免本身是否无条件」：hard = 无条件豁免。

import fs from 'node:fs'
import path from 'node:path'

/** 规则源（结构化登记）。`source.anchor` 是定位行号的**唯一**用途，不参与互斥判定。 */
const RULES = Object.freeze([
  Object.freeze({
    id: 'A1',
    theme: 'A',
    objectKey: 'description.ledger',
    subject: Object.freeze(['missing-semantics']),
    premise: Object.freeze(['description-in-scope-change', 'commit-time']),
    effect: 'require',
    scope: 'repo',
    statement: 'check description 无 --task 时校验整仓：描述范围内 missing-semantics 直接 fail',
    source: Object.freeze({ file: 'packages/core/lib/cli/check.mjs', anchor: "const taskId = readString(ctx.flags, 'task')" }),
    strengthFrom: Object.freeze({ kind: 'gate', matcher: 'description' }),
  }),
  Object.freeze({
    id: 'A2',
    theme: 'A',
    objectKey: 'description.ledger',
    subject: Object.freeze(['missing-semantics']),
    premise: Object.freeze(['description-in-scope-change', 'reviewing-transition']),
    effect: 'skip',
    scope: 'card',
    statement: '进入 reviewing 不跑描述门：DESCRIPTION_STAGE_POLICY.reviewing.gate=null（无条件跳过）',
    source: Object.freeze({
      file: 'packages/core/lib/description/records.mjs',
      anchor: 'reviewing: Object.freeze({ gate: null, plan: false, apply: false, requireTests: false })',
    }),
    strengthFrom: Object.freeze({ kind: 'constant', value: 'hard' }),
  }),
  Object.freeze({
    id: 'B1',
    theme: 'B',
    objectKey: 'card.scope.write',
    subject: Object.freeze(['staged-file-in-write-scope']),
    premise: Object.freeze(['undeclared-write-scope-card']),
    effect: 'forbid',
    scope: 'commit',
    statement: 'gate staged-scope 对空 scope.write 判恒越界：暂存区任何文件都 fail',
    source: Object.freeze({ file: 'packages/core/lib/cli/gates.mjs', anchor: 'const violations = staged.filter((file) => inScope(file) === false)' }),
    strengthFrom: Object.freeze({ kind: 'gate', matcher: 'staged-scope' }),
  }),
  Object.freeze({
    id: 'B2',
    theme: 'B',
    objectKey: 'card.scope.write',
    subject: Object.freeze(['staged-file-in-write-scope']),
    premise: Object.freeze(['undeclared-write-scope-card']),
    effect: 'permit',
    scope: 'card',
    statement: '卡记录归一化把空写域视为合法状态（write:[]，reason 默认「未声明文件域（默认）」）',
    source: Object.freeze({ file: 'packages/core/lib/tasks/records.mjs', anchor: "? '未声明文件域（默认）'" }),
    strengthFrom: Object.freeze({ kind: 'constant', value: 'hard' }),
  }),
  Object.freeze({
    id: 'C1',
    theme: 'C',
    objectKey: 'done.test-evidence',
    subject: Object.freeze(['tests-evidence-floor']),
    premise: Object.freeze(['done-stage', 'implemented-plan']),
    effect: 'require',
    scope: 'card',
    statement: 'done 要求 tests 通过记录不早于 floor=max(implemented_at, 计划内记录 updated_at)，早于则 tests-missing fail',
    source: Object.freeze({ file: 'packages/core/lib/desc.mjs', anchor: 'function testEvidenceFloor(plan, records) {' }),
    strengthFrom: Object.freeze({ kind: 'constant', value: 'hard' }),
  }),
  Object.freeze({
    id: 'C2',
    theme: 'C',
    objectKey: 'done.test-evidence',
    subject: Object.freeze(['plan-window']),
    premise: Object.freeze(['done-stage', 'implemented-plan']),
    effect: 'forbid',
    scope: 'card',
    statement: 'done 阶段计划已冻结（gate:full, plan:false, apply:false）：不能重开计划/apply 窗口',
    source: Object.freeze({
      file: 'packages/core/lib/description/records.mjs',
      anchor: "done: Object.freeze({ gate: 'full', plan: false, apply: false, requireTests: true })",
    }),
    strengthFrom: Object.freeze({ kind: 'constant', value: 'hard' }),
  }),
])

/** 已登记的对表（对 = 两条规则；互斥由 isMutuallyExclusive 结构化判定）。 */
const PAIRS = Object.freeze([
  Object.freeze({
    id: 'A',
    rules: Object.freeze(['A1', 'A2']),
    why:
      '同一份 checkDescription 在「提交」处是全仓硬档、在「进 reviewing」处被阶段策略无条件跳过：' +
      '一张改了描述范围内文件但没 apply 的卡，进 reviewing 合法、提交却必然失败，两条规则对同一对象给出相反结论。',
    suggestion:
      '二选一：让 reviewing 也跑同一档描述门，或让 precommit 的 check description 只查本卡（--task）并保持阶段门是唯一入口；不要让两处对同一对象给相反结论。',
  }),
  Object.freeze({
    id: 'B',
    rules: Object.freeze(['B1', 'B2']),
    why:
      '空 scope.write 在卡记录归一化里是合法状态（reason 默认「未声明文件域」），在 staged-scope 里却让任何暂存文件都判越界：' +
      '同一个状态一处说合法、一处说全错，持有该卡的提交没有合法路径（门禁是否挂载只改变它何时爆）。',
    suggestion:
      '把 staged-scope 的空写域改为 skip + warn（与 card-format.checkWriteScope 同口径），或在 flow task add 时强制非空写域（与 flow_task plan 同口径）。',
  }),
])

/**
 * 不在 PAIRS 里：C 类经现场实测（gate-runner：floor=18:42:46、修前证据 18:36:51、
 * `gate run tests` 后 finished_at=18:55:48 → tests-missing 消失）证明**不是死锁**，
 * 而是**顺序敏感性**：floor 固定时重跑 tests 即越过；风险只在 floor 单调前移
 * （再次 desc build/apply 抬高 floor）时需要再重跑一次。时间比较还被
 * 「计划声明 test/** 且文件存在」整体跳过，故按计划内容分档，不判互斥。
 */
const SENSITIVITIES = Object.freeze([
  Object.freeze({
    id: 'C',
    rules: Object.freeze(['C1', 'C2']),
    objectKey: 'done.test-evidence',
    why:
      'done 的 tests 证据以 floor=max(implemented_at, 计划内记录 updated_at) 为时间点（仅在「计划没有 test/** 文件或文件不存在，且计划含 include 范围内文件」时走时间比较）；' +
      'done 阶段计划已冻结，修复不能改计划，只能重跑 tests。重跑 flow gate run tests 可解开（重跑后 finished_at 晚于固定 floor），' +
      '风险是 floor 单调前移：再次 desc build/apply 会抬高 floor，需要再重跑一次 tests；计划声明 test/** 且文件存在时时间比较整体跳过，本风险不适用。',
    action: '按「改计划 → desc build → gate run tests」顺序收口；再次改计划/apply 后必须再重跑一次 tests。',
  }),
])

const RULE_BY_ID = new Map(RULES.map((rule) => [rule.id, rule]))

/* 与 lib/desc.mjs 的 DEFAULT_INCLUDE / DEFAULT_EXCLUDE 同形（真源在 desc）；
 * 契约缺省时兜底，避免 include 缺省被当成「空」而让 A 静默漏报。 */
const DEFAULT_INCLUDE = Object.freeze([
  '**/*.mjs', '**/*.js', '**/*.cjs', '**/*.ts', '**/*.tsx', '**/*.jsx', '**/*.py',
])
const DEFAULT_EXCLUDE = Object.freeze([
  '**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**', '**/coverage/**',
  '.dsh/**', 'test/**', '**/*.test.mjs', '**/*.spec.mjs',
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function arrayOfText(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '') : []
}

function polarityOf(effect) {
  if (effect === 'require') return 1
  if (effect === 'forbid') return -1
  return 0
}

function overlaps(left, right) {
  const a = new Set(Array.isArray(left) ? left : [left])
  return (Array.isArray(right) ? right : [right]).some((item) => a.has(item))
}

/**
 * 纯判定：两条结构化规则是否互斥（不含任何 fs / 前提求值）。
 * 同对象键 ∧ subject 交集非空 ∧ premise 交集非空 ∧ 极性一正一负或一正一零。
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
export function isMutuallyExclusive(a, b) {
  if (isPlainObject(a) === false || isPlainObject(b) === false) return false
  if (a.objectKey !== b.objectKey) return false
  if (overlaps(a.subject, b.subject) === false) return false
  if (overlaps(a.premise, b.premise) === false) return false
  const pa = polarityOf(a.effect)
  const pb = polarityOf(b.effect)
  if (pa === 0 && pb === 0) return false
  if (pa !== 0 && pb !== 0) return pa !== pb
  return true
}

/**
 * 强度分级（只看**约束侧** require/forbid；豁免侧 permit/skip 的 hard 表示「无条件豁免」）：
 * 约束侧全 hard → deadlock；有 hard 有 warn → downgraded；全 none → latent。
 * @param {object} a 规则 A
 * @param {object} b 规则 B
 * @returns {'deadlock'|'downgraded'|'latent'}
 */
export function conflictLevel(a, b) {
  const rank = (strength) => (strength === 'hard' ? 2 : strength === 'warn' ? 1 : 0)
  const enforcing = [a, b].filter((rule) => rule.effect === 'require' || rule.effect === 'forbid')
  const worst = Math.max(0, ...enforcing.map((rule) => rank(rule.strength)))
  if (worst === 0) return 'latent'
  return enforcing.every((rule) => rank(rule.strength) === 2) ? 'deadlock' : 'downgraded'
}

function readJson(file) {
  try {
    return { status: 'ok', value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'missing' : 'unreadable', error }
  }
}

function lineOfAnchor(sourceRoot, rule) {
  const file = path.join(sourceRoot, rule.source.file)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { line: null, reason: '规则源不可读：' + rule.source.file }
  }
  const index = text.indexOf(rule.source.anchor)
  if (index < 0) return { line: null, reason: '规则源已漂移（anchor 未命中）：' + rule.source.file }
  let line = 1
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1
  return { line, reason: null }
}

/** 读 .agents/gates/*.json 的步骤表（只读；不校验步骤语义）。 */
function loadGateSteps(root) {
  const dir = path.join(root, '.agents', 'gates')
  let names
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'missing' : 'unreadable', steps: [] }
  }
  const steps = []
  for (const name of names.sort()) {
    if (name.endsWith('.json') === false) continue
    const read = readJson(path.join(dir, name))
    if (read.status !== 'ok') return { status: 'unreadable', steps: [], file: name }
    const gate = read.value
    if (isPlainObject(gate) === false || gate.enabled === false) continue
    const gateId = typeof gate.id === 'string' && gate.id !== '' ? gate.id : name.replace(/\.json$/, '')
    for (const step of Array.isArray(gate.steps) ? gate.steps : []) {
      if (isPlainObject(step) === false) continue
      steps.push({
        gate: gateId,
        id: typeof step.id === 'string' ? step.id : '',
        run: typeof step.run === 'string' ? step.run : '',
        warnOnly: step.warnOnly === true || /--warn-only\b/.test(typeof step.run === 'string' ? step.run : ''),
      })
    }
  }
  return { status: 'ok', steps }
}

function matchesStep(step, matcher) {
  if (matcher === 'description') return step.id === 'description' || /check\s+description\b/.test(step.run)
  if (matcher === 'staged-scope') return step.id === 'staged-scope' || /staged-scope\b/.test(step.run)
  return false
}

/** 门禁规则强度：hard（挂载且非 warn-only）/ warn（挂载但 warn-only）/ none（未挂载）。 */
function gateStrength(gateSteps, matcher) {
  if (gateSteps.status === 'unreadable') return null
  const hits = gateSteps.steps.filter((step) => matchesStep(step, matcher))
  if (hits.length === 0) return 'none'
  return hits.some((step) => step.warnOnly === false) ? 'hard' : 'warn'
}

/** 描述门配置（enabled / include），用于 A 的前提求值。 */
function loadDescriptionConfig(root) {
  const read = readJson(path.join(root, '.agents', 'flow', 'flow.json'))
  if (read.status !== 'ok' || isPlainObject(read.value) === false) {
    return { status: read.status === 'ok' ? 'unreadable' : read.status, include: [], exclude: [], includeDeclared: false }
  }
  const json = read.value
  const config = isPlainObject(json.description) ? json.description : json
  const declaredInclude = arrayOfText(config.include)
  const declaredExclude = arrayOfText(config.exclude)
  return {
    status: 'ok',
    enabled: config.enabled !== false,
    include: Array.isArray(config.include) ? declaredInclude : [...DEFAULT_INCLUDE],
    exclude: Array.isArray(config.exclude) ? declaredExclude : [...DEFAULT_EXCLUDE],
    includeDeclared: true,
  }
}

/** 卡写域观测（只读投影；空写域计数用于 B 的 observed 证据）。 */
function loadTasksObservation(root) {
  const dir = path.join(root, '.agents', 'tasks')
  let names
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'missing' : 'unreadable', cards: 0, emptyWriteScope: null, samples: [] }
  }
  let cards = 0
  let emptyWriteScope = 0
  const samples = []
  for (const name of names.sort()) {
    if (name.endsWith('.json') === false) continue
    const read = readJson(path.join(dir, name))
    if (read.status !== 'ok' || isPlainObject(read.value) === false) continue
    cards += 1
    const scope = isPlainObject(read.value.scope) ? read.value.scope : {}
    const write = arrayOfText(scope.write)
    const allow = arrayOfText(scope.allow)
    if (write.length === 0 && allow.length === 0) {
      emptyWriteScope += 1
      if (samples.length < 3 && typeof read.value.id === 'string') samples.push(read.value.id)
    }
  }
  return { status: 'ok', cards, emptyWriteScope, samples }
}

function globRegex(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0002')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0001/g, '(?:.*/)?')
    .replace(/\u0002/g, '.*')
  return new RegExp('^' + escaped + '$')
}

function matchesAnyGlob(patterns, file) {
  return patterns.some((pattern) => globRegex(pattern).test(file))
}

function isTestPath(file) {
  return file.startsWith('test/') || file.endsWith('.test.mjs') || file.endsWith('.spec.mjs')
}

/**
 * 描述计划观测（只读）：按**计划内容**分档 C 的时间分支。
 * testsExist = 计划声明了 test/** 文件且文件都在盘上 → 时间比较整体跳过（T-20261121）；
 * onlyExcluded = 计划里的文件全部不在 description include 范围（docs-only）→ 同样跳过；
 * timeBranchActive = !testsExist && !onlyExcluded → `best.at < floor` 的时间比较才会生效。
 */
function loadPlanObservation(root, config) {
  const dir = path.join(root, '.agents', 'description', 'tasks')
  let names
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    return {
      status: error?.code === 'ENOENT' ? 'missing' : 'unreadable',
      implemented: 0,
      timeBranchActive: 0,
      testsExistSkipped: 0,
      plans: [],
    }
  }
  const inScope =
    config.status === 'ok' && config.includeDeclared === true
      ? (file) => matchesAnyGlob(config.include, file) && matchesAnyGlob(config.exclude, file) === false
      : null
  const plans = []
  let status = 'ok'
  for (const name of names.sort()) {
    if (name.endsWith('.json') === false) continue
    const read = readJson(path.join(dir, name))
    if (read.status !== 'ok' || isPlainObject(read.value) === false) {
      status = 'unreadable'
      continue
    }
    const plan = read.value
    if (typeof plan.implemented_at !== 'string' || plan.implemented_at.trim() === '') continue
    const files = (Array.isArray(plan.files) ? plan.files : [])
      .map((entry) => (isPlainObject(entry) && typeof entry.path === 'string' ? entry.path : ''))
      .filter((file) => file !== '')
    const declaredTests = files.filter(isTestPath)
    const testsExist = declaredTests.length > 0 && declaredTests.every((file) => fs.existsSync(path.join(root, file)))
    const onlyExcluded = inScope === null ? null : files.some((file) => inScope(file)) === false
    plans.push({
      task: typeof plan.task === 'string' ? plan.task : name.replace(/\.json$/, ''),
      implemented_at: plan.implemented_at,
      declaredTests: declaredTests.length,
      testsExist,
      onlyExcluded,
      timeBranchActive: inScope === null ? null : testsExist === false && onlyExcluded === false,
    })
  }
  const implemented = plans.length
  const timeBranchActive = plans.filter((plan) => plan.timeBranchActive === true).length
  const testsExistSkipped = plans.filter((plan) => plan.testsExist === true).length
  return { status, implemented, timeBranchActive, testsExistSkipped, plans }
}

function resolveRule(rule, gateSteps, sourceRoot) {
  const located = lineOfAnchor(sourceRoot, rule)
  const strength =
    rule.strengthFrom.kind === 'constant'
      ? rule.strengthFrom.value
      : gateStrength(gateSteps, rule.strengthFrom.matcher)
  return {
    id: rule.id,
    source: { file: rule.source.file, line: located.line },
    strength,
    effect: rule.effect,
    objectKey: rule.objectKey,
    subject: [...rule.subject],
    premise: [...rule.premise],
    statement: rule.statement,
  }
}

function pairPremise(pair, facts) {
  if (pair.id === 'A') {
    if (facts.description.status !== 'ok') {
      return { state: 'undetermined', reason: '描述门配置不可读（' + facts.description.status + '）：无法确定 check description 的作用范围' }
    }
    if (facts.description.enabled === false) return { state: 'unsatisfiable', reason: 'description.enabled=false：描述门整体关闭' }
    if (facts.description.include.length === 0) {
      return { state: 'unsatisfiable', reason: 'description.include 为空：没有描述范围内的文件，A 的前提不成立' }
    }
    return { state: 'satisfiable' }
  }
  if (pair.id === 'B') {
    if (facts.gateSteps.status === 'unreadable') {
      return { state: 'undetermined', reason: '门禁步骤表不可读：无法确定 staged-scope 的挂载与强度' }
    }
    return { state: 'satisfiable' }
  }
  return { state: 'undetermined', reason: '未知对：' + pair.id }
}

/**
 * 只读检测：返回互斥对（A/B）、顺序敏感性（C）与 undetermined。不写任何文件，不改任何规则。
 * C 不是互斥：现场实测 gate run tests 可解开 tests-missing（floor 固定时），
 * 只有 floor 单调前移时才需要再重跑一次；该判定随计划内容（是否含 test/**）分档。
 * @param {{root?: string, sourceRoot?: string, contract?: object|null}} [options]
 * @returns {{scannedAt: string, conflicts: object[], undetermined: object[], sequenceSensitivity: object[], checked: object}}
 */
export function detectRuleConflicts(options = {}) {
  const input = isPlainObject(options) ? options : {}
  const root = path.resolve(typeof input.root === 'string' && input.root !== '' ? input.root : '.')
  const sourceRoot = path.resolve(typeof input.sourceRoot === 'string' && input.sourceRoot !== '' ? input.sourceRoot : root)
  const scannedAt = new Date().toISOString()

  const facts = {
    gateSteps: loadGateSteps(root),
    description: loadDescriptionConfig(root),
    tasks: loadTasksObservation(root),
  }
  facts.plans = loadPlanObservation(root, facts.description)

  const resolved = new Map()
  const resolveById = (id, checked) => {
    if (resolved.has(id) === false) {
      resolved.set(id, resolveRule(RULE_BY_ID.get(id), facts.gateSteps, sourceRoot))
      checked.rules += 1
      if (resolved.get(id).source.line !== null) checked.sourcesResolved += 1
    }
    return resolved.get(id)
  }

  const conflicts = []
  const undetermined = []
  const sequenceSensitivity = []
  const checked = { pairs: 0, rules: 0, sourcesResolved: 0 }

  for (const pair of PAIRS) {
    checked.pairs += 1
    const rules = pair.rules.map((id) => resolveById(id, checked))
    const premise = pairPremise(pair, facts)
    if (premise.state === 'unsatisfiable') continue
    if (premise.state === 'undetermined') {
      undetermined.push({ id: pair.id, pair: pair.id, reason: premise.reason, rules: rules.map((rule) => ({ id: rule.id, source: rule.source })) })
      continue
    }
    const unresolved = rules.filter((rule) => rule.source.line === null)
    if (unresolved.length > 0) {
      undetermined.push({
        id: pair.id,
        pair: pair.id,
        reason: unresolved.map((rule) => '规则源不可读或已漂移：' + rule.id + ' ' + rule.source.file).join('；'),
        rules: rules.map((rule) => ({ id: rule.id, source: rule.source })),
      })
      continue
    }
    const unknownStrength = rules.filter((rule) => rule.strength === null)
    if (unknownStrength.length > 0) {
      undetermined.push({
        id: pair.id,
        pair: pair.id,
        reason: '门禁步骤表不可读：无法确定 ' + unknownStrength.map((rule) => rule.id).join('、') + ' 的强度',
        rules: rules.map((rule) => ({ id: rule.id, source: rule.source })),
      })
      continue
    }
    const [a, b] = rules
    if (isMutuallyExclusive(a, b) === false) continue
    conflicts.push({
      id: pair.id,
      pair: pair.id,
      level: conflictLevel(a, b),
      objectKey: a.objectKey,
      subject: [...a.subject],
      strength: { a: a.strength, b: b.strength },
      source: { a: a.source, b: b.source },
      rules: [a, b],
      why: pair.why,
      suggestion: pair.suggestion,
      observed: observedOf(pair.id, facts),
    })
  }

  for (const item of SENSITIVITIES) {
    checked.pairs += 1
    const rules = item.rules.map((id) => resolveById(id, checked))
    if (facts.description.status !== 'ok') {
      undetermined.push({ id: item.id, pair: item.id, reason: '描述门配置不可读：无法判定 done 的 requireTests / 时间分支', rules: rules.map((rule) => ({ id: rule.id, source: rule.source })) })
      continue
    }
    if (facts.description.enabled === false) continue
    const unresolved = rules.filter((rule) => rule.source.line === null)
    if (unresolved.length > 0) {
      undetermined.push({
        id: item.id,
        pair: item.id,
        reason: unresolved.map((rule) => '规则源不可读或已漂移：' + rule.id + ' ' + rule.source.file).join('；'),
        rules: rules.map((rule) => ({ id: rule.id, source: rule.source })),
      })
      continue
    }
    if (facts.plans.status === 'unreadable') {
      undetermined.push({ id: item.id, pair: item.id, reason: '描述计划不可读：无法判定 done 的 tests 时间分支是否生效', rules: rules.map((rule) => ({ id: rule.id, source: rule.source })) })
      continue
    }
    sequenceSensitivity.push({
      id: item.id,
      pair: item.id,
      kind: 'sequence-sensitivity',
      level: facts.plans.timeBranchActive > 0 ? 'warn' : 'latent',
      objectKey: item.objectKey,
      subject: [...rules[0].subject],
      source: { a: rules[0].source, b: rules[1].source },
      rules,
      why: item.why,
      action: item.action,
      observed: {
        implementedPlans: facts.plans.implemented,
        timeBranchActivePlans: facts.plans.timeBranchActive,
        testsExistSkippedPlans: facts.plans.testsExistSkipped,
      },
    })
  }

  return { scannedAt, conflicts, undetermined, sequenceSensitivity, checked }
}

function observedOf(pairId, facts) {
  if (pairId === 'A') {
    return {
      descriptionEnabled: facts.description.status === 'ok' ? facts.description.enabled : null,
      includePatterns: facts.description.status === 'ok' ? facts.description.include.length : null,
    }
  }
  return {
    cards: facts.tasks.cards,
    cardsWithEmptyWriteScope: facts.tasks.emptyWriteScope,
    samples: facts.tasks.samples,
    stagedScopeMounted: facts.gateSteps.status === 'ok' ? facts.gateSteps.steps.some((step) => matchesStep(step, 'staged-scope')) : null,
  }
}
