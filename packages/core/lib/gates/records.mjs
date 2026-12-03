// project-flow — 门禁域（gates 模块，2026-11-11 Phase 1 拆分）。
//
// 门禁定义、步骤归一、运行记录与运行日志读取。依赖方向：gates → store
// （records/contract）+ runner + util，**不 import core**；core 从这里 import
// 并重新导出公共 API（listGates/getGate/addGate/updateGate/removeGate/runGate…）。

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { pathMemoOf } from '../paths.mjs'
import { writeJsonAtomic } from '../atomic.mjs'
import { EXPECT_SYNTAX_HELP, expectSyntaxKnown, runStep } from '../runner.mjs'
import { FlowError, deepClone, formatIso, invalid, isPlainObject, noteWarning, timeValue, toPosix } from '../util.mjs'
import { assertInitialized, normalizeContract, storePaths, withLock } from '../store/contract.mjs'
import {
  assertPattern, assertSafeId, assertTargetFree, optionalBoolean, optionalEnum, optionalInt,
  optionalText, readCollection, readRecord, requireText, sortByUpdatedDesc, unreadableCollector,
} from '../store/records.mjs'
import { GATE_SCOPES, getGlobalGate, isGlobalGateId, listGlobalGates } from './global.mjs'

export { GATE_SCOPES }

const GATE_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
const GATE_PHASES = ['commit', 'release', 'manual']
// precommit 性能档（T-20261115211300）：秒级检查可并行；tests/selftest 是重步骤。
const FAST_STEP_IDS = new Set(['whitespace', 'decisions', 'tasks-format', 'commit-scope', 'description', 'module-domain'])
const HEAVY_STEP_IDS = new Set(['tests', 'selftest'])
const TEST_STEP_TIMEOUT_SECONDS = 180
const TEST_PER_CASE_TIMEOUT_MS = 60000
const DOC_PATH_RE = /(^|\/)(README|CONTRACT)\.md$|\.md$|^docs\//i
// 门禁分两类（2026-11-12 裁定 3）：结构门禁可挂四层，行为门禁只能挂功能层。
const GATE_KINDS = ['structure', 'behavior']
const GATE_MOUNT_LEVELS = ['layer', 'module', 'feature', 'aspect']
const MOUNT_LEVEL_NEEDS_TARGET = new Set(['module', 'aspect'])
const BEHAVIOR_MOUNT_LEVEL = 'feature'
const DEFAULT_MOUNT_LEVEL = 'feature'
const MOUNT_TARGET_RE = /^[a-z0-9][a-z0-9-]{1,40}$/

function slugify(value) {
  const slug = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  if (!GATE_ID_RE.test(slug)) throw invalid(`cannot derive a gate id from ${JSON.stringify(value)}; pass an explicit id`)
  return slug
}

/**
 * 归一挂载点：`{level, target?}`。
 *
 * 四层（裁定 3）：`layer` 层次（整仓横切）/ `module` 模块 / `feature` 功能 /
 * `aspect` 横切关注面。结构门禁四层都能挂；行为门禁只准挂功能层——行为门禁
 * 验证的是「功能被做出来没有」，挂到模块/aspect 上会把「模块有人改过」误当
 * 「功能可用」。module/aspect 必须给出 `target`（挂在哪一个上），否则挂载点不完整。
 */
function normalizeMount(mount) {
  if (mount === undefined || mount === null) return { level: DEFAULT_MOUNT_LEVEL }
  if (!isPlainObject(mount)) throw invalid('mount must be an object like {level, target?}')
  const level = optionalEnum(mount.level, 'mount.level', GATE_MOUNT_LEVELS, DEFAULT_MOUNT_LEVEL)
  const rawTarget = optionalText(mount.target, 'mount.target', '')
  const target = rawTarget.trim()
  if (target !== '' && MOUNT_TARGET_RE.test(target) === false) {
    throw invalid(`mount.target has an invalid format: ${JSON.stringify(target)}（小写字母/数字/连字符）`)
  }
  if (target === '' && MOUNT_LEVEL_NEEDS_TARGET.has(level)) {
    throw invalid(`mount.target is required when mount.level=${level}`)
  }
  return target === '' ? { level } : { level, target }
}

/**
 * 分类 × 挂载点合法性：行为门禁挂非功能层是定义期错误，不是运行期警告。
 * 理由：分类错了不会让门禁红，只会让「结构绿」被当成「功能可用」，静默到上线。
 */
function assertMountLegal(kind, mount) {
  if (kind === 'behavior' && mount.level !== BEHAVIOR_MOUNT_LEVEL) {
    throw invalid(
      `behavior 门禁只能挂在功能层（mount.level=${BEHAVIOR_MOUNT_LEVEL}），` +
        `收到 mount.level=${mount.level}；结构门禁才可挂 layer|module|aspect`,
    )
  }
}

function buildStep(step, index, seen, options = {}, gateKind = 'behavior') {
  const label = `steps[${index}]`
  if (!isPlainObject(step)) throw invalid(`${label} must be an object`)
  const id = step.id === undefined ? `step-${index + 1}` : requireText(step.id, `${label}.id`)
  if (seen.has(id)) throw invalid(`duplicate step id: ${id}`)
  seen.add(id)
  const run = requireText(step.run, `${label}.run`)
  const rawExpect = optionalText(step.expect, `${label}.expect`, 'exit 0')
  const expect = rawExpect.trim() === '' ? 'exit 0' : rawExpect
  // 门禁定义时就把 expect 手误挡下来：未知写法默认直接拒绝（invalid），不再
  // 「警告 + 按 exit 0 放行」——后者会把本该失败的门禁静默变成通过。
  // 只有显式 `--allow-unknown-expect`（或记录上已带 allowUnknownExpect）才容错。
  const unknown = expectSyntaxKnown(expect) === false
  const allowedNow = options.allowUnknownExpect === true
  const alreadyAllowed = step.allowUnknownExpect === true
  if (unknown && !allowedNow && !alreadyAllowed) {
    throw invalid(
      `步骤 ${JSON.stringify(id)} 的 expect ${JSON.stringify(expect)} 无法识别；合法写法：${EXPECT_SYNTAX_HELP}。` +
        '若确实需要容错，请显式开启容错（CLI `--allow-unknown-expect` / flow_gate `allowUnknownExpect: true`；' +
        '此时该步会按 exit 0 放行并保留警告）。',
    )
  }
  if (unknown && allowedNow) {
    noteWarning(
      `gate-expect-unknown: 步骤 ${JSON.stringify(id)} 的 expect ${JSON.stringify(expect)} 无法识别，` +
        '已按 --allow-unknown-expect 放行（该步按 exit 0 判定）',
    )
  }
  const timeoutSeconds = optionalInt(step.timeoutSeconds, `${label}.timeoutSeconds`, 600, 1)
  // 单步可覆盖门禁的分类（同一条链里允许结构步骤与行为步骤并存），默认继承。
  const kind = optionalEnum(step.kind, `${label}.kind`, GATE_KINDS, gateKind)
  const record = { ...deepClone(step), id, run, expect: expect.trim(), timeoutSeconds, kind }
  if (unknown && (allowedNow || alreadyAllowed)) record.allowUnknownExpect = true
  return record
}

function validateGateFields(record, options = {}) {
  assertPattern(record.id, GATE_ID_RE, 'gate id')
  record.title = requireText(record.title, 'title')
  record.phase = optionalEnum(record.phase, 'phase', GATE_PHASES, 'manual')
  record.enabled = optionalBoolean(record.enabled, 'enabled', true)
  record.kind = optionalEnum(record.kind, 'kind', GATE_KINDS, 'behavior')
  record.scope = optionalEnum(record.scope, 'scope', GATE_SCOPES, 'project')
  record.mount = normalizeMount(record.mount)
  assertMountLegal(record.kind, record.mount)
  // 默认不再「首败即停」：结构失败必须能看见后面的行为结果（裁定 3）。
  record.failFast = optionalBoolean(record.failFast, 'failFast', false)
  if (!Array.isArray(record.steps)) throw invalid('steps must be an array')
  const seen = new Set()
  record.steps = record.steps.map((step, index) => buildStep(step, index, seen, options, record.kind))
  return record
}

export function buildGate(input, ctx, options = {}) {
  if (!isPlainObject(input)) throw invalid('gate must be an object')
  const record = deepClone(input)
  if (input.scope === 'global') {
    throw invalid('scope=global 只能由插件内置模板提供；项目门禁的 scope 只能是 project')
  }
  record.schema = 1
  if (input.id === undefined) {
    record.id = slugify(requireText(input.title, 'title'))
  } else {
    assertPattern(input.id, GATE_ID_RE, 'gate id')
    record.id = input.id
  }
  if (ctx.existingIds.has(record.id)) throw new FlowError('conflict', `gate ${record.id} already exists`)
  if (record.steps === undefined) record.steps = []
  validateGateFields(record, options)
  const now = formatIso()
  record.created_at = typeof input.created_at === 'string' ? input.created_at : now
  record.updated_at = typeof input.updated_at === 'string' ? input.updated_at : now
  return record
}

function applyGatePatch(record, patch, options = {}) {
  if (!isPlainObject(patch)) throw invalid('gate patch must be an object')
  for (const key of ['id', 'schema', 'created_at', 'scope']) {
    if (Object.hasOwn(patch, key)) throw invalid(`gate ${key} cannot be changed`)
  }
  const next = { ...record }
  for (const [key, value] of Object.entries(deepClone(patch))) next[key] = value
  next.id = record.id
  next.schema = 1
  next.created_at = record.created_at
  validateGateFields(next, options)
  next.updated_at = formatIso()
  return next
}

export function gateIds(paths) {
  const ids = new Set()
  for (const item of readCollection(paths.gates)) {
    ids.add(typeof item.record.id === 'string' ? item.record.id : item.name.slice(0, -5))
  }
  return ids
}

export function listGates(root, contract, options = {}) {
  const memo = pathMemoOf(options)
  const c = normalizeContract(root, contract)
  const paths = storePaths(root, c, { pathMemo: memo })
  // 默认只返回项目门禁（store 的数据模型不变）；CLI `gate list` 传 includeGlobal 合并展示。
  const globals = options.includeGlobal === true ? listGlobalGates(c) : []
  const project = []
  for (const item of readCollection(paths.gates, unreadableCollector(options))) {
    const record = item.record
    // 项目不能影子化全局模板：同 id 的项目记录视为脏数据，忽略并提示。
    if (isGlobalGateId(record.id)) {
      noteWarning('gate-shadow-ignored: 项目里存在与全局门禁同 id 的记录 ' + record.id + '，已忽略')
      continue
    }
    project.push({ ...record, scope: 'project' })
  }
  return [...globals, ...sortByUpdatedDesc(project)]
}

export function getGate(root, contract, id) {
  const c = normalizeContract(root, contract)
  if (isGlobalGateId(id)) return getGlobalGate(c, id)
  const record = readRecord(storePaths(root, c).gates, id, 'gate')
  return record.scope === undefined ? { ...record, scope: 'project' } : record
}

export function addGate(root, contract, input, options = {}) {
  assertInitialized(root)
  const c = normalizeContract(root, contract)
  return withLock(root, c, (paths) => {
    const existingIds = new Set([...gateIds(paths), ...listGlobalGates(c).map((gate) => gate.id)])
    const record = buildGate(input, { existingIds }, options)
    assertTargetFree(paths.gates, record.id)
    writeJsonAtomic(join(paths.gates, `${record.id}.json`), record)
    return record
  })
}

export function updateGate(root, contract, id, patch, options = {}) {
  if (isGlobalGateId(id)) {
    throw new FlowError(
      'usage',
      '全局门禁 ' + id + ' 由插件模板提供，不能在项目里修改；如需禁用，在 .agents/flow/flow.json 的 gates.disabled.' + id + ' 写明理由',
    )
  }
  assertInitialized(root)
  const c = normalizeContract(root, contract)
  return withLock(root, c, (paths) => {
    const current = readRecord(paths.gates, id, 'gate')
    const next = applyGatePatch(current, patch, options)
    writeJsonAtomic(join(paths.gates, `${next.id}.json`), next)
    return next
  })
}

export function removeGate(root, contract, id) {
  if (isGlobalGateId(id)) {
    throw new FlowError('usage', '全局门禁 ' + id + ' 不能删除（项目可增不可减）')
  }
  assertInitialized(root)
  const c = normalizeContract(root, contract)
  return withLock(root, c, (paths) => {
    const file = join(paths.gates, `${assertSafeId(id)}.json`)
    try {
      unlinkSync(file)
    } catch (error) {
      if (error.code === 'ENOENT') throw new FlowError('not-found', `gate ${id} not found`)
      throw new FlowError('io', `cannot remove ${toPosix(file)}: ${error.message}`)
    }
    return { id, removed: true }
  })
}

function isoFileStamp(date) {
  return formatIso(date).replace(/:/g, '-').replace(/\./g, '-')
}

function emptySegment(kind) {
  return { kind, total: 0, passed: 0, failed: 0, ok: true, steps: [] }
}

/**
 * 分类聚合：结构/行为各自算成败。用**已执行**的步骤计数（failFast 下没跑到的步
 * 不计入 —— 把「没跑」算成「通过」就是假绿）。
 */
export function summarizeSegments(results, steps) {
  const segments = { structure: emptySegment('structure'), behavior: emptySegment('behavior') }
  const byId = new Map()
  for (const step of Array.isArray(steps) ? steps : []) byId.set(step.id, step)
  for (const result of Array.isArray(results) ? results : []) {
    const step = byId.get(result.id)
    const kind = step !== undefined && GATE_KINDS.includes(step.kind) ? step.kind : 'behavior'
    const segment = segments[kind]
    segment.total += 1
    segment.steps.push(result.id)
    if (result.ok === true) segment.passed += 1
    else {
      segment.failed += 1
      segment.ok = false
    }
  }
  return segments
}

function gitNames(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  if (result.status !== 0) return null
  return String(result.stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

function changedPathsOf(root) {
  const staged = gitNames(root, ['diff', '--cached', '--name-only'])
  if (staged !== null && staged.length > 0) return staged
  const worktree = gitNames(root, ['diff', '--name-only'])
  if (worktree !== null) return worktree
  const untracked = gitNames(root, ['ls-files', '--others', '--exclude-standard'])
  return untracked ?? []
}

/** docs-only：全部改动是 .md/docs/（README/CONTRACT 也算）。 */
function isDocsOnly(paths) {
  return paths.length > 0 && paths.every((path) => DOC_PATH_RE.test(path))
}

/** 给 node --test 注入 --test-timeout（有则不动），避免单用例无限挂起。 */
function withTestTimeout(run) {
  if (/node\s+--test\b/.test(run) === false) return run
  if (/--test-timeout\b/.test(run)) return run
  return run.replace(/node\s+--test\b/, 'node --test --test-timeout=' + String(TEST_PER_CASE_TIMEOUT_MS))
}

/** changed scope：lib/x.mjs → test/*x*.test.mjs（命中多个就都跑）；一个都没有则跑全量。 */
function changedScopeRun(root, changed) {
  const tests = []
  let names = []
  try {
    names = readdirSync(join(root, 'test')).filter((name) => name.endsWith('.mjs'))
  } catch {
    return null
  }
  for (const path of changed) {
    if (/^lib\//.test(path) === false) continue
    const stem = path.split('/').pop().replace(/\.mjs$/, '')
    if (stem === '') continue
    for (const name of names) {
      if (name.includes(stem) && tests.includes('test/' + name) === false) tests.push('test/' + name)
    }
  }
  if (tests.length === 0) return null
  return 'node --test --test-timeout=' + String(TEST_PER_CASE_TIMEOUT_MS) + ' ' + tests.join(' ')
}

function gateKindOf(gate) {
  return GATE_KINDS.includes(gate?.kind) ? gate.kind : 'behavior'
}

function stepKindOf(step, gateKind) {
  return GATE_KINDS.includes(step?.kind) ? step.kind : gateKind
}

/** 失败按分类给出可读标签：结构问题 / 行为问题（人类输出与 hint 共用）。 */
export function segmentLabel(kind) {
  return kind === 'structure' ? '结构问题' : '行为问题'
}

export async function runGate(root, contract, id, options = {}) {
  const c = normalizeContract(root, contract)
  const globalGate = isGlobalGateId(id) ? getGlobalGate(c, id) : null
  // 全局门禁不依赖 store：未初始化项目也能跑；项目门禁仍要求先 init。
  if (globalGate === null) assertInitialized(root)
  const paths = storePaths(root, c)
  const gate = globalGate ?? readRecord(paths.gates, id, 'gate')
  if (gate.enabled === false && options.force !== true) {
    throw new FlowError('usage', `gate ${id} is disabled; pass --force to run it`)
  }
  const kind = gateKindOf(gate)
  const failFast = typeof options.failFast === 'boolean' ? options.failFast : gate.failFast === true
  const steps = Array.isArray(gate.steps) ? gate.steps : []
  const tailLines = Number.isFinite(options.tailLines) && options.tailLines > 0 ? Math.floor(options.tailLines) : 40
  const override = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : null
  const startedAt = new Date()
  const changed = changedPathsOf(root)
  const docsOnly = isDocsOnly(changed)
  const fast = options.fast === true
  const scope = options.scope === 'full' ? 'full' : 'changed'
  const onlySteps = Array.isArray(options.onlySteps) ? options.onlySteps.filter((item) => typeof item === 'string' && item !== '') : []
  // 未知 step 必须显式报错：否则 0 步被选中会伪装成 pass（exit 0）。
  const knownStepIds = steps.map((step) => String(step.id))
  if (onlySteps.length > 0) {
    const unknown = onlySteps.filter((item) => knownStepIds.includes(item) === false)
    if (unknown.length > 0) {
      throw new FlowError('usage', `未知步骤 ${unknown.join('、')}，可用步骤：${knownStepIds.join('、')}`)
    }
  }
  const skipped = []
  const prepared = []
  for (const step of steps) {
    const isHeavy = HEAVY_STEP_IDS.has(step.id) === true || /node\s+--test\b/.test(step.run) === true || /selftest/.test(step.run) === true
    const skipReason = (function () {
      if (onlySteps.length > 0 && onlySteps.includes(step.id) === false) return 'not-selected'
      if (fast === true && FAST_STEP_IDS.has(step.id) === false) return 'fast'
      if (docsOnly === true && isHeavy === true) return 'docs-only'
      return null
    })()
    if (skipReason !== null) {
      const entry = { id: step.id, run: step.run, expect: step.expect, ok: true, skipped: true, reason: skipReason, durationMs: 0, kind: stepKindOf(step, kind) }
      skipped.push(entry)
      prepared.push({ step, entry, skip: true })
      continue
    }
    let run = step.run
    if (isHeavy === true && step.id === 'tests') {
      const targeted = scope === 'changed' ? changedScopeRun(root, changed) : null
      run = targeted === null ? withTestTimeout(run) : targeted
    } else {
      run = withTestTimeout(run)
    }
    const preparedEntry = { ...step, run }
    const perStepSeconds = isHeavy === true ? Math.min(Number(step.timeoutSeconds) > 0 ? Number(step.timeoutSeconds) : 600, TEST_STEP_TIMEOUT_SECONDS) : (Number(step.timeoutSeconds) > 0 ? Number(step.timeoutSeconds) : 600)
    prepared.push({ step, run: preparedEntry, skip: false, timeoutMs: override !== null ? override : perStepSeconds * 1000 })
  }

  const results = new Array(prepared.length).fill(null)
  // 需要留逐用例证据的步骤：tests / tests-*（判定与 node --test 的步骤）。日志落在 .agents/flow/gate-logs/。
  const isTestStep = (step, run) => String(step.id).startsWith('tests') || /node\s+--test\b/.test(String(run))
  /* node --test 的汇总行随 reporter 变：Node 22+ 的 spec 是 `ℹ fail N`，Node 20（非 TTY
     默认 TAP，CI 用的就是它）是 `# fail N`。只认 ℹ 会让 CI 里的 failedCases 恒 undefined。 */
  const failedCasesOf = (text) => {
    const match = /^\s*(?:ℹ|#) fail (\d+)\s*$/m.exec(String(text ?? ''))
    return match === null ? undefined : Number(match[1])
  }
  const runOne = async (index) => {
    const item = prepared[index]
    if (item.skip === true) {
      results[index] = { ...item.entry, status: 'skipped', exitCode: null }
      return true
    }
    const testStep = isTestStep(item.step, item.run)
    const result = await runStep(root, item.run, item.timeoutMs, tailLines, testStep ? { full: true } : {})
    const output = result.output
    delete result.output
    results[index] = { ...result, kind: stepKindOf(item.step, kind), status: result.ok === true ? 'pass' : 'fail', exitCode: result.exit ?? null }
    if (testStep) {
      try {
        const dir = join(paths.store, 'gate-logs')
        mkdirSync(dir, { recursive: true })
        const logFile = join(dir, `${gate.id}-${item.step.id}-${isoFileStamp(new Date())}.log`)
        const header = `# gate ${gate.id} · step ${item.step.id}\n# run: ${item.run}\n# exit: ${result.exit ?? 'null'}  durationMs: ${result.durationMs}\n\n`
        writeFileSync(logFile, header + String(output ?? result.tail ?? ''))
        results[index].logPath = toPosix(logFile.slice(root.length + 1))
        results[index].failedCases = failedCasesOf(output)
      } catch (error) {
        noteWarning('gate-step-log-failed: ' + gate.id + '/' + item.step.id + '：' + (error?.message || String(error)))
      }
    }
    if (result.ok !== true) {
      // 超时信息里带上被卡住的用例名（node --test 输出或整步超时提示）。
      if (result.timedOut === true || /timed out|test timed out/i.test(String(result.tail ?? ''))) {
        results[index].timeoutHint = '超时（单用例上限 ' + String(TEST_PER_CASE_TIMEOUT_MS) + 'ms / 整步上限 ' + String(item.timeoutMs) + 'ms）：' + String(result.tail ?? '').slice(0, 300)
      }
    }
    return result.ok === true
  }

  let ok = true
  // failFast 必须严格首败即停：此时不并行（并行无法阻止已启动的步骤），按声明顺序串行。
  const parallelIndexes = failFast
    ? []
    : prepared.map((item, index) => ({ item, index })).filter(({ item }) => item.skip !== true && FAST_STEP_IDS.has(item.step.id)).map(({ index }) => index)
  const serialIndexes = prepared
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.skip !== true && (failFast || FAST_STEP_IDS.has(item.step.id) === false))
    .map(({ index }) => index)
  const fastResults = await Promise.all(parallelIndexes.map((index) => runOne(index)))
  for (const passed of fastResults) if (passed !== true) ok = false
  for (const index of serialIndexes) {
    const passed = await runOne(index)
    if (passed !== true) {
      ok = false
      if (failFast) break
    }
  }
  const stepResults = results.filter((item) => item !== null)
  const finishedAt = new Date()
  const record = {
    gate: gate.id,
    title: gate.title,
    kind,
    mount: gate.mount === undefined ? { level: DEFAULT_MOUNT_LEVEL } : gate.mount,
    failFast,
    started_at: formatIso(startedAt),
    finished_at: formatIso(finishedAt),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    ok,
    segments: summarizeSegments(stepResults, steps),
    skippedSteps: skipped.map((item) => ({ id: item.id, reason: item.reason })),
    slowestSteps: [...stepResults].filter((item) => item.skipped !== true).sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0)).slice(0, 3).map((item) => ({ id: item.id, durationMs: item.durationMs ?? 0 })),
    scope: fast === true ? 'fast' : scope,
    docsOnly,
    steps: stepResults,
  }
  // 未初始化项目没有 store 可写：全局门禁只跑不落盘；初始化后与项目门禁一样留运行日志。
  if (existsSync(join(root, '.agents/flow/flow.json'))) {
    const logDir = join(paths.logs, gate.id)
    try {
      withLock(root, c, () => writeJsonAtomic(join(logDir, `${isoFileStamp(startedAt)}.json`), record))
    } catch (error) {
      if (!(error instanceof FlowError)) throw error
      noteWarning('gate-log-skipped: ' + gate.id + ' 运行日志未落盘：' + error.message)
    }
  }
  return record
}

export async function runGatesByPhase(root, contract, phase, options = {}) {
  if (!GATE_PHASES.includes(phase)) throw invalid(`phase must be one of ${GATE_PHASES.join(', ')}`)
  // 不再要求 init：未初始化项目按 phase 跑全局门禁；初始化后按 phase 只跑项目门禁
  // （全局门禁仍可 `flow gate run <id>` 单跑与 `gate list` 展示）。
  const c = normalizeContract(root, contract)
  const opts = isPlainObject(options) ? options : {}
  const force = opts.force === true
  const passThrough = { force }
  if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) passThrough.timeoutMs = Math.floor(opts.timeoutMs)
  if (Number.isFinite(opts.tailLines) && opts.tailLines > 0) passThrough.tailLines = Math.floor(opts.tailLines)
  if (typeof opts.failFast === 'boolean') passThrough.failFast = opts.failFast
  if (opts.fast === true) passThrough.fast = true
  if (opts.scope === 'full' || opts.scope === 'changed') passThrough.scope = opts.scope
  if (Array.isArray(opts.onlySteps) && opts.onlySteps.length > 0) passThrough.onlySteps = opts.onlySteps

  // 分类顺序：先跑结构门禁，再跑行为门禁。结构失败不阻断行为门禁的执行
  // （批量运行本来就不首败即停；分类只决定顺序与结果呈现）。
  const kindOrder = (gate) => (gateKindOf(gate) === 'structure' ? 0 : 1)
  const gates = listGates(root, c, { includeGlobal: existsSync(join(root, '.agents/flow/flow.json')) === false })
    .filter((gate) => gate.phase === phase)
    .sort((left, right) => kindOrder(left) - kindOrder(right) || String(left.id).localeCompare(String(right.id)))

  const runs = []
  const skipped = []
  for (const gate of gates) {
    // A disabled gate is skipped even with force: batch runs follow the switch.
    if (gate.enabled === false) {
      skipped.push({ id: gate.id, reason: 'disabled' })
      continue
    }
    try {
      runs.push(await runGate(root, c, gate.id, passThrough))
    } catch (error) {
      if (!(error instanceof FlowError)) throw error
      runs.push({
        gate: gate.id,
        title: gate.title,
        kind: gateKindOf(gate),
        ok: false,
        steps: [],
        segments: summarizeSegments([], []),
        error: { code: error.code, message: error.message },
      })
    }
  }
  const segments = { structure: { gates: 0, failed: [], ok: true }, behavior: { gates: 0, failed: [], ok: true } }
  for (const run of runs) {
    const kind = GATE_KINDS.includes(run.kind) ? run.kind : 'behavior'
    segments[kind].gates += 1
    if (run.ok !== true) {
      segments[kind].ok = false
      segments[kind].failed.push(run.gate)
    }
  }
  return { phase, runs, skipped, segments }
}

export function listGateRuns(root, contract, gateId, limit = 5, options = {}) {
  const memo = pathMemoOf(options)
  const c = normalizeContract(root, contract)
  const paths = storePaths(root, c, { pathMemo: memo })
  assertSafeId(gateId, 'gate id')
  const items = readCollection(join(paths.logs, gateId))
  items.sort((left, right) => timeValue(right.record.started_at) - timeValue(left.record.started_at))
  const size = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 5
  return items.slice(0, size).map((item) => item.record)
}
