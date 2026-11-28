// project-flow — 契约与存储路径（store 模块，2026-11-11 Phase 1）。
//
// 这一层回答两个问题：**这个项目的契约是什么**、**记录写到哪里**。它建立在
// 记录原语（records.mjs）与 git 归一（git-root.mjs）之上，也是锁入口
// （withLock）的唯一定义处——所有写路径都从这里拿 paths + 锁。
//
// 边界：本模块不认识任务/决策/门禁/描述的业务规则；`defaultContract` 只提供
// schema 默认值（含记录目录），目录解析走 paths.mjs 的 containment。core 从
// 这里 import 并重新导出公共 API（loadContract / storePaths / …）。

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join, resolve, sep } from 'node:path'

import { ensureDir, writeJsonAtomic } from '../atomic.mjs'
import { LOCK_FILE, acquireLock, releaseLock, sweepStaleTemps } from '../lock.mjs'
import { containedDir, containedPath, pathMemoOf } from '../paths.mjs'
import { FlowError, deepClone, formatIso, invalid, isPlainObject } from '../util.mjs'
import { resolveProjectRoot } from './git-root.mjs'

export const SCHEMA_VERSION = 2
export const STORE_REL = '.agents/flow'
export const RECORD_ROOT = '.agents'
export const CONTRACT_REL = '.agents/flow/flow.json'
export const TASK_ARCHIVE_AFTER_DAYS = 7
export const TASK_ARCHIVE_MAX_DAYS = 3650
export const DAY_MS = 86_400_000

export const MODES = Object.freeze(['off', 'single', 'multi'])
export const MODE_FEATURES = Object.freeze({
  task: ['single', 'multi'],
  decision: ['single', 'multi'],
  'gate-run': ['off', 'single', 'multi'],
  dispatch: ['single', 'multi'],
  claims: ['multi'],
  mount: ['multi'],
  rounds: ['multi'],
  aggregate: ['multi'],
  worktree: ['multi'],
  'artifact-gate': ['single', 'multi'],
  'decision-gate': ['multi'],
})
export function resolveMode(contract) {
  const runtime = isPlainObject(contract) && isPlainObject(contract.runtime) ? contract.runtime : null
  const raw = runtime !== null && typeof runtime.mode === 'string' ? runtime.mode.trim() : ''
  if (MODES.includes(raw)) return { mode: raw, source: 'project' }
  return { mode: 'multi', source: 'default' }
}
export function modeAllows(mode, feature) {
  const allowed = MODE_FEATURES[feature]
  if (allowed === undefined) return true
  const raw = typeof mode === 'string' ? mode.trim() : ''
  return allowed.includes(MODES.includes(raw) ? raw : 'multi')
}
export function modeSkipMessage(mode, feature) {
  return '因 mode=' + (MODES.includes(mode) ? mode : 'multi') + ' 跳过 ' + feature
}

export function defaultContract(root) {
  return {
    schema: SCHEMA_VERSION,
    // 三态运行模式（T-20261115205827）：off | single | multi。顶层 `mode` 已被 simple/full 占用，
    // 因此三态放在 runtime.mode；缺省按 multi（保持既有门禁）。
    runtime: { mode: 'multi' },
    name: basename(resolve(root)),
    store: { root: STORE_REL },
    experiments: {
      source: 'store',
      dir: '.agents/experiments',
      /** Panel switch only (T-12): default closed; writes/checks keep working. */
      enabled: false,
    },
    tasks: {
      source: 'json',
      dir: '.agents/tasks',
      current: null,
      recentLimit: 6,
      archiveAfterDays: TASK_ARCHIVE_AFTER_DAYS,
      // 没有可执行验收项时的策略：warn（默认）| strict | off
      requireAcceptance: 'warn',
    },
    // 派工回执阶段门的强制模式（T-20261113163323）：hard（默认）| warn | off。
    // 历史测试可用环境变量 PROJECT_FLOW_CLAIM_GATE=warn 在进程级降级，
    // 不动命令行面、也不改断言语义（CONTRACT §3.2 substitute）。
    claims: { enforce: 'hard' },
    // 全局门禁的禁用覆盖（T-20261114161527-02）：{ [gateId]: { reason, by, at } }。
    // 项目只能增不能减；禁用必须写明理由，改动 flow.json 本身由 rule-guard 要求 --record。
    gates: { dir: '.agents/gates', logs: '.agents/flow/logs', disabled: {} },
    heartbeats: { source: 'json', dir: '.agents/heartbeat', max: 20 },
    decisions: { dir: '.agents/decisions' },
    // Description ledger (CONTRACT §3.7). ⚠ Every member here needs a
    // companion row in `contractShapes()`: `sanitizeContract` reads
    // `defaults.description.<member>` while building the shape table, so a member
    // added here alone is silently never validated, and a shape row added alone
    // throws a `TypeError` on the *first* `storePaths` call of every command.
    // `include`/`exclude` must stay fresh literals — `deepClone` on the fallback
    // is what keeps two contracts from sharing one array instance.
    description: {
      dir: '.agents/description',
      enabled: true,
      enforce: 'auto',
      testGate: 'tests',
      include: ['**/*.mjs', '**/*.js', '**/*.cjs', '**/*.ts', '**/*.tsx', '**/*.jsx', '**/*.py'],
      exclude: [
        '**/node_modules/**',
        '**/.git/**',
        '**/dist/**',
        '**/build/**',
        '**/coverage/**',
        '.dsh/**',
        'test/**',
        '**/*.test.mjs',
        '**/*.spec.mjs',
        '.selftest/**',
        // 本机实验目录（复制整仓做并发/破坏性测试等）：不进描述台账。
        // 只收 `.scratch/**` 这一个惯用名，别顺手加 `.tmp/**` / `.work/**`。
        '.scratch/**',
        '.agents/**',
        'docs/**',
      ],
      render: '',
      minSemanticsChars: 10,
      maxFiles: 2000,
      maxScanBytes: 1048576,
      gitCheck: true,
    },
  }
}

function valueType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function contractShapes(defaults) {
  return [
    ['store', [['root', 'string', defaults.store.root]]],
    ['runtime', [['mode', 'string', defaults.runtime.mode]]],
    ['experiments', [
      ['source', 'string', defaults.experiments.source],
      ['dir', 'string', defaults.experiments.dir],
      ['enabled', 'boolean', defaults.experiments.enabled],
    ]],
    ['tasks', [
      ['source', 'string', defaults.tasks.source],
      ['dir', 'string', defaults.tasks.dir],
      ['current', 'string|null', defaults.tasks.current],
      ['recentLimit', 'number', defaults.tasks.recentLimit],
      ['archiveAfterDays', 'number', defaults.tasks.archiveAfterDays],
      ['requireAcceptance', 'string', defaults.tasks.requireAcceptance],
    ]],
    ['claims', [['enforce', 'string', defaults.claims.enforce]]],
    ['gates', [
      ['dir', 'string', defaults.gates.dir],
      ['logs', 'string', defaults.gates.logs],
      ['disabled', 'object', defaults.gates.disabled],
    ]],
    ['heartbeats', [
      ['source', 'string', defaults.heartbeats.source],
      ['dir', 'string', defaults.heartbeats.dir],
      ['max', 'number', defaults.heartbeats.max],
    ]],
    ['decisions', [['dir', 'string', defaults.decisions.dir]]],
    // `enforce` stays a plain `string` by design (spec §1): an unknown mode is not a
    // manifest error, it degrades to `auto` in `descriptionEnforce()`.
    ['description', [
      ['dir', 'string', defaults.description.dir],
      ['enabled', 'boolean', defaults.description.enabled],
      ['enforce', 'string', defaults.description.enforce],
      ['testGate', 'string', defaults.description.testGate],
      ['include', 'string[]', defaults.description.include],
      ['exclude', 'string[]', defaults.description.exclude],
      ['render', 'string', defaults.description.render],
      ['minSemanticsChars', 'number', defaults.description.minSemanticsChars],
      ['maxFiles', 'number', defaults.description.maxFiles],
      ['maxScanBytes', 'number', defaults.description.maxScanBytes],
      ['gitCheck', 'boolean', defaults.description.gitCheck],
    ]],
  ]
}

function matchesContractKind(value, kind) {
  if (kind === 'string') return typeof value === 'string'
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (kind === 'boolean') return typeof value === 'boolean'
  if (kind === 'string|null') return value === null || typeof value === 'string'
  // Whole-array check, no partial filtering (spec §1): `[]` is valid, one non-string
  // element rejects the entire array so the fallback is the documented default
  // rather than a surprising "half of your patterns, plus defaults".
  if (kind === 'string[]') return Array.isArray(value) && value.every((item) => typeof item === 'string')
  if (kind === 'object') return isPlainObject(value)
  return false
}

function sanitizeContract(root, raw) {
  const absRoot = resolve(root)
  const defaults = defaultContract(absRoot)
  const issues = []
  if (!isPlainObject(raw)) return { contract: defaults, issues }

  const contract = deepClone(raw)
  const issue = (key, expected, value) => {
    issues.push(`manifest-invalid: ${key}: expected ${expected}, got ${valueType(value)}`)
  }

  if (contract.name !== undefined && (typeof contract.name !== 'string' || contract.name.trim() === '')) {
    issue('name', 'non-empty string', contract.name)
  }
  if (typeof contract.name !== 'string' || contract.name.trim() === '') contract.name = defaults.name
  if (contract.runtime !== undefined && contract.runtime !== null && isPlainObject(contract.runtime) === false) {
    issue('runtime', 'object', contract.runtime)
    contract.runtime = deepClone(defaults.runtime)
  } else if (contract.runtime === undefined || contract.runtime === null) {
    contract.runtime = deepClone(defaults.runtime)
  } else if (typeof contract.runtime.mode !== 'string' || MODES.includes(contract.runtime.mode.trim()) === false) {
    issue('runtime.mode', 'off|single|multi', contract.runtime.mode)
    contract.runtime.mode = defaults.runtime.mode
  } else {
    contract.runtime.mode = contract.runtime.mode.trim()
  }

  for (const [section, fields] of contractShapes(defaults)) {
    const value = contract[section]
    // A missing/null section is a normal partial manifest: fill it silently.
    if (value === undefined || value === null) {
      contract[section] = deepClone(defaults[section])
      continue
    }
    if (!isPlainObject(value)) {
      issue(section, 'object', value)
      contract[section] = deepClone(defaults[section])
      continue
    }
    for (const [member, kind, fallback] of fields) {
      if (value[member] === undefined) {
        value[member] = deepClone(fallback)
        continue
      }
      if (matchesContractKind(value[member], kind)) continue
      issue(`${section}.${member}`, kind, value[member])
      value[member] = deepClone(fallback)
    }
  }

  // 全局门禁禁用条目必须写明理由（≥ 4 字，与 rule-guard 留痕同口径）；
  // 无理由/坏形状的条目被丢弃并记 issue —— 「静默禁用」比红更危险。
  if (isPlainObject(contract.gates) && isPlainObject(contract.gates.disabled)) {
    for (const [id, entry] of Object.entries(contract.gates.disabled)) {
      const reason = isPlainObject(entry) && typeof entry.reason === 'string' ? entry.reason.trim() : ''
      if (reason.length >= 4) continue
      issues.push(`manifest-invalid: gates.disabled.${id}: 禁用全局门禁必须在 reason 写明理由（≥ 4 字）`)
      delete contract.gates.disabled[id]
    }
  }

  // Empty path strings were always treated as "use the default" downstream;
  // normalize them here so the returned contract is self-consistent.
  if (typeof contract.store.root !== 'string' || contract.store.root.trim() === '') contract.store.root = STORE_REL
  contract.schema = SCHEMA_VERSION
  return { contract, issues }
}

export function normalizeContract(root, contract) {
  return sanitizeContract(root, contract).contract
}

export function loadContract(root) {
  const absRoot = resolveProjectRoot(root)
  const warnings = []
  const file = join(absRoot, CONTRACT_REL)
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { contract: defaultContract(absRoot), source: 'defaults', warnings }
    }
    warnings.push(`manifest-invalid: ${CONTRACT_REL}: ${error.message}`)
    return { contract: defaultContract(absRoot), source: 'defaults', warnings }
  }
  if (!isPlainObject(raw)) {
    warnings.push(`manifest-invalid: ${CONTRACT_REL}: not a JSON object`)
    return { contract: defaultContract(absRoot), source: 'defaults', warnings }
  }
  // Sanitize first (type repairs), then keep the historical `schema:` text as-is.
  const { contract, issues } = sanitizeContract(absRoot, raw)
  for (const issue of issues) warnings.push(issue)
  if (raw.schema !== undefined && raw.schema !== SCHEMA_VERSION) {
    warnings.push(`schema: ${raw.schema} (expected ${SCHEMA_VERSION})`)
  }
  return { contract, source: CONTRACT_REL, warnings }
}

export function saveContract(root, contract) {
  const absRoot = resolve(root)
  if (!isPlainObject(contract)) throw invalid('contract must be an object')
  const merged = normalizeContract(absRoot, contract)
  merged.schema = SCHEMA_VERSION
  withLock(absRoot, merged, () => writeJsonAtomic(join(absRoot, CONTRACT_REL), merged))
  return merged
}

/**
 * flow.json 的 CAS revision（T-20261114105732）：对**原始字节**取 sha256 前 16 位。
 * 文件不存在返回 null。每条写都在写锁内重读并复核，避免 last-write-wins。
 */
export function contractRevision(root) {
  const absRoot = resolveProjectRoot(root)
  try {
    const bytes = readFileSync(join(absRoot, CONTRACT_REL))
    return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/** 配置审计文件（append-only JSONL）。 */
export function configAuditPath(root) {
  return join(resolveProjectRoot(root), STORE_REL, 'config-audit.jsonl')
}

/**
 * 配置面写入的自动留痕（T-20261114121711）。
 *
 * `writeContractConfig` 只写 `dispatch.auto` 这类运行期开关：它本身已有 config-audit，
 * 若再让 rule-guard 红掉，等于把一次合法用户操作变成开发事故。这里在**写成功后**推进
 * flow.json 这一条监视基线并追加 trail。
 *
 * 安全边界：只有「基线存在，且基线里 flow.json 的哈希恰好等于本次写入前哈希」才自动留痕
 * ——若此前已有未留痕改动（例如手工改了 tasks.dir），保持红，仍须人工 `flow gate rules record`。
 * 监视路径/文件名与 lib/gates/rules.mjs 的 RULE_WATCH / RULE_GUARD_FILE 一字不差；store 不能
 * import gates（rules 反向 import 本模块，会成环），故在此复制声明，测试用 checkRules 守一致。
 */
const RULE_GUARD_FILE_NAME = 'rule-guard.json'
const RULE_GUARD_TRAIL_LIMIT = 200
const CONFIG_RULE_REASON_FALLBACK = '配置写入 dispatch.auto（config-audit 已记录）'

function autoRecordConfigRuleChange(paths, options = {}) {
  const beforeHash = typeof options.beforeHash === 'string' ? options.beforeHash : ''
  const afterHash = typeof options.afterHash === 'string' ? options.afterHash : ''
  if (beforeHash === '' || afterHash === '' || beforeHash === afterHash) return null
  const guardPath = join(paths.store, RULE_GUARD_FILE_NAME)
  let guard = null
  try {
    guard = JSON.parse(readFileSync(guardPath, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    return null
  }
  if (!isPlainObject(guard) || !isPlainObject(guard.baseline) || !isPlainObject(guard.baseline.files)) return null
  const watched = guard.baseline.files[CONTRACT_REL]
  if (!isPlainObject(watched) || watched.scope !== 'file' || watched.sha256 !== beforeHash) return null
  const at = formatIso()
  const reason = typeof options.reason === 'string' && options.reason.trim().length >= 4 ? options.reason.trim() : CONFIG_RULE_REASON_FALLBACK
  const entry = {
    at,
    by: typeof options.actor === 'string' && options.actor.trim() !== '' ? options.actor.trim() : 'cli',
    reason,
    changes: [{ path: CONTRACT_REL, scope: 'file', from: beforeHash, to: afterHash }],
  }
  const next = {
    ...guard,
    schema: 1,
    baseline: { at, files: { ...guard.baseline.files, [CONTRACT_REL]: { ...watched, sha256: afterHash } } },
    trail: [...(Array.isArray(guard.trail) ? guard.trail : []), entry].slice(-RULE_GUARD_TRAIL_LIMIT),
    updated_at: at,
  }
  try {
    writeJsonAtomic(guardPath, next)
    return entry
  } catch {
    return null
  }
}

/**
 * 受 CAS + 写锁保护的配置写入（当前只支持 dispatch.auto）。
 * options: {key, value:boolean|null, expectedRevision?, actor?, reason?}
 * value null = 清除该键。返回 {key, before, after, revision, audit}。
 */
export function writeContractConfig(root, options = {}) {
  const absRoot = resolveProjectRoot(root)
  const input = isPlainObject(options) ? options : {}
  const key = typeof input.key === 'string' ? input.key.trim() : ''
  const ROLES = ['analyzer', 'implementer', 'reviewer']
  const isPresets = key === 'dispatch.presets'
  const roleMatch = /^dispatch\.presets\.(analyzer|implementer|reviewer)$/.exec(key)
  const presetRole = roleMatch === null ? '' : roleMatch[1]
  const booleanKeys = ['dispatch.auto', 'dispatch.scoped', 'dispatch.mergeAnalysisImplementation']
  const isMode = key === 'runtime.mode'
  if (booleanKeys.includes(key) === false && isPresets === false && presetRole === '' && isMode === false) {
    throw invalid('unsupported config key: ' + JSON.stringify(input.key) + ' (runtime.mode | dispatch.auto | dispatch.scoped | dispatch.mergeAnalysisImplementation | dispatch.presets | dispatch.presets.<role>)')
  }
  const presetIdOk = (value) => typeof value === 'string' && (value === '' || /^[A-Za-z0-9-]{1,40}$/.test(value))
  if (isMode) {
    if (input.value !== null && (typeof input.value !== 'string' || MODES.includes(input.value.trim()) === false)) {
      throw invalid('config value for runtime.mode must be off|single|multi or null (clear)')
    }
  } else if (booleanKeys.includes(key)) {
    if (typeof input.value !== 'boolean' && input.value !== null) {
      throw invalid('config value for ' + key + ' must be a boolean or null (clear)')
    }
  } else if (isPresets) {
    if (input.value !== null && !isPlainObject(input.value)) throw invalid('config value for dispatch.presets must be an object or null (clear)')
    if (isPlainObject(input.value)) {
      for (const role of Object.keys(input.value)) {
        if (ROLES.includes(role) === false) throw invalid('unknown preset role: ' + JSON.stringify(role) + ' (analyzer|implementer|reviewer)')
        if (presetIdOk(input.value[role]) === false) throw invalid('preset id for ' + role + ' must be 1-40 chars of [A-Za-z0-9-] or empty (disable)')
      }
    }
  } else if (input.value !== null && presetIdOk(input.value) === false) {
    throw invalid('preset id must be 1-40 chars of [A-Za-z0-9-] or empty/null (clear)')
  }
  const expectedRevision = typeof input.expectedRevision === 'string' ? input.expectedRevision.trim() : ''
  const actor = typeof input.actor === 'string' && input.actor.trim() !== '' ? input.actor.trim() : 'cli'
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const contract = loadContract(absRoot).contract
  return withLock(absRoot, contract, (paths) => {
    const file = join(absRoot, CONTRACT_REL)
    /* T-20261114142801-02：在 store 层再断言一次路径 containment（root 已被 resolveProjectRoot 重定向）。 */
    const rootPrefix = absRoot.endsWith(sep) ? absRoot : absRoot + sep
    if (resolve(file).startsWith(rootPrefix) === false) {
      throw invalid('refusing to write config outside the resolved project root: ' + file)
    }
    let rawText = null
    try {
      rawText = readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (rawText === null) throw invalid('run flow init first (.agents/flow/flow.json is missing)')
    const revision = createHash('sha256').update(rawText).digest('hex').slice(0, 16)
    if (expectedRevision !== '' && expectedRevision !== revision) {
      throw new FlowError('conflict', 'flow.json revision mismatch: expected ' + expectedRevision + ', actual ' + revision + '; re-read config and retry')
    }
    let raw
    try {
      raw = JSON.parse(rawText)
    } catch (error) {
      throw invalid('flow.json is not valid JSON: ' + error.message)
    }
    if (!isPlainObject(raw)) throw invalid('flow.json must be a JSON object')
    const presetsOf = (obj) => isPlainObject(obj) && isPlainObject(obj.dispatch) && isPlainObject(obj.dispatch.presets) ? deepClone(obj.dispatch.presets) : null
    const roleValue = (obj, role) => isPlainObject(obj) && isPlainObject(obj.dispatch) && isPlainObject(obj.dispatch.presets) && typeof obj.dispatch.presets[role] === 'string' ? obj.dispatch.presets[role] : null
    const booleanField = booleanKeys.includes(key) ? key.slice('dispatch.'.length) : ''
    const booleanAt = (obj) => isPlainObject(obj) && isPlainObject(obj.dispatch) && typeof obj.dispatch[booleanField] === 'boolean' ? obj.dispatch[booleanField] : null
    const before = isMode
      ? (isPlainObject(raw.runtime) && typeof raw.runtime.mode === 'string' ? raw.runtime.mode : null)
      : booleanField !== ''
        ? booleanAt(raw)
        : isPresets ? presetsOf(raw) : roleValue(raw, presetRole)
    const next = deepClone(raw)
    if (isMode) {
      if (isPlainObject(next.runtime) === false) next.runtime = {}
      if (input.value === null) delete next.runtime.mode
      else next.runtime.mode = input.value.trim()
      if (Object.keys(next.runtime).length === 0) delete next.runtime
    } else if (booleanField !== '') {
      if (input.value === null) {
        if (isPlainObject(next.dispatch)) {
          delete next.dispatch[booleanField]
          if (Object.keys(next.dispatch).length === 0) delete next.dispatch
        }
      } else {
        if (!isPlainObject(next.dispatch)) next.dispatch = {}
        next.dispatch[booleanField] = input.value
      }
    } else if (isPresets) {
      if (isPlainObject(next.dispatch) === false) next.dispatch = {}
      if (input.value === null || Object.keys(input.value).length === 0) {
        delete next.dispatch.presets
        if (Object.keys(next.dispatch).length === 0) delete next.dispatch
      } else {
        next.dispatch.presets = deepClone(input.value)
      }
    } else {
      if (isPlainObject(next.dispatch) === false) next.dispatch = {}
      if (isPlainObject(next.dispatch.presets) === false) next.dispatch.presets = {}
      if (input.value === null || input.value === '') delete next.dispatch.presets[presetRole]
      else next.dispatch.presets[presetRole] = input.value
      if (Object.keys(next.dispatch.presets).length === 0) delete next.dispatch.presets
      if (Object.keys(next.dispatch).length === 0) delete next.dispatch
    }
    writeJsonAtomic(file, next)
    const after = isMode
      ? (isPlainObject(next.runtime) && typeof next.runtime.mode === 'string' ? next.runtime.mode : null)
      : booleanField !== ''
        ? booleanAt(next)
        : isPresets ? presetsOf(next) : roleValue(next, presetRole)
    const afterText = readFileSync(file, 'utf8')
    const newRevision = createHash('sha256').update(afterText).digest('hex').slice(0, 16)
    const audit = {
      at: formatIso(),
      actor,
      key,
      from: before,
      to: after,
      ...(reason === '' ? {} : { reason }),
    }
    appendFileSync(configAuditPath(absRoot), JSON.stringify(audit) + '\n', 'utf8')
    autoRecordConfigRuleChange(paths, {
      beforeHash: createHash('sha256').update(rawText).digest('hex'),
      afterHash: createHash('sha256').update(afterText).digest('hex'),
      actor,
      reason,
    })
    return { key, before, after, revision: newRevision, audit }
  })
}

export function resolveDir(absRoot, value, label, fallbackName, store, memo) {
  // Record dirs live next to the store, not inside it: `.agents/flow` carries
  // only the contract and the gate logs, while tasks/decisions/gates/experiments/
  // description sit directly under `.agents/` (2026-11-08 layout change).
  const fallback = join(absRoot, RECORD_ROOT, fallbackName)
  if (typeof value !== 'string' || value.trim() === '') return fallback
  return containedDir(absRoot, value, label, fallback, memo)
}

export function storePaths(root, contract, options = {}) {
  const absRoot = resolveProjectRoot(root)
  const memo = pathMemoOf(options)
  const c = normalizeContract(absRoot, contract)
  const storeValue = c.store && typeof c.store.root === 'string' && c.store.root.trim() !== '' ? c.store.root : STORE_REL
  const storeFallback = join(absRoot, STORE_REL)
  // Absolute `store.root` is tolerated only while it still resolves inside the
  // project root; anything else (including `..` and symlink escapes) falls back.
  const store = containedPath(absRoot, storeValue, 'store.root', { allowAbsolute: true, pathMemo: memo }) ?? storeFallback
  return {
    store,
    experiments: resolveDir(absRoot, c.experiments && c.experiments.dir, 'experiments.dir', 'experiments', store, memo),
    tasks: resolveDir(absRoot, c.tasks && c.tasks.dir, 'tasks.dir', 'tasks', store, memo),
    gates: resolveDir(absRoot, c.gates && c.gates.dir, 'gates.dir', 'gates', store, memo),
    logs: resolveDir(absRoot, c.gates && c.gates.logs, 'gates.logs', 'logs', store, memo),
    decisions: resolveDir(absRoot, c.decisions && c.decisions.dir, 'decisions.dir', 'decisions', store, memo),
    // `resolveDir` (not `join(store, …)`) is mandatory here: it gives the root
    // containment, the "a custom store.root carries its stock subdirs along"
    // redirect and the `pathMemo` reuse in one call.
    description: resolveDir(absRoot, c.description && c.description.dir, 'description.dir', 'description', store, memo),
  }
}

export function assertInitialized(root) {
  const absRoot = resolveProjectRoot(root)
  if (!existsSync(join(absRoot, CONTRACT_REL))) {
    throw new FlowError('usage', 'run flow init first (.agents/flow/flow.json is missing)')
  }
}

export function initLockContract(absRoot) {
  try {
    return loadContract(absRoot).contract
  } catch {
    return defaultContract(absRoot)
  }
}

export function withLock(root, contract, fn, options = {}) {
  const paths = storePaths(root, contract)
  ensureDir(paths.store)
  const lockPath = join(paths.store, LOCK_FILE)
  const token = acquireLock(lockPath)
  try {
    // `init` bootstraps an empty store and drives its own directories; it opts
    // out of the stale-temp sweep so the sweep throttle (`lastSweepAt`) is not
    // consumed by an init that has no writers' leftovers to clean.
    if (isPlainObject(options) === false || options.sweep !== false) sweepStaleTemps(paths)
    return fn(paths)
  } finally {
    releaseLock(lockPath, token)
  }
}
