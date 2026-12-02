// lib/backend/api.mjs — 后端单一 API 层（T-20261112154526 / 软加载 T-20261113125709）。
//
// 纪律：
// - adapter（lib/cli/**、lib/tools/**、lib/mcp/**、index.js、lib/host/**）只 import 本文件；
//   本文件是这些 adapter 在 lib/ 下唯一 import lib/core.mjs 的入口。
// - 只做「按命名空间转发」：签名与 core 相同（root, contract, ...），返回 core 的原始
//   记录/投影，错误原样抛（FlowError 的 code 决定 bin 的退出码映射），不做 DTO/信封/缓存。
// - 一次调用 = 一次锁：锁与校验仍在 core 各函数内部；本层绝不跨调用持有锁
//   （withLock 不可重入，包事务会死锁或把 gate 执行时间算进锁）。
// - warnings 单通道：drainWarnings 直接转发 core，不自建缓冲（否则 warning 会丢/重复）。
//
// 软加载（T-20261113125709）：core.mjs 用**字面量动态 import**（顶层 await）加载——
// 正常安装下与原来的静态 import 完全等价（成员仍是 core 的原函数引用）；core 缺失或
// 加载失败时本模块仍可被 import，命名空间成员退化为 throwing stub，调用时抛出与
// lib/state-snapshot.mjs 同一条文案的可读错误，而不是让整个插件在 import 阶段崩掉。
// 降级语义（测试锁定）：
//   - 读常量/诊断不抛：TASK_TYPES=[]、DESCRIPTION_ENFORCE_MODES=[]、drainWarnings()=[]、
//     noteWarning()=no-op、initialized()=false；
//   - 其余成员（含 FlowError 兜底类）调用即抛 `code:'io'` 的 FlowError 形状错误；
//   - core **已加载但缺少某成员**时不报安装错误，而是 `does not export <name> ... out of sync`
//     （版本错配与未安装必须可区分）；只读的 getDescriptionPlan 直接用域模块实现兜底。
// 两个 core 加载器（本文件与 state-snapshot 的 CORE_URL）并存是已知取舍：同一模块实例，
// 失败时文案保持一致。core 没有 re-export 的域函数仍直接从域模块取（最小补口）。
import { acceptancePlan, recordTaskVerification, verificationStateOf } from '../tasks/records.mjs'
import { listIntents, recoverIntents } from '../tasks/intents.mjs'
// 只读计划读取的域兜底：安装态里 core.mjs 可能没 re-export 它（adapter/core 版本错配），
// 直接取域模块实现，避免 desc plan --show 被误报成「core 未安装」。
import { getDescriptionPlan as directGetDescriptionPlan } from '../description/records.mjs'

let core = null
let coreFailure = ''
try {
  core = await import('../core.mjs')
} catch (error) {
  coreFailure = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
}
const CORE_AVAILABLE = core !== null && typeof core === 'object'

/** 与旧 state-snapshot.requireCore 逐字一致；同一条链上只此一套文案。 */
const CORE_UNAVAILABLE_MESSAGE =
  'project flow core is not installed (lib/core.mjs could not be loaded); reinstall the project-flow plugin or use the CLI: node packages/cli/bin/flow.mjs'

class CoreUnavailableFlowError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FlowError'
    this.code = code
  }
}

/** core 缺失时的 RemoteError/OfflineError 兜底（只保证 name/kind 可判，调用即失败见 member）。 */
class RemoteUnavailableError extends Error {
  constructor(kind, message) {
    super(String(message))
    this.name = 'RemoteError'
    this.kind = typeof kind === 'string' ? kind : 'io'
    this.provider = ''
  }
}
class OfflineUnavailableError extends RemoteUnavailableError {
  constructor(message) {
    super('offline', message)
    this.name = 'OfflineError'
  }
}

/** 与 core 同一个 FlowError 类（adapter 的 `instanceof` 判定不能换成副本）；缺失时用兜底类。 */
export const FlowError = CORE_AVAILABLE ? core.FlowError : CoreUnavailableFlowError

function coreUnavailable() {
  const error = new FlowError('io', CORE_UNAVAILABLE_MESSAGE)
  if (coreFailure !== '') error.cause = coreFailure
  return error
}

/**
 * core 已加载但缺少某个成员：这是 core 与 adapter 版本错配，不是「没装 core」。
 * 两种情况必须给不同文案，否则只用单个成员的路径（如 desc plan --show）会被误诊成安装问题。
 */
function memberUnavailable(name) {
  return new FlowError(
    'io',
    'project flow core is loaded but does not export ' + name +
      '; lib/core.mjs and the backend adapter are out of sync — reinstall or upgrade the project-flow plugin (node packages/cli/bin/flow.mjs doctor)',
  )
}

/** core 原函数引用；缺失时返回调用即抛的 stub（同一成员表驱动，不手写）。 */
function member(name, fallback) {
  if (CORE_AVAILABLE && typeof core[name] === 'function') return core[name]
  // 只有「core 在、成员不在」才允许域模块的只读兜底；core 真缺失仍一律抛安装错误。
  if (CORE_AVAILABLE && typeof fallback === 'function') return fallback
  return () => {
    throw CORE_AVAILABLE ? memberUnavailable(name) : coreUnavailable()
  }
}

function members(names, fallbacks = {}) {
  return Object.fromEntries(names.map((name) => [name, member(name, fallbacks[name])]))
}

function unavailableWarningsDrain() {
  return []
}

function noopNoteWarning() {}

/** 降级可读常量：空表（只读路径可安全遍历；写入口不会因此静默成功，它们会先抛）。 */
const TASK_TYPES_VALUE = CORE_AVAILABLE ? core.TASK_TYPES : Object.freeze([])
const DESCRIPTION_ENFORCE_MODES_VALUE = CORE_AVAILABLE ? core.DESCRIPTION_ENFORCE_MODES : Object.freeze([])

/**
 * 台账是否已初始化：判据与 core.assertInitialized 完全一致（契约文件存在），
 * 只是把 `usage` 错误折叠成布尔值供只读命令做分支；其它错误照原样抛。
 * 降级（core 缺失）直接返回 false——这是可读的状态而不是又一个错误。
 * @param {string} root
 * @returns {boolean}
 */
export function initialized(root) {
  if (CORE_AVAILABLE === false) return false
  try {
    core.assertInitialized(root)
    return true
  } catch (error) {
    if (error instanceof FlowError && error.code === 'usage') return false
    throw error
  }
}

const CONTRACT_MEMBERS = ['loadContract', 'assertInitialized', 'storePaths', 'initProject', 'resolveProjectRoot', 'readStoreState', 'gitBranchOf']
const TASK_MEMBERS = ['appendTaskAnalysis', 'appendTaskReview', 'openTaskDecisions',
  'listTasks', 'getTask', 'addTask', 'updateTask', 'removeTask',
  'archiveTasks', 'pruneTasks', 'sweepUtteranceTasks', 'releaseDeadSessionTasks',
  'normalizeTaskFormat', 'normalizeOwnerInput', 'normalizeParentInput', 'taskRevisionOf',
  'queueDispatch', 'ackDispatch', 'closeDispatch', 'listDispatches', 'releaseTask',
  /* M4（T-20261202131547）：薄卡阶段派生与远端事实同步（adapter 由调用方注入）。 */
  'syncTaskRemote', 'noteTaskRemote', 'manualReviewTaskRemote',
  /* 薄卡收口写的是同步态而不是 stage（M4）：这两个写入口必须能从 CLI 到达。 */
  'markTaskSyncState', 'recordTaskRemote',
]
/* M4（T-20261202131547）：阶段派生是**纯函数**（record → 阶段/待审项/收口门），
   不带 root/contract；单列一个命名空间，CLI 与插件共用同一份实现，不各抄一遍规则。 */
const DERIVE_MEMBERS = [
  'deriveStage', 'derivedViewOf', 'doneGateOf', 'factsOf',
  'normalizeChecksConclusion', 'normalizeReviewMode', 'reviewPendingOf',
]
const GATE_MEMBERS = ['listGates', 'getGate', 'listGateRuns', 'addGate', 'updateGate', 'removeGate', 'runGate', 'runGatesByPhase']
const EXPERIMENT_MEMBERS = [
  'listExperiments', 'getExperiment', 'experimentTree', 'reviewExperimentRecord',
  'addExperiment', 'updateExperiment', 'removeExperiment', 'productizeExperiment', 'cleanupExperiment',
]
const DECISION_MEMBERS = ['listDecisions', 'getDecision', 'summarizeDecisions', 'addDecision', 'answerDecision', 'withdrawDecision', 'updateDecisionGate', 'gcDecisions', 'purgeArchivedDecisions']
const HEARTBEAT_MEMBERS = [
  'heartbeatStatus', 'resolveHeartbeatWorkspace', 'readHeartbeatSection',
  'startHeartbeat', 'updateHeartbeat', 'endHeartbeat', 'removeHeartbeat', 'gcLegacyHeartbeats',
]
const DESCRIPTION_MEMBERS = [
  'getDescriptionFile', 'readDescriptionProject', 'descriptionStatus', 'buildDescription', 'renderDescription',
  'listDescriptionFiles', 'setDescriptionProject', 'setDescriptionFile',
  'getDescriptionPlan', 'setDescriptionPlan', 'applyDescriptionPlan',
]
const CHECK_MEMBERS = ['checkDecisions', 'checkExperiments', 'checkDescription', 'checkIssueDrift']
const RUNNER_MEMBERS = ['runStep']
/* 远程 issue 层（M1 / T-20261129202339）：只转发 core 的原函数；类与常量单列（见
   `remote` 命名空间），缺成员时按版本错配抛，不静默降级。离线缓冲（pending/sync）
   已删除，这里只剩 adapter 注册/选择与「直接建 issue」的提交/连通性门。 */
const REMOTE_MEMBERS = [
  'adapterNames', 'registerAdapter', 'createAdapter', 'createAdapterFor', 'isAdapter',
  'parseRemoteUrl', 'readOriginUrl', 'detectRemote', 'remoteModeOf',
  'assertTaskUuid', 'taskMarker', 'markerUuidOf', 'bodyHasMarker', 'pingAdapter',
  'asRemoteError', 'classifyRemoteFailure',
  'submitTask', 'assertRemoteReachable', 'issueBodyOf', 'recordTaskRemote', 'markTaskSyncState',
  /* M3（T-20261201233719）：项目 ↔ 远程仓绑定 + 薄卡提交。 */
  'submitThinTask',
  'normalizeRemoteBinding', 'readRemoteBinding', 'writeRemoteBinding', 'remoteBindingPath',
  'bindRemote', 'unbindRemote', 'remoteBindingStatus', 'resolveRemoteOptions',
]

/** 契约、初始化与只读聚合。 */
export const contract = Object.freeze({ ...members(CONTRACT_MEMBERS), initialized })

/** 诊断通道：与 core 同一个收集器，只转发不缓存；降级时不抛（见头注释策略）。 */
export const warnings = Object.freeze({
  drainWarnings: CORE_AVAILABLE && typeof core.drainWarnings === 'function' ? core.drainWarnings : unavailableWarningsDrain,
  noteWarning: CORE_AVAILABLE && typeof core.noteWarning === 'function' ? core.noteWarning : noopNoteWarning,
})

/** 任务域：读投影 + 写入口（写函数的锁在 core 内）；降级时写入口调用即抛。 */
export const tasks = Object.freeze({
  ...members(TASK_MEMBERS),
  acceptancePlan,
  verificationStateOf,
  recordTaskVerification,
  TASK_TYPES: TASK_TYPES_VALUE,
})

/** 多步写 saga 的补偿扫描（域模块自带，不依赖 core 加载）。 */
export const intents = Object.freeze({ recoverIntents, listIntents })

/** 阶段派生（M4）：薄卡的阶段/待审项/收口门全从这里取。 */
export const derive = Object.freeze(members(DERIVE_MEMBERS))

/** 门禁域：定义/运行/日志（runGate 的步骤执行在锁外，只有日志写取锁）。 */
export const gates = Object.freeze(members(GATE_MEMBERS))

/** 实验域。 */
export const experiments = Object.freeze(members(EXPERIMENT_MEMBERS))

/** 决策域。 */
export const decisions = Object.freeze(members(DECISION_MEMBERS))

/** 心跳域（存活判定与读写同一口径）。 */
export const heartbeats = Object.freeze(members(HEARTBEAT_MEMBERS))

/** 描述台账域。只读的 getDescriptionPlan 带域模块兜底（见 member）。 */
export const description = Object.freeze(
  members(DESCRIPTION_MEMBERS, { getDescriptionPlan: directGetDescriptionPlan }),
)

/** `flow check` 的内置只读检查（路由到 core 的检查实现）。 */
export const checks = Object.freeze(members(CHECK_MEMBERS))

/** 门禁步骤执行（verify 的 cmd 步骤）。 */
export const runner = Object.freeze(members(RUNNER_MEMBERS))

/** 远程 issue 层：adapter 注册/选择、直接建 issue（失败即报错，本地不缓存）。 */
export const remote = Object.freeze({
  ...members(REMOTE_MEMBERS),
  NEEDS_ONLINE_MESSAGE: CORE_AVAILABLE && typeof core.NEEDS_ONLINE_MESSAGE === 'string' ? core.NEEDS_ONLINE_MESSAGE : '',
  TASK_SYNC_STATES: CORE_AVAILABLE && Array.isArray(core.TASK_SYNC_STATES) ? core.TASK_SYNC_STATES : Object.freeze([]),
  RemoteError: CORE_AVAILABLE && typeof core.RemoteError === 'function' ? core.RemoteError : RemoteUnavailableError,
  OfflineError: CORE_AVAILABLE && typeof core.OfflineError === 'function' ? core.OfflineError : OfflineUnavailableError,
})

/** 描述台账的 enforce 模式清单（与 core 同一数组；降级为空表）。 */
export const DESCRIPTION_ENFORCE_MODES = DESCRIPTION_ENFORCE_MODES_VALUE

/** 任务类型清单（与 core 同一数组；降级为空表）。 */
export const TASK_TYPES = TASK_TYPES_VALUE

/** 合并视图：命名空间与本地变量重名的文件（如 misc 的 `let tasks`）用 `api.tasks.x` 访问。 */
export const api = Object.freeze({ contract, warnings, tasks, intents, gates, experiments, decisions, heartbeats, description, checks, runner, remote, derive })
