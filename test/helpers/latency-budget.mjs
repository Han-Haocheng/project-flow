// T-20261128154729：计时类断言的抗负载判定原语。
//
// 病象：绝对毫秒阈值（`<1000ms` / `<1500ms`）在共享机上必然被打穿——全量并行时
// 被别的测试挤占的是**主机**，不是被测路径。把 1000 改成 5000 等于废掉断言：真回归
// （读路径退回同步 IO，事故量级 6.4s）也会一起通过。
//
// 所以判定改成「同轮基线 × 倍数」：
//   budget = max(ratioMax × baseline, floorMs)
// - baseline 必须在**同一进程、同一时刻**采样（空载事件循环 / 同一端点中位 / 串行估计）；
// - floorMs 只是**噪声地板**（几毫秒到几百毫秒），不是事故量级的大数；
// - 倍数上限必须 < 3：反证用例把输入注入成 3 倍后要能判红（t-20261128154729 已钉住）。
export const TIMING_POLICY = Object.freeze({
  /** 宿主事件循环 p99 相对同轮空载 p99 的倍数上限（回归 = 同步 IO 长期阻塞事件循环）。 */
  loopP99RatioMax: 2,
  /** 事件循环判据的噪声地板：p99 低于它时不判。30ms 覆盖直方图分辨率（5ms）与
   *  一次定时器回调里的忙等开销（实测「地板大小的阻塞」会被量成 ~1.45 倍）。 */
  loopP99FloorMs: 30,
  /** 并发总耗时 / 串行估计（单路中位 × 路数）的上限；正常并发 0.23–0.29×，退化成串行 ≈1×。 */
  burstParallelRatioMax: 0.6,
  /** 并发判据的噪声地板：总量不到它时并发与串行的差别没有意义。 */
  burstFloorMs: 400,
})

/**
 * 比值判定：value 相对**同轮基线**的倍数是否在预算内。
 * 返回 `ok` 与可直接进断言消息的 `detail`（含 value / baseline / ratio / budget）。
 */
export function judgeRatio({ label = '耗时', value, baseline, ratioMax, floorMs = 0, unit = 'ms' }) {
  const base = Number.isFinite(baseline) && baseline > 0 ? baseline : 0
  const ratio = base > 0 ? value / base : Number.POSITIVE_INFINITY
  const budget = Math.max(ratioMax * base, floorMs)
  const shown = Number.isFinite(ratio) ? ratio.toFixed(2) : '∞'
  return {
    ok: value <= budget,
    value,
    baseline: base,
    ratio,
    budget,
    detail: `${label} ${value.toFixed(1)}${unit} / 同轮基线 ${base.toFixed(1)}${unit} = ${shown}×（上限 ${ratioMax}×，预算 ${budget.toFixed(1)}${unit}）`,
  }
}

/**
 * 空载事件循环延迟直方图（毫秒）：只读等待，不注入任何事件，所以测到的是
 * 「本机此刻的调度抖动」。反证用例用 `blockMs` 人为注入同步阻塞来打红它。
 */
export function sampleLoopDelay(monitorEventLoopDelay, ms, { resolution = 5, blockMs = 0 } = {}) {
  const histogram = monitorEventLoopDelay({ resolution })
  histogram.enable()
  if (blockMs > 0) {
    /* 阻塞必须发生在采样窗口内的一个**定时器回调**里：紧跟着 enable() 的同步忙等会被
       算进「第一次进入循环之前」，直方图看不到它（实测 10ms / 30ms 阻塞都报 p99≈5ms）。 */
    setTimeout(() => {
      const until = Date.now() + blockMs
      while (Date.now() < until) {
        // 故意同步忙等：模拟「读路径退回同步 IO」对事件循环的阻塞。
      }
    }, 10)
  }
  return new Promise((settle) => {
    setTimeout(() => {
      histogram.disable()
      settle({
        p50: histogram.percentile(50) / 1e6,
        p99: histogram.percentile(99) / 1e6,
        max: histogram.max / 1e6,
        samples: histogram.count,
      })
    }, ms)
  })
}

/**
 * 反证用慢时钟（monkeypatch 计时函数）：只放大「经过的时间」，不放大基线。
 * `slowClock(performance.now, 3)` 下，任何从 start 起算的 elapsed 恰好 ×3。
 */
export function slowClock(clock, factor) {
  const epoch = clock()
  return () => epoch + (clock() - epoch) * factor
}

/** 反证用：用指定时钟测一段真实工作量的耗时。 */
export async function measureWithClock(clock, work) {
  const started = clock()
  await work()
  return clock() - started
}
