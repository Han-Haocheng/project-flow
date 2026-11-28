/**
 * 分发公开面入口：派工映射与回执、运行模式、简单卡、worktree、命令识别与 aspect 锁。
 * 对应 lib/{dispatch,modes/index,simple/cards,worktree,commands,aspect-lock}.mjs 的被跨包使用符号。
 *
 * 纪律：跨包（packages/dsh-plugin/ 与 bin/）只许从 packages/core/entry/ 进 core，直指 lib/ 内部文件
 * 由 scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 *
 * 不含 lib/cli/*：cli 包 = bin/ + packages/core/lib/cli/（同一包的两个根），bin 与 lib/cli 的互相引用是包内
 * 引用，不需要公开面；CLI 的内部实现一旦出现在 core 的公开面上，就是把「混杂」换个名字。
 */

/**
 * 分发公开面入口：派工映射与回执、运行模式、简单卡、worktree、aspect 锁，以及 CLI 命令面（cmd*）。
 * CLI 命令面（lib/cli/*.mjs）在这里成组公开：bin/ 是 cli 包的入口，它需要的 cmd* 必须经本入口进 core。
 * 对应 lib/{dispatch,modes/index,simple/cards,worktree,commands,aspect-lock}.mjs 与 lib/cli/*.mjs 的被跨包使用符号。
 *
 * 纪律：跨包（bin/ 与 packages/dsh-plugin/）只许从 packages/core/entry/ 进 core，直指 lib/ 内部文件由
 * scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 */

export {
  releaseAspectLocksForSession,
  renewAspectLocksForSession,
  sweepAspectLocks,
} from '../lib/aspect-lock.mjs'
export {
  commandNameOf,
  parseCommand,
} from '../lib/commands.mjs'
export {
  AGGREGATE_ROUND,
  DISPATCH_ROLES,
  ROLE_ZH,
  autoDispatchEnabled,
  autoDispatchTask,
  closeDispatchedChild,
  dispatchEnabled,
  dispatchModelExplicit,
  dispatchModelRequired,
  dispatchPlan,
  dispatchProvider,
  dispatchRoleModel,
  dispatchTaskRecord,
  hasSubagentService,
  resolveAutoDispatch,
  settleDiagnostic,
  settleDispatchAfterClose,
} from '../lib/dispatch.mjs'
export {
  resolvePluginMode,
} from '../lib/modes/index.mjs'
export {
  createCard,
  doneCard,
  listCards,
  modeOf,
  writeMode,
} from '../lib/simple/cards.mjs'
