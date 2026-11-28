/**
 * 记录公开面入口：心跳/门禁/任务记录原语、store 契约与 git 根、工具留痕。
 * 对应 lib/{heartbeats/records,store/*,tasks/*,checks/git-sync,tool-trace}.mjs 的被跨包使用符号。
 *
 * 纪律：跨包（bin/ 与 packages/dsh-plugin/）只许从 packages/core/entry/ 进 core，直指 lib/ 内部文件由
 * scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 */

export {
  SYNTHETIC_SESSION_PREFIXES,
  applyRegistryLiveness,
  isSyntheticSession,
  processHeartbeatSession,
} from '../lib/heartbeats/records.mjs'
export {
  contractRevision,
  writeContractConfig,
} from '../lib/store/contract.mjs'
export {
  resolveProjectRoot,
} from '../lib/store/git-root.mjs'
export {
  listIntents,
} from '../lib/tasks/intents.mjs'
export {
  registerToolTrace,
} from '../lib/tool-trace.mjs'
