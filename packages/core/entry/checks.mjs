/**
 * 脚本类检查的专用公开面（packages/core/entry/checks.mjs）。
 *
 * 为什么单独一个 entry 而不并进五个共享 barrel：`lib/checks.mjs` 是**可缺**的（分发时不带
 * 检查目录也要能跑其它命令），调用方必须惰性加载并在缺文件时降级成可读错误。并进共享 barrel
 * 会让任何静态 import 都把它变成加载期硬依赖，等于取消这条降级语义。
 *
 * 纪律：只做 re-export，不写逻辑；调用方只许 `import(new URL('…/entry/checks.mjs', import.meta.url))`。
 */

export {
  CHECKS,
  buildInvocation,
  listChecks,
  runCheck,
} from '../lib/checks.mjs'
