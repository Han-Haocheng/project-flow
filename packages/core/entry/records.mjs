/**
 * 记录公开面入口：心跳/门禁/任务/单元记录原语、store 契约与 git 根、工具留痕、脚本类检查。
 * 对应 lib/{heartbeats/records,store/*,tasks/*,units/*,gates/*,checks/git-sync,tool-trace}.mjs
 * 的被跨包使用符号。
 *
 * 纪律：跨包（packages/cli/ 与 packages/dsh-plugin/）只许从 packages/core/entry/ 进 core，
 * 直指 lib/ 内部文件由 scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 */

export {
  checkGitSync,
  summarizeGitSync,
} from '../lib/checks/git-sync.mjs'
export {
  isRemoteBackedCard,
  readScopeSuggestions,
  validateCard,
} from '../lib/gates/card-format.mjs'
export {
  detectRuleConflicts,
} from '../lib/gates/consistency.mjs'
export {
  checkDocsSync,
  collectToolNames,
} from '../lib/gates/docs-sync.mjs'
export {
  evaluateDecisionTrailer,
} from '../lib/gates/policy.mjs'
export {
  checkRules,
  initRules,
  recordRuleChange,
} from '../lib/gates/rules.mjs'
export {
  SYNTHETIC_SESSION_PREFIXES,
  activeHeartbeatSessions,
  applyRegistryLiveness,
  isSyntheticSession,
  processHeartbeatSession,
} from '../lib/heartbeats/records.mjs'
export {
  MODES,
  contractRevision,
  resolveMode,
  writeContractConfig,
} from '../lib/store/contract.mjs'
export {
  resolveProjectRoot,
} from '../lib/store/git-root.mjs'
export {
  listIntents,
} from '../lib/tasks/intents.mjs'
export {
  ackDispatch,
  bindTaskLine,
  claimStateOf,
  claimTask,
  closeDispatch,
  listArtifacts,
  listDispatches,
  openTaskDecisions,
  putArtifact,
  queueDispatch,
  readArtifact,
  releaseTask,
  removeTask,
} from '../lib/tasks/records.mjs'
export {
  registerToolTrace,
  summarizeToolTrace,
} from '../lib/tool-trace.mjs'
export {
  UNITS_REL,
  deriveUnits,
  writeUnits,
} from '../lib/units/derive.mjs'
export {
  addUnit,
} from '../lib/units/register.mjs'
