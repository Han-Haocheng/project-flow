/**
 * 描述台账模型的专用公开面（packages/core/entry/desc.mjs）。
 *
 * 为什么单独一个 entry 而不并进五个共享 barrel：`lib/desc.mjs` 只给
 * `flow desc plan --template` 的源码扫描用，调用方惰性加载，且要在缺文件时给出可读错误
 * （与 `entry/checks.mjs` 同一条纪律）。并进共享 barrel 会把惰性依赖变成加载期硬依赖。
 *
 * 纪律：只做 re-export，不写逻辑。
 */

export {
  createRecord,
  scanSourceAt,
} from '../lib/desc.mjs'
