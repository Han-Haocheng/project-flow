// T-20261115211300：precommit 性能档（docs-only 跳过 / --fast / 并行 / 超时失败 / 慢步骤）。
//
// T-20261130091822：本文件最后三处计时判据从「绝对毫秒」改成同轮比值（判据原语见
// test/helpers/latency-budget.mjs）：
//   · docs-only / --fast 档：整档耗时 ÷ **同轮**空载编排探针（同一门禁跑 --step <秒级步骤>）；
//   · 慢步骤并行档：两侧各扣掉同轮空载编排开销后的**有效耗时**之比（旧阈值 0.8 不动）。
// 每条都配 3× 真实延迟注入的反证：判据必须变红，且注入自身先自证发生（比值 ≥2.7）。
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

import { addGate, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { judgeRatio, median, TIMING_POLICY } from './helpers/latency-budget.mjs'

const TEMP_ROOTS = []
after(() => {
  for (const dir of TEMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-perf-' + label + '-'))
  TEMP_ROOTS.push(root)
  initProject(root, { name: label, noGates: true })
  const contract = loadContract(root).contract
  return { root, contract }
}

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr)
  return result
}

function initGit(root) {
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'perf@test'])
  git(root, ['config', 'user.name', 'perf'])
  fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\n')
  fs.writeFileSync(path.join(root, 'README.md'), '# perf\n')
  git(root, ['add', '.gitignore', 'README.md'])
  git(root, ['commit', '-qm', 'init'])
}

function runGate(root, gateId, args, env = process.env) {
  const result = spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'run', gateId, ...args, '--json'], { cwd: root, encoding: 'utf8', env })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json: JSON.parse(result.stdout) }
}

function addPrecommit(root, contract, steps) {
  addGate(root, contract, { id: 'precommit', title: '性能档', phase: 'commit', steps })
}

/**
 * 空载编排探针门禁：只有一个秒级步骤，量的是「起一次门禁要花多少固定开销」。
 * 它不参与功能断言，只做同轮基线——负载会把这份开销抬起来，而基线与判定臂成对测，
 * 抬升同时落在两侧，比值不动。
 */
function addProbeGate(root, contract) {
  addGate(root, contract, { id: 'probe', title: '空载编排探针', phase: 'manual', steps: [{ id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0' }] })
}

/** 一次门禁运行的墙钟耗时（毫秒）与运行结果。 */
function timeGate(root, gateId, args) {
  const started = Date.now()
  const run = runGate(root, gateId, args)
  return { elapsed: Date.now() - started, run }
}

/**
 * 交错采样轮数：每轮「空载探针 → 判定臂」成对测，抵消采样期间的负载漂移。
 * 跳过档的判据余量本来就窄（常态比值 ≈1.2×，上限 2×），所以取 5 轮中位——
 * 单次尖峰要连撞 3 轮才能把中位带偏。并行档余量宽（≈0.49× vs 上限 0.8×），3 轮够。
 */
const SKIP_ROUNDS = 5
const PARALLEL_ROUNDS = 3

function sampleInterleaved(root, gateId, probeArgs, armArgs, rounds = SKIP_ROUNDS) {
  const probes = []
  const arms = []
  let last = null
  for (let round = 0; round < rounds; round += 1) {
    probes.push(timeGate(root, gateId, probeArgs).elapsed)
    const arm = timeGate(root, gateId, armArgs)
    arms.push(arm.elapsed)
    last = arm.run
  }
  return { probes, arms, last }
}

/**
 * 「跳过档」判据：门禁档（docs-only / --fast）耗时 ÷ 同轮空载编排探针 ≤ gateSkipRatioMax。
 * 基线 = 同一轮「--step <秒级步骤>」的耗时（编排 + 一个秒级步骤的真实开销），
 * 判定臂 = 同一轮的门禁档。事故形态只有一种：重步骤没被跳过（真跑 node --test test/，
 * 60s 量级），那不是「主机慢了一倍」，而是差两个数量级。
 */
function judgeGateSkip({ probes, arms }) {
  return judgeRatio({
    label: '门禁档耗时',
    samples: arms,
    baseline: median(probes),
    ratioMax: TIMING_POLICY.gateSkipRatioMax,
    floorMs: TIMING_POLICY.gateSkipFloorMs,
  })
}

/**
 * 「并行档」判据：并行**有效**耗时 ÷ 串行臂**有效**耗时 ≤ gateParallelRatioMax。
 * 两侧都先减去同轮空载编排开销 O：raw 比会被固定开销压缩——病象 1464ms/1827ms = 0.80
 * 就是两次 spawn 的开销差（串行侧 O≈627、并行侧 O≈864），不是并行退化。扣掉 O 后
 * 实测 626/1266 = 0.49，且与 O 无关。阈值仍是旧的 0.8（未放宽）：扣减只让比值更小。
 */
function judgeGateParallel({ overhead, serial, parallel }) {
  const effectiveSerial = serial - overhead
  const effectiveParallel = parallel - overhead
  if (Number.isFinite(effectiveSerial) === false || effectiveSerial <= 0) {
    return { ok: false, detail: '并行判据基线无效：串行臂 ' + serial + 'ms − 同轮空载 ' + overhead + 'ms ≤ 0' }
  }
  return judgeRatio({
    label: '并行有效耗时',
    value: effectiveParallel,
    baseline: effectiveSerial,
    ratioMax: TIMING_POLICY.gateParallelRatioMax,
  })
}

test('docs-only：tests/selftest 自动跳过，整档耗时贴住同轮空载编排开销', () => {
  const { root, contract } = freshProject('docs')
  initGit(root)
  addPrecommit(root, contract, [
    { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0' },
    { id: 'tests', run: 'node --test test/', expect: 'exit 0', timeoutSeconds: 180 },
    { id: 'selftest', run: 'node -e ""', expect: 'exit 0', timeoutSeconds: 180 },
  ])
  fs.appendFileSync(path.join(root, 'README.md'), '\n一行文档改动\n')
  git(root, ['add', 'README.md'])
  const { probes, arms, last } = sampleInterleaved(root, 'precommit', ['--step', 'whitespace'], [])
  assert.equal(last.code, 0, last.stdout + last.stderr)
  assert.equal(last.json.data.ok, true)
  assert.equal(last.json.data.docsOnly, true)
  assert.deepEqual(last.json.data.skippedSteps, [{ id: 'tests', reason: 'docs-only' }, { id: 'selftest', reason: 'docs-only' }])
  const verdict = judgeGateSkip({ probes, arms })
  assert.ok(verdict.ok, verdict.detail + '（空载探针 ' + probes.join(' / ') + 'ms，文档档 ' + arms.join(' / ') + 'ms）')
})

test('--fast：只跑秒级检查，tests/selftest 标记 fast，整档耗时贴住同轮空载编排开销', () => {
  const { root, contract } = freshProject('fast')
  initGit(root)
  addPrecommit(root, contract, [
    { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0' },
    { id: 'description', run: 'node -e ""', expect: 'exit 0' },
    { id: 'tests', run: 'node --test test/', expect: 'exit 0', timeoutSeconds: 180 },
    { id: 'selftest', run: 'node -e ""', expect: 'exit 0', timeoutSeconds: 180 },
  ])
  const { probes, arms, last } = sampleInterleaved(root, 'precommit', ['--step', 'whitespace'], ['--fast'])
  assert.equal(last.code, 0, last.stdout + last.stderr)
  assert.equal(last.json.data.ok, true)
  assert.equal(last.json.data.scope, 'fast')
  assert.deepEqual(last.json.data.skippedSteps.map((item) => item.reason), ['fast', 'fast'])
  const verdict = judgeGateSkip({ probes, arms })
  assert.ok(verdict.ok, verdict.detail + '（空载探针 ' + probes.join(' / ') + 'ms，fast 档 ' + arms.join(' / ') + 'ms）')
})

test('慢步骤并行：两个 0.6s 的秒级步骤并发，有效时延由最慢决定而非累加', () => {
  const { root, contract } = freshProject('parallel')
  initGit(root)
  addPrecommit(root, contract, [
    { id: 'description', run: 'node -e "setTimeout(()=>{},600)"', expect: 'exit 0' },
    { id: 'commit-scope', run: 'node -e "setTimeout(()=>{},600)"', expect: 'exit 0' },
  ])
  // 同轮空载编排开销：单步即时门禁（--fail-fast 强制串行，量到的是纯编排 + 一个步骤）。
  addProbeGate(root, contract)
  const overheads = []
  const serials = []
  const parallels = []
  let run = null
  let serialRun = null
  for (let round = 0; round < PARALLEL_ROUNDS; round += 1) {
    overheads.push(timeGate(root, 'probe', []).elapsed)
    const serial = timeGate(root, 'precommit', ['--fail-fast'])
    serials.push(serial.elapsed)
    serialRun = serial.run
    const parallel = timeGate(root, 'precommit', [])
    parallels.push(parallel.elapsed)
    run = parallel.run
  }
  assert.equal(run.code, 0, run.stdout + run.stderr)
  assert.equal(run.json.data.ok, true)
  assert.equal(serialRun.json.data.ok, true)
  assert.equal(run.json.data.slowestSteps.length, 2)
  const verdict = judgeGateParallel({ overhead: median(overheads), serial: median(serials), parallel: median(parallels) })
  assert.ok(
    verdict.ok,
    verdict.detail + '（空载 ' + overheads.join(' / ') + 'ms，串行 ' + serials.join(' / ') + 'ms，并行 ' + parallels.join(' / ') + 'ms）',
  )
})

test('反证①：并行档真注入 3× 延迟后，并行判据必须变红（注入先自证发生）', () => {
  // 这个判据量的是「并行档 vs 串行档」。所以真正能打红它的注入形态只有一种：**并行失效**
  // （秒级步骤不再落在 FAST_STEP_IDS 里，于是两档都退化成串行累加）——这正是它要挡的回归。
  // 单纯把某一步拖慢 3 倍不会变红：串行档分母同时被拖慢，raw 与有效比都会自己稳定
  // （实测：并行 1878/串行 2478 = 0.76，仍在 0.8 以内）——反证必须打在生产回归形态上。
  // 注入是结构+时延双真实：4 个 500ms 步骤，诚实档用 FAST 步骤 id（并发 → 有效 ≈540ms），
  // 注入档把 id 换成非 FAST（退化成串行累加 → 有效 ≈2160ms，放大 ≈4×）。
  const STEP_MS = 500
  const honest = freshProject('parallel-honest')
  initGit(honest.root)
  const honestStep = 'node -e "setTimeout(()=>{},' + STEP_MS + ')"'
  const honestIds = ['description', 'commit-scope', 'decisions', 'tasks-format']
  addPrecommit(honest.root, honest.contract, honestIds.map((id) => ({ id, run: honestStep, expect: 'exit 0' })))
  addProbeGate(honest.root, honest.contract)
  const honestOverheads = []
  const honestParallels = []
  for (let round = 0; round < 2; round += 1) {
    honestOverheads.push(timeGate(honest.root, 'probe', []).elapsed)
    honestParallels.push(timeGate(honest.root, 'precommit', []).elapsed)
  }
  const overhead = median(honestOverheads)
  const honestSerial = timeGate(honest.root, 'precommit', ['--fail-fast']).elapsed
  const honestEffective = median(honestParallels) - overhead
  const green = judgeGateParallel({ overhead, serial: honestSerial, parallel: median(honestParallels) })
  assert.equal(green.ok, true, green.detail)

  // 注入档：同样的 4 个 500ms 命令，但步骤 id 不在 FAST_STEP_IDS 里 → 并发失效、串行累加。
  const injected = freshProject('parallel-injected')
  initGit(injected.root)
  const injectedIds = ['slow-a', 'slow-b', 'slow-c', 'slow-d']
  addPrecommit(injected.root, injected.contract, injectedIds.map((id) => ({ id, run: honestStep, expect: 'exit 0' })))
  addProbeGate(injected.root, injected.contract)
  const injectedOverhead = timeGate(injected.root, 'probe', []).elapsed
  const injectedRun = timeGate(injected.root, 'precommit', [])
  const injectedSerial = timeGate(injected.root, 'precommit', ['--fail-fast']).elapsed
  assert.equal(injectedRun.run.code, 0, injectedRun.run.stdout + injectedRun.run.stderr)
  assert.equal(injectedRun.run.json.data.slowestSteps.length, 3, '注入档 4 个步骤都该进 slowestSteps（串行全跑）')

  // ① 先证注入真的发生：注入档有效耗时 ≥2.7×（目标 4×，给测量抖动留余量）。
  const amplification = (injectedRun.elapsed - injectedOverhead) / honestEffective
  assert.ok(
    amplification >= 2.7,
    '注入必须真的把并行有效耗时放大 3 倍以上：' + amplification.toFixed(2) + '×（诚实档有效 ' + honestEffective.toFixed(0) +
      'ms，注入档有效 ' + (injectedRun.elapsed - injectedOverhead).toFixed(0) + 'ms）',
  )
  // ② 再判红：同一个判据、同一个阈值 0.8，基线取注入项目的同轮测量。
  const red = judgeGateParallel({ overhead: injectedOverhead, serial: injectedSerial, parallel: injectedRun.elapsed })
  // 定向证据：注入倍数与红灯读数直接打出来（反证的价值就在这条可核对的行上）。
  console.log('[反证①] 注入 ' + amplification.toFixed(2) + '× → 判据读数 ' + red.ratio.toFixed(2) + '× / 上限 ' +
    TIMING_POLICY.gateParallelRatioMax + '× → ' + (red.ok ? '绿（判据失效！）' : '红（符合预期）'))
  assert.equal(red.ok, false, red.detail + '（注入 ' + amplification.toFixed(2) + '× 后必须超阈值）')
})

test('反证②：跳过档真注入 3× 延迟后，跳过判据必须变红（注入先自证发生）', () => {
  // 真实注入：让 docs-only 失效（stage 非文档文件），被跳过的重步骤真跑
  // 「3×诚实档 − 空载开销」毫秒。这正是该判据要挡的事故形态，只是把 60s 缩到 3×。
  const greenRoot = (() => {
    const { root, contract } = freshProject('skip-honest')
    initGit(root)
    addPrecommit(root, contract, [
      { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0' },
      { id: 'tests', run: 'node --test test/', expect: 'exit 0', timeoutSeconds: 180 },
      { id: 'selftest', run: 'node -e ""', expect: 'exit 0', timeoutSeconds: 180 },
    ])
    fs.appendFileSync(path.join(root, 'README.md'), '\n一行文档改动\n')
    git(root, ['add', 'README.md'])
    return root
  })()
  const honestSample = sampleInterleaved(greenRoot, 'precommit', ['--step', 'whitespace'], [])
  assert.equal(honestSample.last.json.data.docsOnly, true, '诚实档必须是 docs-only（重步骤被跳过）')
  const green = judgeGateSkip({ probes: honestSample.probes, arms: honestSample.arms })
  assert.equal(green.ok, true, green.detail)

  // 注入量 = 3× 诚实档耗时（**不再减探针中位**：探针只要被临时抬高一点，减法就会把注入量
  // 抽干，放大倍数掉到 2.7 以下变成偶发红——2026-11-30 实测踩到过一次，这是本轮修掉的脆弱点）。
  // 注入档实测 ≈ 空载 + 3G + node 启动，放大倍数结构上 ≥3×，与负载无关。
  const greenElapsed = median(honestSample.arms)
  const injectedStepMs = Math.max(50, Math.round(3 * greenElapsed))
  const injectedRoot = (() => {
    const { root, contract } = freshProject('skip-injected')
    initGit(root)
    addPrecommit(root, contract, [
      { id: 'whitespace', run: 'git diff --cached --check', expect: 'exit 0' },
      { id: 'selftest', run: 'node -e "setTimeout(()=>{},' + injectedStepMs + ')"', expect: 'exit 0', timeoutSeconds: 180 },
    ])
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(root, 'lib', 'probe-only.mjs'), 'export const probeOnly = 1\n')
    git(root, ['add', 'lib/probe-only.mjs'])
    return root
  })()
  const injectedSample = sampleInterleaved(injectedRoot, 'precommit', ['--step', 'whitespace'], [], 2)
  assert.equal(injectedSample.last.code, 0, injectedSample.last.stdout + injectedSample.last.stderr)
  assert.equal(injectedSample.last.json.data.docsOnly, false, '注入档必须不是 docs-only（重步骤真会跑）')

  // ① 先证注入真的发生（两条独立证据）：
  //    · 门禁记录里那个注入步**自己量到的** durationMs ≥2.7×诚实档 —— 延迟确实进了子进程；
  //    · 整档耗时放大 ≥2.7×。
  const injectedStep = injectedSample.last.json.data.steps.find((item) => item.id === 'selftest')
  assert.ok(
    injectedStep.durationMs >= 2.7 * greenElapsed,
    '注入步必须真的睡满 3 倍时长：实测 ' + injectedStep.durationMs + 'ms vs 3×诚实档 ' + (3 * greenElapsed) + 'ms',
  )
  const amplification = median(injectedSample.arms) / greenElapsed
  assert.ok(
    amplification >= 2.7,
    '注入必须真的把门禁档耗时放大 3 倍：' + amplification.toFixed(2) + '×（注入步 ' + injectedStepMs +
      'ms；诚实档 ' + greenElapsed + 'ms，注入档 ' + median(injectedSample.arms) + 'ms）',
  )
  // ② 再判红：同一个判据、同一个地板，基线取注入项目的同轮探针。
  const red = judgeGateSkip({ probes: injectedSample.probes, arms: injectedSample.arms })
  console.log('[反证②] 注入 ' + amplification.toFixed(2) + '× → 判据读数 ' + (red.value / red.baseline).toFixed(2) + '× / 上限 ' +
    TIMING_POLICY.gateSkipRatioMax + '×（地板 ' + TIMING_POLICY.gateSkipFloorMs + 'ms）→ ' + (red.ok ? '绿（判据失效！）' : '红（符合预期）'))
  assert.equal(red.ok, false, red.detail + '（注入 ' + amplification.toFixed(2) + '× 后必须超阈值）')
})

test('超时：挂起用例按 --test-timeout 失败并报出用例名；human 输出给单步重跑命令', () => {
  const { root, contract } = freshProject('timeout')
  initGit(root)
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'test', 'slow.test.mjs'),
    "import { test } from 'node:test'\nimport { setTimeout as sleep } from 'node:timers/promises'\ntest('stuck-case', async () => { await sleep(5000) })\n")
  addPrecommit(root, contract, [
    { id: 'tests', run: 'node --test --test-timeout=300 test/slow.test.mjs', expect: 'exit 0', timeoutSeconds: 5 },
  ])
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const json = runGate(root, 'precommit', [], env)
  assert.equal(json.code, 1, '门禁失败必须非 0 退出码')
  const step = json.json.data.steps.find((item) => item.id === 'tests')
  assert.equal(step.ok, false, '挂起必须按失败处理')
  assert.ok(/stuck-case|timed out/i.test(String(step.tail)), '必须报出卡住的用例名：' + step.tail)

  const human = spawnSync(process.execPath, [BIN, '--root', root, 'gate', 'run', 'precommit'], { cwd: root, encoding: 'utf8', env })
  assert.equal(human.status, 1, '门禁失败人类输出也必须非 0 退出码')
  assert.match(human.stdout, /慢步骤 Top3/)
  assert.match(human.stdout, /重跑单步：flow gate run precommit --step tests/)
})

test('changed scope：改 lib/x.mjs 只跑 test/*x*，可回退 --scope full', () => {
  const { root, contract } = freshProject('scope')
  initGit(root)
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'probecore.mjs'), 'export const probe = 1\n')
  fs.writeFileSync(path.join(root, 'test', 't-probecore.test.mjs'), "import { test } from 'node:test'\ntest('ok', () => {})\n")
  addPrecommit(root, contract, [
    { id: 'tests', run: 'node --test test/', expect: 'exit 0', timeoutSeconds: 180 },
  ])
  git(root, ['add', 'lib/probecore.mjs', 'test/t-probecore.test.mjs'])
  const changed = runGate(root, 'precommit', [])
  const step = changed.json.data.steps.find((item) => item.id === 'tests')
  assert.match(step.run, /t-probecore\.test\.mjs/, 'changed scope 应只跑相关测试：' + step.run)

  const full = runGate(root, 'precommit', ['--scope', 'full'])
  const fullStep = full.json.data.steps.find((item) => item.id === 'tests')
  assert.match(fullStep.run, /node --test --test-timeout=60000 test\//, 'full scope 应保留全量测试')
})