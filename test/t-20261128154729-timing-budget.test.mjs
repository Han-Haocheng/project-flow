// T-20261128154729 反证：这条判据不是摆设。
//
// 本卡把「绝对毫秒阈值」换成「同轮基线 × 倍数」。最容易的失败模式，是换完以后
// 判据永远为真（等于把断言废掉）。这里用**真实注入**来证伪：同一个 judgeRatio +
// 同一组 TIMING_POLICY 常数，注入 3 倍延迟后必须从绿变红。
//
//   ① 慢时钟（monkeypatch performance.now，×3）放大同一段真实工作量的 elapsed；
//   ② 同步忙等把事件循环阻塞成 3 倍，由同一个 sampleLoopDelay 采样。
//
// 反证自身也断言「注入真的发生了」（反证① 用比值 ≥2.7，反证② 用 p99 **绝对增量**
// ≥ 注入量的一半，理由见反证② 注释），否则注入没生效也会变成假绿。反证② 的 honest 侧
// 取同轮连续 3 次采样的中位数（理由见该用例注释）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

import { judgeRatio, measureWithClock, median, sampleLoopDelay, slowClock, TIMING_POLICY } from './helpers/latency-budget.mjs'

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

// 采样窗口（毫秒）：一次直方图观测的长度，覆盖若干个定时器回调，够看到 45ms 级阻塞。
const SAMPLE_WINDOW_MS = 150
// honest 侧同轮采样次数：3 次取中位（理由见用例内注释）。
const HONEST_ROUNDS = 3
// 诚实侧阻塞量（毫秒）：地板的一半，保证 honest 判据贴住地板但仍判绿。
const HONEST_BLOCK_MS = TIMING_POLICY.loopP99FloorMs / 2
// 注入倍数：主判据要求「注入 3 倍必须红」，所以注入侧 = 诚实侧 × 3（45ms）。
const INJECT_MULTIPLIER = 3
// 注入量（毫秒）= 注入侧比诚实侧**多**阻塞的时长（45 − 15 = 30ms）。
// 证明「注入发生了」要用这个**加性**量，而不是两侧的比值（见用例内 ① 的注释）。
const INJECT_EXTRA_MS = HONEST_BLOCK_MS * (INJECT_MULTIPLIER - 1)
// 差值下界系数：忙等注入的 30ms 里，p99 直方图至少要解析出 0.5（15ms）。
// 分辨率 5ms + 噪声窗口只解析出一部分；实测差值 18.5–40.9ms，0.5× 仍留 ≥3ms 余量。
const INJECT_DELTA_MIN_RATIO = 0.5

test('反证②：事件循环阻塞注入成 3 倍后，p99 判据必须变红', async () => {
  const honestBlock = HONEST_BLOCK_MS
  const quietSamples = []
  for (let round = 0; round < 2; round += 1) quietSamples.push(await sampleLoopDelay(monitorEventLoopDelay, SAMPLE_WINDOW_MS))
  // 空载基线取两次的**最小**：基线只会被宿主抬走，最小值最抗抢占。
  const quiet = { p99: Math.min(...quietSamples.map((row) => row.p99)) }

  // 诚实样本：阻塞量只有地板的一半，判定必须绿。**同轮连续 3 次采样、判定用中位数**
  // （T-20261129194238）：宿主抢占是**单边重尾**，一次采样窗口里撞上别的测试/编译/GC，
  // p99 会整段抬高；中位数对少数尖峰不敏感，只要 3 次里有 2 次是常态就不漂移。
  // 但中位数只压单次尖峰：全量并发下 3 次都被抬高到 ~30ms 时 honest 中位仍会贴到地板，
  // 这时「注入确实发生」不能再用 injected/honest 的比值证明（本卡 T-20261130095352），
  // 改看下面 ① 的绝对增量。
  // 为什么是 3 次：一次窗口 150ms，3 次共 +300ms（反证总时长仍在 2s 级），已能挡住
  // 「单次抢占」这种偶发形态；再往上加是线性加时长换边际收益，对连续两次同向抢占仍无能
  // 为力，不如把判据本身留在中位数上。
  const honestSamples = []
  for (let round = 0; round < HONEST_ROUNDS; round += 1) {
    honestSamples.push(await sampleLoopDelay(monitorEventLoopDelay, SAMPLE_WINDOW_MS, { blockMs: honestBlock }))
  }
  const honestP99 = median(honestSamples.map((row) => row.p99))

  // 注入样本：同一个忙等阻塞成 3 倍。这里保持**单次采样**：放大后的 p99 只会更高，
  // 尖峰对「必须红」是顺风，不需要再花 300ms 去中位。
  const injected = await sampleLoopDelay(monitorEventLoopDelay, SAMPLE_WINDOW_MS, { blockMs: honestBlock * INJECT_MULTIPLIER })

  // ① 先证注入真的发生：用**绝对增量**而不是比值。注入是**加性**的（同一窗口里多一段
  // 固定忙等），负载噪声在 honest / injected 两侧同向叠加；相减把共模项消掉，只剩注入量
  // INJECT_EXTRA_MS。比值会被 honest（分母）稀释：实测诚实中位 30.5ms 时 injected 49.0ms
  // 只有 1.61×，够不到旧的 2×，但差值 18.5ms 仍够 15ms 下界。
  const injectedDelta = injected.p99 - honestP99
  const deltaFloor = INJECT_EXTRA_MS * INJECT_DELTA_MIN_RATIO
  assert.ok(
    injectedDelta >= deltaFloor,
    `阻塞注入必须真的抬高 p99 差值：honest 中位=${honestP99.toFixed(1)}ms（3 次 ${
      honestSamples.map((row) => row.p99.toFixed(1)).join(' / ')
    }）injected=${injected.p99.toFixed(1)}ms，差值 ${injectedDelta.toFixed(1)}ms < 下界 ${
      deltaFloor.toFixed(1)
    }ms（注入量 ${INJECT_EXTRA_MS}ms × ${INJECT_DELTA_MIN_RATIO}）`,
  )

  // ② 再判绿/红：green 直接把 3 次样本交给 judgeRatio（内部取中位），red 用注入单样本。
  const options = { ratioMax: TIMING_POLICY.loopP99RatioMax, floorMs: TIMING_POLICY.loopP99FloorMs }
  const green = judgeRatio({
    label: '事件循环 p99',
    samples: honestSamples.map((row) => row.p99),
    baseline: quiet.p99,
    ...options,
  })
  const red = judgeRatio({ label: '事件循环 p99', value: injected.p99, baseline: quiet.p99, ...options })
  assert.equal(green.ok, true, green.detail)
  assert.equal(red.ok, false, red.detail)
})
