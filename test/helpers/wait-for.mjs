// 测试共用：同步轮询等待条件成立（Atomics.wait 不占事件循环）。
//
// 两个并发测试文件曾各抄一份逐字相同的实现；dup-scan 的 code 类会记成债务。
import assert from 'node:assert/strict'

/** 阻塞直到 check() 为真；超时用 label 失败。 */
export function waitFor(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  while (!check()) {
    if (Date.now() > deadline) assert.fail(label)
    Atomics.wait(sleeper, 0, 0, 5)
  }
}
