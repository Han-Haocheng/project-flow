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
  cmdAspect,
} from '../lib/cli/aspect.mjs'
export {
  cmdCheck,
} from '../lib/cli/check.mjs'
export {
  cmdConfig,
} from '../lib/cli/config.mjs'
export {
  cmdDecision,
} from '../lib/cli/decisions.mjs'
export {
  cmdDesc,
} from '../lib/cli/desc.mjs'
export {
  cmdExp,
} from '../lib/cli/exp.mjs'
export {
  cmdGate,
} from '../lib/cli/gates.mjs'
export {
  cmdHeartbeat,
} from '../lib/cli/heartbeat.mjs'
export {
  cmdInstruction,
} from '../lib/cli/instructions.mjs'
export {
  main,
} from '../lib/cli/mcp-server.mjs'
export {
  USAGE,
  cmdBackup,
  cmdDoctor,
  cmdInit,
  cmdStatus,
} from '../lib/cli/misc.mjs'
export {
  cmdMode,
} from '../lib/cli/mode.mjs'
export {
  CliError,
  drainCoreWarnings,
  emitJson,
  errOut,
  jsonMode,
  out,
  pendingWarnings,
  printWarnings,
  setJsonMode,
} from '../lib/cli/shared.mjs'
export {
  cmdDone,
  cmdList,
  cmdNew,
} from '../lib/cli/simple.mjs'
export {
  cmdTask,
} from '../lib/cli/tasks.mjs'
export {
  cmdTrace,
} from '../lib/cli/trace.mjs'
export {
  cmdUnit,
} from '../lib/cli/units.mjs'
export {
  cmdWorktree,
} from '../lib/cli/worktree.mjs'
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
