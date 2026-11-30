// project-flow Host stage 2 self-test — local, no deps, /tmp fixtures only.
//
// Loads index.js with a mock Cordis context (webServer + tools + skills +
// workingDirectory), builds a real `.agents/flow` store through lib/core.mjs, and
// drives the four tools plus the HTTP endpoint in store mode, and the
// uninitialized empty state.

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = dirname(here)
const ORIGIN = 'http://127.0.0.1:44453'

let core
try {
  core = await import(pathToFileURL(join(pkgRoot, 'packages', 'core', 'lib', 'core.mjs')).href)
} catch (error) {
  console.log(`SKIP core unavailable: ${error.message}`)
  process.exit(0)
}

const { apply } = await import(pathToFileURL(join(pkgRoot, 'packages', 'dsh-plugin', 'index.js')).href)
// The module sub-plugins: each mounts exactly one more tool over the same
// shared plumbing. A host profile that wants the full six-tool surface mounts
// the shared entry plus these three (single package, separate entries).
const { apply: applyTasks } = await import(pathToFileURL(join(pkgRoot, 'packages', 'dsh-plugin', 'tasks.js')).href)
const { apply: applyGates } = await import(pathToFileURL(join(pkgRoot, 'packages', 'dsh-plugin', 'gates.js')).href)
const { apply: applyExperiments } = await import(pathToFileURL(join(pkgRoot, 'packages', 'dsh-plugin', 'experiments.js')).href)

/** Mount the shared plugin plus the three module sub-plugins, in host order. */
function applyAll(ctx, config) {
  apply(ctx, config)
  applyExperiments(ctx, config)
  applyTasks(ctx, config)
  applyGates(ctx, config)
}

// --------------------------------------------------------------- assertions

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`PASS ${label}`)
    return true
  }
  failed += 1
  console.log(`FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  return false
}

function eq(label, actual, expected) {
  return check(label, actual === expected, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
}

async function throws(label, fn, include) {
  try {
    await fn()
    return check(label, false, 'did not throw')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const ok = typeof include === 'function' ? include(message) : message.includes(include)
    return check(label, ok, message)
  }
}

const TASK_ROW_KEYS = [
  'id',
  'type',
  'title',
  'status',
  'owner',
  'notes',
  'scope',
  'acceptance',
  'commits',
  'created_at',
  'updated_at',
  'parent',
  'depth',
  'stage',
  'branch',
  'derivedStage',
  'stageConflict',
  'stageSource',
  'stageEvidence',
]

// 工单投影（90086d8 起）：有工单的行在第 16 键位置多出固定 11 键的 `dispatch`。
const DISPATCH_ROW_KEYS = [
  'id',
  'round',
  'attempt',
  'agent',
  'role',
  'status',
  'expiresAt',
  'stale',
  'orphan',
  'outcome',
  'closedAt',
]

function dispatchRowOk(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  if (JSON.stringify(Object.keys(value)) !== JSON.stringify(DISPATCH_ROW_KEYS)) return false
  if (typeof value.id !== 'string' || value.id === '') return false
  if (!Number.isInteger(value.round) || value.round < 1) return false
  if (!Number.isInteger(value.attempt) || value.attempt < 1) return false
  for (const key of ['agent', 'role', 'expiresAt']) {
    if (typeof value[key] !== 'string') return false
  }
  if (value.status !== 'pending' && value.status !== 'acked' && value.status !== 'closed') return false
  if (typeof value.stale !== 'boolean' || typeof value.orphan !== 'boolean') return false
  if (value.outcome !== null && typeof value.outcome !== 'string') return false
  if (value.closedAt !== null && typeof value.closedAt !== 'string') return false
  return true
}

/**
 * `tasks.active` / `tasks.draft` / `tasks.recentDone` 行形状。
 * - `dispatch: false` → 必须恰好 15 键（无工单）；
 * - `dispatch: true`  → 必须恰好 16 键，且第 16 键是固定 11 键的 dispatch；
 * - `dispatch: 'auto'`（默认）→ 有 dispatch 就必须合法、无则按 15 键。
 * recentDone 的 `gate` 永远追加在最后（有工单时是 dispatch 后）。
 */
function taskRowOk(row, { gate = false, dispatch = 'auto' } = {}) {
  if (row === null || typeof row !== 'object') return false
  const hasDispatch = Object.hasOwn(row, 'dispatch')
  if (dispatch === true && hasDispatch === false) return false
  if (dispatch === false && hasDispatch === true) return false
  if (hasDispatch && dispatchRowOk(row.dispatch) === false) return false
  // 顺序即契约，改一处必改三处（面板行 / 本断言 / CONTRACT §9.1.4）。
  const keys = [...TASK_ROW_KEYS]
  if (hasDispatch) keys.push('dispatch')
  if (gate) keys.push('gate')
  if (JSON.stringify(Object.keys(row)) !== JSON.stringify(keys)) return false
  if (gate && Object.keys(row).at(-1) !== 'gate') return false
  for (const key of ['id', 'type', 'title', 'status', 'owner', 'notes', 'created_at', 'updated_at', 'stage']) {
    if (typeof row[key] !== 'string') return false
  }
  const scope = row.scope
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) return false
  if (!Array.isArray(scope.allow) || !Array.isArray(scope.deny)) return false
  if (!scope.allow.every((entry) => typeof entry === 'string')) return false
  if (!scope.deny.every((entry) => typeof entry === 'string')) return false
  for (const key of ['acceptance', 'commits']) {
    if (!Array.isArray(row[key]) || !row[key].every((entry) => typeof entry === 'string')) return false
  }
  if (row.parent !== null && typeof row.parent !== 'string') return false
  if (!Number.isInteger(row.depth) || row.depth < 0 || row.depth > 3) return false
  return gate ? row.gate === null || typeof row.gate === 'string' : true
}

/**
 * FIFO order (`T-20261104-08` A+): oldest `created_at` first, the id breaks ties,
 * and a row without a parseable `created_at` sorts last (as the Host does).
 */
function draftRowsAsc(rows) {
  if (Array.isArray(rows) === false) return false
  const createdAt = (row) => {
    const stamp = Date.parse(row?.created_at)
    return Number.isFinite(stamp) ? stamp : Number.POSITIVE_INFINITY
  }
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1]
    const current = rows[index]
    const left = createdAt(previous)
    const right = createdAt(current)
    if (left > right) return false
    if (left === right && String(previous?.id ?? '').localeCompare(String(current?.id ?? '')) > 0) return false
  }
  return true
}

/**
 * Key set and order of one panel decision row. index.js, client.js and both
 * self-tests carry this literal; a diff in the order is a cross-domain contract
 * break, so it is compared verbatim below.
 */
const DECISION_ITEM_KEYS = [
  'id',
  'kind',
  'status',
  'question',
  'blocks',
  'options',
  'recommendation',
  'default',
  'escalated',
  'ageSeconds',
  'asked_at',
]

/** The seven counts keys of the decisions section, in contract order. */
const DECISION_COUNT_KEYS = ['open', 'blocking', 'escalated', 'answered', 'withdrawn', 'superseded', 'total']

/** Text of the single reminder message an `agent/pre-step` result carries. */
function reminderText(result) {
  const messages = Array.isArray(result?.messages) ? result.messages : []
  if (messages.length === 0) return ''
  const content = Array.isArray(messages[0]?.content) ? messages[0].content : []
  return typeof content[0]?.text === 'string' ? content[0].text : ''
}

// ------------------------------------------------------------- fake context

const registeredTools = new Map()
const registeredSkills = new Map()
const routes = []
const disposers = []

const guards = []
const toolsService = {
  register(definition) {
    registeredTools.set(definition.name, definition)
    return () => registeredTools.delete(definition.name)
  },
  guard(check) {
    guards.push(check)
    return () => {
      const at = guards.indexOf(check)
      if (at >= 0) guards.splice(at, 1)
    }
  },
}

// The host `agents` registry double: `roots()` reports live top-level agents and
// `get(id)` any live agent, which is exactly what the plugin's root-session
// verdict consumes.
const liveAgents = new Map()
const rootAgentIds = new Set()
const agentsService = {
  list() {
    return [...liveAgents.values()]
  },
  roots() {
    return [...liveAgents.entries()].filter(([id]) => rootAgentIds.has(id)).map(([, agent]) => agent)
  },
  get(id) {
    return liveAgents.get(id)
  },
}

// `agent/pre-step` listener double; the plugin registers one reminder hook.
const preStepHandlers = []

const skillsService = {
  register(skill) {
    registeredSkills.set(skill.name, skill)
    return () => registeredSkills.delete(skill.name)
  },
}

const webServer = {
  register(route) {
    routes.push(route)
    return () => {
      const at = routes.indexOf(route)
      if (at >= 0) routes.splice(at, 1)
    }
  },
  getOrigin() {
    return ORIGIN
  },
}

function makeCtx({ workingDirectory, registryPaths }) {
  const services = {
    webServer,
    tools: toolsService,
    skills: skillsService,
    agents: agentsService,
    workingDirectory,
    workspaceRegistry: {
      list() {
        return registryPaths.map((path) => ({ path, title: path.split('/').pop() }))
      },
    },
  }
  return {
    get(name) {
      return services[name]
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    on(name, handler) {
      if (name !== 'agent/pre-step') return () => {}
      preStepHandlers.push(handler)
      return () => {
        const at = preStepHandlers.indexOf(handler)
        if (at >= 0) preStepHandlers.splice(at, 1)
      }
    },
  }
}

function fakeResponse(done) {
  const state = { status: 0, headers: {}, body: '' }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = { ...state.headers, ...headers }
    },
    setHeader(name, value) {
      state.headers[name] = value
    },
    end(body) {
      if (body !== undefined) state.body = String(body)
      done()
    },
    destroy() {},
    get headersSent() {
      return state.status !== 0
    },
  }
}

async function call(route, url) {
  let finish
  const finished = new Promise((settle) => {
    finish = settle
  })
  const response = fakeResponse(finish)
  const timer = setTimeout(finish, 30_000)
  route.handler({ method: 'GET', url: url ?? route.path, headers: {} }, response)
  await finished
  clearTimeout(timer)
  let json
  try {
    json = JSON.parse(response.state.body)
  } catch {
    json = undefined
  }
  return { status: response.state.status, json, raw: response.state.body }
}

// --------------------------------------------------------------- fixtures

const storeRoot = mkdtempSync(join(tmpdir(), 'project-flow-host2-store-'))
const initResult = core.initProject(storeRoot, { name: 'Host2Test', noGates: true })
// T-12：实验区默认关闭（contract.experiments.enabled=false）。本 selftest 要校验
// 实验载荷，所以像真实项目那样显式开启；写路径/检查不受开关影响。
{
  const seeded = core.loadContract(storeRoot).contract
  core.saveContract(storeRoot, { ...seeded, experiments: { ...seeded.experiments, enabled: true } })
}

const noStoreRoot = mkdtempSync(join(tmpdir(), 'project-flow-host2-nostore-'))

// --------------------------------------------------------------- apply

const session = { cwd: storeRoot }
const exec = { agent: { session } }
const ctx = makeCtx({
  workingDirectory: {
    get(received) {
      if (received !== session) throw new Error('unknown session')
      return storeRoot
    },
  },
  registryPaths: [storeRoot, noStoreRoot],
})

applyAll(ctx)

check('store fixture initialized', initResult.created.includes('.agents/flow/flow.json'), JSON.stringify(initResult))
// 路由名集合即契约：新增路由必须显式改这里，多注册一条垃圾路由同样判红。
const EXPECTED_ROUTE_PATHS = [
  '/api/project-flow/state',
  '/api/project-flow/init',
  '/api/project-flow/gate',
  '/api/project-flow/config',
  '/api/project-flow/decision/answer',
  '/api/project-flow/instruction',
  '/api/project-flow/instruction/ack',
]
const actualRoutePaths = routes.map((entry) => entry.path).sort()
const expectedRoutePaths = [...EXPECTED_ROUTE_PATHS].sort()
const missingRoutes = expectedRoutePaths.filter((entry) => actualRoutePaths.includes(entry) === false)
const unexpectedRoutes = actualRoutePaths.filter((entry) => expectedRoutePaths.includes(entry) === false)
check(
  'routes registered (name set)',
  missingRoutes.length === 0 && unexpectedRoutes.length === 0,
  `missing=${JSON.stringify(missingRoutes)} unexpected=${JSON.stringify(unexpectedRoutes)} actual=${JSON.stringify(actualRoutePaths)}`,
)
const route = routes.find((entry) => entry.path === '/api/project-flow/state')
const initRoute = routes.find((entry) => entry.path === '/api/project-flow/init')
const gateRoute = routes.find((entry) => entry.path === '/api/project-flow/gate')
const configRoute = routes.find((entry) => entry.path === '/api/project-flow/config')
const decisionRoute = routes.find((entry) => entry.path === '/api/project-flow/decision/answer')
const instructionRoute = routes.find((entry) => entry.path === '/api/project-flow/instruction')
const instructionAckRoute = routes.find((entry) => entry.path === '/api/project-flow/instruction/ack')
check('state route present', route !== undefined && route.kind === 'exact')
check('init route present', initRoute !== undefined && initRoute.kind === 'exact')
check('gate route present', gateRoute !== undefined && gateRoute.kind === 'exact')
check('config route present', configRoute !== undefined && configRoute.kind === 'exact')
check('decision route present (POST)', decisionRoute !== undefined && decisionRoute.kind === 'exact')
check('instruction route present (POST)', instructionRoute !== undefined && instructionRoute.kind === 'exact')
check('instruction ack route present (POST)', instructionAckRoute !== undefined && instructionAckRoute.kind === 'exact')

// ------------------------------------------------------------- tool surface

// D-20261130-01 hybrid 口径：13 个结构化 flow_* + 1 个透传 flow_cli = 14 条 flow_* 线。
// 下面的比较是 missing/unexpected 双向集合相等（多一条、少一条都红），不是「包含即可」。
const EXPECTED_TOOLS = ['flow_status', 'flow_exp', 'flow_task', 'flow_gate', 'flow_heartbeat', 'flow_decision', 'flow_subtask', 'flow_veto', 'flow_new', 'flow_done', 'flow_list', 'flow_memory_recall', 'flow_memory_remember', 'flow_cli', 'run_tests', 'git_read', 'edit_unit']
const actualTools = [...registeredTools.keys()].sort()
const expectedTools = [...EXPECTED_TOOLS].sort()
const missingTools = expectedTools.filter((name) => actualTools.includes(name) === false)
const unexpectedTools = actualTools.filter((name) => expectedTools.includes(name) === false)
check(
  'tools registered (name set)',
  missingTools.length === 0 && unexpectedTools.length === 0,
  `missing=${JSON.stringify(missingTools)} unexpected=${JSON.stringify(unexpectedTools)} actual=${JSON.stringify(actualTools)}`,
)
for (const name of EXPECTED_TOOLS) {
  const definition = registeredTools.get(name)
  if (check(`${name}: registered`, definition !== undefined) === false) continue
  check(`${name}: description non-empty`, typeof definition.description === 'string' && definition.description.length > 20)
  check(
    `${name}: parameters object schema`,
    definition.parameters?.type === 'object' &&
      definition.parameters.additionalProperties === false &&
      Array.isArray(definition.parameters.required),
    JSON.stringify(definition.parameters),
  )
  check(`${name}: execute is function`, typeof definition.execute === 'function')
  check(`${name}: render function`, typeof definition.output?.render === 'function')
  eq(`${name}: concurrency safety`, definition.isConcurrencySafe, name === 'flow_status')
  // render 契约（T-20261112203449）：b00f033 起 output.render 走 renderToolText——
  //   · 已登记形状 → 中文可读报告，首行「<工具名> — <摘要>」，失败态「<工具名> 失败：…」；
  //   · 未登记形状 → 逐字节稳定的 JSON 兜底（不是"一律 JSON"，也不是"随便一段字符串"）。
  // toolOutput(name) 没有 JSON 输出开关（lib/plugin/shared.mjs：render 只收 args/value），
  // 所以这里钉住文本契约本身，同时保留兜底仍是合法 JSON 且规范值 .ok 未丢。
  const textOf = (result) => {
    if (Array.isArray(result) !== true || result.length !== 1) return null
    const block = result[0]
    if (block === null || typeof block !== 'object' || block.type !== 'text') return null
    return typeof block.text === 'string' ? block.text : null
  }
  const reportOrJson = (text, toolName, expectOk) => {
    if (text === null || text.trim() === '') return false
    const trimmed = text.trimStart()
    if (trimmed.startsWith(`${toolName} —`) || trimmed.startsWith(`${toolName} 失败：`)) return true
    try {
      return JSON.parse(text).ok === expectOk
    } catch {
      return false
    }
  }

  // flow_cli 的 render 是透传专用形状（`flow_cli <command> → ok（exit 0）` /
  // `flow_cli <command> 失败：<code>`），不走 renderToolText 的「<tool> — 摘要」
  // 通用契约；这里单独钉它的两种形状，而不是把它从注册面清单里漏掉——
  // 漏掉等于对新工具不设防。若将来把 flow_cli 改成 toolOutput 统一形状，
  // 这段应删除并回落到下面的通用断言。
  if (name === 'flow_cli') {
    const cliOkText = textOf(definition.output.render({ command: 'state' }, { ok: true }))
    check(
      'flow_cli: 成功文本是透传形状',
      cliOkText !== null && cliOkText.startsWith('flow_cli state → ok'),
      cliOkText,
    )
    const cliFailText = textOf(
      definition.output.render({ command: 'state' }, { ok: false, error: { code: 'denied', message: 'selftest' } }),
    )
    check(
      'flow_cli: 失败文本是透传形状',
      cliFailText !== null && cliFailText.startsWith('flow_cli state 失败：denied'),
      cliFailText,
    )
    continue
  }

  const rendered = definition.output.render({}, { ok: true })
  const text = textOf(rendered)
  check(`${name}: render returns single text block`, text !== null)
  check(`${name}: render 文本非空`, text !== null && text.trim() !== '')
  check(
    `${name}: 成功值渲染为中文报告或合法 JSON 兜底`,
    reportOrJson(text, name, true),
    text === null ? 'no text block' : text.split('\n')[0],
  )
  // 失败形状对已登记渲染器是统一的中文报告；渲染器漏登记会在这里暴露，
  // 而不是等用户在生产里看到英文 JSON 兜底。
  const failed = definition.output.render({}, { ok: false, error: { code: 'check-failed', message: 'selftest: synthetic failure' } })
  const failedText = textOf(failed)
  check(
    `${name}: 失败值渲染为中文报告（renderToolText 稳定标记）`,
    failedText !== null && failedText.trimStart().startsWith(`${name} 失败：`),
    failedText === null ? 'no text block' : failedText.split('\n')[0],
  )
}

// The Harness tool registry enforces a JSON-Schema subset: type/oneOf/
// properties/required/additionalProperties/items/enum/const plus annotations.
// A keyword such as `minimum` would reject registration in production, so keep
// the local check in sync with that subset.
const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

function schemaIssues(schema, path, out) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    out.push(`${path} must be a schema object`)
    return out
  }
  for (const key of Object.keys(schema)) {
    if (ALLOWED_SCHEMA_KEYS.has(key) === false) out.push(`${path}.${key} is not a supported keyword`)
  }
  const type = schema.type
  if (schema.oneOf !== undefined) {
    if (Array.isArray(schema.oneOf) === false) out.push(`${path}.oneOf must be an array`)
    else schema.oneOf.forEach((entry, index) => schemaIssues(entry, `${path}.oneOf[${index}]`, out))
  } else if (typeof type !== 'string') {
    out.push(`${path}.type must be a string`)
  }
  if (schema.properties !== undefined) {
    for (const [key, child] of Object.entries(schema.properties)) schemaIssues(child, `${path}.properties.${key}`, out)
  }
  if (schema.items !== undefined) schemaIssues(schema.items, `${path}.items`, out)
  return out
}

for (const name of EXPECTED_TOOLS) {
  const definition = registeredTools.get(name)
  if (definition === undefined) continue
  const issues = [
    ...schemaIssues(definition.parameters, 'parameters', []),
    ...schemaIssues(definition.output?.schema, 'output.schema', []),
  ]
  check(`${name}: schemas inside the registry subset`, issues.length === 0, issues.join('; '))
}

const expTool = registeredTools.get('flow_exp')
const taskTool = registeredTools.get('flow_task')
const gateTool = registeredTools.get('flow_gate')
const statusTool = registeredTools.get('flow_status')
const decisionTool = registeredTools.get('flow_decision')

// H1: the decision tool is a write gate like flow_heartbeat — non-concurrent and
// on the write timeout — and its schema stays inside the registry subset.
if (check('flow_decision: registered', decisionTool !== undefined) === true) {
  eq('flow_decision: write timeout', decisionTool.timeoutMs, 30_000)
  eq('flow_decision: not concurrency safe', decisionTool.isConcurrencySafe, false)
  // D-20261130-01：update 用于改 blocks/gate 等元数据而不关闭决策，与 CLI 的 7 条命令一一对应。
  check(
    'flow_decision: action enum',
    JSON.stringify(decisionTool.parameters?.properties?.action?.enum) ===
      JSON.stringify(['ask', 'list', 'show', 'answer', 'withdraw', 'update', 'gc']),
    JSON.stringify(decisionTool.parameters?.properties?.action?.enum),
  )
  check(
    'flow_decision: only action is required',
    JSON.stringify(decisionTool.parameters?.required) === JSON.stringify(['action']),
    JSON.stringify(decisionTool.parameters?.required),
  )
  check(
    'flow_decision: description states R1/R2/R5 and the main-session rule',
    ['R1', 'R2', 'R5', 'main session', 'subagent'].every((needle) => decisionTool.description.includes(needle)),
    decisionTool.description,
  )
}

// ----------------------------------------------------------- flow_status

const statusStore = await statusTool.execute({}, exec)
eq('flow_status: store root resolved from session', statusStore.root, storeRoot)
eq('flow_status: store true', statusStore.store, true)
eq('flow_status: contract source', statusStore.contract.source, '.agents/flow/flow.json')
eq('flow_status: contract name', statusStore.contract.name, 'Host2Test')
eq('flow_status: experiments total 0', statusStore.experiments.total, 0)
check('flow_status: gate list empty', Array.isArray(statusStore.gates) && statusStore.gates.length === 0)

const statusUninitialized = await statusTool.execute({ root: noStoreRoot }, exec)
eq('flow_status: uninitialized store false', statusUninitialized.store, false)
eq('flow_status: uninitialized contract source', statusUninitialized.contract.source, 'defaults')
eq('flow_status: uninitialized experiments total 0', statusUninitialized.experiments.total, 0)
eq('flow_status: uninitialized tasks total 0', statusUninitialized.tasks.total, 0)
check('flow_status: uninitialized gates empty', Array.isArray(statusUninitialized.gates) && statusUninitialized.gates.length === 0)

// --------------------------------------------------------- flow_exp chain

// B1：core 强制 schema2 七字段，而 flow_exp add 的七旗标属 B2 的 tool 扩展；
// 这里用 core 夹具铺一条等价的 schema2 记录，tool 链继续覆盖 list/show/update/tree。
// B2 落地后把这段换回 expTool.execute({ action: 'add', ...七字段 })，覆盖面只增不减。
const createdExp = {
  experiment: core.addExperiment(storeRoot, core.loadContract(storeRoot).contract, {
    title: '竞争性信用分配能否让预测分化',
    hypothesis: '限制信用分配范围会提高分化',
    factor: 'learning',
    expected: 'c <= 1',
    scale: 'small',
    direction: '扩大信用分配跨度',
    primaryMetric: 'c',
    guardrails: ['p95_ms'],
    falsify: 'c > 1.05',
    windowDays: 7,
    stopLoss: 'p95 恶化 >10% 停止',
  }),
}
const expId = createdExp.experiment?.id
check('flow_exp add: id generated', typeof expId === 'string' && /^E-\d{8}-\d{2}$/.test(expId), expId)
eq('flow_exp add: status open', createdExp.experiment?.status, 'open')

const listedExp = await expTool.execute({ action: 'list' }, exec)
eq('flow_exp list: total 1', listedExp.total, 1)
eq('flow_exp list: items length 1', listedExp.items.length, 1)
eq('flow_exp list: store true', listedExp.store, true)

const shownExp = await expTool.execute({ action: 'show', id: expId }, exec)
eq('flow_exp show: id', shownExp.experiment?.id, expId)
eq('flow_exp show: hypothesis', shownExp.experiment?.hypothesis, '限制信用分配范围会提高分化')

const updatedExp = await expTool.execute(
  { action: 'update', id: expId, status: 'confirmed', measured: 'c=0.8', metrics: { c: 0.8 } },
  exec,
)
eq('flow_exp update: status', updatedExp.experiment?.status, 'confirmed')
eq('flow_exp update: measured', updatedExp.experiment?.measured, 'c=0.8')

const treeExp = await expTool.execute({ action: 'tree' }, exec)
check('flow_exp tree: one root', Array.isArray(treeExp.tree) && treeExp.tree.length === 1 && treeExp.tree[0].id === expId)

// -------------------------------------------------------- flow_task chain

const createdTask = await taskTool.execute(
  { action: 'add', type: 'feat', title: '工具注册', status: 'active', owner: 'agent', acceptance: ['selftest green'] },
  exec,
)
const taskId = createdTask.task?.id
check('flow_task add: id generated (timestamp)', typeof taskId === 'string' && /^T-\d{14}(?:-\d{2})?$/.test(taskId), taskId)

const listedTask = await taskTool.execute({ action: 'list' }, exec)
eq('flow_task list: total 1', listedTask.total, 1)
eq('flow_task list: active count', listedTask.counts.active, 1)

const shownTask = await taskTool.execute({ action: 'show', id: taskId }, exec)
eq('flow_task show: owner', shownTask.task?.owner, 'agent')

/* 阶段机（T-20261112151328，唯一边表）：`status: active` 的任务投影在
   queued-analysis，**不能**直跳 done。旧 selftest 直接 --status done 是过期契约，
   不是产品回归：这里先钉住"跨级写被拒"，再走合法边 queued-analysis → analyzing → done。
   （直跳若被放行，说明有人把阶段边校验摘掉了，这一条就会红。） */
let crossedStage = null
try {
  await taskTool.execute({ action: 'update', id: taskId, status: 'done', commits: ['abc1234'] }, exec)
} catch (error) {
  crossedStage = error
}
check(
  'flow_task update: queued-analysis → done 跨级被阶段机拒绝',
  crossedStage !== null && crossedStage.code === 'invalid' && /cannot move to "done"/.test(String(crossedStage.message)),
  crossedStage === null ? '跨级写竟然成功了' : crossedStage.message,
)

const analyzingTask = await taskTool.execute({ action: 'update', id: taskId, stage: 'analyzing' }, exec)
eq('flow_task update: stage 沿合法边到 analyzing', analyzingTask.task?.stage, 'analyzing')

const updatedTask = await taskTool.execute({ action: 'update', id: taskId, status: 'done', commits: ['abc1234'] }, exec)
eq('flow_task update: status', updatedTask.task?.status, 'done')
check('flow_task update: commits', Array.isArray(updatedTask.task?.commits) && updatedTask.task.commits[0] === 'abc1234')

// An active task carrying the full detail set: the panel payload must project
// notes/scope/acceptance/commits/timestamps for the active group too.
const activeDetail = await taskTool.execute(
  {
    action: 'add',
    type: 'feat',
    title: '进行中任务',
    status: 'active',
    owner: 'panel',
    notes: '展开详情可读',
    scope: { allow: ['client.js'], deny: ['lib/'] },
    acceptance: ['node --check client.js'],
    commits: ['7c64255'],
  },
  exec,
)
const activeDetailId = activeDetail.task?.id
check('flow_task add active detail: id generated', typeof activeDetailId === 'string' && activeDetailId !== taskId)

// -------------------------------------------------------- flow_gate chain

const createdGate = await gateTool.execute(
  {
    action: 'add',
    id: 'smoke',
    title: '冒烟',
    phase: 'commit',
    steps: [
      { id: 'ok', run: 'true', expect: 'exit 0', timeoutSeconds: 10 },
      { id: 'bad', run: 'false', expect: 'exit 0', timeoutSeconds: 10 },
    ],
  },
  exec,
)
eq('flow_gate add: id', createdGate.gate?.id, 'smoke')
eq('flow_gate add: steps 2', createdGate.gate?.steps.length, 2)

const runResult = await gateTool.execute({ action: 'run', id: 'smoke' }, exec)
eq('flow_gate run: overall false', runResult.run?.ok, false)
eq('flow_gate run: both steps attempted', runResult.run?.steps.length, 2)
eq('flow_gate run: first step ok', runResult.run?.steps[0]?.ok, true)
eq('flow_gate run: second step failed', runResult.run?.steps[1]?.ok, false)

const logsResult = await gateTool.execute({ action: 'logs', id: 'smoke', limit: 5 }, exec)
check('flow_gate logs: run recorded', Array.isArray(logsResult.runs) && logsResult.runs.length === 1)
eq('flow_gate logs: stored ok false', logsResult.runs?.[0]?.ok, false)

const gateList = await gateTool.execute({ action: 'list' }, exec)
eq('flow_gate list: one gate', gateList.gates?.length, 1)
check('flow_gate list: lastRun attached', gateList.gates?.[0]?.lastRun?.ok === false)

const gateShown = await gateTool.execute({ action: 'show', id: 'smoke' }, exec)
eq('flow_gate show: title', gateShown.gate?.title, '冒烟')

const gateUpdated = await gateTool.execute({ action: 'update', id: 'smoke', enabled: false }, exec)
eq('flow_gate update: enabled', gateUpdated.gate?.enabled, false)


// ---------------------------------------------- heartbeat scope (main only)

const heartbeatTool = registeredTools.get('flow_heartbeat')

/** A mock live agent: `id` plus the durable session header the verdict falls back to. */
function mockAgent(id, cwd, header = {}) {
  return { id, session: { cwd, header: { version: 4, id, createdAt: 0, isSeeded: false, ...header } } }
}
function registerRootAgent(agent) {
  liveAgents.set(agent.id, agent)
  rootAgentIds.add(agent.id)
}
function registerChildAgent(agent) {
  liveAgents.set(agent.id, agent)
}

/**
 * Drive the registered pre-step reminder hook with a synthetic decision.
 *
 * `options.decision` overrides the `next()` result so the hook's own early
 * returns can be exercised; `options.nextThrows` makes `next()` reject.
 */
async function runPreStep(agent, turn = 1, step = 1, options = {}) {
  if (preStepHandlers.length === 0) return null
  const decision = Object.hasOwn(options, 'decision') ? options.decision : { kind: 'enter', messages: [] }
  const next = async () => {
    if (options.nextThrows === true) throw new Error('next() rejected by fixture')
    return decision
  }
  return preStepHandlers[0]({ agent, step, turn }, next)
}

const hbRootAgent = mockAgent('session-hb-root', storeRoot)
registerRootAgent(hbRootAgent)
const hbRootExec = { agent: hbRootAgent }

eq('guard: one heartbeat guard registered', guards.length, 1)
// H-4: the merged reminder keeps ONE hook; a second one would make the
// host drive only the first and silently lose a section.
eq('pre-step: exactly one reminder hook', preStepHandlers.length, 1)
// T-20261111183409：这条断言必须排在 pre-step 之前——补登记会在 pre-step 里为缺失记录
// 开一条 working 心跳，之后再断言「没有心跳就拒绝」只会测到放行分支。文案也换成
// 「没有记录」那一支（pre-step 自动补登记 + CLI start），不再指向死路 update。
const rootEditReason = guards[0]?.({ name: 'edit', agent: hbRootAgent })
check(
  'guard: root without heartbeat denies edit',
  typeof rootEditReason === 'string' &&
    rootEditReason.includes('agent/pre-step') &&
    rootEditReason.includes(`flow heartbeat start --session ${hbRootAgent.id}`),
  String(rootEditReason),
)
check('guard: bash is never denied', guards[0]?.({ name: 'bash', agent: hbRootAgent }) === undefined)

const reminded = await runPreStep(hbRootAgent)
check(
  'pre-step: root session is reminded (task/decision section)',
  reminded !== null && Array.isArray(reminded.messages) && reminded.messages.length === 1 && reminded.messages[0].role === 'user',
  JSON.stringify(reminded),
)
// 自愈语义：pre-step 已把缺失的心跳补开，同一份守卫调用必须放行。
const backfilledEditReason = guards[0]?.({ name: 'edit', agent: hbRootAgent })
check(
  'guard: pre-step backfill opens the heartbeat, edit allowed',
  backfilledEditReason === undefined,
  String(backfilledEditReason),
)

// A delegated child: no reminder, no write gate, and the tool refuses to write.
const hbSubAgent = mockAgent('session-hb-sub', storeRoot, {
  origin: 'subagent',
  delegationDepth: 1,
  parentSession: hbRootAgent.id,
})
registerChildAgent(hbSubAgent)
const subExec = { agent: hbSubAgent }
const subReminder = await runPreStep(hbSubAgent)
check(
  'pre-step: subagent is not reminded',
  subReminder !== null && (subReminder.messages === undefined || subReminder.messages.length === 0),
  JSON.stringify(subReminder),
)
check('guard: subagent is never denied a write', guards[0]?.({ name: 'edit', agent: hbSubAgent }) === undefined)
const subHeartbeatFile = join(storeRoot, '.agents/heartbeat', `${hbSubAgent.id}.json`)
const refused = await throws(
  'flow_heartbeat: subagent write refused',
  () => heartbeatTool.execute({ action: 'update', last_action: '子代理不应写心跳' }, subExec),
  (message) => message.includes('main sessions') && message.includes('subagent'),
)
check('flow_heartbeat: refusal writes no file', refused && existsSync(subHeartbeatFile) === false)

// The main session starts its heartbeat: reminder and gate clear.
// task-81 ②：会话工具不再提供 start —— 生命周期归插件。这里直接调 core，
// 那正是插件在 `agent/created` 时走的同一条路。
const hbStarted = core.startHeartbeat(storeRoot, core.loadContract(storeRoot).contract, {
  session: hbRootAgent.id,
  goal: 'host heartbeat scope',
  task: taskId,
})
eq('heartbeat (core): session', hbStarted.session, hbRootAgent.id)
const hbFile = join(storeRoot, '.agents/heartbeat', `${hbRootAgent.id}.json`)
check('flow_heartbeat start: file written', existsSync(hbFile))
const afterStart = await runPreStep(hbRootAgent)
check(
  'pre-step: working heartbeat still gets the turn reminder (task/decision section)',
  afterStart !== null && Array.isArray(afterStart.messages) && afterStart.messages.length === 1,
  JSON.stringify(afterStart),
)
check(
  'pre-step: the heartbeat prompt is gone from the reminder (task-82)',
  reminderText(afterStart).includes('working 心跳') === false &&
    reminderText(afterStart).includes('flow_heartbeat start') === false,
  reminderText(afterStart),
)
check('guard: working heartbeat allows edit', guards[0]?.({ name: 'edit', agent: hbRootAgent }) === undefined)
const hbList = await heartbeatTool.execute({ action: 'list' }, hbRootExec)
eq('flow_heartbeat list: one visible heartbeat', hbList.items.length, 1)
eq('flow_heartbeat list: no hidden legacy yet', hbList.counts.hidden, 0)
const hbEnded = core.endHeartbeat(storeRoot, core.loadContract(storeRoot).contract, {
  session: hbRootAgent.id,
  note: '收尾',
})
eq('heartbeat (core): end done', hbEnded.status, 'done')

// A record left by the removed subagent automation is hidden from reads/panel.
const legacyHeartbeatFile = join(storeRoot, '.agents/heartbeat', 'session-legacy-host2.json')
writeFileSync(
  legacyHeartbeatFile,
  JSON.stringify({
    schema: 1,
    session: 'session-legacy-host2',
    agent: 'subagent',
    status: 'working',
    last_action: '子代理运行 legacy',
    updated_at: new Date().toISOString(),
  }),
)
const hiddenList = await heartbeatTool.execute({ action: 'list' }, hbRootExec)
eq('flow_heartbeat list: legacy subagent counted hidden', hiddenList.counts.hidden, 1)
check(
  'flow_heartbeat list: legacy subagent not in items',
  hiddenList.items.every((item) => item.session !== 'session-legacy-host2'),
)
const storeWithLegacy = (await call(route, `${route.path}?root=${encodeURIComponent(storeRoot)}`)).json ?? {}
check(
  'state payload: legacy subagent heartbeat hidden',
  Array.isArray(storeWithLegacy.heartbeats) && storeWithLegacy.heartbeats.every((item) => item.session !== 'session-legacy-host2'),
  JSON.stringify(storeWithLegacy.heartbeats),
)

// A linked-worktree session writes the *main* worktree ledger.
const wtMain = mkdtempSync(join(tmpdir(), 'project-flow-host2-wt-main-'))
function gitRun(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}
gitRun(wtMain, ['init', '-q'])
core.initProject(wtMain, { name: 'WorktreeMain', noGates: true })
gitRun(wtMain, ['add', '-A'])
gitRun(wtMain, [
  '-c', 'user.name=Host2',
  '-c', 'user.email=host2@example.invalid',
  '-c', 'commit.gpgsign=false',
  'commit', '-q', '--no-verify', '-m', 'init',
])
const wtDir = mkdtempSync(join(tmpdir(), 'project-flow-host2-wt-dir-'))
const wtCheckout = join(wtDir, 'checkout')
gitRun(wtMain, ['worktree', 'add', '-q', wtCheckout, '-b', 'hb-host2-wt'])
// D4：.agents 不再进 git，worktree checkout 没有本地 store；补一个 store 标记（不复制 heartbeat）。
mkdirSync(join(wtCheckout, '.agents/flow'), { recursive: true })
copyFileSync(join(wtMain, '.agents/flow/flow.json'), join(wtCheckout, '.agents/flow/flow.json'))
const wtAgent = mockAgent('session-hb-wt', wtCheckout)
registerRootAgent(wtAgent)
const wtList = await heartbeatTool.execute({ action: 'list', root: wtCheckout }, { agent: wtAgent })
eq('flow_heartbeat worktree: ledger root is the main worktree', wtList.root, wtMain)
eq('flow_heartbeat worktree: workspace reported', wtList.workspace, wtCheckout)
core.startHeartbeat(wtCheckout, core.loadContract(wtMain).contract, { session: wtAgent.id, goal: 'worktree 心跳' })
check(
  'flow_heartbeat worktree: file lands in the main ledger',
  existsSync(join(wtMain, '.agents/heartbeat', `${wtAgent.id}.json`)),
)
check(
  'flow_heartbeat worktree: nothing written under the worktree',
  existsSync(join(wtCheckout, '.agents/heartbeat', `${wtAgent.id}.json`)) === false,
)
const wtState = (await call(route, `${route.path}?root=${encodeURIComponent(wtCheckout)}`)).json ?? {}
check(
  'state payload: worktree heartbeat visible from the worktree workspace',
  Array.isArray(wtState.heartbeats) && wtState.heartbeats.some((item) => item.session === wtAgent.id),
  JSON.stringify(wtState.heartbeats),
)
check(
  'state payload: worktree section does not leak another project ledger',
  Array.isArray(wtState.heartbeats) && wtState.heartbeats.every((item) => item.session !== hbRootAgent.id),
  JSON.stringify(wtState.heartbeats),
)

// --------------------------------------------------------------- skills

const SKILL_NAMES = ['project-flow-init', 'project-flow-usage']

/** Instruction file of one bundled skill: directory layout first, flat layout second. */
function skillFileOf(name) {
  const directory = join(pkgRoot, 'skills', name, 'SKILL.md')
  if (existsSync(directory)) return directory
  const flat = join(pkgRoot, 'skills', `${name}.md`)
  return existsSync(flat) ? flat : undefined
}

const skillFiles = SKILL_NAMES.filter((name) => skillFileOf(name) !== undefined)
for (const name of skillFiles) {
  const skill = registeredSkills.get(name)
  if (check(`skills: ${name} registered`, skill !== undefined) === false) continue
  eq(`skills: ${name} name`, skill.name, name)
  check(`skills: ${name} content non-empty`, typeof skill.content === 'string' && skill.content.trim().length > 0)
  check(`skills: ${name} description`, typeof skill.description === 'string' && skill.description.length > 0)
  check(`skills: ${name} whenToUse`, typeof skill.whenToUse === 'string' && skill.whenToUse.length > 0)
  /* The registry's loaded-definition validation rejects a non-string source. */
  eq(`skills: ${name} source`, skill.source, 'bundled')
}

if (skillFiles.length < SKILL_NAMES.length) {
  console.log(
    `SKIP skills files missing for: ${SKILL_NAMES.filter((name) => !skillFiles.includes(name)).join(', ')} — warning expected in payload`,
  )
}

// -------------------------------------------------------- HTTP store payload

// Two drafts with fixed on-disk timestamps: the payload must surface them in FIFO
// order (oldest `created_at` first), fill a missing owner with an empty string and
// carry the whole (bounded) detail set of the newer one.
const olderDraft = await taskTool.execute({ action: 'add', type: 'feat', title: '草稿旧', status: 'draft', owner: 'alice' }, exec)
const newerDraft = await taskTool.execute({ action: 'add', type: 'feat', title: '草稿新', status: 'draft' }, exec)
const newerDraftDetail = await taskTool.execute(
  {
    action: 'update',
    id: newerDraft.task?.id,
    notes: '备注'.repeat(300),
    scope: {
      allow: Array.from({ length: 12 }, (_, index) => `src/allow-${index}.js`),
      deny: ['lib/', 'bin/'],
    },
    acceptance: Array.from({ length: 12 }, (_, index) => `acceptance step ${index}`),
    commits: Array.from({ length: 12 }, (_, index) => `abc${String(index).padStart(4, '0')}`),
  },
  exec,
)
for (const [task, stamp] of [
  [olderDraft.task, '2026-10-28T09:00:00+08:00'],
  [newerDraftDetail.task, '2026-10-28T11:00:00+08:00'],
]) {
  writeFileSync(join(storeRoot, '.agents', 'tasks', `${task.id}.json`), JSON.stringify({ ...task, updated_at: stamp }))
}

// 工单投影夹具（90086d8）：active 卡一条已关闭工单 → 行 16 键；done 卡手工补工单 →
// recentDone 行 dispatch 后追加 gate。draft 卡不挂工单，保持 15 键。
const panelContract = core.loadContract(storeRoot).contract
core.queueDispatch(storeRoot, panelContract, activeDetailId, { agent: 'analyzer', role: 'analyzer' })
core.ackDispatch(storeRoot, panelContract, activeDetailId, { agent: 'analyzer', session: 'selftest-active-child' })
core.closeDispatch(storeRoot, panelContract, activeDetailId, { outcome: 'ok', reason: 'selftest fixture' })
const doneRecord = core.getTask(storeRoot, panelContract, taskId)
writeFileSync(
  join(storeRoot, '.agents', 'tasks', `${taskId}.json`),
  JSON.stringify({
    ...doneRecord,
    dispatch: {
      id: `D-${taskId}-r1-a1`,
      createdAt: '2026-10-28T10:00:00+08:00',
      expiresAt: '2026-10-28T10:10:00+08:00',
      requester: 'session-selftest',
      agent: 'reviewer',
      role: 'reviewer',
      round: 1,
      attempt: 1,
      ackedAt: '2026-10-28T10:00:01+08:00',
      closedAt: '2026-10-28T10:05:00+08:00',
      outcome: 'ok',
      reason: 'selftest fixture',
    },
  }),
)

const storeRes = await call(route, `${route.path}?root=${encodeURIComponent(storeRoot)}`)
const store = storeRes.json ?? {}
eq('store payload: 200', storeRes.status, 200)
eq('store payload: ok', store.ok, true)
eq('store payload: contract source', store.contract?.source, '.agents/flow/flow.json')
eq('store payload: contract schema', store.contract?.schema, 2)
eq('store payload: contract name', store.contract?.name, 'Host2Test')
eq('store payload: experiments source', store.experiments?.source, 'store')
eq('store payload: experiments total', store.experiments?.total, 1)
eq('store payload: counts confirmed', store.experiments?.counts?.confirmed, 1)
eq('store payload: items length', store.experiments?.items?.length, 1)
check('store payload: tree array with children', Array.isArray(store.experiments?.tree) && store.experiments.tree[0]?.id === expId && Array.isArray(store.experiments.tree[0].children))
check('store payload: groups empty', Array.isArray(store.experiments?.groups) && store.experiments.groups.length === 0)
eq('store payload: tasks total', store.tasks?.total, 4)
eq('store payload: tasks counts active', store.tasks?.counts?.active, 1)
eq('store payload: tasks counts done', store.tasks?.counts?.done, 1)
eq('store payload: tasks counts draft', store.tasks?.counts?.draft, 2)
check(
  'store payload: tasks current is the queue head',
  store.tasks?.current === activeDetailId,
  JSON.stringify(store.tasks?.current),
)
check('store payload: tasks active array', Array.isArray(store.tasks?.active) && store.tasks.active.length === 1)
check('store payload: tasks recentDone array', Array.isArray(store.tasks?.recentDone) && store.tasks.recentDone[0]?.id === taskId)
check(
  'store payload: tasks draft array length',
  Array.isArray(store.tasks?.draft) && store.tasks.draft.length === 2,
  JSON.stringify(store.tasks?.draft),
)
check('store payload: tasks draft FIFO order', draftRowsAsc(store.tasks?.draft), JSON.stringify(store.tasks?.draft))
eq('store payload: tasks draft[0] is oldest', store.tasks?.draft?.[0]?.id, olderDraft.task?.id)
eq('store payload: tasks draft[1] is newest', store.tasks?.draft?.[1]?.id, newerDraft.task?.id)
const olderDraftRow = store.tasks?.draft?.find((row) => row.id === olderDraft.task?.id) ?? {}
const newerDraftRow = store.tasks?.draft?.find((row) => row.id === newerDraft.task?.id) ?? {}
eq('store payload: tasks draft missing owner empty', newerDraftRow.owner, '')
eq('store payload: tasks draft owner kept', olderDraftRow.owner, 'alice')
eq('store payload: tasks draft updated_at kept', olderDraftRow.updated_at, '2026-10-28T09:00:00+08:00')

// ---- three row groups carry bounded detail fields -------------------------
check(
  'store payload: active/draft/recentDone row shapes',
  store.tasks?.active?.every((row) => taskRowOk(row, { dispatch: true })) &&
    store.tasks?.draft?.every((row) => taskRowOk(row, { dispatch: false })) &&
    store.tasks?.recentDone?.every((row) => taskRowOk(row, { gate: true, dispatch: true })),
  JSON.stringify({ active: store.tasks?.active, draft: store.tasks?.draft, recentDone: store.tasks?.recentDone }),
)
// T-20261118130000：行键断言不再写死数量/位置，一律从 TASK_ROW_KEYS（同源常量）派生；
// 以后新增行键只维护 TASK_ROW_KEYS 一处，这里自动跟随，并额外要求 4 个派生状态键在场。
const DERIVED_ROW_KEYS = ['derivedStage', 'stageConflict', 'stageSource', 'stageEvidence']
const expectedRowKeys = (extras = []) => [...TASK_ROW_KEYS, ...extras]
const derivedKeysPresent = (keys) => DERIVED_ROW_KEYS.every((key) => keys.includes(key))
const activeKeys = Object.keys(store.tasks?.active?.[0] ?? {})
check(
  'store payload: active row keys = TASK_ROW_KEYS + dispatch last',
  activeKeys.join(',') === expectedRowKeys(['dispatch']).join(',') && derivedKeysPresent(activeKeys),
  JSON.stringify({ expected: expectedRowKeys(['dispatch']), actual: activeKeys }),
)
const draftKeys = Object.keys(store.tasks?.draft?.[0] ?? {})
check(
  'store payload: draft row keys = TASK_ROW_KEYS without dispatch',
  draftKeys.join(',') === expectedRowKeys().join(',') &&
    derivedKeysPresent(draftKeys) &&
    Object.hasOwn(store.tasks?.draft?.[0] ?? {}, 'dispatch') === false,
  JSON.stringify({ expected: expectedRowKeys(), actual: draftKeys }),
)
const doneKeys = Object.keys(store.tasks?.recentDone?.[0] ?? {})
check(
  'store payload: recentDone appends dispatch then gate after TASK_ROW_KEYS',
  doneKeys.join(',') === expectedRowKeys(['dispatch', 'gate']).join(',') &&
    derivedKeysPresent(doneKeys) &&
    doneKeys.at(-2) === 'dispatch' &&
    doneKeys.at(-1) === 'gate',
  JSON.stringify({ expected: expectedRowKeys(['dispatch', 'gate']), actual: doneKeys }),
)

const activeRow = store.tasks?.active?.[0] ?? {}
// P2-1：type 必须是**记录自己的 type**，不是别的字符串字段（M1 = clip(record.title)
// 曾让四门禁全绿逃逸）。夹具由 flow_task add 以 type:'feat' 建，title 与 type 不同值；
// 两种不同 type 的分布夹具在 test/t-20261104-07-archive-panel.test.mjs 的 P2-1 用例里。
eq('store payload: active type projected', activeRow.type, 'feat')
check(
  'store payload: active type distinct from title/status',
  activeRow.type !== activeRow.title && activeRow.type !== activeRow.status && activeRow.type !== activeRow.id,
  JSON.stringify({ type: activeRow.type, title: activeRow.title, status: activeRow.status, id: activeRow.id }),
)
eq('store payload: active notes projected', activeRow.notes, '展开详情可读')
check(
  'store payload: active scope projected',
  JSON.stringify(activeRow.scope) === JSON.stringify({ allow: ['client.js'], deny: ['lib/'] }),
  JSON.stringify(activeRow.scope),
)
check(
  'store payload: active acceptance projected',
  JSON.stringify(activeRow.acceptance) === JSON.stringify(['node --check client.js']),
  JSON.stringify(activeRow.acceptance),
)
check('store payload: active commits projected', JSON.stringify(activeRow.commits) === JSON.stringify(['7c64255']))
check('store payload: active created_at projected', typeof activeRow.created_at === 'string' && activeRow.created_at.length > 0)
eq('store payload: active status projected', activeRow.status, 'active')

const doneRow = store.tasks?.recentDone?.[0] ?? {}
// P2-1：同上——recentDone 行也必须投影记录自己的 type（该夹具由 flow_task add 以 feat 建）。
eq('store payload: done type projected', doneRow.type, 'feat')
check(
  'store payload: done type distinct from title/status',
  doneRow.type !== doneRow.title && doneRow.type !== doneRow.status && doneRow.type !== doneRow.id,
  JSON.stringify({ type: doneRow.type, title: doneRow.title, status: doneRow.status, id: doneRow.id }),
)
eq('store payload: done notes empty', doneRow.notes, '')
check(
  'store payload: done scope empty',
  JSON.stringify(doneRow.scope) === JSON.stringify({ allow: [], deny: [] }),
  JSON.stringify(doneRow.scope),
)
check(
  'store payload: done acceptance projected',
  JSON.stringify(doneRow.acceptance) === JSON.stringify(['selftest green']),
  JSON.stringify(doneRow.acceptance),
)
check('store payload: done commits projected', JSON.stringify(doneRow.commits) === JSON.stringify(['abc1234']))
check('store payload: done created_at projected', typeof doneRow.created_at === 'string' && doneRow.created_at.length > 0)
check('store payload: done gate null without checkpoints', doneRow.gate === null)

// The newer draft is long on purpose: the row must stay bounded.
const detailedDraft = store.tasks?.draft?.find((row) => row.id === newerDraft.task?.id) ?? {}
// P2-1：draft 行同样要投影记录自己的 type（大字段夹具最容易在裁剪时串字段）。
eq('store payload: draft type projected', detailedDraft.type, 'feat')
check(
  'store payload: draft type distinct from title/status',
  detailedDraft.type !== detailedDraft.title && detailedDraft.type !== detailedDraft.status && detailedDraft.type !== detailedDraft.id,
  JSON.stringify({ type: detailedDraft.type, title: detailedDraft.title, status: detailedDraft.status, id: detailedDraft.id }),
)
eq('store payload: draft notes clipped', detailedDraft.notes?.length, 400)
eq('store payload: draft scope.allow capped', detailedDraft.scope?.allow?.length, 10)
check(
  'store payload: draft scope.deny projected',
  JSON.stringify(detailedDraft.scope?.deny) === JSON.stringify(['lib/', 'bin/']),
  JSON.stringify(detailedDraft.scope?.deny),
)
eq('store payload: draft acceptance capped', detailedDraft.acceptance?.length, 10)
eq('store payload: draft commits capped', detailedDraft.commits?.length, 10)
check('store payload: draft created_at projected', typeof detailedDraft.created_at === 'string' && detailedDraft.created_at.length > 0)

// Empty detail fields degrade to '' / [] instead of disappearing.
const emptyDraft = store.tasks?.draft?.find((row) => row.id === olderDraft.task?.id) ?? {}
eq('store payload: bare draft notes empty', emptyDraft.notes, '')
check(
  'store payload: bare draft scope empty',
  JSON.stringify(emptyDraft.scope) === JSON.stringify({ allow: [], deny: [] }),
  JSON.stringify(emptyDraft.scope),
)
check('store payload: bare draft acceptance empty', Array.isArray(emptyDraft.acceptance) && emptyDraft.acceptance.length === 0)
check('store payload: bare draft commits empty', Array.isArray(emptyDraft.commits) && emptyDraft.commits.length === 0)
check('store payload: bare draft created_at present', typeof emptyDraft.created_at === 'string' && emptyDraft.created_at.length > 0)
check('store payload: gates array', Array.isArray(store.gates) && store.gates.length === 1)
eq('store payload: gate lastRun ok false', store.gates?.[0]?.lastRun?.ok, false)
check('store payload: gate lastRun steps present', Array.isArray(store.gates?.[0]?.lastRun?.steps))
check(
  'store payload: legacy gate/runs gone; team is the P3a summary',
  store.gate === undefined &&
    store.runs === undefined &&
    store.team !== null &&
    typeof store.team === 'object' &&
    typeof store.team.available === 'boolean' &&
    Number.isInteger(store.team.members) &&
    Number.isInteger(store.team.tasks) &&
    Number.isInteger(store.team.linked) &&
    Number.isInteger(store.team.missing) &&
    Number.isInteger(store.team.orphaned)
)
if (skillFiles.length < SKILL_NAMES.length) {
  check(
    'store payload: missing-skill warning surfaced',
    Array.isArray(store.warnings) &&
      store.warnings.some((line) => typeof line === 'string' && line.includes('skills:') && line.includes('not found')),
    JSON.stringify(store.warnings),
  )
}

// ------------------------------------------------ uninitialized workspace

const noStoreRes = await call(route, `${route.path}?root=${encodeURIComponent(noStoreRoot)}`)
const noStore = noStoreRes.json ?? {}
eq('uninitialized payload: 200', noStoreRes.status, 200)
eq('uninitialized payload: ok false', noStore.ok, false)
eq('uninitialized payload: not-initialized', noStore.error?.code, 'not-initialized')
check(
  'uninitialized payload: no ledger sections',
  noStore.experiments === undefined && noStore.tasks === undefined && noStore.gates === undefined && noStore.heartbeats === undefined,
)
check(
  'uninitialized payload: no legacy/runs/gate/team fields',
  noStore.runs === undefined && noStore.gate === undefined && noStore.team === undefined,
)

// -------------------------------------------------- draft cap (MAX_DRAFT_TASKS)

// 55 drafts are a FIFO queue: the payload keeps the oldest 50 (queue head first)
// and drops the 5 newest, never the whole ledger.
const capRoot = mkdtempSync(join(tmpdir(), 'project-flow-host2-cap-'))
core.initProject(capRoot, { name: 'CapTest', noGates: true })
const capContract = core.loadContract(capRoot).contract
const capIds = []
for (let index = 0; index < 55; index += 1) {
  const record = core.addTask(capRoot, capContract, {
    title: `草稿 ${index}`,
    type: 'chore',
    status: 'draft',
    owner: 'cap',
    updated_at: `2026-10-30T00:00:${String(index).padStart(2, '0')}+08:00`,
  })
  capIds.push(record.id)
}
const capState = (await call(route, `${route.path}?root=${encodeURIComponent(capRoot)}`)).json ?? {}
check(
  'draft cap: 55 drafts capped to 50',
  Array.isArray(capState.tasks?.draft) && capState.tasks.draft.length === 50,
  JSON.stringify(capState.tasks?.draft?.length),
)
eq('draft cap: oldest kept first', capState.tasks?.draft?.[0]?.id, capIds[0])
eq('draft cap: kept through the 50th oldest', capState.tasks?.draft?.[49]?.id, capIds[49])
check(
  'draft cap: the five newest drafts are dropped',
  capIds.slice(50).every((id) => capState.tasks.draft.some((row) => row.id === id) === false),
  JSON.stringify(capState.tasks?.draft?.map((row) => row.id).slice(-3)),
)
eq('draft cap: total still counts every task', capState.tasks?.total, 55)

// ----------------------------------------- malicious manifest: containment
//
// A store contract must not point the panel at a file outside its own project
// root. Every sentinel below lives in its own /tmp directory and uses text that
// never appears in a path, so a hit proves the content was leaked.

const secretRoot = mkdtempSync(join(tmpdir(), 'project-flow-host2-secret-'))
const CURRENT_SECRET = 'TOP-SECRET-HOST2-CURRENT'
const GATE_SECRET = 'TOP-SECRET-HOST2-GATE'
const RUN_SECRET = 'TOP-SECRET-HOST2-RUN'

const secretCurrentFile = join(secretRoot, 'current')
writeFileSync(secretCurrentFile, `${CURRENT_SECRET}\n`)
const secretGateFile = join(secretRoot, 'gate.log')
writeFileSync(secretGateFile, `${GATE_SECRET}\n`)
const secretRunDir = join(secretRoot, 'runs')
mkdirSync(secretRunDir, { recursive: true })
writeFileSync(join(secretRunDir, 'run.log'), `${RUN_SECRET}\n`)

const evilStoreRoot = mkdtempSync(join(tmpdir(), 'project-flow-host2-evil-store-'))
mkdirSync(join(evilStoreRoot, '.agents', 'flow'), { recursive: true })
writeFileSync(
  join(evilStoreRoot, '.agents', 'flow', 'flow.json'),
  JSON.stringify({
    schema: 2,
    name: 'EvilStore',
    tasks: { source: 'json', current: secretCurrentFile },
    // Removed legacy sections are tolerated as unknown contract keys but never read.
    gate: { log: secretGateFile },
    runs: { dirs: [secretRunDir] },
  }),
)

function hasWarning(payload, needle) {
  const warnings = Array.isArray(payload?.warnings) ? payload.warnings : []
  return warnings.some((line) => typeof line === 'string' && line.includes(needle))
}

const evilStore = (await call(route, `${route.path}?root=${encodeURIComponent(evilStoreRoot)}`)).json ?? {}
eq('evil store: payload ok', evilStore.ok, true)
eq('evil store: tasks.current null', evilStore.tasks?.current, null)
check('evil store: tasks.current warning', hasWarning(evilStore, 'manifest-path-rejected: tasks.current:'), JSON.stringify(evilStore.warnings))
check('evil store: removed gate/runs sections are not projected', evilStore.gate === undefined && evilStore.runs === undefined)
check(
  'evil store: no sentinel content in payload',
  [GATE_SECRET, RUN_SECRET, CURRENT_SECRET].every((secret) => JSON.stringify(evilStore).includes(secret) === false),
)

// ------------------------------------------------ flow_decision (H2 … H6)
//
// A dedicated store: the decisions below must not depend on the task and
// experiment fixtures the panel-payload assertions already pinned.

const decRoot = mkdtempSync(join(tmpdir(), 'project-flow-host2-dec-'))
core.initProject(decRoot, { name: 'DecisionTest', noGates: true })
const decAgent = mockAgent('session-dec-root', decRoot)
registerRootAgent(decAgent)
const decExec = { agent: decAgent }
const decTask = await taskTool.execute(
  { action: 'add', type: 'feat', root: decRoot, title: '决策阻塞任务', status: 'active', owner: decAgent.id },
  decExec,
)
const decTaskId = decTask.task?.id
const decHeartbeat = {
  heartbeat: core.startHeartbeat(decRoot, core.loadContract(decRoot).contract, {
    session: decAgent.id,
    goal: '决策工具测试',
    task: decTaskId,
  }),
}
const decTurn = decHeartbeat.heartbeat?.turn
const decisionsDir = join(decRoot, '.agents', 'decisions')
check('decision fixture: heartbeat turn recorded', Number.isInteger(decTurn), JSON.stringify(decHeartbeat))

// H2: an approval asked without a recommendation recommends approve, and the
// record carries this session plus its heartbeat turn as provenance.
const approvalAsk = {
  action: 'ask',
  root: decRoot,
  kind: 'approval',
  question: '是否允许 T-23 的 payload 增加 decisions 节？',
  rationale: '面板需要显示待决策项，写入门控也已就位',
  blocks: [decTaskId],
  affects: ['index.js'],
}
const askedApproval = await decisionTool.execute(approvalAsk, decExec)
eq('flow_decision ask: created', askedApproval.created, true)
eq('flow_decision ask: approval default recommendation', askedApproval.decision?.recommendation, 'approve')
eq('flow_decision ask: status open', askedApproval.decision?.status, 'open')
eq('flow_decision ask: asked_session is the main session', askedApproval.decision?.asked_session, decAgent.id)
eq('flow_decision ask: asked_turn is the heartbeat turn', askedApproval.decision?.asked_turn, decTurn)
check(
  'flow_decision ask: blocks/affects recorded',
  JSON.stringify(askedApproval.decision?.blocks) === JSON.stringify([decTaskId]) &&
    JSON.stringify(askedApproval.decision?.affects) === JSON.stringify(['index.js']),
  JSON.stringify({ blocks: askedApproval.decision?.blocks, affects: askedApproval.decision?.affects }),
)

// H3: the same question reuses the open record (fingerprint dedupe, no new file).
const filesBeforeRepeat = readdirSync(decisionsDir).length
const repeatedAsk = await decisionTool.execute(approvalAsk, decExec)
eq('flow_decision ask repeat: created false', repeatedAsk.created, false)
eq('flow_decision ask repeat: same id', repeatedAsk.decision?.id, askedApproval.decision?.id)
eq('flow_decision ask repeat: no new decisions file', readdirSync(decisionsDir).length, filesBeforeRepeat)

// H4: answer closes the record; a second answer on a terminal record is refused.
const answeredDecision = await decisionTool.execute(
  { action: 'answer', root: decRoot, id: askedApproval.decision?.id, choice: 'approve', note: '同意' },
  decExec,
)
eq('flow_decision answer: status answered', answeredDecision.decision?.status, 'answered')
eq('flow_decision answer: choice recorded', answeredDecision.decision?.answer?.choice, 'approve')
await throws(
  'flow_decision answer: answering twice is refused',
  () => decisionTool.execute({ action: 'answer', root: decRoot, id: askedApproval.decision?.id, choice: 'reject' }, decExec),
  (message) => message.includes('answered'),
)

// H5: withdraw requires a reason; gc reports without deleting on dryRun.
const askedChoice = await decisionTool.execute(
  {
    action: 'ask',
    root: decRoot,
    kind: 'choice',
    question: 'payload 的 decisions 节用哪种投影？',
    rationale: '两种投影的键集不同',
    // core requires a recommendation for kind=choice (it validates the id
    // against the option list); the tool only defaults it for approvals.
    recommendation: 'fixed',
    options: [
      { id: 'fixed', label: '固定 11 键', impact: '面板与 selftest 共用一份字面数组' },
      { id: 'raw', label: '原样透传', impact: '面板需要自己兜底' },
    ],
  },
  decExec,
)
eq('flow_decision ask choice: created', askedChoice.created, true)
eq('flow_decision ask choice: recommendation recorded', askedChoice.decision?.recommendation, 'fixed')
// The reason is required by core; asking again here keeps the record open.
await throws(
  'flow_decision withdraw: reason is required',
  () => decisionTool.execute({ action: 'withdraw', root: decRoot, id: askedChoice.decision?.id, reason: '' }, decExec),
  (message) => message.includes('reason'),
)
const withdrawnDecision = await decisionTool.execute(
  { action: 'withdraw', root: decRoot, id: askedChoice.decision?.id, reason: '任务书已固定投影' },
  decExec,
)
eq('flow_decision withdraw: status withdrawn', withdrawnDecision.decision?.status, 'withdrawn')
eq('flow_decision withdraw: reason recorded', withdrawnDecision.decision?.withdraw?.reason, '任务书已固定投影')
const gcDryRun = await decisionTool.execute({ action: 'gc', root: decRoot, dryRun: true }, decExec)
eq('flow_decision gc: dryRun echoed', gcDryRun.dryRun, true)
check('flow_decision gc: removed is an array', Array.isArray(gcDryRun.removed), JSON.stringify(gcDryRun))
check('flow_decision gc: kept is a number', typeof gcDryRun.kept === 'number', JSON.stringify(gcDryRun))

// H6: a subagent may read the ledger but never writes it.
const decSubAgent = mockAgent('session-dec-sub', decRoot, {
  origin: 'subagent',
  delegationDepth: 1,
  parentSession: decAgent.id,
})
registerChildAgent(decSubAgent)
const decSubExec = { agent: decSubAgent }
// 子代理可以 propose（ask），记录 asked_session=子代理；关闭仍由主会话/用户。
const subAsked = await decisionTool.execute(
  { action: 'ask', kind: 'approval', question: '子代理提议：是否允许该变更？', rationale: '子代理需要用户裁决' },
  decSubExec,
)
check('flow_decision ask: subagent proposal accepted', typeof subAsked.decision?.id === 'string' && /^D-/.test(subAsked.decision.id), JSON.stringify(subAsked))
eq('flow_decision ask: subagent asked_session', subAsked.decision?.asked_session, decSubAgent.id)
eq('flow_decision ask: subagent proposal status open', subAsked.decision?.status, 'open')
for (const writeArgs of [
  { action: 'answer', id: subAsked.decision?.id, choice: 'approve' },
  { action: 'withdraw', id: subAsked.decision?.id, reason: '子代理不应撤回' },
  { action: 'gc', dryRun: true },
]) {
  await throws(
    `flow_decision ${writeArgs.action}: subagent refused`,
    () => decisionTool.execute({ ...writeArgs, root: decRoot }, decSubExec),
    (message) => message.includes('main session') && message.includes('flow_decision ask'),
  )
}
const subDecisionList = await decisionTool.execute({ action: 'list', root: decRoot }, decSubExec)
check(
  'flow_decision list: subagent allowed',
  Array.isArray(subDecisionList.items) && JSON.stringify(Object.keys(subDecisionList.counts ?? {})) === JSON.stringify(DECISION_COUNT_KEYS),
  JSON.stringify(subDecisionList.counts),
)
const subDecisionShow = await decisionTool.execute(
  { action: 'show', root: decRoot, id: askedApproval.decision?.id },
  decSubExec,
)
eq('flow_decision show: subagent allowed', subDecisionShow.decision?.id, askedApproval.decision?.id)

// ------------------------ per-turn reminder: current task + decisions
//
// H7-H12: ONE message, ONE text block, the current-task section first and the
// decision section second. The heartbeat section was removed by task-82 (its
// lifecycle belongs to the plugin now). Fixtures go through lib/core.mjs so
// asked_turn and asked_at are exact; ordering itself is core's job and must not
// be redone here.

let reminderSeq = 0

function reminderRoot(label) {
  const root = mkdtempSync(join(tmpdir(), `project-flow-host2-${label}-`))
  core.initProject(root, { name: label, noGates: true })
  return root
}

function askFixture(root, agent, extra = {}) {
  reminderSeq += 1
  const contract = core.loadContract(root).contract
  return core.addDecision(root, contract, {
    kind: 'approval',
    question: `待决问题 ${reminderSeq}`,
    rationale: '提醒测试',
    recommendation: 'approve',
    asked_session: agent.id,
    ...extra,
  }).decision
}

// H7: no heartbeat + one open decision → both sections in one text block.
const reminderRoot7 = reminderRoot('rem-merged')
const reminderAgent7 = mockAgent('session-dec-rem7', reminderRoot7)
registerRootAgent(reminderAgent7)
const reminderItem7 = askFixture(reminderRoot7, reminderAgent7)
const mergedReminder = await runPreStep(reminderAgent7)
const mergedText = reminderText(mergedReminder)
eq('H7 merged reminder: one message', Array.isArray(mergedReminder?.messages) ? mergedReminder.messages.length : -1, 1)
eq('H7 merged reminder: one text block', Array.isArray(mergedReminder?.messages?.[0]?.content) ? mergedReminder.messages[0].content.length : -1, 1)
for (const needle of ['【project-flow】', reminderItem7.id, '待决策', '当前无未完成任务', '不要按推荐自行决定']) {
  check(`H7 merged reminder: text carries ${needle}`, mergedText.includes(needle), mergedText)
}
check(
  'H7 merged reminder: the current-task section comes first',
  mergedText.indexOf('当前无未完成任务') < mergedText.indexOf('待决策'),
  mergedText,
)
check('H7 merged reminder: first turn lists the whole ledger', mergedText.includes('新会话第一步'), mergedText)

// H8: working heartbeat + open decision → the decision section still appears,
// the heartbeat section does not (the two gates are independent).
const reminderExec7 = { agent: reminderAgent7 }
core.startHeartbeat(reminderRoot7, core.loadContract(reminderRoot7).contract, {
  session: reminderAgent7.id,
  goal: '心跳工作中',
})
const workingReminder = await runPreStep(reminderAgent7, 2)
const workingText = reminderText(workingReminder)
eq('H8 working heartbeat: one message', Array.isArray(workingReminder?.messages) ? workingReminder.messages.length : -1, 1)
check('H8 working heartbeat: decision section kept', workingText.includes(reminderItem7.id) && workingText.includes('待决策'), workingText)
check('H8 working heartbeat: heartbeat section absent', workingText.includes('working 心跳') === false, workingText)

// H10: no open decision → the C section (how to submit) must appear.
const reminderRoot10 = reminderRoot('rem-no-decision')
const reminderAgent10 = mockAgent('session-dec-rem10', reminderRoot10)
registerRootAgent(reminderAgent10)
const noDecisionText = reminderText(await runPreStep(reminderAgent10))
check('H10 no decision: the submit hint appears', noDecisionText.includes('无待决策') && noDecisionText.includes('flow_decision ask'), JSON.stringify(noDecisionText))
check('H10 no decision: no decision section', noDecisionText.includes('待决策 1 条') === false, JSON.stringify(noDecisionText))
check('H10 no decision: no heartbeat prompt', noDecisionText.includes('working 心跳') === false, JSON.stringify(noDecisionText))

// H11: the first turn lists every open item, later turns cap at
// DECISION_REMIND_MAX and say how many are hidden.
const reminderRoot11 = reminderRoot('rem-four')
const reminderAgent11 = mockAgent('session-dec-rem11', reminderRoot11)
registerRootAgent(reminderAgent11)
const fourIds = []
for (let index = 0; index < 4; index += 1) fourIds.push(askFixture(reminderRoot11, reminderAgent11, { asked_turn: 1 }).id)
const firstTurnText = reminderText(await runPreStep(reminderAgent11, 1))
check(
  'H11 first turn: all four decisions listed',
  fourIds.every((id) => firstTurnText.includes(id)),
  firstTurnText,
)
const limitedTurnText = reminderText(await runPreStep(reminderAgent11, 2))
eq(
  'H11 limited turn: three decisions listed',
  fourIds.filter((id) => limitedTurnText.includes(id)).length,
  3,
)
check('H11 limited turn: remaining hint', limitedTurnText.includes('另有 1 条决策'), limitedTurnText)

// H12: an item asked by this session 3 turns ago is escalated, carries ⚠ and is
// ordered first by core.
const reminderRoot12 = reminderRoot('rem-escalated')
const reminderAgent12 = mockAgent('session-dec-rem12', reminderRoot12)
registerRootAgent(reminderAgent12)
const escalatedItem = askFixture(reminderRoot12, reminderAgent12, { asked_turn: 1, question: '早已挂起的决策' })
const calmItem = askFixture(reminderRoot12, reminderAgent12, { asked_turn: 3, question: '刚刚提出的决策' })
const escalatedText = reminderText(await runPreStep(reminderAgent12, 4))
const escalatedLines = escalatedText.split('\n')
const escalatedLine = escalatedLines.findIndex((line) => line.includes(escalatedItem.id))
const calmLine = escalatedLines.findIndex((line) => line.includes(calmItem.id))
check(
  'H12 escalated: the aged item carries the warning',
  escalatedLine >= 0 && escalatedLines[escalatedLine].startsWith('- ⚠ '),
  escalatedText,
)
check(
  'H12 escalated: the aged item is ordered first',
  escalatedLine >= 0 && calmLine >= 0 && escalatedLine < calmLine,
  JSON.stringify({ escalatedLine, calmLine, text: escalatedText }),
)

// H13 is the existing "pre-step: subagent is not reminded" assertion above.

// ------------------------- pre-step early returns (H17-H19), task-34
//
// The hook in `index.js` has three early returns that no fixture used to reach:
//   (1) `decision.kind !== 'enter'`  -> return the decision untouched
//   (2) `step !== 0 && step !== 1`   -> only the first step of a turn reminds
//   (3) the handler's own `catch`    -> a throwing decision must never escape
// Each fixture needs a session that WOULD be reminded, so that a passing
// "no reminder" proves the branch ran and not just an uninteresting session.
// The probes below are what make that distinction: only the branch under test
// explains the observed result.

/** A root session with a pending decision: this is the configuration the hook DOES remind for. */
function remindableAgent(label, id) {
  const root = reminderRoot(label)
  const agent = mockAgent(id, root)
  registerRootAgent(agent)
  const item = askFixture(root, agent, { asked_turn: 1 })
  return { agent, item, root }
}

// --- H17: a non-`enter` decision is returned untouched ---------------------
{
  const { agent, item } = remindableAgent('early-nonenter', 'session-early-nonenter')
  // Baseline probe: same session, step 1, `enter` -> the hook DOES remind.
  // Without this the negative assertion below would also pass for a broken hook.
  const baseline = await runPreStep(agent, 1, 1)
  check(
    'H17 baseline: the same session IS reminded on an enter decision',
    reminderText(baseline).includes(item.id),
    JSON.stringify(reminderText(baseline)),
  )
  const blocked = { kind: 'block', messages: [] }
  const result = await runPreStep(agent, 1, 1, { decision: blocked })
  check(
    'H17 non-enter: decision.kind!==enter returns the decision with no reminder added',
    result === blocked && Array.isArray(result.messages) && result.messages.length === 0,
    JSON.stringify(result),
  )
  check(
    'H17 non-enter: identity is preserved, not a copy',
    result === blocked,
    result === blocked ? 'same reference' : 'hook built a new object',
  )
}

// --- H18: only step 0 and step 1 of a turn may remind ----------------------
{
  const { agent, item } = remindableAgent('early-step', 'session-early-step')
  for (const step of [0, 1]) {
    const text = reminderText(await runPreStep(agent, 1, step))
    check(`H18 step ${step}: the first step DOES remind`, text.includes(item.id), text)
  }
  for (const step of [2, 3, 7]) {
    const result = await runPreStep(agent, 1, step)
    const messages = Array.isArray(result?.messages) ? result.messages : []
    check(
      `H18 step ${step}: a later step is NOT reminded`,
      result !== null && messages.length === 0,
      JSON.stringify(messages),
    )
  }
}

// --- H19: the handler's catch absorbs a throwing decision ------------------
{
  const { agent } = remindableAgent('early-catch', 'session-early-catch')
  // A getter that throws on access to `messages` blows up inside the hook's
  // own try block (`Array.isArray(decision.messages)` at index.js).
  const explosive = { kind: 'enter' }
  Object.defineProperty(explosive, 'messages', {
    get() {
      throw new Error('fixture: messages getter exploded')
    },
    enumerable: true,
  })
  let escaped = null
  let result
  try {
    result = await runPreStep(agent, 1, 1, { decision: explosive })
  } catch (error) {
    escaped = error
  }
  check(
    'H19 catch: a throwing decision never escapes the hook',
    escaped === null,
    escaped === null ? 'absorbed' : `escaped: ${escaped.message}`,
  )
  check(
    'H19 catch: the hook still returns the original decision',
    result === explosive,
    result === explosive ? 'same reference' : `got ${JSON.stringify(result)}`,
  )
  // `next()` itself rejecting is the other way into the same contract: the
  // hook must not crash the host loop.
  let nextEscaped = null
  try {
    await runPreStep(agent, 1, 1, { nextThrows: true })
  } catch (error) {
    nextEscaped = error
  }
  check(
    'H19 propagate: a rejecting next() escapes the hook by design (CONTRACT §9.2.1)',
    nextEscaped !== null && String(nextEscaped.message).includes('next() rejected by fixture'),
    nextEscaped === null ? 'swallowed' : 'propagated as expected',
  )
}

// ------------------------------------- payload decisions section (H14-H16)

const fiveRoot = reminderRoot('dec-five')
const fiveContract = core.loadContract(fiveRoot).contract
const fiveAgent = mockAgent('session-dec-five', fiveRoot)
registerRootAgent(fiveAgent)
const listedFiveIds = []
const fiveLongLabel = '选项标签'.repeat(40)
const fiveLongImpact = '选项影响'.repeat(60)
for (let index = 0; index < 5; index += 1) {
  const extra =
    index === 0
      ? {
          kind: 'choice',
          question: 'payload 决策 0',
          recommendation: 'a',
          options: [
            { id: 'a', label: fiveLongLabel, impact: fiveLongImpact },
            { id: 'b', label: '另一个选项', impact: '另一种影响' },
          ],
        }
      : { question: `payload 决策 ${index}` }
  listedFiveIds.push(askFixture(fiveRoot, fiveAgent, extra).id)
}
const fiveState = (await call(route, `${route.path}?root=${encodeURIComponent(fiveRoot)}`)).json ?? {}
eq('H14 payload: items capped at 3', fiveState.decisions?.items?.length, 3)
eq('H14 payload: counts.open stays 5', fiveState.decisions?.counts?.open, 5)
eq(
  'H14 payload: counts keep the seven keys',
  JSON.stringify(Object.keys(fiveState.decisions?.counts ?? {})),
  JSON.stringify(DECISION_COUNT_KEYS),
)
eq(
  'H14 payload: item keys match the shared literal',
  JSON.stringify(Object.keys(fiveState.decisions?.items?.[0] ?? {})),
  JSON.stringify(DECISION_ITEM_KEYS),
)
check(
  'H14 payload: internal fields are dropped',
  ['turnAge', 'rationale', 'affects', 'fingerprint'].every((key) => Object.hasOwn(fiveState.decisions?.items?.[0] ?? {}, key) === false),
  JSON.stringify(fiveState.decisions?.items?.[0]),
)
const firstPayloadItem = fiveState.decisions?.items?.[0] ?? {}
eq('H14 payload: option label clipped to 80', firstPayloadItem.options?.[0]?.label?.length, 80)
eq('H14 payload: option impact clipped to 120', firstPayloadItem.options?.[0]?.impact?.length, 120)
eq(
  'H14 payload: option keys projected',
  JSON.stringify(Object.keys(firstPayloadItem.options?.[0] ?? {})),
  JSON.stringify(['id', 'label', 'impact']),
)
eq('H14 payload: escalated is boolean', firstPayloadItem.escalated, false)

// H16: the payload and core.summarizeDecisions agree — this must stay true
// whether readStoreState supplies `decisions` or the Host rebuilds it.
const fiveSummary = core.summarizeDecisions(fiveRoot, fiveContract, { limit: 3 })
check(
  'H16 payload: counts equal core.summarizeDecisions',
  JSON.stringify(fiveState.decisions?.counts) === JSON.stringify(fiveSummary.counts),
  JSON.stringify({ payload: fiveState.decisions?.counts, core: fiveSummary.counts }),
)
check(
  'H16 payload: item id order equal core.summarizeDecisions',
  JSON.stringify((fiveState.decisions?.items ?? []).map((item) => item.id)) ===
    JSON.stringify(fiveSummary.items.map((item) => item.id)),
  JSON.stringify({ payload: (fiveState.decisions?.items ?? []).map((item) => item.id), core: fiveSummary.items.map((item) => item.id) }),
)

// H15: a store without a decisions directory is an empty section, and an
// uninitialized workspace has no section at all.
eq('H15 evil store: decisions counts.open 0', evilStore.decisions?.counts?.open, 0)
check(
  'H15 evil store: decisions items empty',
  Array.isArray(evilStore.decisions?.items) && evilStore.decisions.items.length === 0,
  JSON.stringify(evilStore.decisions),
)
eq(
  'H15 evil store: decisions counts keep the seven keys',
  JSON.stringify(Object.keys(evilStore.decisions?.counts ?? {})),
  JSON.stringify(DECISION_COUNT_KEYS),
)
check('H15 no-store: no decisions section', noStore.decisions === undefined, JSON.stringify(Object.keys(noStore)))


// ------------------------------------------------------ no-store behavior

const noStoreWrite = await throws(
  'no-store: flow_exp add errors actionably',
  () => expTool.execute({ action: 'add', root: noStoreRoot, title: 'nope' }, exec),
  (message) => message.includes('project flow store not found') && message.includes('node packages/cli/bin/flow.mjs init'),
)
check('no-store: error was raised', noStoreWrite)

const noStoreStatus = await statusTool.execute({ root: noStoreRoot }, exec)
eq('no-store: flow_status store false', noStoreStatus.store, false)
eq('no-store: flow_status root', noStoreStatus.root, noStoreRoot)
eq('no-store: flow_status contract source', noStoreStatus.contract.source, 'defaults')
eq('no-store: flow_status experiments total 0', noStoreStatus.experiments.total, 0)
eq('no-store: flow_status tasks total 0', noStoreStatus.tasks.total, 0)
check('no-store: flow_status gates empty', Array.isArray(noStoreStatus.gates) && noStoreStatus.gates.length === 0)

const noStoreExp = await expTool.execute({ action: 'list', root: noStoreRoot }, exec)
eq('no-store: flow_exp list store false', noStoreExp.store, false)
eq('no-store: flow_exp list total 0', noStoreExp.total, 0)
check(
  'no-store: flow_exp list empty note',
  Array.isArray(noStoreExp.items) && noStoreExp.items.length === 0 && typeof noStoreExp.note === 'string',
)

const noStoreTaskList = await taskTool.execute({ action: 'list', root: noStoreRoot }, exec)
eq('no-store: flow_task list store false', noStoreTaskList.store, false)
eq('no-store: flow_task list total 0', noStoreTaskList.total, 0)

const noStoreGateList = await gateTool.execute({ action: 'list', root: noStoreRoot }, exec)
check(
  'no-store: flow_gate list explains missing store',
  Array.isArray(noStoreGateList.gates) && noStoreGateList.gates.length === 0 && typeof noStoreGateList.note === 'string',
)

// ------------------------------------------------------------- remove chain

const removedExp = await expTool.execute({ action: 'remove', id: expId }, exec)
eq('flow_exp remove: removed true', removedExp.removed, true)
await throws('flow_exp show after remove: not found', () => expTool.execute({ action: 'show', id: expId }, exec), 'not found')

/* T-20261113163505：默认 remove = 撤销（台账保留）；只有显式 purge 才是物理删除。 */
const cancelledTask = await taskTool.execute({ action: 'remove', id: taskId, reason: 'selftest cancel' }, exec)
eq('flow_task remove default: removed false', cancelledTask.removed, false)
eq('flow_task remove default: cancelled true', cancelledTask.cancelled, true)
const cancelledDetail = await taskTool.execute({ action: 'show', id: taskId }, exec)
eq('flow_task show after cancel: ledger kept', cancelledDetail.task?.id, taskId)
eq('flow_task show after cancel: stage cancelled', cancelledDetail.task?.stage, 'cancelled')

const removedTask = await taskTool.execute({ action: 'remove', id: taskId, reason: 'selftest purge', purge: true }, exec)
eq('flow_task remove purge: removed true', removedTask.removed, true)

const removedActiveDetail = await taskTool.execute({ action: 'remove', id: activeDetailId, reason: 'selftest purge', purge: true }, exec)
eq('flow_task remove: active detail true', removedActiveDetail.removed, true)

const removedDraftOlder = await taskTool.execute({ action: 'remove', id: olderDraft.task?.id, reason: 'selftest purge', purge: true }, exec)
eq('flow_task remove: older draft true', removedDraftOlder.removed, true)
const removedDraftNewer = await taskTool.execute({ action: 'remove', id: newerDraft.task?.id, reason: 'selftest purge', purge: true }, exec)
eq('flow_task remove: newer draft true', removedDraftNewer.removed, true)

const removedGate = await gateTool.execute({ action: 'remove', id: 'smoke' }, exec)
eq('flow_gate remove: removed true', removedGate.removed, true)

const emptyStore = await call(route, `${route.path}?root=${encodeURIComponent(storeRoot)}`)
eq('store payload after removals: experiments 0', emptyStore.json?.experiments?.total, 0)
eq('store payload after removals: tasks 0', emptyStore.json?.tasks?.total, 0)
check(
  'store payload after removals: tasks draft empty array',
  Array.isArray(emptyStore.json?.tasks?.draft) && emptyStore.json.tasks.draft.length === 0,
  JSON.stringify(emptyStore.json?.tasks?.draft),
)
eq('store payload after removals: gates 0', emptyStore.json?.gates?.length, 0)

// ------------------------------------------------------------ dispose

for (const dispose of disposers.splice(0)) {
  try {
    dispose()
  } catch {
    // checked below by the registry state
  }
}
eq('dispose: tools unregistered', registeredTools.size, 0)
eq('dispose: skills unregistered', registeredSkills.size, 0)

// ------------------------------------------------- injection (Cordis) path
//
// Production registers through ctx.inject(['tools'], ...) and scoped effects.
// Exercise that shape with a minimal fake so the fallback path is not the only
// one covered.

const injectedTools = new Map()
const injectedSkills = new Map()
const childDisposers = []
const injectedRouteDisposers = []

const injectWebServer = {
  register() {
    return () => {}
  },
  getOrigin() {
    return ORIGIN
  },
}

const childCtx = {
  get(name) {
    if (name === 'tools') {
      return {
        register(definition) {
          injectedTools.set(definition.name, definition)
          return () => injectedTools.delete(definition.name)
        },
      }
    }
    if (name === 'skills') {
      return {
        register(skill) {
          injectedSkills.set(skill.name, skill)
          return () => injectedSkills.delete(skill.name)
        },
      }
    }
    if (name === 'workingDirectory') return { get: () => storeRoot }
    return undefined
  },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') childDisposers.push(dispose)
    return () => {}
  },
}

let injectedFiber
const injectCtx = {
  get(name) {
    if (name === 'webServer') return injectWebServer
    if (name === 'workspaceRegistry') return { list: () => [] }
    return undefined
  },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') injectedRouteDisposers.push(dispose)
    return () => {}
  },
  inject(dependencies, callback) {
    for (const dependency of dependencies) callback(childCtx)
    let disposed = false
    injectedFiber = {
      dispose() {
        if (disposed) return
        disposed = true
        for (const dispose of childDisposers.splice(0)) dispose()
      },
    }
    return injectedFiber
  },
}

applyAll(injectCtx)
const injectedNames = [...injectedTools.keys()].sort()
const injectedExpected = [...EXPECTED_TOOLS].sort()
// 与注册面同一套护栏写法：missing/unexpected 双向集合相等，失败时直接说多了谁、少了谁。
const injectedMissing = injectedExpected.filter((name) => injectedNames.includes(name) === false)
const injectedUnexpected = injectedNames.filter((name) => injectedExpected.includes(name) === false)
check(
  'inject path: tools registered (name set)',
  injectedMissing.length === 0 && injectedUnexpected.length === 0,
  `missing=${JSON.stringify(injectedMissing)} unexpected=${JSON.stringify(injectedUnexpected)} actual=${JSON.stringify(injectedNames)} expected=${JSON.stringify(injectedExpected)}`,
)
eq('inject path: two skills registered', injectedSkills.size, 2)
check('inject path: fiber returned by ctx.inject', injectedFiber !== undefined)
for (const dispose of injectedRouteDisposers.splice(0)) dispose()
eq('inject path: disposal unregisters tools', injectedTools.size, 0)
eq('inject path: disposal unregisters skills', injectedSkills.size, 0)

// ------------------------------------------------------ bare host tolerance
//
// A host double without tools/skills/systemPrompt/workingDirectory must be a
// no-op for the module entries, exactly like the shared plugin's provide().

for (const [label, entry] of [
  ['tasks', applyTasks],
  ['gates', applyGates],
  ['experiments', applyExperiments],
  ['shared', apply],
]) {
  let bareError = null
  try {
    entry({}, {})
  } catch (error) {
    bareError = error
  }
  check(`bare host: ${label} apply does not throw`, bareError === null, String(bareError))
}

// ------------------------------------------------------------- cleanup

for (const root of [
  storeRoot,
  noStoreRoot,
  capRoot,
  wtMain,
  wtDir,
  secretRoot,
  evilStoreRoot,
  decRoot,
  reminderRoot7,
  reminderRoot10,
  reminderRoot11,
  reminderRoot12,
  fiveRoot,
]) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1
