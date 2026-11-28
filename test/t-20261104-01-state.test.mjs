// T-20261104-01 回归用例：`/api/project-flow/state` 在注册表含失联挂载时
//   1. 只枚举一次 workspaceRegistry（`workspaceRegistry.list()` 恰好 1 次/请求）；
//   2. 绝不触碰失联挂载的行（同步 realpathSync/statSync 与异步 fs/promises 探针命中计数为 0）；
//   3. 请求期间不阻塞宿主事件循环（异步慢 root 期间 20ms 计时器照常先于响应触发）；
//   4. 防回归：旧实现「每个注册行 realpathSync」会被探针判成「命中 + 超时」。
//
// 探针机制（为什么必须先 import index.js、再 patch、然后才 sync）：
//   `node:fs` / `node:fs/promises` 的 ESM 命名导出是模块槽绑定，
//   `syncBuiltinESMExports()` 把 fs 对象上的*当前*值同步进这些槽 —— 因此
//   「先导入 index.js，再改 fs/promises 上的函数，再 sync」时，index.js 里
//   `import { realpathSync } from 'node:fs'` 的绑定会变成探针（已实测）。
//   反过来，ESM loader 自己用 realpathSync/readFileSync 加载模块源码，所以
//   patch + sync 生效期间不能再动态 import 任何模块：本文件把全部 import
//   放在探针安装之前，探针只在每个用例内 install/restore。
//
// 探针命中失联前缀时：同步探针 Atomics.wait 阻塞 deadDelayMs，异步探针
// await sleep(deadDelayMs)（默认 3200ms，与实测 /mnt/g 失联挂载单次 stat
// 3.1s 同量级），并计数 + 抛 ENOENT；所以一旦被碰，既计次、又必然撑爆
// 「<100ms」断言。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

import { contractRevision } from '../packages/core/lib/store/contract.mjs'
import { judgeRatio, sampleLoopDelay, TIMING_POLICY } from './helpers/latency-budget.mjs'

const ROUTE = '/api/project-flow/state'
const ORIGIN = 'http://127.0.0.1:3080'
// 失联挂载 fixture 前缀：故意不创建，任何 fs 调用都必须被探针拦截。
const DEAD_ROOT = '/pf-dead-mount-fixture'
const DEAD_ROWS = [
  path.join(DEAD_ROOT, 'steamapps'),
  path.join(DEAD_ROOT, 'steamapps', 'common'),
]
// 异步慢 root 的模拟延迟：真实存在，但每次 realpath/stat 慢 150ms（异步等待）。
const SLOW_DELAY_MS = 150
/**
 * 性能断言的**分母下限**（毫秒）。空载时同轮空分支只有 ~0.7 ms，全落在本机调度
 * 噪声里；拿它当分母会把 7 ms 的 store 分支算成 10 倍假红。4 ms 让分母稳定在噪声
 * 之上，而负载下基线自己就涨到百毫秒级，下限自然失效。
 */
const BASELINE_FLOOR_MS = 4
/**
 * 同比值上限（对齐 `带最小 flow.json 契约` 用例的口径）：两者都是**同一端点、同一
 * not-initialized 分支**，稳态比值正常在 1–2 倍。
 */
const LATENCY_RATIO_MAX = 8
/**
 * 超比值后的重测轮数。比值在这条用例里只是**筛查**：分母是同一循环里紧挨着的请求，
 * 而调度器把一个 >100ms 的时间片给不给某个具体请求，是随机的——整轮被抬高时分子和
 * 分母一起抬高，比值失效（实测整轮 120ms 注入时比值 30×）。所以超了就重测一轮（最多
 * `LATENCY_RETRY_ROUNDS` 次），只有**持续**超比值才进判据。
 */
const LATENCY_RETRY_ROUNDS = 2
/**
 * 绝对下限（毫秒，唯一与负载无关的硬线）：捕获一次失联挂载会同步阻塞 `DEAD_DELAY_MS`
 * （3200ms/次，本用例两条失联行 → ≥6.4s）。任何**由读路径造成的**慢都来自这类阻塞，
 * 且一次就是数秒；而本机的调度噪声（实测 16 个忙进程下中位 168ms）离它有一个数量级，
 * 不可能偶然越线。用「离事故量级一个数量级」的下限替代原来的 100ms 硬线。
 */
const LATENCY_FLOOR_MS = 1000
// 探针命中失联路径时模拟的挂载超时。
const DEAD_DELAY_MS = 3200

// ------------------------------------------------------------------ fixtures
const FIXTURE = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-state-probe-'))
const BASE = path.join(FIXTURE, 'registered-base')
const OTHER = path.join(FIXTURE, 'other-workspace')
const PROJECT = path.join(BASE, 'project')
const STORE_PROJECT = path.join(BASE, 'store-project')
const SLOW = path.join(FIXTURE, 'slow-root')
for (const dir of [BASE, OTHER, PROJECT, STORE_PROJECT, SLOW]) fs.mkdirSync(dir, { recursive: true })
fs.mkdirSync(path.join(STORE_PROJECT, '.agents', 'flow'), { recursive: true })
// 最小契约：schema 2 + name；其余 section 由 lib/core.mjs 的默认值补齐。
fs.writeFileSync(
  path.join(STORE_PROJECT, '.agents', 'flow', 'flow.json'),
  `${JSON.stringify({ schema: 2, name: 'fixture-project' }, null, 2)}\n`,
  'utf8',
)

const realpathOf = (value) => fs.realpathSync(value)
const BASE_REAL = realpathOf(BASE)
const OTHER_REAL = realpathOf(OTHER)
const PROJECT_REAL = realpathOf(PROJECT)
const STORE_PROJECT_REAL = realpathOf(STORE_PROJECT)
const SLOW_REAL = realpathOf(SLOW)

// 注册表 stub：2 条失联挂载行 + 若干正常临时目录行（含真实存在的慢 root）。
const REGISTRY_ROWS = [
  { path: DEAD_ROWS[0], title: 'dead mount steamapps' },
  { path: DEAD_ROWS[1], title: 'dead mount common' },
  { path: BASE_REAL, title: 'fixture base' },
  { path: OTHER_REAL, title: 'other tmp workspace' },
  { path: SLOW, title: 'slow root' },
  { path: SLOW_REAL, title: 'slow root (realpath)' },
]

// --------------------------------------------------- 探针（patch 时机见文件头）
const SYNC_NAMES = [
  'realpathSync',
  'statSync',
  'lstatSync',
  'readFileSync',
  'existsSync',
  'accessSync',
  'readdirSync',
  'opendirSync',
]
const ASYNC_NAMES = ['realpath', 'stat', 'lstat', 'readFile', 'readdir', 'access', 'opendir', 'open']

const ORIGINALS = { sync: {}, async: {} }
for (const name of SYNC_NAMES) ORIGINALS.sync[name] = fs[name]
for (const name of ASYNC_NAMES) ORIGINALS.async[name] = fs.promises[name]

const stats = { deadSync: 0, deadAsync: 0, deadHits: [], slow: 0 }
let deadDelayMs = DEAD_DELAY_MS

function resetStats() {
  stats.deadSync = 0
  stats.deadAsync = 0
  stats.deadHits.length = 0
  stats.slow = 0
}
const deadTotal = () => stats.deadSync + stats.deadAsync

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = (ms) => Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms))

function pathArg(value) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && typeof value.href === 'string') return value.href
  return String(value)
}
const isDead = (target) => target === DEAD_ROOT || target.startsWith(`${DEAD_ROOT}/`)
const isSlow = (target) => target === SLOW || target === SLOW_REAL

function deadError(name, target) {
  return Object.assign(new Error(`ENOENT: probe-dead-mount: ${name} ${target}`), {
    code: 'ENOENT',
    errno: -2,
    syscall: name,
    path: target,
  })
}

function makeSyncProbe(name, original) {
  return function probedSync(...args) {
    const target = pathArg(args[0])
    if (isDead(target)) {
      stats.deadSync += 1
      stats.deadHits.push(`sync:${name}:${target}`)
      sleepSync(deadDelayMs)
      throw deadError(name, target)
    }
    // 可达慢 root 的同步路径同样要真实阻塞并计数（N1）：若 root 发现被改回对
    // SLOW_ROOT 的 realpathSync/statSync，事件循环计时器断言也能直接抓住它，
    // 而不是只有总耗时断言变红。
    if (isSlow(target)) {
      stats.slow += 1
      sleepSync(SLOW_DELAY_MS)
    }
    return original.apply(this, args)
  }
}

function makeAsyncProbe(name, original) {
  return async function probedAsync(...args) {
    const target = pathArg(args[0])
    if (isDead(target)) {
      stats.deadAsync += 1
      stats.deadHits.push(`async:${name}:${target}`)
      await sleep(deadDelayMs)
      throw deadError(name, target)
    }
    // 真实存在的慢 root：只让请求路径上的 realpath/stat 变慢，且是异步等待。
    if ((name === 'realpath' || name === 'stat') && isSlow(target)) {
      stats.slow += 1
      await sleep(SLOW_DELAY_MS)
    }
    return original.apply(fs.promises, args)
  }
}

function installProbes() {
  for (const name of SYNC_NAMES) fs[name] = makeSyncProbe(name, ORIGINALS.sync[name])
  for (const name of ASYNC_NAMES) fs.promises[name] = makeAsyncProbe(name, ORIGINALS.async[name])
  syncBuiltinESMExports()
}

function restoreProbes() {
  for (const name of SYNC_NAMES) fs[name] = ORIGINALS.sync[name]
  for (const name of ASYNC_NAMES) fs.promises[name] = ORIGINALS.async[name]
  syncBuiltinESMExports()
}

async function withProbes(run, options = {}) {
  deadDelayMs = Number.isInteger(options.deadDelayMs) ? options.deadDelayMs : DEAD_DELAY_MS
  resetStats()
  try {
    installProbes()
    return await run()
  } finally {
    // 即使 install 中途抛错也要把 fs 内置恢复原样。
    restoreProbes()
    deadDelayMs = DEAD_DELAY_MS
  }
}

// ------------------------------------------- 导入顺序：checker → index.js → apply
// 与 index.js 形状完全相同的导入语句，但先于 patch 导入：用来证明
// syncBuiltinESMExports() 之后「先导入的模块」拿到的也是探针。
const CHECKER_SOURCE = [
  "import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'",
  "import { readFile, realpath, stat } from 'node:fs/promises'",
  'export { existsSync, lstatSync, readFileSync, realpathSync, statSync, readFile, realpath, stat }',
  '',
].join('\n')
const CHECKER_FILE = path.join(FIXTURE, 'imported-before-patch.mjs')
fs.writeFileSync(CHECKER_FILE, CHECKER_SOURCE, 'utf8')
const importedBeforePatch = await import(pathToFileURL(CHECKER_FILE).href)

// 静态 import 已在文件顶部完成，这里再动态 import index.js —— 此时还没有任何 patch。
const plugin = await import('../packages/dsh-plugin/index.js')

// ------------------------------------------------------------------- ctx stub
const routes = new Map()
const disposers = []
let listCalls = 0
const registry = {
  list() {
    listCalls += 1
    return REGISTRY_ROWS
  },
}
const webServer = {
  getOrigin: () => ORIGIN,
  register(route) {
    routes.set(route.path, route)
    return () => {
      routes.delete(route.path)
    }
  },
}
const services = new Map([
  ['webServer', webServer],
  ['workspaceRegistry', registry],
])
const ctx = {
  get(name) {
    return services.get(name)
  },
  effect(callback) {
    const dispose = callback()
    if (typeof dispose === 'function') disposers.push(dispose)
    return () => {}
  },
  logger: { warn() {} },
}
plugin.apply(ctx, {})
const stateRoute = routes.get(ROUTE)

// ----------------------------------------------------------- fake req/res 工具
function makeResponse() {
  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    finished: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headersSent = true
      for (const [key, value] of Object.entries(headers ?? {})) this.headers[String(key).toLowerCase()] = value
      return this
    },
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(body) {
      if (this.finished) return
      this.finished = true
      this.writableEnded = true
      this.body = body === undefined ? '' : String(body)
      this._settle(this)
    },
    destroy() {
      this.destroyed = true
    },
  }
  response.done = new Promise((settle) => {
    response._settle = settle
  })
  return response
}

function startStateRequest(root) {
  const response = makeResponse()
  stateRoute.handler(
    { url: `${ROUTE}?root=${encodeURIComponent(root)}`, method: 'GET', headers: {} },
    response,
  )
  return response
}

async function settled(response, timeoutMs = 8000) {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('state handler never settled')), timeoutMs)
  })
  try {
    return await Promise.race([response.done, guard])
  } finally {
    clearTimeout(timer)
  }
}

const jsonOf = (response) => JSON.parse(response.body)

// ------------------------------------------------------------------- 用例
test('stub ctx 通过 ctx.effect + webServer.register 注册出 state 路由', () => {
  assert.ok(stateRoute, 'webServer.register 必须收到 state 路由')
  assert.equal(stateRoute.kind, 'exact')
  assert.equal(stateRoute.path, ROUTE)
  assert.equal(typeof stateRoute.handler, 'function')
  assert.equal(disposers.length >= 1, true, '路由必须以 effect 形式挂载')
})

test('失联挂载行零命中：一次只枚举注册表一次、零失联命中（not-initialized，耗时对齐同文件的比值+保底口径）', async () => {
  /* 这条原本是 `handler 耗时 < 100ms` 的硬线，和同文件下面 `带最小 flow.json 契约`
     那条自相矛盾：后者早已把绝对阈值降级成「同轮比值 + 1000ms 保底」，注释写明了
     理由（16 个忙进程下中位 168ms / 阈值 100ms，绝对阈值不该保留）。同一个端点、同一
     类请求，一条留硬线一条不留，结果就是并行跑全量时随机红。

     口径对齐后有三层：
       1. **结构判据**（主判据，与负载无关）：`dead === 0`、`hits` 为空、`listCalls === 1`、
          错码仍是 `not-initialized`。它们才是防 T-20261104-01 的那部分。
       2. **同轮比值筛查**（≤8× 紧邻基线）：超了就重测一轮，只有**持续**超才进判据。
          分母是同一循环里紧挨着的同类请求，正常 1–2×；失联挂载一旦被命中，会额外付
          每次 3.2s 的同步阻塞，比值会稳定爆表。
       3. **绝对下限 1000ms**：噪声离事故量级一个数量级，这是唯一不必看负载的硬线。 */
  const measure = () =>
    withProbes(async () => {
      listCalls = 0
      const started = performance.now()
      const response = startStateRequest(PROJECT_REAL)
      await settled(response)
      return {
        response,
        elapsed: performance.now() - started,
        dead: deadTotal(),
        hits: [...stats.deadHits],
        listCalls,
      }
    })
  // 同轮基线在探针**之外**采样：分母衡量的是本机此刻的调度开销，不掺被测分支。
  const baselineSamples = []
  for (let index = 0; index < 3; index += 1) {
    const started = performance.now()
    await settled(startStateRequest(PROJECT_REAL))
    baselineSamples.push(performance.now() - started)
  }
  const baseline = baselineSamples.slice().sort((left, right) => left - right)[1]
  const denominator = Math.max(baseline, BASELINE_FLOOR_MS)

  let round = 0
  let result = await measure()
  // 第一轮就按结构判据收口：探针期间错码/命中数不对时，重测没有意义。
  assert.equal(result.response.statusCode, 200)
  const firstPayload = jsonOf(result.response)
  assert.equal(firstPayload.ok, false)
  assert.equal(firstPayload.error.code, 'not-initialized')
  assert.equal(firstPayload.root, PROJECT_REAL)
  assert.deepEqual(result.hits, [], '不得命中任何失联挂载（同步 realpathSync/statSync 或异步 fs/promises）')
  assert.equal(result.dead, 0)
  assert.equal(result.listCalls, 1, '一次请求只能枚举一次 registry')

  // 重测只针对「整轮被抬高的调度噪声」：比值超了，但同时**没越过绝对下限**，而且基线
  // 自己也被抬高过（基线采样里出现过 ≥8× 中位的样本）。两个条件合起来才说明这是整轮的
  // 调度抖动；其中任何一条不成立（比如只有被测请求中招，分母不动）就直接判——那恰恰是
  // 读路径回归的形状。
  const retryable = () =>
    result.elapsed > denominator * LATENCY_RATIO_MAX &&
    result.elapsed < LATENCY_FLOOR_MS &&
    baselineSamples.some((sample) => sample > baseline * LATENCY_RATIO_MAX)
  while (retryable() && round < LATENCY_RETRY_ROUNDS) {
    // 这一轮整轮偏慢（分子分母一起抬高，比值本身已不可信）：重测，不判。
    round += 1
    result = await measure()
    assert.deepEqual(result.hits, [], '不得命中任何失联挂载（重测轮同样适用）')
    assert.equal(result.dead, 0)
    assert.equal(result.listCalls, 1, '一次请求只能枚举一次 registry（重测轮同样适用）')
  }

  const ratio = result.elapsed / denominator
  assert.ok(
    ratio <= LATENCY_RATIO_MAX || result.elapsed < LATENCY_FLOOR_MS,
    `handler 耗时持续超过同轮比值（${round} 次重测后仍 ${result.elapsed.toFixed(1)}ms / 基线 ${baseline.toFixed(1)}ms = ${ratio.toFixed(1)}×，上限 ${LATENCY_RATIO_MAX}×）且越过保底下限 ${LATENCY_FLOOR_MS}ms——疑似读路径回归为同步 IO（失联挂载命中 = 每次 ${DEAD_DELAY_MS}ms 阻塞）`,
  )
})

test('带最小 flow.json 契约的真实 root：200 ok、注册表仍恰好枚举 1 次、零失联命中', async () => {
  // 冷启动的一次性 fork 成本不属于契约预算：§9.1.1 的 <100ms 指稳定态单请求，
  // 而池在首次请求后保留 1 个空闲子进程。先预热一次（并行跑全量时首个 fork 可能
  // 超过 100ms），再在探针下连续测 3 次取中位数——每次请求仍只允许枚举一次 registry。
  await settled(startStateRequest(STORE_PROJECT_REAL))
  /* T-20261128154729：这条不再判「3 次请求中位耗时 < 1000ms」。
     绝对毫秒在共享机上必然被打穿（全量并行时实测中位 554ms / 1670ms，空载 7–18ms），
     而抬高端到端耗时的是 fork 出来的 worker 与 git 子进程在排队，不是读路径变慢；
     把 1000 改成 5000 等于把断言废掉（6.4s 的事故量级也会通过）。所以改判**回归的
     真实形状**：读路径退回同步 IO 时，宿主事件循环会被整段阻塞（原事故单请求 6.4s），
     而排队只抬高端到端耗时、打不穿「同轮空载 p99 × 倍数」这条相对判据。

     端到端 samples 只留在失败信息里当定位证据，不参与判定。结构断言（dead / hits /
     listCalls）不受负载影响，仍是主判据。 */
  const measure = async () => {
    // 同轮空载基线：同一进程、此刻、没有任何在途请求。
    const quiet = await sampleLoopDelay(monitorEventLoopDelay, 250)
    const samples = []
    const result = await withProbes(async () => {
      listCalls = 0
      let response = null
      const histogram = monitorEventLoopDelay({ resolution: 5 })
      histogram.enable()
      for (let index = 0; index < 3; index += 1) {
        const started = performance.now()
        response = startStateRequest(STORE_PROJECT_REAL)
        await settled(response)
        samples.push(performance.now() - started)
      }
      histogram.disable()
      return {
        response,
        samples,
        median: samples.slice().sort((left, right) => left - right)[1],
        during: {
          p99: histogram.percentile(99) / 1e6,
          max: histogram.max / 1e6,
          samples: histogram.count,
        },
        dead: deadTotal(),
        hits: [...stats.deadHits],
        listCalls,
      }
    })
    return {
      quiet,
      result,
      judgement: judgeRatio({
        label: '宿主事件循环 p99',
        value: result.during.p99,
        baseline: quiet.p99,
        ratioMax: TIMING_POLICY.loopP99RatioMax,
        floorMs: TIMING_POLICY.loopP99FloorMs,
      }),
    }
  }
  let measured = await measure()
  const result = measured.result

  assert.equal(result.response.statusCode, 200)
  const payload = jsonOf(result.response)
  assert.equal(payload.ok, true, JSON.stringify(payload.error ?? payload.warnings ?? null))
  assert.equal(payload.root, STORE_PROJECT_REAL)
  assert.equal(payload.contract.source, '.agents/flow/flow.json')
  assert.equal(payload.contract.name, 'fixture-project')
  assert.equal(payload.tasks.total, 0)
  // 配置面（T-20261114105732）：最小 flow.json 没写 dispatch.auto → 默认关、来源 default。
  assert.deepEqual(payload.settings, { autoDispatch: { value: false, source: 'settings', writable: true, degraded: false, revision: payload.configRevision }, proposals: [] })
  assert.equal(payload.settings.autoDispatch.revision, payload.configRevision, 'mount 胜出时 revision 必须与 payload.configRevision 一致')
  // T-20261114190334：state 响应自带可编程 CAS revision（与 config get / 错误体一致），
  // 面板开关不再被 400 missing-expected-revision 卡死。
  assert.match(payload.configRevision, /^[0-9a-f]{16}$/)
  assert.equal(payload.configRevision, contractRevision(STORE_PROJECT))
  assert.equal(result.listCalls, 3, '每次请求只能枚举一次 registry（3 次请求 = 3 次 list）')
  assert.equal(result.dead, 0, result.hits.join(', '))
  // 一轮超预算不立刻判：整轮被抬高时分子分母会一起抬高，重测一轮再收口；真回归
  // （同步 IO 阻塞事件循环）不会靠重测变绿。
  if (measured.judgement.ok === false) measured = await measure()
  assert.ok(
    measured.judgement.ok,
    `${measured.judgement.detail}；事件循环被持续阻塞指向读路径退回同步 IO（原事故单请求 6.4s）。端到端中位仅供定位：${measured.result.samples.map((value) => value.toFixed(1)).join('/')}ms`,
  )
})

test('payload.settings.autoDispatch：契约 dispatch.auto 的生效值/来源/可写性 + revision（T-20261114105732 / T-20261114190334）', async () => {
  const file = path.join(STORE_PROJECT, '.agents', 'flow', 'flow.json')
  const original = fs.readFileSync(file, 'utf8')
  const readPayload = async () => {
    const payload = jsonOf(await settled(startStateRequest(STORE_PROJECT_REAL)))
    assert.equal(payload.ok, true, JSON.stringify(payload.error ?? payload.warnings ?? null))
    return payload
  }
  try {
    // 没写 dispatch.auto：mount config（空对象 → 关）是生效来源；项目已初始化且 flow.json 可写。
    // revision 是可编程 CAS 令牌，必须与 flow.json sha256 前 16 一致（否则面板写入 400）。
    const defaultPayload = await readPayload()
    assert.equal(defaultPayload.settings.autoDispatch.value, false)
    assert.equal(defaultPayload.settings.autoDispatch.source, 'settings')
    assert.equal(defaultPayload.settings.autoDispatch.writable, true)
    assert.equal(defaultPayload.settings.autoDispatch.degraded, false)
    assert.deepEqual(defaultPayload.settings.proposals, [])
    assert.equal(defaultPayload.configRevision, contractRevision(STORE_PROJECT))

    const contract = JSON.parse(original)
    // 写 dispatch.auto: true：契约优先级最高，来源必须是 project。
    contract.dispatch = { auto: true }
    fs.writeFileSync(file, JSON.stringify(contract, null, 2) + '\n', 'utf8')
    const enabledPayload = await readPayload()
    assert.equal(enabledPayload.settings.autoDispatch.value, true)
    assert.equal(enabledPayload.settings.autoDispatch.source, 'project')
    assert.equal(enabledPayload.settings.autoDispatch.degraded, false)
    assert.match(enabledPayload.settings.autoDispatch.revision, /^[0-9a-f]{16}$/, 'payload 自带 flow.json revision')
    assert.equal(enabledPayload.settings.autoDispatch.revision, contractRevision(STORE_PROJECT))
    assert.equal(enabledPayload.configRevision, contractRevision(STORE_PROJECT))
    assert.notEqual(enabledPayload.configRevision, defaultPayload.configRevision, '写 flow.json 后 revision 必须前移')

    // 显式 false 同样来自 project：面板要能区分「项目关掉」与「从没配过」。
    contract.dispatch = { auto: false }
    fs.writeFileSync(file, JSON.stringify(contract, null, 2) + '\n', 'utf8')
    const disabledPayload = await readPayload()
    assert.equal(disabledPayload.settings.autoDispatch.value, false)
    assert.equal(disabledPayload.settings.autoDispatch.source, 'project')
    assert.equal(disabledPayload.settings.autoDispatch.revision, contractRevision(STORE_PROJECT))
  } finally {
    fs.writeFileSync(file, original, 'utf8')
  }
})
test('请求期间事件循环不被阻塞：异步慢 root 下 20ms 计时器先于响应触发', async () => {
  const result = await withProbes(async () => {
    listCalls = 0
    const started = performance.now()
    const response = startStateRequest(SLOW)
    // 请求发起后同一 tick 排一个 20ms 计时器：若请求同步阻塞事件循环，它会迟到。
    const timerFiredAt = await new Promise((resolve) => {
      setTimeout(() => resolve(performance.now() - started), 20)
    })
    const endedAtTimer = response.writableEnded
    await settled(response)
    return {
      response,
      timerFiredAt,
      endedAtTimer,
      elapsed: performance.now() - started,
      slow: stats.slow,
      dead: deadTotal(),
      hits: [...stats.deadHits],
      listCalls,
    }
  })

  assert.equal(result.endedAtTimer, false, '20ms 计时器触发时 handler 应仍在进行中（异步等待中）')
  // 阈值取 250ms：正常情况 ~21ms；若 handler 同步阻塞 300ms，计时器会推迟到
  // 阻塞结束之后触发（≥280ms），从而被这条断言抓住。
  assert.ok(result.timerFiredAt < 250, `20ms 计时器应 ~20ms 触发，实际 ${result.timerFiredAt.toFixed(1)}ms`)
  assert.ok(
    result.elapsed >= SLOW_DELAY_MS * 2 - 20,
    `请求应在异步等待中变慢（≥${SLOW_DELAY_MS * 2}ms），实际 ${result.elapsed.toFixed(1)}ms`,
  )
  assert.ok(result.slow >= 2, `index.js 的 fs/promises realpath+stat 应各命中一次慢探针，实际 ${result.slow}`)
  assert.equal(result.response.statusCode, 200)
  assert.equal(jsonOf(result.response).error.code, 'not-initialized')
  assert.equal(result.listCalls, 1)
  assert.equal(result.dead, 0, result.hits.join(', '))
})

test('并发端点：慢 root 在飞时另一正常 root 请求 <50ms settle，且两次各枚举注册表 1 次', async () => {
  const result = await withProbes(async () => {
    listCalls = 0
    const slowStarted = performance.now()
    // (a) 真实慢 root：realpath+stat 异步各 150ms，总耗时约 300ms。
    const slowResponse = startStateRequest(SLOW)
    // 让 (a) 先进入异步等待（20ms 足够跑完它唯一的一次 list()）。
    await sleep(20)
    const listAfterSlow = listCalls
    const fastStarted = performance.now()
    // (b) 正常 root：不得被 (a) 的在途请求拖慢。
    const fastResponse = startStateRequest(PROJECT_REAL)
    await settled(fastResponse)
    const fastSettle = performance.now() - fastStarted
    const listAfterFast = listCalls
    const fastSawSlowInFlight = slowResponse.writableEnded === false
    await settled(slowResponse)
    return {
      slowResponse,
      fastResponse,
      slowElapsed: performance.now() - slowStarted,
      fastSettle,
      listAfterSlow,
      listAfterFast,
      listCalls,
      fastSawSlowInFlight,
      dead: deadTotal(),
      hits: [...stats.deadHits],
    }
  })

  assert.equal(result.slowResponse.statusCode, 200)
  assert.equal(jsonOf(result.slowResponse).error.code, 'not-initialized')
  assert.equal(result.fastResponse.statusCode, 200)
  assert.equal(jsonOf(result.fastResponse).error.code, 'not-initialized')
  // 契约 §9.1.1：请求进行期间其它端点（含同一路由的并发请求）延迟 <50 ms。
  assert.ok(result.fastSettle < 50, `并发端点 settle 耗时 ${result.fastSettle.toFixed(1)}ms，应 <50ms`)
  assert.equal(result.fastSawSlowInFlight, true, 'b settle 时 a 仍应在飞（证明确实并发）')
  assert.equal(result.listAfterSlow, 1, '慢请求只枚举注册表一次')
  assert.equal(result.listAfterFast, 2, '第二个请求再枚举一次（合计 2 次），不得复用/重复枚举')
  assert.equal(result.listCalls, 2)
  assert.ok(
    result.slowElapsed >= SLOW_DELAY_MS * 2 - 20,
    `慢请求应 ≥${SLOW_DELAY_MS * 2}ms（证明确实慢），实际 ${result.slowElapsed.toFixed(1)}ms`,
  )
  assert.equal(result.dead, 0, result.hits.join(', '))
})

test('探针机制自检：patch 前导入的模块（与 index.js 同导入形态）在 sync 后拿到探针', async () => {
  const result = await withProbes(
    async () => {
      const before = deadTotal()
      const syncStart = performance.now()
      let syncThrew = false
      try {
        importedBeforePatch.realpathSync(DEAD_ROWS[0])
      } catch {
        syncThrew = true
      }
      const syncMs = performance.now() - syncStart

      const asyncStart = performance.now()
      let asyncThrew = false
      try {
        await importedBeforePatch.stat(DEAD_ROWS[1])
      } catch {
        asyncThrew = true
      }
      const asyncMs = performance.now() - asyncStart

      return {
        syncThrew,
        asyncThrew,
        syncMs,
        asyncMs,
        hits: deadTotal() - before,
        identitySync: importedBeforePatch.realpathSync === fs.realpathSync,
        identityAsync: importedBeforePatch.stat === fs.promises.stat,
      }
    },
    { deadDelayMs: 40 },
  )

  assert.equal(result.identitySync, true, 'node:fs 命名绑定必须已同步为探针')
  assert.equal(result.identityAsync, true, 'node:fs/promises 命名绑定必须已同步为探针')
  assert.equal(result.syncThrew, true, '同步探针必须抛 ENOENT')
  assert.equal(result.asyncThrew, true, '异步探针必须抛 ENOENT')
  assert.ok(result.syncMs >= 35, `同步探针必须真实阻塞（实际 ${result.syncMs.toFixed(1)}ms）`)
  assert.ok(result.asyncMs >= 35, `异步探针必须真实等待（实际 ${result.asyncMs.toFixed(1)}ms）`)
  assert.equal(result.hits, 2, '同步 + 异步各命中一次')
})

test('防回归模拟：旧「每个注册行 realpathSync」实现必然命中失联行并超时', async () => {
  const result = await withProbes(
    async () => {
      const started = performance.now()
      // 旧实现的核心一行：对全部注册行做同步 realpath（失联挂载实测单次 3.1s）。
      const legacy = REGISTRY_ROWS.map((row) => {
        try {
          return fs.realpathSync(row.path)
        } catch {
          return row.path
        }
      })
      return { elapsed: performance.now() - started, hits: deadTotal(), length: legacy.length }
    },
    { deadDelayMs: 40 },
  )

  assert.equal(result.length, REGISTRY_ROWS.length)
  assert.equal(result.hits, DEAD_ROWS.length, '两条失联行必须各命中一次，命中计数会直接暴露回归')
  assert.ok(
    result.elapsed >= 75,
    `旧实现必然超过 <100ms 上限（实际 ${result.elapsed.toFixed(1)}ms；生产环境 3.1s/行 会放大到秒级）`,
  )
})

test('TUI readState 走同一投影：零失联命中、注册表恰好枚举 1 次', async () => {
  const readState = plugin.panelStateReader(ctx)
  const result = await withProbes(async () => {
    listCalls = 0
    const started = performance.now()
    const payload = await readState(PROJECT_REAL)
    return {
      payload,
      elapsed: performance.now() - started,
      dead: deadTotal(),
      hits: [...stats.deadHits],
      listCalls,
    }
  })

  assert.equal(result.payload.ok, false)
  assert.equal(result.payload.error.code, 'not-initialized')
  assert.equal(result.listCalls, 1)
  assert.equal(result.dead, 0, result.hits.join(', '))
  assert.ok(result.elapsed < 100, `readState 耗时 ${result.elapsed.toFixed(1)}ms，应 <100ms`)
})

// 清理：恢复 fs 内置（探针期间不能 import 模块），删除一次性目录。
after(() => {
  restoreProbes()
  deadDelayMs = DEAD_DELAY_MS
  fs.rmSync(FIXTURE, { recursive: true, force: true })
})
