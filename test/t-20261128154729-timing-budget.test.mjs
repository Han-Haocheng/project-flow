// T-20261128154729 反证：这条判据不是摆设。
//
// 本卡把「绝对毫秒阈值」换成「同轮基线 × 倍数」。最容易的失败模式，是换完以后
// 判据永远为真（等于把断言废掉）。这里用**真实注入**来证伪：同一个 judgeRatio +
// 同一组 TIMING_POLICY 常数，注入 3 倍延迟后必须从绿变红。
//
//   ① 慢时钟（monkeypatch performance.now，×3）放大同一段真实工作量的 elapsed；
//   ② 同步忙等把事件循环阻塞成 3 倍，由同一个 sampleLoopDelay 采样。
//
// 反证自身也断言「注入真的发生了」（比值 ≥2.7 / p99 至少翻倍），否则注入没生效
// 也会变成假绿。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

import { judgeRatio, measureWithClock, sampleLoopDelay, slowClock, TIMING_POLICY } from './helpers/latency-budget.mjs'

test('反证①：3× 慢时钟注入后，并发/串行判据必须变红', async () => {
  const work = () => Promise.all([sleep(600), sleep(600), sleep(600)])
  const honestBurst = await measureWithClock(() => performance.now(), work)
  const serialEstimate = honestBurst * 3
  const injectedBurst = await measureWithClock(slowClock(() => performance.now(), 3), work)
  assert.ok(
    injectedBurst / honestBurst >= 2.7,
    `注入必须真的把 elapsed 放大 3 倍：${injectedBurst.toFixed(1)} / ${honestBurst.toFixed(1)}`,
  )
  const options = { ratioMax: TIMING_POLICY.burstParallelRatioMax, floorMs: TIMING_POLICY.burstFloorMs }
  const green = judgeRatio({ label: '并发总耗时', value: honestBurst, baseline: serialEstimate, ...options })
  const red = judgeRatio({ label: '并发总耗时', value: injectedBurst, baseline: serialEstimate, ...options })
  assert.equal(green.ok, true, green.detail)
  assert.equal(red.ok, false, red.detail)
})

test('反证②：事件循环阻塞注入成 3 倍后，p99 判据必须变红', async () => {
  const honestBlock = TIMING_POLICY.loopP99FloorMs / 2
  const quietSamples = []
  for (let round = 0; round < 2; round += 1) quietSamples.push(await sampleLoopDelay(monitorEventLoopDelay, 150))
  const quiet = { p99: Math.min(...quietSamples.map((row) => row.p99)) }
  // 诚实样本：阻塞量只有地板的一半，判据必须绿。
  const honest = await sampleLoopDelay(monitorEventLoopDelay, 150, { blockMs: honestBlock })
  // 注入样本：同一个忙等阻塞成 3 倍。
  const injected = await sampleLoopDelay(monitorEventLoopDelay, 150, { blockMs: honestBlock * 3 })
  assert.ok(
    injected.p99 >= honest.p99 * 2,
    `阻塞注入必须真的抬高 p99：honest=${honest.p99.toFixed(1)}ms injected=${injected.p99.toFixed(1)}ms`,
  )
  const options = { ratioMax: TIMING_POLICY.loopP99RatioMax, floorMs: TIMING_POLICY.loopP99FloorMs }
  const green = judgeRatio({ label: '事件循环 p99', value: honest.p99, baseline: quiet.p99, ...options })
  const red = judgeRatio({ label: '事件循环 p99', value: injected.p99, baseline: quiet.p99, ...options })
  assert.equal(green.ok, true, green.detail)
  assert.equal(red.ok, false, red.detail)
})
