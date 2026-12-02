/**
 * 后端公开面入口：adapter（CLI / 宿主工具 / MCP）读写台账的唯一门面。
 * 对应 packages/core/lib/backend/api.mjs（后端单一 API 层）的被跨包使用符号。
 *
 * 纪律：跨包（packages/cli/ 与 packages/dsh-plugin/）只许从 packages/core/entry/ 进 core，
 * 直指 lib/ 内部文件由 scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 */

export {
  DESCRIPTION_ENFORCE_MODES,
  FlowError,
  api,
  checks,
  contract,
  decisions,
  derive,
  description,
  experiments,
  gates,
  heartbeats,
  intents,
  remote,
  runner,
  tasks,
  warnings,
} from '../lib/backend/api.mjs'
