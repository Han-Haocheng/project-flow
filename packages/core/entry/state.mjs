/**
 * 状态与阶段公开面入口：任务阶段派生、面板快照助手、团队板对账、否决与捕获、指令 inbox。
 * 对应 lib/{state-snapshot,stage,team-sync,veto,capture,instructions}.mjs 的被跨包使用符号。
 *
 * 纪律：跨包（packages/cli/ 与 packages/dsh-plugin/）只许从 packages/core/entry/ 进 core，
 * 直指 lib/ 内部文件由 scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 */

export {
  buildStatusBlock,
  createCaptureState,
  flushCapture,
  noteCaptureGate,
  recordPreStep,
  stackTop,
  textOfContent,
} from '../lib/capture.mjs'
export {
  ackInstructions,
  appendInstructionAudit,
  inboxDir,
  readInbox,
} from '../lib/instructions.mjs'
export {
  DEFAULT_STAGE,
  NEXT_TERMINAL_STAGES,
  STAGE_ZH,
  actorForEdge,
  aggregateGateReason,
  assertTransition,
  edgeOf,
  nextStages,
  stageNextStep,
} from '../lib/stage.mjs'
export {
  brief,
  buildSnapshot,
  clip,
  coreAvailable,
  coreModule,
  coreUnavailableMessage,
  decisionCountsOf,
  decisionRemindMax,
  emptyDecisionCounts,
  heartbeatRowVisible,
  isPlainObject,
  isoLocal,
  pickInteger,
  readManifestName,
  storeContractPath,
  takeCoreWarnings,
  taskCountsOf,
  timeValue,
  toPosix,
} from '../lib/state-snapshot.mjs'
export {
  completeBoardTask,
  linkTask,
  mountTaskOnBoard,
  readTeamBoard,
  reconcileLinks,
  teamMountEnabled,
  teamStatusOf,
  unlinkTask,
} from '../lib/team-sync.mjs'
export {
  answerDecisionAndApply,
  applyVetoAnswer,
  vetoSubtask,
  vetoTask,
} from '../lib/veto.mjs'
