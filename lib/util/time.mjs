// 单一时间口径（T-20261114204654）：台账/审计的时间戳一律**本地偏移** ISO。
//
// 背景：`new Date().toISOString()` 输出 UTC（Z 后缀），与台账其它 +08:00 字段混用，
// 用户看到 11:10Z 会误读成本地 11:10（实际 19:10）。这里统一走系统时区：
//   - nowIso()  = 当前时刻 `YYYY-MM-DDTHH:mm:ss.sss±HH:mm`
//   - isoAt(ms) = 指定毫秒时刻的同一格式
//   - parseIso(value) = 读侧兼容 Date.parse（既有 Z 记录天然可解析，无需迁移）
//
// 跟随系统时区（用 Date 的本地 getter + util.formatIso 已有的偏移计算），不硬编码 +08:00。

import { formatIso } from '../util.mjs'

function padMs(value) {
  return String(value).padStart(3, '0')
}

/** 指定毫秒时刻 → 本地偏移 ISO（带毫秒）。 */
export function isoAt(ms = Date.now()) {
  const time = Number.isFinite(ms) ? Number(ms) : Date.now()
  const date = new Date(time)
  const base = formatIso(date)
  // formatIso: YYYY-MM-DDTHH:mm:ss±HH:mm；在秒与偏移之间插毫秒。
  return base.replace(/([+-]\d{2}:\d{2})$/, '.' + padMs(date.getMilliseconds()) + '$1')
}

/** 当前时刻 → 本地偏移 ISO（带毫秒）。 */
export function nowIso() {
  return isoAt(Date.now())
}

/** 读侧统一解析：Z 记录与 +08:00 记录都走 Date.parse；非法返回 NaN。 */
export function parseIso(value) {
  if (typeof value !== 'string' || value.trim() === '') return Number.NaN
  return Date.parse(value)
}
