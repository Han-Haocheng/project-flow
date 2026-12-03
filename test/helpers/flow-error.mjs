// 测试共用：断言某次调用抛 FlowError，并校验错误码与消息。
//
// 为什么单源：这段断言在 6 个测试文件里各抄一份，改一处文案就要改 6 处；
// dup-scan 的 code 类会把它记成债务。统一到 helpers 后只保留一份实现。
import assert from 'node:assert/strict'
import { FlowError } from '../../packages/core/lib/core.mjs'

/**
 * 捕获并断言 FlowError；返回该错误，方便调用方继续断言 message。
 * @param {() => unknown} fn 被测调用（必须同步抛错）
 * @param {string} code 期望的 FlowError.code
 * @param {RegExp} [pattern] 期望的 message 形状
 */
export function expectFlowError(fn, code, pattern) {
  let caught = null
  try {
    fn()
  } catch (error) {
    caught = error
  }
  const detail = caught === null ? 'no throw' : String(caught?.name) + ': ' + String(caught?.message)
  assert.ok(caught instanceof FlowError, 'expected FlowError, got ' + detail)
  assert.equal(caught.code, code, 'expected code ' + code + ', got ' + caught.code + ': ' + caught.message)
  if (pattern !== undefined) assert.match(caught.message, pattern)
  return caught
}
