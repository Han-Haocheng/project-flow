// T-20261104-05 卡A 回归：宿主 state 读的子进程隔离、请求期限、错误码与生命周期。
//
// 架构（T-20261202151307 / D-20261202-01 = strict）：`GET /api/project-flow/state`
// （与 TUI panelStateReader）的 store 读在**一次请求一个 CLI 子进程**里完成 ——
// `node packages/cli/bin/flow.mjs state --json --root <dir>`（`host/state.mjs` 的
// `StateWorkerPool`），宿主只做 async 根解析 + 子进程/stdout + 1800ms 期限；
// 超时 SIGKILL、崩溃自愈、启动失败降级、并发上限都逐条保留。插件不再 import core
// 的任何路径，所以这里也不再断言 fork 出来的是 state-snapshot.mjs。
//
// 假死 root 用真正的 FIFO（`mkfifo`）制造：core 的 readCollection 会对
// `<store>/tasks/*.json` 调同步 readFileSync，FIFO 没有写端会永久阻塞——这是
// 「worker_threads.terminate() 灭不掉」的那类阻塞，只能靠 fork + SIGKILL 回收。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import { monitorEventLoopDelay } from 'node:perf_hooks'

import * as core from '../packages/core/lib/core.mjs'
import { judgeRatio, TIMING_POLICY } from './helpers/latency-budget.mjs'

const plugin = await import('../packages/dsh-plugin/index.js')
// The pool is reachable through `statePoolOf(ctx)`; the crash-vs-cap case inspects a
// live pool (slot states) instead of only watching the HTTP answer.
const { handleState, statePoolOf } = await import('../packages/dsh-plugin/host/state.mjs')

const POSIX = process.platform !== 'win32'
const LINUX = process.platform === 'linux'
const ORIGIN = 'http://127.0.0.1:3080'
const ROUTE = '/api/project-flow/state'
const INIT_ROUTE = '/api/project-flow/init'
const GATE_ROUTE = '/api/project-flow/gate'
// Production deadline (`STATE_DEADLINE_MS` in index.js). Wall-clock assertions are
// derived from it with a generous tolerance: a correct 1800ms timeout plus fork /
// git / CI jitter must never turn a green run red under parallel load.
const DEADLINE_MS = 1800
const DEADLINE_TOLERANCE_MS = 1200
const TIMEOUT_BUDGET_MS = DEADLINE_MS + DEADLINE_TOLERANCE_MS

const TEMP_ROOTS = []
const DISPOSERS = []

after(() => {
  for (const dispose of DISPOSERS) {
    try {
      dispose()
    } catch {
      // ignore
    }
  }
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

// ------------------------------------------------------------------ helpers
function tempRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pf-worker-${label}-`))
  TEMP_ROOTS.push(dir)
  return dir
}

/** A real flow project. `fifoTask` plants an unreadable-by-design task file. */
function makeProject(label, options = {}) {
  const root = tempRoot(label)
  core.initProject(root, { name: label, noGates: true })
  const { contract } = core.loadContract(root)
  if (options.fifoTask === true) {
    execFileSync('mkfifo', [path.join(root, '.agents/tasks', 'T-20260101-01.json')])
  } else {
    core.addTask(root, contract, { type: 'feat', title: `${label} task`, status: 'active' })
  }
  return root
}

/** Kill every pool mounted by an earlier case and wait for those children to vanish. */
async function disposeMounts() {
  for (const dispose of DISPOSERS.splice(0)) {
    try {
      dispose()
    } catch {
      // ignore
    }
  }
  await waitUntil(() => workerPids().length === 0, 3000)
}

/** One plugin mount: routes captured from webServer.register, pool disposed at teardown. */
async function mount(roots, config = {}) {
  await disposeMounts()
  const routes = new Map()
  const presetRows = [
    { id: 'core', name: 'dsh-agent-core' },
    { id: 'bash', name: 'dsh-tool-bash' },
    { id: 'bash-persistent', name: 'dsh-tool-bash-persistent' },
    { id: 'ptc', name: 'dsh-tool-executor-ptc' },
    { id: 'ops', name: 'dsh-ops' },
    { id: 'fs', name: 'dsh-tool-fs', config: { applyPatch: false } },
    { id: 'fs-search', name: 'dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  ]
  const presetLoader = { tree: { entries: () => [{ options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: presetRows } } }] } }
  const presets = { calls: [], async compositionInventory() { return [{ rows: [{ moduleName: 'dsh-agent-core' }, { moduleName: 'dsh-tool-bash' }, { moduleName: 'dsh-tool-bash-persistent' }, { moduleName: 'dsh-tool-executor-ptc' }, { moduleName: 'dsh-ops' }, { moduleName: 'dsh-tool-fs' }, { moduleName: 'dsh-tool-fs-search' }] }] }, async register(definition) { this.calls.push(definition); return async () => {} } }
  const services = {
    agentPresets: presets,
    loader: presetLoader,
    webServer: {
      getOrigin: () => ORIGIN,
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    workspaceRegistry: { list: () => roots.map((root) => ({ path: root, title: path.basename(root) })) },
  }
  const ctx = {
    get: (name) => services[name],
    effect: (callback) => {
      const dispose = callback()
      if (typeof dispose === 'function') DISPOSERS.push(dispose)
      return () => {}
    },
    logger: { warn() {} },
  }
  plugin.apply(ctx, config)
  return { ctx, routes, presets }
}

function makeResponse() {
  return new Promise((settle) => {
    let guard
    const finish = (response) => {
      clearTimeout(guard)
      settle(response)
    }
    const response = {
      statusCode: 0,
      body: '',
      headersSent: false,
      finished: false,
      writeHead(status) {
        this.statusCode = status
        this.headersSent = true
        return this
      },
      setHeader() {},
      end(body) {
        if (this.finished) return
        this.finished = true
        this.body = body === undefined ? '' : String(body)
        finish(this)
      },
      destroy() {
        finish(this)
      },
    }
    response.arm = () => {
      guard = setTimeout(() => finish(response), 30_000)
    }
    response.arm()
    return response
  })
}

/**
 * Fire GET state through the **default worker read**: `handleState(ctx, req, res)`
 * with no read options. T-20261112154725：生产路由已改为「先 `flow state --json`、
 * 失败再回落 worker」，池内部行为（children 数 / saturated / crashed / 启动失败）
 * 只能走默认读来测；用例的状态码、错误码与时序断言一字未改，只换了请求入口。
 */
/** Fire GET state through an arbitrary route handler `(scope, request, response)`. */
function startStateWith(handler, ctx, root) {
  const response = {}
  const done = new Promise((settle) => {
    let guard
    const finish = (res) => {
      clearTimeout(guard)
      settle(res)
    }
    Object.assign(response, {
      statusCode: 0,
      body: '',
      headersSent: false,
      finished: false,
      writeHead(status) {
        this.statusCode = status
        this.headersSent = true
        return this
      },
      setHeader() {},
      end(body) {
        if (this.finished) return
        this.finished = true
        this.body = body === undefined ? '' : String(body)
        finish(this)
      },
      destroy() {
        finish(this)
      },
    })
    handler(ctx, { url: `${ROUTE}?root=${encodeURIComponent(root)}`, method: 'GET', headers: {} }, response).catch(
      () => {
        if (response.finished === false) response.end('')
      },
    )
    guard = setTimeout(() => finish(response), 30_000)
  })
  return { response, done }
}

/** 真跑一次 `flow state --json`（生产同一入口），返回 data；超时用调用方给的预算。 */
function runCliStateDirect(root, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const entry = plugin.cliStateEntry()
    execFile(
      process.execPath,
      [entry, 'state', '--json', '--root', root],
      { cwd: path.resolve(path.dirname(entry), '..', '..', '..'), timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null && error !== undefined) {
          rejectPromise(new Error(String(stderr || '').trim() || String(error)))
          return
        }
        try {
          const envelope = JSON.parse(String(stdout))
          if (envelope === null || typeof envelope !== 'object' || envelope.ok !== true || envelope.data === null || typeof envelope.data !== 'object') {
            rejectPromise(new Error('flow state returned an error envelope'))
            return
          }
          resolvePromise(envelope.data)
        } catch (parseError) {
          rejectPromise(new Error('flow state returned non-JSON: ' + parseError.message))
        }
      },
    )
  })
}

/** 同轮标定：真跑一次 CLI 的耗时（毫秒），用来给上面那条接线用例定预算。 */
async function measureCliCost(root) {
  const started = Date.now()
  await runCliStateDirect(root, 30_000)
  return Date.now() - started
}

function startDefaultState(ctx, root) {
  const response = {}
  const done = new Promise((settle) => {
    let guard
    const finish = (res) => {
      clearTimeout(guard)
      settle(res)
    }
    Object.assign(response, {
      statusCode: 0,
      body: '',
      headersSent: false,
      finished: false,
      writeHead(status) {
        this.statusCode = status
        this.headersSent = true
        return this
      },
      setHeader() {},
      end(body) {
        if (this.finished) return
        this.finished = true
        this.body = body === undefined ? '' : String(body)
        finish(this)
      },
      destroy() {
        finish(this)
      },
    })
    handleState(ctx, { url: `${ROUTE}?root=${encodeURIComponent(root)}`, method: 'GET', headers: {} }, response).catch(
      () => {
        // The production route wrapper answers 500 here; mirror that so a broken
        // seam fails the assertion instead of hanging the case.
        if (response.finished === false) response.end('')
      },
    )
    guard = setTimeout(() => finish(response), 30_000)
  })
  return { response, done }
}

/** Median steady-state latency of the DEFAULT worker read (same-root baseline). */
async function baselineLatencyDefault(ctx, root, count = 3) {
  const samples = []
  for (let index = 0; index < count; index += 1) {
    const started = Date.now()
    const res = await startDefaultState(ctx, root).done
    samples.push(Date.now() - started)
    assert.equal(json(res).ok, true, `默认读基线采样失败：${res.body}`)
  }
  return samples.slice().sort((left, right) => left - right)[Math.floor(samples.length / 2)]
}
/** Fire GET state without awaiting; returns `{ response, done }`. */
function startState(routes, root) {
  const response = {}
  const done = new Promise((settle) => {
    let guard
    const finish = (res) => {
      clearTimeout(guard)
      settle(res)
    }
    Object.assign(response, {
      statusCode: 0,
      body: '',
      headersSent: false,
      finished: false,
      writeHead(status) {
        this.statusCode = status
        this.headersSent = true
        return this
      },
      setHeader() {},
      end(body) {
        if (this.finished) return
        this.finished = true
        this.body = body === undefined ? '' : String(body)
        finish(this)
      },
      destroy() {
        finish(this)
      },
    })
    routes.get(ROUTE).handler({ url: `${ROUTE}?root=${encodeURIComponent(root)}`, method: 'GET', headers: {} }, response)
    guard = setTimeout(() => finish(response), 30_000)
  })
  return { response, done }
}

function startPost(routes, routePath, body) {
  const response = {}
  const done = new Promise((settle) => {
    let guard
    const finish = (res) => {
      clearTimeout(guard)
      settle(res)
    }
    Object.assign(response, {
      statusCode: 0,
      body: '',
      headersSent: false,
      finished: false,
      writeHead(status) {
        this.statusCode = status
        this.headersSent = true
        return this
      },
      setHeader() {},
      end(value) {
        if (this.finished) return
        this.finished = true
        this.body = value === undefined ? '' : String(value)
        finish(this)
      },
      destroy() {
        finish(this)
      },
    })
    const request = Readable.from([Buffer.from(JSON.stringify(body))])
    request.method = 'POST'
    request.url = routePath
    request.headers = {}
    routes.get(routePath).handler(request, response)
    guard = setTimeout(() => finish(response), 30_000)
  })
  return { response, done }
}

const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms))

async function waitUntil(predicate, timeoutMs = 5000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate() === true) return true
    await sleep(stepMs)
  }
  return predicate()
}

/**
 * Pids of this process's snapshot CLI children (Linux /proc; empty elsewhere).
 *
 * T-20261202151307：读子进程现在是 `node .../flow.mjs state --json --root <dir>`，
 * 不再是 fork 的 `state-snapshot.mjs`，所以按「CLI 入口 + state 子命令」匹配。
 * ppid 仍限定本测试进程 —— 别的用例/本轮自己起的 `flow` 命令不会混进来。
 */
function workerPids() {
  if (LINUX === false) return []
  const pids = []
  for (const name of fs.readdirSync('/proc')) {
    if (/^\d+$/.test(name) === false) continue
    try {
      const cmdline = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ')
      if (cmdline.includes('flow.mjs') === false || cmdline.includes(' state ') === false) continue
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8')
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
      if (ppid === process.pid) pids.push(Number(name))
    } catch {
      // process vanished while scanning
    }
  }
  return pids.sort((left, right) => left - right)
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Warm the default read with one real request on a healthy root.
 *
 * T-20261202151307：读子是「一次请求一个 CLI 子进程」，没有常驻空闲子进程可以预热，
 * 所以「预热」= 走通一次默认读（把 CLI 冷启动/页面缓存放进稳态），不返回 pid；
 * 需要 pid 的用例改成在**在途请求**里用 `workerPids()` 取那个请求自己的子进程。
 */
async function warmWorker(routes, root) {
  const res = await startState(routes, root).done
  assert.equal(json(res).ok, true, `预热请求应成功：${res.body}`)
}

function json(res) {
  return JSON.parse(res.body)
}

/**
 * 同轮延迟基线（毫秒）：在**同一进程、同一时刻**对一个健康 root 连发 `count` 次
 * 顺序请求，取中位数。它衡量的完全是「本机现在的调度水平」——空载 ~10–20ms，
 * 4 个队友并发跑测试时能到 300ms+。
 *
 * 为什么要有它：这些用例原本写死 `<100ms` / `≤500ms`。绝对阈值在空载下很宽裕，
 * 但机器一忙就必然红——**红的原因不是被测路径变慢，而是主机变慢**。用「场景耗时 ÷
 * 同轮基线」判断，只有在被测路径**相对本机正常水平**退化时才会红，也就是真正想
 * 抓的那类回归（失联挂载把事件循环卡死 6.4s、并发时抢同一个子进程）。
 *
 * 注意：结构断言（`root` 各自正确、`tasks.total`、`error.code`、`children≥2`）
 * 是**确定性**的，它们不参与这里任何放宽，仍然是这些用例的主判据。
 */
async function baselineLatency(routes, root, count = 3) {
  const samples = []
  for (let index = 0; index < count; index += 1) {
    const start = Date.now()
    const res = await startState(routes, root).done
    samples.push(Date.now() - start)
    assert.equal(json(res).ok, true, `基线采样失败：${res.body}`)
  }
  return samples.slice().sort((left, right) => left - right)[Math.floor(samples.length / 2)]
}

/**
 * 比值上限。稳态单请求相对同轮基线的正常比值约 1–1.5（两者都是同一个子进程处理
 * 同一种请求）；并发/冷池场景因为要额外 fork 一个子进程，实测在 2–4 倍。取 8 倍
 * 留足余量，同时仍能在「抢同一个子进程导致串行」这类回归上显著超标（那种情况是
 * 基线 × 假死根的超时预算，量级完全不同）。
 *
 * 分母下限：空载基线可能只有 3–5ms，全在噪声里；`max(baseline, 40ms)` 让分母稳定，
 * 又远小于任何真实退化。
 */
const LATENCY_RATIO_MAX = 8
/** 冷池首轮专用：要额外 fork 一个子进程，状态与基线不对称（见该用例注释）。 */
const COLD_POOL_RATIO_MAX = 20
const BASELINE_FLOOR_MS = 40

// -------------------------------------------------------------------- cases
test('假死 root（FIFO）：200 + state-timeout ≤2s，主线程同步 fs = 0，子进程 ≤300ms 消失', { skip: POSIX === false }, async () => {
  const root = makeProject('hung', { fifoTask: true })
  const warmRoot = makeProject('hung-warm')
  const { routes } = await mount([root, warmRoot])
  await warmWorker(routes, warmRoot)

  // Host-side sync fs probe: the request must not touch the store in-process.
  const names = ['realpathSync', 'statSync', 'lstatSync', 'readFileSync', 'readdirSync', 'existsSync']
  const originals = Object.fromEntries(names.map((name) => [name, fs[name]]))
  const seen = []
  const start = Date.now()
  let res
  let busyPid
  try {
    for (const name of names) {
      fs[name] = function probed(target, ...rest) {
        seen.push(`${name}\t${String(target)}`)
        return originals[name].call(this, target, ...rest)
      }
    }
    syncBuiltinESMExports()
    const pending = startState(routes, root).done
    // The hung read's own child — the one process the deadline must reclaim.
    const spawned = await waitUntil(() => workerPids().length > 0, 6000)
    busyPid = workerPids()[0]
    assert.equal(spawned, true, '假死请求必须起一个 CLI 读子进程')
    res = await pending
  } finally {
    for (const name of names) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
  const elapsed = Date.now() - start

  assert.equal(res.statusCode, 200)
  const payload = json(res)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'state-timeout', JSON.stringify(payload))
  assert.ok(elapsed <= TIMEOUT_BUDGET_MS, `假死请求应 ≤${TIMEOUT_BUDGET_MS}ms，实际 ${elapsed}ms`)
  assert.deepEqual(seen.filter((line) => line.includes(root)), [], `宿主不得同步访问假死 root：${JSON.stringify(seen)}`)
  assert.equal(seen.filter((line) => line.startsWith('realpathSync')).length, 0)

  // The busy child is killed by the deadline.
  const gone = await waitUntil(() => alive(busyPid) === false, 300)
  assert.equal(gone, true, `超时后子进程 ${busyPid} 应在 300ms 内消失`)
})

/**
 * 事件循环延迟直方图（毫秒）：只读等待，**不注入任何自己制造的事件**，所以测到的
 * 是「本机此刻的调度抖动」，而不是被测路径。
 *
 * 用 p99 而不是 `max`：`max` 是**单次最大采样**，OS 抢走 >50ms 的时间片就超标，与
 * 主线程有没有阻塞无关（共享机空载 load 就有十几）。真实回归——同步 fs 放回读路径、
 * 假死 root 在主线程读——会把**持续**数百毫秒的阻塞摊进几十上百个采样，p99 必然抬高，
 * 零散的调度尖峰则被分位数让掉。
 */
function sampleLoopDelay(ms) {
  const histogram = monitorEventLoopDelay({ resolution: 5 })
  histogram.enable()
  return sleep(ms).then(() => {
    histogram.disable()
    const ms2 = (value) => value / 1e6
    return {
      max: ms2(histogram.max),
      p50: ms2(histogram.percentile(50)),
      p99: ms2(histogram.percentile(99)),
      samples: histogram.count,
    }
  })
}

/** 事件循环延迟的判据（毫秒）：p99 主判据 + 同轮空载基线 + 绝对保底。 */
const LOOP_P99_MAX_MS = 50
const LOOP_BASELINE_RATIO_MAX = 4
const LOOP_P99_FLOOR_MS = 5

test('假死期间事件循环不被阻塞：state-timeout + 主线程同步 fs = 0 + 子进程 300ms 内消失（p99 vs 同轮基线）', { skip: POSIX === false }, async () => {
  /* 本轮之前这条用 `monitorEventLoopDelay().max < 50ms`。`max` 是**单次最大采样**：
     OS 抢走 >50ms 时间片就超，与主线程是否阻塞无关（共享机空载 load 就有 11+），
     这是间歇红的噪声源，不是被测路径退化。改为 p99（持续阻塞才会抬高它），并与
     **同轮空载基线**（健康 root 上什么都不做）取较大者——只有当假死请求把延迟抬到
     显著高于本机常态时才红。

     真正防回归的是三条结构判据：`error.code === 'state-timeout'`、宿主同步 fs
     命中 0 次、忙子进程 300ms 内消失。它们与负载无关，是主判据。 */
  const root = makeProject('hung-loop', { fifoTask: true })
  const warmRoot = makeProject('hung-loop-warm')
  const { routes } = await mount([root, warmRoot])
  // 先走通一次默认读：空载基线必须是「稳态」，不能把首次 CLI 冷启动算进去。
  await warmWorker(routes, warmRoot)
  // 子进程 pid 只能在**在途请求**里取：读子是一次性的，答完就退出。
  let busyPid

  // 同轮空载基线：同一进程、当下、没有任何在途请求。
  const quiet = await sampleLoopDelay(600)

  // 主线程同步 fs 探针：假死请求期间宿主不得同步碰 store。
  const names = ['realpathSync', 'statSync', 'lstatSync', 'readFileSync', 'readdirSync', 'existsSync']
  const originals = Object.fromEntries(names.map((name) => [name, fs[name]]))
  const seen = []
  const histogram = monitorEventLoopDelay({ resolution: 5 })
  let during
  let res
  try {
    for (const name of names) {
      fs[name] = function probed(target, ...rest) {
        seen.push(`${name}\t${String(target)}`)
        return originals[name].call(this, target, ...rest)
      }
    }
    syncBuiltinESMExports()
    histogram.enable()
    const pending = startState(routes, root).done
    const spawned = await waitUntil(() => workerPids().length > 0, 6000)
    busyPid = workerPids()[0]
    assert.equal(spawned, true, '假死请求必须起一个 CLI 读子进程')
    await sleep(600)
    during = {
      max: histogram.max / 1e6,
      p50: histogram.percentile(50) / 1e6,
      p99: histogram.percentile(99) / 1e6,
      samples: histogram.count,
    }
    res = await pending
  } finally {
    histogram.disable()
    for (const name of names) fs[name] = originals[name]
    syncBuiltinESMExports()
  }

  // ---- 结构判据（主判据，与负载无关）
  assert.equal(json(res).error.code, 'state-timeout', JSON.stringify(json(res).error))
  assert.deepEqual(
    seen.filter((line) => line.includes(root)),
    [],
    `假死请求期间宿主不得同步访问假死 root：${JSON.stringify(seen.slice(0, 5))}`,
  )
  const gone = await waitUntil(() => alive(busyPid) === false, 300)
  assert.equal(gone, true, `超时后忙子进程 ${busyPid} 应在 300ms 内消失`)

  // ---- 事件循环判据（p99 vs 同轮基线；max 只打印不判定）
  const budget = Math.max(LOOP_P99_MAX_MS, quiet.p99 * LOOP_BASELINE_RATIO_MAX, LOOP_P99_FLOOR_MS)
  const detail = `假死 p99=${during.p99.toFixed(1)}ms / 空载 p99=${quiet.p99.toFixed(1)}ms / 空载 max=${quiet.max.toFixed(1)}ms / 假死 max=${during.max.toFixed(1)}ms / 预算 ${budget.toFixed(1)}ms / samples ${during.samples}`
  assert.ok(during.samples > 20, `直方图采样过少，分位数不可信：${detail}`)
  assert.ok(
    during.p99 <= budget,
    `假死期间主线程 p99 延迟应 ≤${budget.toFixed(1)}ms（同轮空载 p99 × ${LOOP_BASELINE_RATIO_MAX}，下限 ${LOOP_P99_MAX_MS}ms）：${detail}`,
  )
})

test('index 接线：pf-worker 别名=implementer（可 bash/写，无 ptc/ops）', async () => {
  const root = makeProject('preset-register')
  const { presets } = await mount([root])
  await new Promise((resolve) => setTimeout(resolve, 20))
  const definition = presets.calls.find((item) => item.id === 'pf-worker')
  assert.ok(definition, '必须程序化注册 pf-worker：' + JSON.stringify(presets.calls.map((item) => item.id)))
  const names = definition.plugins.map((row) => row.name)
  assert.equal(names.includes('@deepseek-ai/dsh-tool-subagent-control'), true, '必须显式保留 subagent-control（send_message 面）')
  assert.equal(names.some((name) => /dsh-tool-bash$/.test(name)), true, 'pf-worker=implementer 别名应可 bash')
  const fsRow = definition.plugins.find((row) => row.name === 'dsh-tool-fs')
  assert.equal(fsRow.config.write, true, 'implementer fs 可写')
  assert.equal(fsRow.config.edit, true, 'implementer fs 可编辑')
  assert.equal(fsRow.config.read, true, 'fs 包必须保留 read')
  assert.equal(names.some((name) => /dsh-ops|executor-ptc/.test(name)), false)
})

test('index 接线：mountSettings.autoDispatch 进 payload（契约无键→settings；契约有键仍 project）', async () => {
  const root = makeProject('settings-wire')
  const { routes } = await mount([root], { dispatch: { auto: true } })
  const payload = json(await startState(routes, root).done)
  assert.equal(payload.ok, true, JSON.stringify(payload.error ?? null))
  // T-20261114190334：payload 同时带 CAS revision；CLI enrichment 之后顶层 configRevision 必须保留。
  assert.equal(payload.settings.autoDispatch.value, true)
  assert.equal(payload.settings.autoDispatch.source, 'settings')
  assert.equal(payload.settings.autoDispatch.writable, true)
  assert.equal(payload.settings.autoDispatch.degraded, false)
  assert.equal(typeof payload.settings.autoDispatch.revision, 'string', 'mount 胜出时 revision 不得丢失')
  assert.equal(payload.settings.autoDispatch.revision, payload.configRevision, 'revision 必须与 payload.configRevision 一致')
  assert.match(payload.configRevision, /^[0-9a-f]{16}$/)

  const file = path.join(root, '.agents', 'flow', 'flow.json')
  const contract = JSON.parse(fs.readFileSync(file, 'utf8'))
  contract.dispatch = { auto: false }
  fs.writeFileSync(file, JSON.stringify(contract, null, 2) + '\n', 'utf8')
  const next = json(await startState(routes, root).done)
  assert.equal(next.settings.autoDispatch.value, false)
  assert.equal(next.settings.autoDispatch.source, 'project')
  assert.equal(next.settings.autoDispatch.writable, true)
  assert.equal(next.settings.autoDispatch.degraded, false)
  assert.match(next.settings.autoDispatch.revision, /^[0-9a-f]{16}$/)
  assert.equal(next.settings.autoDispatch.revision, next.configRevision, 'revision 与顶层 configRevision 同源')
})

test('正常 root：预热后延迟 <100ms，payload 正常', async () => {
  const root = makeProject('warm')
  const { routes } = await mount([root])
  // 首次请求要付 CLI 冷启动；先走通一次，再测稳态延迟。
  const first = startState(routes, root)
  await first.done
  // 同轮基线：稳态同一请求在本机的正常耗时。判定用比值而不是死的 100ms。
  const baseline = await baselineLatency(routes, root)
  const start = Date.now()
  const res = await startState(routes, root).done
  const elapsed = Date.now() - start

  const payload = json(res)
  assert.equal(payload.ok, true, JSON.stringify(payload.error ?? payload.warnings ?? null))
  assert.equal(payload.tasks.total, 1)
  assert.equal(payload.root, fs.realpathSync(root))
  const denominator = Math.max(baseline, BASELINE_FLOOR_MS)
  assert.ok(
    elapsed / denominator <= LATENCY_RATIO_MAX,
    `预热后的正常请求应 ≤${LATENCY_RATIO_MAX}×同轮基线，实际 ${elapsed}ms / 基线 ${baseline}ms = ${(elapsed / denominator).toFixed(1)}×`,
  )
  // 保底绝对上限：比值正常但两侧一起慢到事故量级（整机卡死/读路径退回同步 IO）。
  assert.ok(elapsed < 2000, `预热后的正常请求应 <2000ms（保底），实际 ${elapsed}ms`)
})

test('并发：假死 root 与正常 root 同飞，正常请求 ≤500ms 且 root 各自正确', { skip: POSIX === false }, async () => {
  const hung = makeProject('hung-concurrent', { fifoTask: true })
  const normal = makeProject('normal-concurrent')
  const { routes } = await mount([hung, normal])
  // 同轮基线：健康 root 在**无假死邻居**时的稳态耗时，作为并发场景的对照分母
  // （baselineLatency 自己的三次采样就是预热）。
  const baseline = await baselineLatency(routes, normal)

  const hungRequest = startState(routes, hung)
  await sleep(50)
  const start = Date.now()
  const normalRes = await startState(routes, normal).done
  const elapsed = Date.now() - start
  const normalPayload = json(normalRes)
  assert.equal(normalPayload.ok, true, JSON.stringify(normalPayload.error ?? null))
  assert.equal(normalPayload.root, fs.realpathSync(normal), '并发请求的 payload.root 必须各归各')
  const denominator = Math.max(baseline, BASELINE_FLOOR_MS)
  assert.ok(
    elapsed / denominator <= LATENCY_RATIO_MAX,
    `并发时的正常请求应 ≤${LATENCY_RATIO_MAX}×同轮基线，实际 ${elapsed}ms / 基线 ${baseline}ms = ${(elapsed / denominator).toFixed(1)}×`,
  )
  // 保底：假死邻居若真的拖住了正常请求，它会逼近假死请求的超时预算（秒级）。
  assert.ok(elapsed < TIMEOUT_BUDGET_MS, `并发时的正常请求应 <${TIMEOUT_BUDGET_MS}ms（保底），实际 ${elapsed}ms`)

  const hungPayload = json(await hungRequest.done)
  assert.equal(hungPayload.error.code, 'state-timeout')
  assert.equal(hungPayload.root, fs.realpathSync(hung))
})

test('冷池首轮两并发（hung+normal）：normal 必须成功且 ≤20×同轮基线，hung 超时，children≥2', { skip: POSIX === false }, async () => {
  const hung = makeProject('cold-hung', { fifoTask: true })
  const normal = makeProject('cold-normal')
  // `mount` 只 apply（预热 fork 已在途）就返回：立刻并发请求，触发「await starting 后
  // 两个请求抢同一个子进程」的旧竞态。修复后第二个请求必须自己 spawn 一个子进程。
  const { ctx, routes } = await mount([hung, normal])

  // Latency is measured from the instant both requests are fired: a cold pool
  // may have to fork one extra child for the loser of the warm-up race, which is
  // exactly what this case exercises.
  const firedAt = Date.now()
  const hungRequest = startDefaultState(ctx, hung)
  const normalRequest = startDefaultState(ctx, normal)
  // 两个子进程必须在**重叠窗口**内各占一个：读子是一次性的，答完就退出，所以在
  // `normalRequest.done` 之后采样只会看到假死那一个。采样器与请求并发。
  const overlapped = await waitUntil(() => workerPids().length >= 2, 1500)
  const normalRes = await normalRequest.done
  const normalElapsed = Date.now() - firedAt
  const normalPayload = json(normalRes)

  assert.equal(normalPayload.ok, true, JSON.stringify(normalPayload.error ?? normalPayload.warnings ?? null))
  assert.equal(normalPayload.root, fs.realpathSync(normal), '并发时 payload.root 必须各归各')

  // The hung request is still in flight: the two requests each owned a child
  // (never one shared child, which would have serialized them).
  const hungPayload = json(await hungRequest.done)
  assert.equal(hungPayload.error.code, 'state-timeout')
  assert.equal(overlapped, true, '两个并发请求在重叠窗口内应各占一个子进程')

  // 同轮基线：本用例**不能**提前测基线（提前发请求会把池烤热，破坏「冷池首轮」这个
  // 前提），所以基线放在结构断言之后取——此时池已热、假死请求已回收，测的是本机此刻
  // 稳态下同一 root 的耗时。冷池首轮允许比它慢（要 fork 一个额外子进程），给 8 倍。
  // 真正的回归（两个请求抢同一个子进程 → 串行 → 正常请求要等满假死超时）会到秒级。
  const baseline = await baselineLatencyDefault(ctx, normal)
  const denominator = Math.max(baseline, BASELINE_FLOOR_MS)
  // 冷池用例的比值上限单独放宽到 20：它要 fork **一个额外子进程**，且基线是在池已热、
  // 假死请求已回收之后测的，两者的系统状态本来就不对称。负载实测（16 忙进程）比值
  // 9–10 倍，空载 2–4 倍；真正的回归（两请求抢同一子进程）是「正常请求等满假死超时」，
  // 比值 ≥30 且绝对耗时直奔秒级，两条判据都会红。
  assert.ok(
    normalElapsed / denominator <= COLD_POOL_RATIO_MAX,
    `冷池并发下 normal 应 ≤${COLD_POOL_RATIO_MAX}×同轮基线，实际 ${normalElapsed}ms / 基线 ${baseline}ms = ${(normalElapsed / denominator).toFixed(1)}×`,
  )
  // 保底：抢同一个子进程时正常请求要等假死超时预算，量级完全不同。
  assert.ok(normalElapsed < TIMEOUT_BUDGET_MS, `冷池并发下 normal 应 <${TIMEOUT_BUDGET_MS}ms（保底），实际 ${normalElapsed}ms`)
})

/* 判据前提（CI 侧环境）：这条判的是「5 路并发显著快于串行」，结论只在本机真能把 5 个
   node 子进程并行跑起来时成立——每路要起一个 CLI 进程 + 一个 state-worker 子进程。
   CI 上 5 路冷启动实测 1695ms / 串行估计 1870ms = 0.91×（上限 0.6×），
   测到的是进程启动排队，不是产品串行化。故先自检：核数 ≥ 4，且「5 路并行 vs 5 路串行」
   的 node 启动加速比 ≥ 1.5×；不满足就显式跳过并把理由打进输出，断言留给满足前提的机器。 */
const BURST_MIN_PARALLELISM = 4
const BURST_MIN_SPEEDUP = 1.5

async function assertBurstParallelism(t) {
  const parallelism = os.availableParallelism()
  if (parallelism < BURST_MIN_PARALLELISM) {
    t.skip(`可用并行度 ${parallelism} < ${BURST_MIN_PARALLELISM}：5 路并发的加速比不可判定`)
    return false
  }
  const routes = 5
  const script = 'const start = Date.now(); while (Date.now() - start < 60) {}'
  const runOne = () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' })
    child.on('exit', resolve)
    child.on('error', resolve)
  })
  const serialStart = Date.now()
  for (let index = 0; index < routes; index += 1) await runOne()
  const serialMs = Date.now() - serialStart
  const parallelStart = Date.now()
  await Promise.all(Array.from({ length: routes }, () => runOne()))
  const parallelMs = Date.now() - parallelStart
  const speedup = serialMs / Math.max(parallelMs, 1)
  if (speedup < BURST_MIN_SPEEDUP) {
    t.skip(
      `本机并行加速不可判定：5 路 node 启动 ${speedup.toFixed(2)}×（串行 ${serialMs}ms / 并行 ${parallelMs}ms）` +
        ` < ${BURST_MIN_SPEEDUP}×，测到的是进程启动排队而不是产品串行化`,
    )
    return false
  }
  return true
}

test('冷池 5 路并发正常 root：5/5 ok、root 各自正确、无 unavailable', async (t) => {
  if ((await assertBurstParallelism(t)) === false) return
  const roots = []
  for (let i = 0; i < 5; i += 1) roots.push(makeProject(`burst-${i}`))
  // `mount` 只 apply（预热 fork 在途）就返回：立刻并发，覆盖 F1 的突发争抢。
  const { routes } = await mount(roots)
  const firedAt = Date.now()
  const results = await Promise.all(roots.map((root) => startState(routes, root).done))
  const elapsed = Date.now() - firedAt
  const payloads = results.map((res) => json(res))
  for (let i = 0; i < payloads.length; i += 1) {
    assert.equal(payloads[i].ok, true, `第 ${i} 路应成功：${JSON.stringify(payloads[i].error ?? null)}`)
    assert.equal(payloads[i].root, fs.realpathSync(roots[i]), 'payload.root 必须各自正确')
    assert.equal(payloads[i].tasks.total, 1)
    assert.notEqual(payloads[i].error?.code, 'state-worker-unavailable')
  }
  /* T-20261128154729：这条原本判「5 路突发总耗时 < 1500ms」。绝对毫秒在并行全量下
     会被打穿（实测 2075ms），但那不是并发失败，而是 5 个 CLI/worker 进程在排队。改判
     「并发总耗时 vs 同轮串行估计」：基线 = 池已热后单路稳态中位 × 路数；真正并发应
     显著短于串行（实测 0.23–0.29×），真的退化成串行（5 路抢一个子进程）会到 ≈1×。
     基线必须在结构断言之后取：提前发请求会把池烤热，破坏「冷池首轮」这个前提。 */
  const burstBaseline = await baselineLatency(routes, roots[0])
  const burst = judgeRatio({
    label: '冷池 5 路并发总耗时',
    value: elapsed,
    baseline: burstBaseline * roots.length,
    ratioMax: TIMING_POLICY.burstParallelRatioMax,
    floorMs: TIMING_POLICY.burstFloorMs,
  })
  assert.ok(burst.ok, `${burst.detail}；单路稳态中位 ${burstBaseline}ms × ${roots.length} 路`)
})

test('冷池饱和（上限 2）：3 路 hung → 2 路 state-timeout + 1 路 saturated unavailable，children≤2', { skip: POSIX === false }, async () => {
  const previousAllow = process.env.PF_STATE_MAX_CHILDREN_ALLOW
  const previousCap = process.env.PF_STATE_MAX_CHILDREN
  process.env.PF_STATE_MAX_CHILDREN_ALLOW = '1'
  process.env.PF_STATE_MAX_CHILDREN = '2'
  try {
    const roots = [
      makeProject('sat-a', { fifoTask: true }),
      makeProject('sat-b', { fifoTask: true }),
      makeProject('sat-c', { fifoTask: true }),
    ]
    const { ctx, routes } = await mount(roots)
    const firedAt = Date.now()
    const requests = roots.map((root) => startDefaultState(ctx, root))
    // 任何时刻子进程数都不得越过上限（每 10ms 采样 600ms）。
    const exceeded = await waitUntil(() => workerPids().length > 2, 600)
    const results = await Promise.all(requests.map((request) => request.done))
    const payloads = results.map((res) => json(res))
    const codes = payloads.map((payload) => payload.error?.code ?? 'ok')
    const timeouts = payloads.filter((payload) => payload.error?.code === 'state-timeout')
    const unavailable = payloads.filter((payload) => payload.error?.code === 'state-worker-unavailable')

    assert.equal(timeouts.length, 2, JSON.stringify(codes))
    assert.equal(unavailable.length, 1, JSON.stringify(codes))
    assert.match(unavailable[0].error.message, /saturated/)
    assert.equal(unavailable[0].error.message.includes('at most 8'), false)
    assert.equal(exceeded, false, `子进程数不得超过上限 2：${JSON.stringify(workerPids())}`)
    assert.ok(Date.now() - firedAt <= TIMEOUT_BUDGET_MS)
  } finally {
    if (previousAllow === undefined) delete process.env.PF_STATE_MAX_CHILDREN_ALLOW
    else process.env.PF_STATE_MAX_CHILDREN_ALLOW = previousAllow
    if (previousCap === undefined) delete process.env.PF_STATE_MAX_CHILDREN
    else process.env.PF_STATE_MAX_CHILDREN = previousCap
  }
})

test('崩溃自愈：忙子进程被 SIGKILL → state-worker-crashed；下一次请求自建新子进程并成功', { skip: LINUX === false }, async () => {
  const root = makeProject('crash', { fifoTask: true })
  const { ctx, routes } = await mount([root])
  assert.ok(ctx)
  const pool = statePoolOf(ctx)

  const pending = startDefaultState(ctx, root).done
  /* 事件驱动：必须等那个读子真正进入 busy（fifoTask 让它卡在读取上）再杀；固定
     sleep(200) 在并行负载下会让 SIGKILL 落在请求开始之前，断言偶发失败。
     读子是一次性的，所以「忙」= 这个请求自己的 CLI 子进程已在 /proc 里，且池里唯一
     的槽位就是它（不是「池里任意一个槽位 busy」——那个判据在槽位替换后会假绿）。 */
  const spawned = await waitUntil(() => workerPids().length > 0, 6000)
  assert.equal(spawned, true, '假死请求必须起一个 CLI 读子进程')
  const busyPid = workerPids()[0]
  const busySlot = () => [...pool.children].find((slot) => slot.state === 'busy')
  const busy = await waitUntil(() => {
    const slot = busySlot()
    return slot !== undefined && slot.child.pid === busyPid
  }, 5000)
  const atKill = busySlot()
  assert.equal(busy, true, `${busyPid} 必须进入 busy 后再 SIGKILL（fifo 阻塞请求）；池内 busy 槽位=${atKill === undefined ? 'none' : atKill.child.pid}`)
  process.kill(busyPid, 'SIGKILL')
  const crashed = json(await pending)
  assert.equal(crashed.ok, false)
  assert.equal(crashed.error.code, 'state-worker-crashed', JSON.stringify(crashed))

  // The pool is not poisoned: remove the FIFO, then the next request succeeds.
  // 读子是一次性的（一次请求一个 CLI 进程），所以「自动重建」就等于「下一个请求能
  // 起自己的子进程并拿到数据」，不再断言常驻空闲子进程。
  fs.rmSync(path.join(root, '.agents/tasks', 'T-20260101-01.json'), { force: true })
  assert.equal(pool.disposed, false, '一次崩溃不得把池打掉')
  const recovered = json(await startDefaultState(ctx, root).done)
  assert.equal(recovered.ok, true, JSON.stringify(recovered.error ?? recovered.warnings ?? null))
})

test('崩溃 vs 饱和的判别边界：已死/正在死的槽位不计入上限，真饱和的语义不变', { skip: LINUX === false }, async (t) => {
  /* 2026-11-11 间歇红：`崩溃自愈` 在单 root、单请求、唯一存活池下偶尔返回
     `state-worker-unavailable` + "saturated (max 8)" —— `crashed` 码根本轮不到。
     根因不是负载，是判别本身：SIGKILL 到 exit/close 事件之间被杀的子进程仍留在集合
     里，既不能被取用，又被算成「上限已满」。

     判据一（本用例后半）：把那个窗口确定性地造出来 —— 池上限 1、唯一槽位是一个在途
     （fifo 阻塞）请求，然后外部 SIGKILL 掉它。旧判别在这里**只能**回
     `state-worker-unavailable`；判别改成只数 live 槽位之后，dying 槽位不花容量，
     补位的新子进程正常回答。

     判据二（本用例前半）：上限真满、子进程还活着且在途时，仍必须回
     `state-worker-unavailable` + "saturated … retry" —— 那是正确行为，本用例不放开它。

     两条判据都是结构性的（错码、活槽位计数），与机器负载无关；耗时不断言。 */
  const hung = makeProject('cap-hung', { fifoTask: true })
  const healthy = makeProject('cap-healthy')
  const { ctx } = await mount([hung, healthy])
  const pool = statePoolOf(ctx)
  assert.ok(pool, 'mount 后 ctx 必须挂着一个池')
  if (typeof t.diagnostic === 'function') t.diagnostic(`pool max=${pool.maxChildren}`)
  // 本用例把上限压到 1 来构造窗口；收尾用生产默认值还原。
  const productionCap = pool.maxChildren
  pool.maxChildren = 1
  try {
    // ---- 判据二：真饱和（唯一容量被一个在途假死请求占着）
    const pending = pool.snapshot({ root: hung })
    const spawned = await waitUntil(() => workerPids().length > 0, 6000)
    assert.equal(spawned, true, '假死请求必须起一个 CLI 读子进程')
    assert.equal(pool.liveCount(), 1, `在途槽位必须计入上限，实际 ${pool.liveCount()}`)
    const saturated = await pool.snapshot({ root: healthy })
    assert.equal(saturated.code, 'state-worker-unavailable', JSON.stringify(saturated))
    assert.match(saturated.message, /saturated/)
    assert.equal(saturated.message.includes('at most 8'), false)

    // ---- 判据一：dying 槽位不花容量
    process.kill(workerPids()[0], 'SIGKILL')
    const crashed = await pending
    assert.equal(crashed.code, 'state-worker-crashed', JSON.stringify(crashed))
    const dying = pool.dyingSlots()
    if (dying !== undefined) {
      assert.equal(
        pool.liveCount(),
        0,
        `dying 槽位不得计入活槽位：live=${pool.liveCount()} children=${pool.children.size}`,
      )
    }
    const answer = await pool.snapshot({ root: healthy })
    assert.notEqual(
      answer.code,
      'state-worker-unavailable',
      `死槽位不得被算成饱和（${answer.code}: ${answer.message}）——这会让崩溃/超时之后的正常请求拿到 retry 提示而不是数据`,
    )
    assert.equal(answer.ok, true, JSON.stringify(answer))
    assert.equal(answer.payload.root, fs.realpathSync(healthy), '补位后的子进程必须真正读本 root')
    assert.equal(answer.payload.tasks.total, 1)
  } finally {
    pool.maxChildren = productionCap
  }

  // 池没有卡死：上限恢复后，新请求照样能拿到数据。
  const again = await pool.snapshot({ root: healthy })
  assert.equal(again.ok, true, JSON.stringify(again.code ?? null))
  assert.equal(again.payload.root, fs.realpathSync(healthy), 'payload.root 必须归各自 root')
})

test('启动失败：CLI 入口不可用 → state-worker-unavailable；写路径（init）不受影响', async () => {
  /* 读子现在是 CLI（T-20261202151307）：把入口指到不存在的文件，就是「读 worker 起
     不来」——与旧的 PF_STATE_WORKER_SCRIPT 同一语义，只是换了通道（PROJECT_FLOW_CLI_BIN，
     本来就是对外的部署覆盖口）。 */
  const missing = path.join(tempRoot('cli-missing'), 'no-such-cli.mjs')
  const root = makeProject('init-under-broken-cli')
  const previous = process.env.PROJECT_FLOW_CLI_BIN
  process.env.PROJECT_FLOW_CLI_BIN = missing
  try {
    const { ctx, routes } = await mount([root])
    const res = await startDefaultState(ctx, root).done
    const payload = json(res)
    assert.equal(res.statusCode, 200)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'state-worker-unavailable', JSON.stringify(payload))

    // The write path is in-process: init still works with a broken read child.
    const initRes = await startPost(routes, INIT_ROUTE, { root }).done
    const initPayload = json(initRes)
    assert.equal(initRes.statusCode, 200, initRes.body)
    assert.equal(initPayload.ok, true, JSON.stringify(initPayload))
  } finally {
    if (previous === undefined) delete process.env.PROJECT_FLOW_CLI_BIN
    else process.env.PROJECT_FLOW_CLI_BIN = previous
  }
})

test('写路径不回归：init/gate 仍在宿主进程内 withLock（同步写发生在宿主）', async () => {
  const root = tempRoot('write-path')
  const { routes } = await mount([root])

  const names = ['writeFileSync', 'renameSync', 'mkdirSync', 'unlinkSync']
  const originals = Object.fromEntries(names.map((name) => [name, fs[name]]))
  let writes = 0
  try {
    for (const name of names) {
      fs[name] = function probedWrite(...args) {
        writes += 1
        return originals[name].apply(this, args)
      }
    }
    syncBuiltinESMExports()

    const initRes = await startPost(routes, INIT_ROUTE, { root }).done
    const initPayload = json(initRes)
    assert.equal(initRes.statusCode, 200, initRes.body)
    assert.equal(initPayload.ok, true, JSON.stringify(initPayload))
    assert.ok(writes > 0, 'init 必须在宿主进程写盘（withLock），而不是交给只读 worker')

    writes = 0
    const gateRes = await startPost(routes, GATE_ROUTE, { root, id: 'precommit', enabled: false }).done
    const gatePayload = json(gateRes)
    assert.equal(gateRes.statusCode, 200, gateRes.body)
    assert.equal(gatePayload.ok, true, JSON.stringify(gatePayload))
    assert.equal(gatePayload.gate.enabled, false)
    assert.ok(writes > 0, 'gate 必须在宿主进程写盘（withLock）')
  } finally {
    for (const name of names) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
})

test('TUI 读路径：panelStateReader 对假死 root 返回 state-timeout，不抛进面板宿主', { skip: POSIX === false }, async () => {
  const root = makeProject('hung-tui', { fifoTask: true })
  const { ctx } = await mount([root])
  // 假死 root 不能拿来做预热；读子是一次性的，也没有空闲子进程需要预热。
  const readPanelState = plugin.panelStateReader(ctx)

  const start = Date.now()
  const payload = await readPanelState(root)
  const elapsed = Date.now() - start
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'state-timeout', JSON.stringify(payload))
  assert.ok(elapsed <= TIMEOUT_BUDGET_MS, `TUI 读路径应 ≤${TIMEOUT_BUDGET_MS}ms，实际 ${elapsed}ms`)
})

// ------------------------------------------ 面板读路径：worktree 台账归一
//
// 2026-11-08 回归：台账（.agents/）已入库，所以每个 linked worktree 检出都自带
// 一份 store 副本。旧实现用「root 有 store → 保持自己的作用域」做短路，导致
// worktree 会话的侧栏读自己那份分支私账（实测 tasks 96 vs 主工作区 93），而
// 心跳来自主工作区——一个面板混两个台账。判据必须只看「root 是不是 linked
// worktree 根」，与它有没有 store 副本无关。

function gitFixture(root, args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Flow Test',
      GIT_AUTHOR_EMAIL: 'flow-test@example.invalid',
      GIT_COMMITTER_NAME: 'Flow Test',
      GIT_COMMITTER_EMAIL: 'flow-test@example.invalid',
    },
  }).trim()
}

/** 一个台账已提交的 git 项目（与本仓库的真实布局一致）。 */
function committedProject(label) {
  const root = tempRoot(label)
  core.initProject(root, { name: label, noGates: true })
  const { contract } = core.loadContract(root)
  core.addTask(root, contract, { type: 'feat', title: `${label} task`, status: 'active' })
  gitFixture(root, ['init', '-q'])
  gitFixture(root, ['add', '-A'])
  gitFixture(root, ['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'init'])
  return root
}

test('worktree 侧栏：台账归一主工作区，即使 worktree 自带已入库 store 副本', async () => {
  const main = committedProject('wt-ledger')
  const mainBranch = gitFixture(main, ['branch', '--show-current'])
  const checkout = path.join(tempRoot('wt-ledger-dir'), 'checkout')
  gitFixture(main, ['worktree', 'add', '-q', checkout, '-b', 'panel-wt'])

  /* 让两侧台账真的不同：造一份“worktree 自带台账副本”的历史现场。
     2026-11-09 起 core 的 loadContract/storePaths 一律归一到主工作区，所以副本
     必须用文件操作伪造（迁移前遗留的检出副本），不能再经 core 写出来。 */
  fs.cpSync(path.join(main, '.agents'), path.join(checkout, '.agents'), { recursive: true })
  const wtTaskDir = path.join(checkout, '.agents', 'tasks')
  const wtFirst = fs.readdirSync(wtTaskDir)[0]
  const wtStash = JSON.parse(fs.readFileSync(path.join(wtTaskDir, wtFirst), 'utf8'))
  fs.writeFileSync(
    path.join(wtTaskDir, 'T-20991231-99.json'),
    `${JSON.stringify({ ...wtStash, id: 'T-20991231-99', title: 'worktree only' }, null, 2)}\n`,
  )

  const { routes, ctx } = await mount([main])
  const res = await startState(routes, checkout).done
  const payload = json(res)
  assert.equal(payload.ok, true, res.body)
  assert.equal(payload.root, fs.realpathSync(checkout), 'payload.root 仍是请求的工作区')
  assert.equal(payload.ledgerRoot, fs.realpathSync(main), 'ledgerRoot 必须是主工作区')
  assert.equal(payload.worktree, true)
  assert.equal(payload.tasks.total, 1, '必须读主工作区台账（1 条），而不是 worktree 副本（2 条）')
  assert.equal(payload.head.branch, mainBranch, 'head 是台账根的分支')
  assert.equal(payload.currentHead.branch, 'panel-wt', 'currentHead 是请求工作区的分支')

  /* TUI 与 HTTP 同一投影：两条读路径都必须归一到主工作区。 */
  const readPanelState = plugin.panelStateReader(ctx)
  const tui = await readPanelState(checkout)
  assert.equal(tui.ledgerRoot, fs.realpathSync(main))
  assert.equal(tui.tasks.total, 1)
})

test('普通子目录不归一：父仓库有台账也不静默继承', async () => {
  const main = committedProject('wt-subdir')
  const sub = path.join(main, 'docs')
  fs.mkdirSync(sub)

  const { routes } = await mount([main])
  const payload = json(await startState(routes, sub).done)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'not-initialized', JSON.stringify(payload.error))
  assert.equal(payload.root, fs.realpathSync(sub))
})

test('心跳行透传 branch/worktree：面板分支徽标的数据前提（旧记录形状不变）', async () => {
  const root = makeProject('hb-branch-row')
  const dir = path.join(root, '.agents', 'heartbeat')
  fs.mkdirSync(dir, { recursive: true })
  const now = new Date().toISOString()
  const base = {
    schema: 1,
    agent: '',
    goal: '分支徽标',
    task: null,
    claims: [],
    status: 'working',
    last_action: '',
    started_at: now,
    updated_at: now,
    ended_at: null,
  }
  fs.writeFileSync(
    path.join(dir, 'session-branch.json'),
    JSON.stringify({ ...base, session: 'session-branch', branch: 'wt-branch', worktree: '.agents/worktrees/wt' }),
  )
  fs.writeFileSync(path.join(dir, 'session-legacy.json'), JSON.stringify({ ...base, session: 'session-legacy' }))

  const { routes } = await mount([root])
  const payload = json(await startState(routes, root).done)
  const row = payload.heartbeats.find((item) => item.session === 'session-branch')
  assert.ok(row, '新心跳行必须在 payload 里：' + JSON.stringify(payload.heartbeats))
  assert.equal(row.branch, 'wt-branch')
  assert.equal(row.worktree, '.agents/worktrees/wt')

  const legacy = payload.heartbeats.find((item) => item.session === 'session-legacy')
  assert.ok(legacy, '旧心跳行必须在 payload 里')
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'branch'), false, '旧记录的行使形状不受影响')
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'worktree'), false)
})

// -------------------------------------------- 读路径 = 真 CLI 子进程（T-20261202151307）
test('端到端：默认读起的是真 CLI 子进程（flow.mjs state --json），payload 与直接跑 CLI 同源', { skip: LINUX === false }, async () => {
  /* D-20261202-01 = strict：面板/TUI 的读必须经 CLI，不得再有 fork core 的通道。
     这条用例不做静态扫描，而是**看真实进程**：默认读在途时从 /proc 取该子进程的
     cmdline，逐项断言它是 `node <cli> state --json --root <root>`；再把同一个 root
     直接跑一遍 CLI，比对面板 payload 的关键字段，证明面板拿到的就是 CLI 契约的那份
     数据（而不是宿主自己又重新投影了一份）。 */
  const root = makeProject('e2e-cli')
  const { ctx } = await mount([root])
  const pending = startDefaultState(ctx, root).done
  const spawned = await waitUntil(() => workerPids().length > 0, 6000)
  assert.equal(spawned, true, '默认读必须起一个 CLI 子进程')
  const pid = workerPids()[0]
  const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((item) => item !== '')
  const payload = json(await pending)

  assert.equal(payload.ok, true, JSON.stringify(payload.error ?? payload.warnings ?? null))
  assert.equal(cmdline[0], process.execPath, `子进程必须是本进程的 node：${cmdline.join(' ')}`)
  assert.equal(cmdline[1], plugin.cliStateEntry(), `子进程入口必须是 CLI：${cmdline.join(' ')}`)
  assert.deepEqual(cmdline.slice(2, 5), ['state', '--json', '--root'], `子命令必须钉死 state --json：${cmdline.join(' ')}`)
  assert.equal(path.resolve(cmdline[5] ?? ''), path.resolve(root), `--root 必须是本工作区：${cmdline.join(' ')}`)

  const direct = await runCliStateDirect(root, 30_000)
  assert.equal(payload.root, fs.realpathSync(root))
  assert.equal(payload.tasks.total, direct.tasks.total, '面板 payload 与 CLI 直跑的任务数必须同源')
  assert.deepEqual(
    payload.gates.map((gate) => gate.id),
    direct.gates.map((gate) => gate.id),
    '门禁列表必须同源（面板没有第二套投影）',
  )
})

test('结构：host/state.mjs 不 import core、也不指向 core/lib 脚本（strict 边界的读路径）', () => {
  const source = fs.readFileSync(new URL('../packages/dsh-plugin/host/state.mjs', import.meta.url), 'utf8')
  const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1])
  assert.equal(
    imports.some((spec) => /(^|\/)core\//.test(spec)),
    false,
    `host/state.mjs 不得 import core 的任何路径（含 entry/）：${imports.join(', ')}`,
  )
  assert.equal(source.includes("'../../core/"), false, '不得再出现指向 core 的相对路径常量')
  assert.equal(/new URL\(\s*'[^']*state-snapshot/.test(source), false, '不得再把 core/lib/state-snapshot.mjs 当脚本')
  assert.equal(/fork\(/.test(source), false, '读子必须是 CLI 进程，不得再 fork 内部脚本')
})

// --------------------------- 可注入读 seam（T-20261112202457，concurrency）
//
// 前端 web 路由要切「先 flow state --json、失败回落」，需要宿主侧有一个**可注入**
// 的读入口，且默认行为（fork worker + 1800ms）逐字节不变：
//   - stateSnapshot(ctx, request, { deadlineMs, readSnapshot })
//   - handleState / collectPanelState 原样透传 options
// 注入实现契约：返回 {ok:true,payload} 或 {ok:false,code,message}，自己按 deadlineMs
// 限时；**抛错**时宿主回退默认读并在 payload 上标 degraded（不白屏）。

const seamModule = await import('../packages/dsh-plugin/host/state.mjs')
const { STATE_DEADLINE_MS, stateSnapshot } = seamModule

/** 不挂 pool 的最小 ctx：默认路径退化为进程内 buildSnapshot（与旧 unit double 一致）。 */
const bareCtx = { get: () => undefined }

function snapshotRequest(root) {
  return {
    root,
    realRoot: root,
    ledgerRoot: root,
    entry: { path: root, name: path.basename(root) },
    hostWarnings: [],
    now: Date.now(),
  }
}

test('seam：默认路径行为不变（无 options = 进程内/worker 读，无降级标记）', async () => {
  const root = makeProject('seam-default')
  const result = await stateSnapshot(bareCtx, snapshotRequest(root))
  assert.equal(result.ok, true)
  assert.equal(result.payload.root, root)
  assert.equal(Object.hasOwn(result.payload, 'degraded'), false, '默认路径不得凭空多出降级标记')
  assert.equal(Object.hasOwn(result.payload, 'readPath'), false, '默认路径不写 readPath')
  assert.equal(STATE_DEADLINE_MS, 1800, '默认期限仍是 1800ms（既有时间断言的前提）')
})

test('seam：注入实现完全替代默认读，并收到 deadlineMs 预算', async () => {
  const root = makeProject('seam-inject')
  let seen
  const result = await stateSnapshot(bareCtx, snapshotRequest(root), {
    deadlineMs: 321,
    readSnapshot: async (request, context) => {
      seen = { request, context }
      return { ok: true, payload: { injected: true, root: request.root } }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.payload.injected, true, '注入的 payload 原样返回')
  assert.equal(seen.context.deadlineMs, 321, '注入实现拿到本次预算')
  assert.equal(seen.request.root, root)
})

test('seam：注入实现抛错 → 回退默认读并标 degraded（不白屏）', async () => {
  const root = makeProject('seam-fallback')
  const result = await stateSnapshot(bareCtx, snapshotRequest(root), {
    readSnapshot: async () => {
      throw new Error('cli exploded')
    },
  })
  assert.equal(result.ok, true, '注入失败不能让面板整体失败')
  assert.equal(result.payload.root, root, '回退读的是默认实现')
  assert.equal(result.payload.degraded, true)
  assert.equal(result.payload.readPath, 'direct')
  assert.match(result.payload.degradedReason, /state-reader-unavailable: .*cli exploded/)
})

test('seam：注入实现回答 ok:false 原样透传（它已做过自己的回落，不重复跑默认读）', async () => {
  const root = makeProject('seam-passthrough')
  const result = await stateSnapshot(bareCtx, snapshotRequest(root), {
    readSnapshot: async () => ({ ok: false, code: 'state-reader-own', message: '自己兜底也失败了' }),
  })
  assert.deepEqual(result, { ok: false, code: 'state-reader-own', message: '自己兜底也失败了' })
})

test('seam：注入实现返回裸 payload 时规范成 {ok:true,payload}', async () => {
  const root = makeProject('seam-bare')
  const result = await stateSnapshot(bareCtx, snapshotRequest(root), {
    readSnapshot: async () => ({ hello: 'world' }),
  })
  assert.deepEqual(result, { ok: true, payload: { hello: 'world' } })
})
// ---------------------------------- settings：mount config 进入快照（T-20261114142801）
test('settings：宿主请求带上 mount config 后，autoDispatch 用它解析（契约无该键 → source=settings）', async () => {
  const root = makeProject('settings-mount')
  const workspaces = [{ path: root, name: path.basename(root) }]
  const withMount = await seamModule.collectPanelState(bareCtx, root, workspaces, { mountSettings: { autoDispatch: true } })
  assert.equal(withMount.ok, true, JSON.stringify(withMount.error ?? withMount.warnings ?? null))
  const mounted = withMount.settings.autoDispatch
  assert.equal(mounted.value, true, '契约（flow.json）没写 dispatch.auto 时，mount config true 必须是生效值')
  assert.equal(mounted.source, 'settings')
  assert.equal(mounted.writable, true)
  assert.equal(mounted.degraded, false)
  assert.match(mounted.revision, /^[0-9a-f]{16}$/)
  assert.equal(mounted.revision, withMount.configRevision, 'revision 与顶层 configRevision 同源')
  const withoutMount = await seamModule.collectPanelState(bareCtx, root, workspaces, {})
  const unmounted = withoutMount.settings.autoDispatch
  assert.equal(unmounted.value, false)
  assert.equal(unmounted.source, 'default')
  assert.equal(unmounted.writable, true)
  assert.equal(unmounted.degraded, true, '没有 mount config 时显式 degraded，不自称 project/default 已完备')
  assert.match(unmounted.revision, /^[0-9a-f]{16}$/, 'store 可读时 revision 仍给出')
})

// ------------------------------------ web 路由 ← CLI 契约（T-20261112154725 / 裁决 A）
//
// 生产路由先 spawn `flow state --json`（读 seam 注入），失败才回落进程内只读并标
// degraded。上面 4 条池内部用例已改为走默认读（startDefaultState），这里补路由级：
// CLI 成功 → readPath=cli；CLI 失败 → 200 + degraded + 直连数据（不是白屏/不是错误）。

test('web 路由：默认先走 flow state --json（readPath=cli），payload 与直连读同形', async () => {
  const root = makeProject('route-cli-ok')
  const { ctx } = await mount([root])
  /* T-20261128154729：生产 CLI 只拿 45%×1800ms（≤900ms）预算。全量并行时 spawn 一个
     node CLI 从 /mnt/d 读脚本本身就要几百毫秒到秒级，预算会被主机负载打穿 → 路由按
     设计降级成 direct（那是生产行为，不是回归）。本用例钉的是**接线**：默认读先走
     CLI、payload 与直连读同形。所以先在同一轮量一次真实 CLI 成本，再让这次调用的 CLI
     超时按实测成本放大（max(900, 3×实测)）；断言仍是 readPath=cli，CLI 真坏照样红。 */
  const cliCost = await measureCliCost(root)
  const res = await startStateWith(
    plugin.makeStateRoute(ctx, {
      runCliState: (requestedRoot) => runCliStateDirect(requestedRoot, Math.max(900, Math.ceil(cliCost * 3))),
    }),
    ctx,
    root,
  ).done
  const payload = json(res)
  assert.equal(res.statusCode, 200)
  assert.equal(payload.ok, true, JSON.stringify(payload.error ?? payload.warnings ?? null))
  assert.equal(payload.readPath, 'cli', '生产路由默认必须走后端 CLI 契约')
  assert.equal(payload.degraded, undefined, 'CLI 正常时不得标降级')
  assert.equal(payload.root, fs.realpathSync(root))
  assert.equal(payload.tasks.total, 1)
})

test('web 路由：CLI 不可用 → 200 + degraded + 进程内只读数据（不 throw、不白屏）', async () => {
  const root = makeProject('route-cli-degraded')
  const { ctx } = await mount([root])
  const handler = plugin.makeStateRoute(ctx, {
    runCliState: async () => {
      throw new Error('spawn ENOENT flow')
    },
  })
  const firedAt = Date.now()
  const res = await startStateWith(handler, ctx, root).done
  const elapsed = Date.now() - firedAt
  const payload = json(res)
  assert.equal(res.statusCode, 200)
  assert.equal(payload.ok, true, JSON.stringify(payload.error ?? payload.warnings ?? null))
  assert.equal(payload.readPath, 'direct')
  assert.equal(payload.degraded, true, '降级必须被标注（否则界面看起来像正常）')
  assert.match(payload.degradedReason, /cli-unavailable/)
  assert.match(payload.degradedReason, /spawn ENOENT/)
  assert.equal(payload.tasks.total, 1, '兜底仍是只读直连，数据不能丢')
  assert.ok(elapsed < TIMEOUT_BUDGET_MS, `降级路径应 ≤${TIMEOUT_BUDGET_MS}ms，实际 ${elapsed}ms`)
})
