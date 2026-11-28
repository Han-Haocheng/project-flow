/**
 * 分发公开面入口：派工映射与回执、运行模式、简单卡、worktree、命令识别、aspect 锁与 MCP 编排。
 * 对应 lib/{dispatch,modes/index,simple/cards,worktree,commands,aspect-lock,mcp/orchestrator}.mjs
 * 的被跨包使用符号。
 *
 * 纪律：跨包（packages/dsh-plugin/ 与 packages/cli/）只许从 packages/core/entry/ 进 core，
 * 直指 lib/ 内部文件由 scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 *
 * 不含 CLI 命令面实现：cli 是独立包（packages/cli/ = bin/ + lib/cli/），它的内部实现在本仓的
 * packages/cli/lib/cli/ 里；CLI 的实现一旦出现在 core 的公开面上，就是把「混杂」换个名字。
 */

export {
  acquireAspectLock,
  aspectLockWaitMs,
  listAspectLocks,
  readAspectDefinitions,
  releaseAspectLock,
  releaseAspectLocksForSession,
  renewAspectLock,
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
  autoDispatchSource,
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
  createOrchestrator,
} from '../lib/mcp/orchestrator.mjs'
export {
  MODES,
  applyInitMode,
  resolvePluginMode,
  setPluginMode,
} from '../lib/modes/index.mjs'
export {
  createCard,
  doneCard,
  listCards,
  modeOf,
  writeMode,
} from '../lib/simple/cards.mjs'
export {
  WORKTREE_STATUSES,
  adoptLine,
  dropLineRecord,
  gcWorktrees,
  listStaleWorktrees,
  listWorktrees,
  mergeWorktree,
  newWorktree,
  removeWorktree,
  resolveRevision,
  setWorktreeNaming,
} from '../lib/worktree.mjs'
