// project-flow — P3b 派工核心：任务阶段 → 角色子代理 → 回执。
//
// 背景（2026-11-09 用户裁决 D-20261109-01 = implement-p3b）：
// P2 权限面对主会话禁用 spawn_teammate / subagent / subagent_fork，拒绝文案写
// 「插件会派工」——但派工器一直不存在，于是拦住主会话之后没人接住。本模块就是
// 那个接住的地方：主会话不再直接调度，改为显式请求插件派工（`flow_task` 的
// `dispatch` 动作），由插件用宿主 `subagents` 服务起一个角色子代理。
//
// 分工（单一真源是 `lib/stage.mjs` 的边表，这里只做映射，不再抄一份阶段规则）：
// - 插件推进 queued-* → working（plugin 边）；
// - 子代理以「会话/审查者」身份做实际工作并推进 working → 下一个 queued 阶段；
// - 回执写进任务的 `checkpoints`（`{kind:'dispatch', role, childId, ...}`），
//   面板/CLI 读同一份台账，不需要第二个登记处。
//
// 本模块只做「决定派谁 + 拼提示词 + 取服务」，真正的 startActivation 调用集中在
// `dispatchTask` 一处，纯函数（plan/prompt/checkpoint）可以单测；宿主服务缺失是
// 一种可报告的状态，不是崩溃。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { FlowError, isPlainObject } from './util.mjs'
import { nowIso } from './util/time.mjs'
import { STAGE_ZH } from './stage.mjs'
// saga intent（T-20261112183138-02）：派工是「起子代理 → 写回执+推进阶段」两步写，
// intent 是"起过但没写回执"能被恢复扫描发现的唯一线索。记账失败绝不阻断派工。
import { abortIntent, beginIntent, finishIntent, recordIntentStep } from './tasks/intents.mjs'
// aspect 锁（T-20261112183138 裁定 6）：放行 queued-* 时按任务文件域自动占用相关 aspect，
// 有界排队（默认 1500ms 来自 config.aspectLock.waitMs，缺省值定义在 aspect-lock.mjs）。
// 等不到**不阻断**派工，只把 pending 带回结果 + warning，让人看见在等谁。
import { acquireTaskAspects, aspectLockWaitMs } from './aspect-lock.mjs'
import { noteWarning } from './util.mjs'
// 工单队列（T-20261113155234 阶段 2）：台账（api∩core 同引用）唯一真源。
import { contract as backendContract, tasks as ledgerTasks } from './backend/api.mjs'
// 审查打回产物（T-20261113210219-02）：backend tasks 成员表尚未包含 putArtifact
// （core 与 adapter 同步问题），这里直接用记录层写指针；不触碰 claim 语义。
import { putArtifact as recordArtifact } from './tasks/records.mjs'
// 每线一 worktree（T-20261113153750 / D-20261114-02）：派工时把工作线落到独立树。
import { ensureLineWorktree, lineNameForTask, scopeLineName, worktreeNaming } from './worktree.mjs'

/** 宿主子代理服务名（`@deepseek-ai/dsh-subagent` 注册的 Service）。 */
export const SUBAGENT_SERVICE = 'subagents'

/** 默认 provider：`@deepseek-ai/dsh-subagent-spawn-in-process` 注册的 `spawn`。 */
export const DEFAULT_PROVIDER = 'spawn'

/**
 * 可派工阶段 → 角色（T-20261113212311 入口矩阵）：
 * analyst/implementer/reviewer 各有「排队入口」与「同阶段重派」两个入口。
 * 同阶段重派用于 close 后的自动补派（如 analyzer 校验失败重派），语义仍是本角色。
 */
export const DISPATCH_ROLES = Object.freeze({
  'queued-analysis': 'analyzer',
  analyzing: 'analyzer',
  'queued-implementation': 'implementer',
  implementing: 'implementer',
  'queued-review': 'reviewer',
  reviewing: 'reviewer',
})

/** 派工后插件走的那条边（queued-* → working），与 `lib/stage.mjs` 的边表同值。 */
export const WORKING_STAGE = Object.freeze({
  'queued-analysis': 'analyzing',
  'queued-implementation': 'implementing',
  'queued-review': 'reviewing',
  // 同阶段重派：入口已经是 working 阶段，不再写阶段（避免 analyzing→analyzing 的假边）。
  analyzing: 'analyzing',
  implementing: 'implementing',
  reviewing: 'reviewing',
})

/**
 * 父任务的「汇总轮」标记（`flow_subtask` 聚合时写进父任务 `dispatchRound`，
 * T-20261111170544）。
 *
 * 它解决的是「汇总轮派不出来」这个死结，而不是角色问题：汇总轮仍是分析者。
 * 首轮分析者已经留下 `from: 'queued-analysis'` 的回执；汇总轮入口也是
 * queued-analysis，若沿用同一个 `from` 记账，汇总轮永远起不来（T-20261111170544
 * 修复前的实际卡点）。带这个标记的派工因此改走
 * `queued-analysis → analyzing` 的 `normalizeTask` 边、回执记 `from: AGGREGATE_ROUND`，
 * 两轮在台账里天然分开。
 *
 * T-20261112151319 之后，**只有汇总轮**还认台账复用（见 `priorDispatch`）；
 * 普通角色的入口阶段一律「回到入口即新一轮」。
 */
export const AGGREGATE_ROUND = 'aggregate'


/** 角色的中文名（提示词与回执共用，避免两处措辞）。 */
export const ROLE_ZH = Object.freeze({
  analyzer: '分析',
  implementer: '实现',
  reviewer: '审查',
})

/** 一个任务能否/该不该派工：`{ok, reason?, role?, workingStage?}`。 */
export function dispatchPlan(task, options = {}) {
  const allowSameStage = isPlainObject(options) && options.allowSameStage === true
  if (isPlainObject(task) === false) return { ok: false, reason: '任务记录不可读' }
  const id = typeof task.id === 'string' ? task.id.trim() : ''
  if (id === '') return { ok: false, reason: '任务没有 id' }
  const stage = typeof task.stage === 'string' ? task.stage.trim() : ''
  const role = DISPATCH_ROLES[stage]
  /* 默认只认排队入口（MCP orchestrator 等「下一轮该派谁」的扫描）；
     working 同阶段重派由显式 dispatch 路径传 allowSameStage:true 打开。 */
  if (role !== undefined && allowSameStage === false && stage !== 'queued-analysis' && stage !== 'queued-implementation' && stage !== 'queued-review') {
    return { ok: false, reason: `任务 ${id} 当前阶段是「${STAGE_ZH[stage] ?? stage}」；只有排队入口可自动派工（同阶段重派需显式 dispatch）` }
  }
  if (role === undefined) {
    const zh = STAGE_ZH[stage] ?? stage ?? '未知'
    return { ok: false, reason: `任务 ${id} 当前阶段是「${zh}」；只有分析/实现/审查的排队或 working 阶段可以派工` }
  }
  /* 汇总轮（T-20261111170544）：同样是 queued-analysis → 分析者，但走
     `normalizeTask` 直接落到 `analyzing`（插件边，见 lib/stage.mjs），不再经过
     `queued-analysis → analyzing` 那条 session 边。 */
  if (role === 'analyzer' && isAggregateRound(task)) {
    return { ok: true, role, workingStage: 'analyzing', via: 'normalizeTask', round: AGGREGATE_ROUND }
  }
  /* 2026-11-11 用户流程：子任务由分析者拆分后**各自派工**（实现者/审查者分别起），
     不再「跟随父任务」。父任务是协调者，子任务完成由父子聚合回收到父任务。
     写域互斥靠任务的 `scope`（分析者拆任务时必须写清），见 dispatchPrompt 的写域段。 */
  return { ok: true, role, workingStage: WORKING_STAGE[stage] }
}

/** 记录是否处于汇总轮（`dispatchRound === AGGREGATE_ROUND`）。 */
export function isAggregateRound(task) {
  return isPlainObject(task) && typeof task.dispatchRound === 'string' && task.dispatchRound.trim() === AGGREGATE_ROUND
}

/** 该阶段是否是派工入口（面板/CLI 判断用）。 */
export function isDispatchStage(stage) {
  return typeof stage === 'string' && Object.hasOwn(DISPATCH_ROLES, stage)
}

/** `config.dispatch` 开关：默认开（只有显式 dispatch 动作才会真派）。 */
export function dispatchEnabled(config) {
  if (isPlainObject(config) === false) return true
  const section = config.dispatch
  if (isPlainObject(section) && section.enabled === false) return false
  if (section === false) return false
  return true
}

/**
 * `config.dispatch.auto`：阶段入口自动派工（2026-11-09 第二批）。
 *
 * **默认关**（T-20261113160505，2026-11-13）：缺失 `config.dispatch` 段、空对象、
 * 或 `auto` 不是显式 `true` 时一律返回 `false`；要开必须在 **mount config** 里写
 * `dispatch: { auto: true }`。
 *
 * 为什么翻默认：插件读的是 mount config，`.agents/flow/flow.json` 的 `dispatch` 段
 * **没有消费点**（`lib/store/contract.mjs` 不处理它），于是「台账里写着 auto:false」
 * 与「插件实际在自动派工」长期并存，两次台账审计都被这条假前言误导。缺省关掉自动
 * 派工，与既定口径「插件自动派工已关闭」一致，也把「派工必须是显式动作」变成代码事实。
 *
 * 与 `enabled` 的关系是与：`enabled:false` 连显式派工都关，`auto:true` 才开自动那半。
 */
export function autoDispatchEnabled(config, contract) {
  return resolveAutoDispatch(config, undefined, contract)
}

/* 废弃键警告去重（T-20261113234534）：同一进程每键只提醒一次。 */
const AUTO_DEPRECATION_WARNED = new Set()
function warnAutoDeprecated(key) {
  if (AUTO_DEPRECATION_WARNED.has(key)) return
  AUTO_DEPRECATION_WARNED.add(key)
  noteWarning('自动派工开关：' + key + ' 已废弃，统一以 config.dispatch.auto 为准（旧键仍被尊重）')
}

/**
 * 自动派工的单一真源（T-20261113234534）：契约 `dispatch.auto`。
 * 旧键 `config.autoDispatch` / 宿主 `settings.autoDispatch` 仍尊重，但读一次记一次
 * deprecation warning（去重）。三者优先级：dispatch.auto > config.autoDispatch > settings.autoDispatch。
 * **不改默认值**：都没写时仍返回 false（当前 hard 默认关）。
 */
export function resolveAutoDispatch(config, settings, contract) {
  /* 项目契约是第一真源（T-20261114120635）：面板/CLI 写 flow.json 后无需重启即生效。 */
  if (isPlainObject(contract) && isPlainObject(contract.dispatch) && typeof contract.dispatch.auto === 'boolean') {
    return contract.dispatch.auto
  }
  return autoDispatchResolution(config, settings).value
}

/** 生效来源（T-20261114105732 explain 用）：project|legacy-config|settings|default。 */
export function autoDispatchSource(config, settings) {
  return autoDispatchResolution(config, settings).source
}

/** 唯一优先级表：dispatch.auto > config.autoDispatch > settings.autoDispatch > false。 */
function autoDispatchResolution(config, settings) {
  if (dispatchEnabled(config) === false) return { value: false, source: 'project' }
  if (isPlainObject(config) && isPlainObject(config.dispatch) && typeof config.dispatch.auto === 'boolean') {
    return { value: config.dispatch.auto, source: 'project' }
  }
  if (isPlainObject(config) && typeof config.autoDispatch === 'boolean') {
    warnAutoDeprecated('config.autoDispatch')
    return { value: config.autoDispatch, source: 'legacy-config' }
  }
  if (isPlainObject(settings) && typeof settings.autoDispatch === 'boolean') {
    warnAutoDeprecated('settings.autoDispatch')
    return { value: settings.autoDispatch, source: 'settings' }
  }
  return { value: false, source: 'default' }
}

/**
 * 默认派工模型（2026-11-12 任务书【B 派工模型】）。
 *
 * 本机 `list_subagent_models` 只有一个 provider（opencode-go），免费模型就两个：
 * `iceman-contributor-free` 与 `longcat-2.5-free`（都支持 off/low/medium/high 四档
 * reasoning effort）。默认取前者：contributor 语义与实现者/审查者职责最贴。
 *
 * **它只是「显式声明 model/models 时的缺省值」**：`config.dispatch` 里没写
 * `model`/`models` 时，派工请求一个 `agentOptions` 键都不带（零回归，见
 * `dispatchModelExplicit`）。
 */
export const DEFAULT_DISPATCH_MODEL = 'iceman-contributor-free'

/** 角色名（与 `DISPATCH_ROLES` 的值同集合），`config.dispatch.models` 只认这三个键。 */
const DISPATCH_ROLE_KEYS = Object.freeze(['analyzer', 'implementer', 'reviewer'])

/**
 * 把一个模型声明规整成裸模型名。
 *
 * 接受 `model` 或 `provider/model`（取末段：provider 仍走顶层的
 * `config.dispatch.provider`，不塞进 `agentOptions`，避免两处真源）；空串 /
 * 非字符串 / 只由分隔符组成的值一律回落 `fallback`。
 */
function normalizeModelName(value, fallback = DEFAULT_DISPATCH_MODEL) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return fallback
  const parts = raw.split('/').map((part) => part.trim()).filter((part) => part !== '')
  const model = parts.length === 0 ? '' : parts[parts.length - 1]
  return model === '' ? fallback : model
}

/** `config.dispatch` 段（不是对象时给 `null`，调用方少写判空）。 */
function dispatchSectionOf(config) {
  if (isPlainObject(config) === false) return null
  const section = config.dispatch
  return isPlainObject(section) ? section : null
}

/**
 * `config.dispatch.model` → 裸模型名（`'provider/model'` 取末段）。
 *
 * 没声明 / 非法都回落 `DEFAULT_DISPATCH_MODEL`——但**是否真的把它传给宿主**由
 * `dispatchModelExplicit` 决定，这里只是「若要用，用哪个」。
 */
export function dispatchModel(config) {
  const section = dispatchSectionOf(config)
  if (section === null) return DEFAULT_DISPATCH_MODEL
  return normalizeModelName(section.model)
}

/**
 * 按角色的派工模型（2026-11-12 任务书【B 派工模型】）：
 * `config.dispatch.models[role]` → `config.dispatch.model` → `DEFAULT_DISPATCH_MODEL`。
 *
 * 角色覆盖优先，便于「免费模型只给实现者、审查者用父模型」这类配置。
 */
export function dispatchRoleModel(config, role) {
  const section = dispatchSectionOf(config)
  if (section === null) return DEFAULT_DISPATCH_MODEL
  const key = typeof role === 'string' ? role.trim() : ''
  if (key !== '' && DISPATCH_ROLE_KEYS.includes(key) && isPlainObject(section.models)) {
    const value = section.models[key]
    if (typeof value === 'string' && value.trim() !== '') return normalizeModelName(value)
  }
  return dispatchModel(config)
}

/**
 * `config.dispatch` 里是否**显式**声明了 `model` 或 `models` 键。
 *
 * 这是零回归的开关：只有它返回 `true` 时派工请求才会带 `agentOptions`；没声明时
 * 请求与今天逐字节一致（子代理合并父会话的模型选项）。值写错（空串、只写
 * `models: {}`）也算「显式」——那说明用户确实想指定，回落默认模型而不是静默忽略。
 */
export function dispatchModelExplicit(config) {
  const section = dispatchSectionOf(config)
  if (section === null) return false
  return Object.hasOwn(section, 'model') || Object.hasOwn(section, 'models')
}

/**
 * `config.dispatch.requireModel`（默认 `false`）：模型能力缺失时是**降级**还是
 * **失败**。默认降级——免费模型在长上下文/工具调用上可能不稳（任务书风险 R4），
 * 派不出指定模型时宁可让子代理按父模型跑，也不要让整条派工失败。
 */
export function dispatchModelRequired(config) {
  const section = dispatchSectionOf(config)
  if (section === null) return false
  return section.requireModel === true
}

/** `config.dispatch.provider`，只接受非空字符串，否则回落 `spawn`。 */
export function dispatchProvider(config) {
  if (isPlainObject(config) === false) return DEFAULT_PROVIDER
  const section = config.dispatch
  if (isPlainObject(section) === false) return DEFAULT_PROVIDER
  const value = typeof section.provider === 'string' ? section.provider.trim() : ''
  return value === '' ? DEFAULT_PROVIDER : value
}

/** 一段文本的短摘要（`notes` 可能几千字，提示词只带开头）。 */
function clip(value, limit) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/** 数组字段 → 逐行；非数组/空数组返回空串。 */
function linesOf(value) {
  if (Array.isArray(value) === false) return ''
  const items = value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
  return items.map((item) => `- ${item}`).join('\n')
}

const ROLE_DUTIES = Object.freeze({
  analyzer: [
    '读相关源码与台账，产出任务书：目标 / 方案 / 分步计划 / 风险 / 验收标准 / 写域，写进任务 notes。',
    '把手上的工作拆成可独立实现的子任务：每个子任务用 flow_subtask add 创建（parent=当前任务 id、',
    'stage=queued-implementation、标题/acceptance 写清），并**必须**同时给：',
    '① mount（单值 `mountKind: module|aspect` + `mount: <id>`），',
    '② 写域 `scope.allow`（该子卡允许改的文件/目录，子卡之间不得重叠），',
    '③ `noDispatch: true`（只建卡；插件在分析收口校验通过后才派实现者）。',
    '缺 mount / 缺写域 / 写域与兄弟卡重叠的拆分会被插件打回，父卡留在分析中并重派分析者。',
    '不要自己改代码、不要把主任务推进到 implementing：子任务全部完成后插件会聚合父任务',
    '并重新派你进来做「汇总轮」。',
    '首轮完成后 send_message 报告：任务书摘要 + 拆出的子任务 id 列表。',
    '',
    '汇总轮（先判断，再动手）：如果任务 notes 里有 `[auto] 子任务 N 条全部完成` 标记，或',
    'flow_subtask list 显示子任务已全部 done/archived，**不要新建子任务、不要拆任务**：',
    '1) 逐个核对子任务的审查结论与证据（flow_task show 每个子任务：notes 里的审查结论、',
    '   verification 回执、commits；证据缺失或结论存疑就把它写进汇总并说明，不要替它判定通过）；',
    '2) 把汇总写进父任务 notes（子任务清单 + 各自证据 + 遗留问题/后续卡）；',
    '3) 把父任务 stage 推进到 done：flow_task update {id, stage: "done"}。这一步有两道门——',
    '   描述门对汇总轮豁免；验收门**照常**判定：父任务有可执行验收（cmd:/gate:）却没跑过',
    '   或没通过时会被拒（tasks.requireAcceptance=warn 时只留一条 warning 放行），',
    '   被拒时先跑 flow task verify <父任务id> 再重试；',
    '4) send_message 给 lead（父会话）报告：完成情况 + 子任务清单 + 证据 + 遗留问题。',
    '汇总轮以 done 收口是**正常终点**：不要为了"看起来有下一步"而再拆出子任务。',
  ].join('\n'),
  implementer: [
    '按任务书实现改动，只动任务写域内的文件；提交用 pathspec，保持每笔提交单一模块。',
    '跑相关测试与 node packages/cli/bin/flow.mjs gate run precommit，把真实输出留作证据。',
    '完成后把 stage 推进到 queued-review，并把提交 sha 写回任务的 commits 字段。',
  ].join('\n'),
  reviewer: [
    '独立审查：正确性 / 边界条件 / 测试覆盖 / 文档同步 / 模块边界五条清单。',
    '通过：把 stage 推进到 done，并在 notes 写审查结论。',
    '不通过：把 stage 退回 queued-implementation，在 notes 写清必须改什么（不要直接改代码）。',
  ].join('\n'),
})

/**
 * 拼一个角色子代理的提示词。
 *
 * 提示词是「可独立看懂」的交接书：子代理没有父会话上下文（spawn provider 是零
 * 上下文），仓库路径、任务阶段、写域、纪律都必须自带。
 */
export function dispatchPrompt(task, options = {}) {
  const input = isPlainObject(options) ? options : {}
  const plan = dispatchPlan(task)
  const role = plan.ok ? plan.role : ''
  const root = typeof input.root === 'string' ? input.root : ''
  const id = task !== null && typeof task.id === 'string' ? task.id : '?'
  const title = task !== null && typeof task.title === 'string' ? task.title : ''
  const type = task !== null && typeof task.type === 'string' ? task.type : '未标注'
  const stage = task !== null && typeof task.stage === 'string' ? task.stage : ''
  const scope = task !== null && isPlainObject(task.scope) ? task.scope : {}
  const allow = linesOf(scope.allow)
  const deny = linesOf(scope.deny)
  const acceptance = linesOf(task !== null ? task.acceptance : '')
  const notes = clip(task !== null ? task.notes : '', 1200)
  const nextStageZh = STAGE_ZH[plan.workingStage] ?? plan.workingStage ?? '下一阶段'
  const worktree = isPlainObject(input.worktree) ? input.worktree : null

  const header = role === ''
    ? `项目流台账任务 ${id}（${title}）当前不可派工：${plan.reason}`
    : `你是项目流插件派出的${ROLE_ZH[role]}子代理，负责台账任务 ${id}「${title}」。`

  const body = [
    header,
    '',
    '开工前必须先 claim（先领工单/open claim），再动手改文件；未 claim 的写入视为越权。',
    '',
    `仓库根：${root === '' ? '（未提供，按当前工作目录）' : root}`,
    ...(worktree === null || typeof worktree.path !== 'string'
      ? []
      : [`工作树：${worktree.path}（分支 ${worktree.branch}；台账仍在主工作区，树内不要跑 flow task/decision 写操作）`]),
    `当前阶段：${STAGE_ZH[stage] ?? stage}（由你推进到 ${nextStageZh} 之后的下一个阶段）`,
    `任务类型：${type}`,
    '',
    '验收标准：',
    acceptance === '' ? '- 任务没写验收标准；按标题、notes 与仓库既有约定自行判定，并把判定写进 notes。' : acceptance,
    allow === '' ? '\n写域：任务未限定（默认只改与本任务直接相关的文件）' : `\n写域：\n${allow}`,
    deny === '' ? '' : `\n禁区：\n${deny}`,
    notes === '' ? '' : `\n任务 notes 摘要：\n${notes}`,
    '',
    `职责（${ROLE_ZH[role] ?? '派工'}）：`,
    role === '' ? '- 无法派工，请把原因报告给父会话。' : ROLE_DUTIES[role],
    '',
    '纪律：',
    '- 开工前先 flow_task show 复核 stage：若已不是本角色的入口（尤其 done/archived），立即停止、不要推进阶段，并报告父会话。',
    '- 用 flow_task 的 update 动作推进 stage；你是子代理，不受主会话团队工具限制。',
    '- 只做本地提交，不要 git push；共享构建（pnpm/产物）由父会话统一跑。',
    '- 卡住不要硬闯：把阻塞原因写进任务 notes 并报告。',
    '- 完成后用 send_message 向父会话报告：任务 id、结果、证据（测试/门禁原始输出摘要）、下一步。',
    '',
    '回执规范（T-20261115110732，控制对话 token）：',
    '- 必填 task / role / status / verdict / needs；建议一行一项。',
    '- sha256 只写「N 个文件已改，hash 见卡」，不要在信封里逐文件贴 hash。',
    '- 单封回执 ≤40 行；不贴完整 diff、日志、测试清单。',
    '- 原始输出只在 blocked 时贴，且 ≤15 行；其余给结论与文件:行。',
  ]
  return body.filter((line) => line !== '').join('\n')
}

/**
 * 一条派工回执（写进任务 `checkpoints`；`checkpoints` 是 core 的系统键，
 * 只允许对象/字符串，这里全部是短字段）。
 *
 * `model`（2026-11-12，可选）：子代理**实际**用的模型名；空串（没配模型、或能力
 * 缺失降级成父模型）时**不写这个键**，老回执的形状保持逐字节不变。
 */
/** 最近一条派工回执里记录的 auto 决议（T-20261114000100）；没有 bool 返回 undefined。 */
function recordedAutoDecision(task) {
  const list = isPlainObject(task) && Array.isArray(task.checkpoints) ? task.checkpoints : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (isPlainObject(item) && item.kind === 'dispatch' && typeof item.auto === 'boolean') return item.auto
  }
  return undefined
}

export function dispatchCheckpoint(input) {
  const value = isPlainObject(input) ? input : {}
  const childId = typeof value.childId === 'string' ? value.childId.trim() : ''
  if (childId === '') throw invalidDispatch('派工回执缺少 childId')
  const role = typeof value.role === 'string' ? value.role.trim() : ''
  if (role === '') throw invalidDispatch('派工回执缺少 role')
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  /* T-20261115195451：tools = 本次派工「已注册 preset 定义」里的模块清单摘要（工具面）；
     runCode / sdkHasWriteShell 由该清单推导，读不到 registry 时不写（旧实现按 preset 名
     硬编码，任意其它 preset 都谎报 true，注册失败还谎报 false/false）。 */
  const tools = Array.isArray(value.tools)
    ? value.tools.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim()).slice(0, 64)
    : []
  return {
    kind: 'dispatch',
    role,
    childId,
    provider: typeof value.provider === 'string' ? value.provider : '',
    ...(model === '' ? {} : { model }),
    from: typeof value.from === 'string' ? value.from : '',
    to: typeof value.to === 'string' ? value.to : '',
    ...(typeof value.scope === 'string' && value.scope.trim() !== '' ? { scope: value.scope.trim() } : {}),
    ...(typeof value.preset === 'string' && value.preset.trim() !== '' ? { preset: value.preset.trim() } : {}),
    ...(tools.length === 0 ? {} : { tools }),
    ...(typeof value.surfaceSource === 'string' && value.surfaceSource.trim() !== '' ? { surfaceSource: value.surfaceSource.trim() } : {}),
    ...(typeof value.runCodeDeclared === 'boolean' ? { runCodeDeclared: value.runCodeDeclared } : {}),
    ...(typeof value.sdkHasWriteShellDeclared === 'boolean' ? { sdkHasWriteShellDeclared: value.sdkHasWriteShellDeclared } : {}),
    ...(value.reused === true ? { reused: true } : {}),
    ...(value.auto === true || value.auto === false ? { auto: value.auto } : {}),
    at: typeof value.at === 'string' && value.at.trim() !== '' ? value.at.trim() : nowIso(),
  }
}

function invalidDispatch(message) {
  return new FlowError('invalid', message)
}

/** 宿主是否具备派工所需的 subagents 服务（没有就静默跳过自动派工）。 */
export function hasSubagentService(ctx) {
  try {
    return typeof subagentServiceOf(ctx)?.startActivation === 'function'
  } catch {
    return false
  }
}

/** 阶段的中文名（没有条目时原样回显，不产生 `undefined` 文案）。 */
/**
 * 宿主子代理服务是否支持 `request.agentOptions`（按模型起子代理）：
 * `capabilities.agentOptions === true` 才算支持。
 *
 * 契约（`dsh-subagent` types）：`startActivation` 的 `request.agentOptions` 需要
 * backend 声明 `capabilities.agentOptions`；没声明的服务会忽略该字段，于是子代理
 * 按父模型跑——回执里记一个假模型名就是骗人，所以这里先探测再决定。
 */
function supportsAgentOptions(service) {
  try {
    const capabilities = service !== null && typeof service === 'object' ? service.capabilities : undefined
    return isPlainObject(capabilities) && capabilities.agentOptions === true
  } catch {
    return false
  }
}

/** 激活结果里的 childId（缺省空串）。 */
function childIdOf(activation) {
  return activation !== null && typeof activation === 'object' && typeof activation.childId === 'string' ? activation.childId : ''
}

/** 请求体去掉 agentOptions 的副本（降级重试用；不改原请求对象）。 */
function withoutAgentOptions(request) {
  const copy = { ...request }
  delete copy.agentOptions
  return copy
}

/** 错误是不是「服务不认 agentOptions」这一种（能力缺失的运行时拒绝）。 */
function isAgentOptionsRejection(error) {
  const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error ?? '')
  return /agentOptions/i.test(message)
}

function stageZh(stage) {
  const key = typeof stage === 'string' ? stage.trim() : ''
  if (key === '') return '未知'
  return STAGE_ZH[key] ?? key
}

/**
 * 派工前/写回执前的**重读**（2026-11-11 T-20261111182128）：把调用方手里那份快照
 * 换成台账上的最新记录。
 *
 * 为什么必须重读：`dispatchPlan` 只看手里的 `task.stage`，而快照从 `listTasks`/
 * 上一次 update 到这里已经隔了几轮异步（`startActivation` 不是同步的）。这中间
 * 子进程或另一个会话完全可能把卡片推进到 `done`——实测窗口约 3 秒——拿旧快照派工
 * 就会给已完成的卡再起一个 reviewer/implementer。
 *
 * @returns 最新记录；core 没提供 `getTask` 时返回 `null`（调用方回落旧快照）
 */
function rereadTask(c, root, contract, id) {
  if (c === null || c === undefined || typeof c.getTask !== 'function') return null
  return c.getTask(root, contract, id)
}

/**
 * 读当前 revision（`updateTask` 的 CAS 参数）。没有 CAS 能力时返回 `''`，表示
 * 「不启用 CAS」——退化为只比对阶段，不因缺能力而拒绝派工。
 *
 * 能力探测：`c.taskRevisionOf`（正确签名：整条磁盘记录）→ `c.taskRevision(c.getTask(...))`
 * （读投影签名，仅用于「我读过之后有没有人改过」的比对，同样能识别并发写）→ `''`。
 */
function revisionOf(c, root, contract, id) {
  if (c === null || c === undefined) return ''
  try {
    if (typeof c.taskRevisionOf === 'function') {
      const value = c.taskRevisionOf(root, contract, id)
      return typeof value === 'string' ? value : ''
    }
    if (typeof c.taskRevision === 'function' && typeof c.getTask === 'function') {
      const value = c.taskRevision(c.getTask(root, contract, id))
      return typeof value === 'string' ? value : ''
    }
  } catch {
    return ''
  }
  return ''
}

/**
 * 写回执前再校验一次（T-20261111182128 闸 3a）：最新记录的 stage 必须仍是指望的
 * 入口阶段。不满足就抛 `conflict`（与仓库既有并发冲突语义一致），并说明推进到了哪里。
 */
function revalidateStage(c, root, contract, id, expectedStage) {
  const latest = rereadTask(c, root, contract, id)
  if (latest === null || latest === undefined) return
  const now = typeof latest.stage === 'string' ? latest.stage : ''
  if (now === expectedStage) return
  throw new FlowError(
    'conflict',
    `放弃本次派工的台账写入：任务 ${id} 的 stage 已从 ${expectedStage === '' ? '?' : expectedStage}` +
      ` 变为 ${now === '' ? '未知' : now}（并发推进），不回滚他人的写入`,
  )
}

/**
 * 进程内在途派工表（T-20261112151319）：`root\0taskId\0入口阶段` → 在途 Promise。
 *
 * 用途：同一进程内，同一个任务的同一个入口已经有一轮派工在途时（`flow_task update`
 * 的自动派工与显式 `dispatch` 并发、宿主重复捕获触发等），第二个调用等待并复用第一个
 * 的结果，不再起第二个 worker。
 *
 * 边界（如实记录，不要对外宣称更强的保证）：这张表**只在进程内**。CLI（`packages/cli/bin/flow.mjs`）
 * 与插件宿主是两个进程，跨进程同时派工仍然只靠闸 3 的 CAS 保证不覆盖写入，重复 spawn
 * 的风险已知并接受。根治要把「卡离开入口阶段」写进台账（`core.updateTask`），那是
 * 另一张卡；在那之前任何基于 `{checkpoints, stage}` 的台账判据都区分不了本轮与上一轮
 * （见 `priorDispatch`）。
 *
 * 派工成功和失败都在 `finally` 里清理表项；key 带 `root` 是因为同一进程可能服务多个
 * 项目，任务 id（时间戳形式）会撞名。
 */
const inFlightDispatches = new Map()

/** 队列 TTL（秒）：config.dispatch.orderTtlSeconds；非法/缺失交给记录层默认。 */
function queueTtlOf(config) {
  const section = isPlainObject(config) && isPlainObject(config.dispatch) ? config.dispatch : null
  const value = section !== null && Number.isFinite(section.orderTtlSeconds) ? section.orderTtlSeconds : NaN
  return Number.isInteger(value) && value > 0 && value <= 3600 ? value : undefined
}

function openClaimEntryOf(task) {
  if (isPlainObject(task) === false || Array.isArray(task.checkpoints) === false) return null
  for (let index = task.checkpoints.length - 1; index >= 0; index -= 1) {
    const item = task.checkpoints[index]
    if (isPlainObject(item) === false) continue
    if (item.kind !== 'claim' && item.kind !== 'dispatch') continue
    if (typeof item.closedAt === 'string' && item.closedAt !== '') continue
    if (item.outcome !== undefined && item.outcome !== null) continue
    return item
  }
  return null
}

function isQueueSkip(error) {
  const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
  return /已有未关闭工单|attempt/.test(message)
}

function messageOf(error) {
  return error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
}

const childDispatches = new Map()
const CHILD_DISPATCH_MAX = 500

function rememberChildDispatch(childId, entry) {
  if (typeof childId !== 'string' || childId === '') return
  childDispatches.delete(childId)
  childDispatches.set(childId, entry)
  while (childDispatches.size > CHILD_DISPATCH_MAX) {
    const oldest = childDispatches.keys().next()
    if (oldest.done) break
    childDispatches.delete(oldest.value)
  }
}

const WORKING_STAGE_OF_ROLE = Object.freeze({ analyzer: 'analyzing', implementer: 'implementing', reviewer: 'reviewing' })

/**
 * 唯一 agent 名（T-20261113205947）：`role + ':' + taskId`。
 *
 * claim 的互斥是「全局 1 条 open claim / agent」；若 agent 只写角色名，同角色的两张卡
 * 会互相串行。把卡 id 编进 agent 名后，互斥落在「同一张卡」，同角色不同卡可并行派工。
 * queue / ack / close 必须用同一个名字；工单里 `role` 仍然只存角色。
 */
export function dispatchAgentOf(role, taskId) {
  return role + ':' + taskId
}



/** 最近一次审查结论起，连续 reject 的次数（review approve 会清零）。 */
function consecutiveReviewRejects(task) {
  const list = isPlainObject(task) && Array.isArray(task.checkpoints) ? task.checkpoints : []
  let count = 0
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (isPlainObject(item) === false || item.kind !== 'review') continue
    if (item.decision === 'approve') break
    if (item.decision === 'reject') count += 1
  }
  return count
}

/** 子卡 mount 是否合法：单值 {kind:'module'|'aspect', id}。 */
function childMountIssue(child) {
  const mount = isPlainObject(child) && isPlainObject(child.mount) ? child.mount : null
  if (mount === null) return '缺 mount'
  const kind = typeof mount.kind === 'string' ? mount.kind.trim() : ''
  const id = typeof mount.id === 'string' ? mount.id.trim() : ''
  if ((kind !== 'module' && kind !== 'aspect') || id === '') return 'mount 非法（需 {kind:module|aspect,id}）'
  return ''
}

/** 写域条目（scope.allow）→ 规范化路径；非字符串/空串丢弃。 */
function childScopeAllowOf(child) {
  const scope = isPlainObject(child) && isPlainObject(child.scope) ? child.scope : null
  const allow = scope !== null && Array.isArray(scope.allow) ? scope.allow : []
  return allow
    .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
    .map((entry) => entry.trim().replace(/^\.\//, '').replace(/\/+$/, ''))
}

/** 两个写域是否重叠：相同路径，或一方是另一方的目录前缀。 */
function scopePathsOverlap(left, right) {
  if (left === right) return true
  return left.startsWith(right + '/') || right.startsWith(left + '/')
}

/**
 * 分析者产出的结构化校验（T-20261113210219）：
 * - 每张子卡必须有合法 mount；
 * - 每张子卡必须有非空写域（scope.allow）；
 * - 兄弟子卡的写域两两不重叠；
 * - parent 必须指向当前分析任务（listTasks 已按 parent 过滤）。
 * 返回可读问题列表；空数组 = 通过。
 */
export function analyzerSplitIssues(root, contract, parentId) {
  if (typeof ledgerTasks.listTasks !== 'function') return ['无法读取子卡（tasks.listTasks 缺失）']
  let children = []
  try {
    children = ledgerTasks.listTasks(root, contract).filter((task) => isPlainObject(task) && task.parent === parentId)
  } catch (error) {
    return ['读取子卡失败：' + messageOf(error)]
  }
  if (children.length === 0) return ['没有拆出任何子卡']
  const issues = []
  const scopes = []
  for (const child of children) {
    const mountIssue = childMountIssue(child)
    if (mountIssue !== '') issues.push(child.id + ' ' + mountIssue)
    const allow = childScopeAllowOf(child)
    if (allow.length === 0) issues.push(child.id + ' 缺写域（scope.allow 为空）')
    else scopes.push({ id: child.id, allow })
  }
  for (let i = 0; i < scopes.length; i += 1) {
    for (let j = i + 1; j < scopes.length; j += 1) {
      const overlap = scopes[i].allow.find((left) => scopes[j].allow.some((right) => scopePathsOverlap(left, right)))
      if (overlap !== undefined) issues.push(scopes[i].id + ' 与 ' + scopes[j].id + ' 写域重叠：' + overlap)
    }
  }
  return issues
}


/**
 * closeDispatchedChild 之后的轻量收口（T-20261113211707）：
 * 1. analyzer ok + 子卡齐全 → 派每张 queued-implementation 子卡的实现者；
 * 2. analyzer failed（attempt<3）→ 重派父卡分析者；attempt>=3 → needs-human 不派；
 * 3. reviewer ok 且回到 queued-implementation → 派新一轮实现者；
 * 4. 同卡同角色已有未关闭工单 → 跳过；任何失败只 noteWarning，不抛出。
 */

/** T-20261114160213：settle 子卡分支的持久化诊断（只写台账，不改行为）。 */
export function settleDiagnostic(root, contract, taskId, detail) {
  try {
    if (typeof ledgerTasks.getTask !== 'function' || typeof ledgerTasks.updateTask !== 'function') return
    const fresh = ledgerTasks.getTask(root, contract, taskId)
    if (isPlainObject(fresh) === false) return
    const list = Array.isArray(fresh.checkpoints) ? fresh.checkpoints : []
    const entry = { kind: 'settle', at: nowIso(), ...detail }
    ledgerTasks.updateTask(root, contract, taskId, { checkpoints: [...list, entry] }, { source: 'internal' })
  } catch {
    /* 诊断写不进去不得影响派工 */
  }
}

export async function settleDispatchAfterClose({ ctx, agent, root, contract, task, result, config } = {}) {
  const input = isPlainObject(config) ? config : {}
  /* R1：needs-human 是刹车，命中后不得再自动派工（否则 reject 无限循环）。 */
  if (isPlainObject(result) && result.needsHuman === true) {
    noteWarning('settle-dispatch: needs-human，停止自动派工')
    return []
  }
  /* T-20261113213834：closeDispatchedChild 返回的 result.task 才是刚收口的卡（reviewer 打回时是子卡）。 */
  const target = isPlainObject(result) && isPlainObject(result.task)
    ? result.task
    : task
  if (isPlainObject(result) && isPlainObject(result.task) === false) {
    noteWarning('settle-dispatch: result.task 缺失，退回调用方 task ' + (isPlainObject(task) && typeof task.id === 'string' ? task.id : '?'))
  }
  /* 宿主 hook 没有调用方 Agent：回工单 requester（父会话）里取，取不到才降级为 warning。 */
  let callerAgent = agent
  if ((callerAgent === undefined || callerAgent === null) && isPlainObject(target) && isPlainObject(target.dispatch)) {
    const requester = typeof target.dispatch.requester === 'string' ? target.dispatch.requester.trim() : ''
    const agents = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (requester !== '' && agents !== null && agents !== undefined && typeof agents.get === 'function') {
      try {
        callerAgent = agents.get(requester)
      } catch {
        callerAgent = undefined
      }
    }
    /* requester 不可解析（手工 queue/ack 的工单没有 requester）时回落到活根会话。 */
    if ((callerAgent === undefined || callerAgent === null) && agents !== null && agents !== undefined) {
      try {
        if (typeof agents.roots === 'function') {
          const roots = agents.roots()
          callerAgent = Array.isArray(roots) && roots.length > 0 ? roots[0] : undefined
        }
      } catch {
        callerAgent = undefined
      }
    }
  }
  const taskId = isPlainObject(target) && typeof target.id === 'string' ? target.id : ''
  if (taskId === '' || typeof ledgerTasks.listDispatches !== 'function') return []
  /* T-20261115195451：close 回执里的 contract 是派工当时的快照；settle 必须重读当前
     flow.json，否则刚写入的 dispatch.presets 永远看不到（implementer 无 preset）。 */
  let liveContract = contract
  try {
    const loadedContract = backendContract.loadContract(root)
    if (isPlainObject(loadedContract) && isPlainObject(loadedContract.contract)) liveContract = loadedContract.contract
  } catch { /* 保持调用方 contract */ }
  contract = liveContract
  settleDiagnostic(root, contract, taskId, {
    phase: 'invoked',
    closedTask: isPlainObject(task) ? task.id : null,
    resultTask: isPlainObject(result) && isPlainObject(result.task) ? result.task.id : null,
    targetTask: taskId,
    dispatchRole: isPlainObject(target.dispatch) ? target.dispatch.role ?? null : null,
  })
  /* T-20261114000100：settle 是已派工链条的收口，复用派工时记录的 auto 决议；
     不回读 host settings（hook 里根本拿不到）。没有记录才退回传入 config。 */
  const recordedAuto = recordedAutoDecision(target)
  const settleAuto = recordedAuto !== undefined ? recordedAuto : resolveAutoDispatch(input, undefined, contract)
  if (settleAuto === false) {
    noteWarning('settle-dispatch: ' + taskId + ': 派工时 auto=false，不自动派下一角色')
    return []
  }
  /* runOne 走 autoDispatchTask，仍会读 config.auto；把派工时的决议显式带进去。 */
  const settleConfig = {
    ...input,
    dispatch: { ...(isPlainObject(input.dispatch) ? input.dispatch : {}), auto: true },
  }
  const role = typeof target.stage === 'string' && target.stage === 'queued-implementation' ? 'implementer' : 'analyzer'
  const openOrder = (id, wantedRole) =>
    ledgerTasks.listDispatches(root, contract).some(
      (row) => row.taskId === id && row.role === wantedRole && (row.closedAt === undefined || row.closedAt === null),
    )
  const dispatched = []
  const runOne = async (record, wantedRole) => {
    if (isPlainObject(record) === false || typeof record.id !== 'string' || record.id === '') return
    if (openOrder(record.id, wantedRole)) return
    try {
      const out = await autoDispatchTask({
        c: ledgerTasks,
        ctx,
        agent: callerAgent,
        root,
        contract,
        task: record,
        config: settleConfig,
      })
      if (out !== null && isPlainObject(out)) dispatched.push({ task: record.id, role: wantedRole, order: out.dispatch?.order ?? null })
    } catch (error) {
      noteWarning('settle-dispatch: ' + record.id + ' ' + wantedRole + ': ' + messageOf(error))
    }
  }

  const decision = isPlainObject(result) && typeof result.decision === 'string' ? result.decision : ''
  const outcome = isPlainObject(result) && typeof result.outcome === 'string' ? result.outcome : ''
  try {
    if (role === 'implementer' || (outcome === 'ok' && decision === 'reject')) {
      await runOne(target, 'implementer')
    } else if (outcome === 'ok') {
      const allChildren = ledgerTasks.listTasks(root, contract).filter((child) => isPlainObject(child) && child.parent === taskId)
      const candidates = allChildren.map((child) => ({
        id: child.id,
        stage: child.stage,
        mount: isPlainObject(child.mount) ? child.mount.kind + ':' + child.mount.id : null,
      }))
      settleDiagnostic(root, contract, taskId, {
        phase: 'entered',
        resultTask: isPlainObject(result) && isPlainObject(result.task) ? result.task.id : null,
        closedTask: isPlainObject(task) ? task.id : null,
        targetTask: taskId,
        candidates,
        condition: { outcomeOk: true, analyzer: role === 'analyzer' },
      })
      const children = allChildren.filter((child) => child.stage === 'queued-implementation')
      if (allChildren.length === 0) {
        settleDiagnostic(root, contract, taskId, { phase: 'skip', reason: 'no-child', candidates })
      } else if (children.length === 0) {
        settleDiagnostic(root, contract, taskId, { phase: 'skip', reason: 'child-not-queued', candidates })
      }
      for (const child of children) {
        if (openOrder(child.id, 'implementer')) {
          settleDiagnostic(root, contract, taskId, { phase: 'skip', reason: 'already-open-order', child: child.id })
        } else if (isPlainObject(child.mount) === false) {
          settleDiagnostic(root, contract, taskId, { phase: 'skip', reason: 'no-mount', child: child.id })
        } else {
          settleDiagnostic(root, contract, taskId, { phase: 'dispatch', child: child.id, role: 'implementer' })
        }
        await runOne(child, 'implementer')
      }
    } else if (outcome === 'failed') {
      const attempt = Number.isInteger(target.dispatch?.attempt) ? target.dispatch.attempt : 1
      if (attempt < 3) {
        const fresh = ledgerTasks.getTask(root, contract, taskId)
        const parent = isPlainObject(fresh) ? fresh : target
        if (parent.stage === 'queued-analysis' || parent.stage === 'analyzing') {
          await runOne(parent, 'analyzer')
        } else {
          noteWarning('settle-dispatch: ' + taskId + ': analyzer 重派需要入口阶段 queued-analysis，当前 ' + String(parent.stage ?? '?'))
        }
      }
    }
  } catch (error) {
    noteWarning('settle-dispatch: ' + taskId + ': ' + messageOf(error))
  }
  return dispatched
}

/** R2：ack 失败时尽力终止已起的子代理（不同宿主服务命名不同）。 */
async function terminateChildSession(ctx, childId) {
  if (typeof childId !== 'string' || childId === '') return false
  const service = subagentServiceOf(ctx)
  if (service === null) return false
  for (const name of ['interruptActivation', 'interrupt', 'stopActivation', 'cancelActivation']) {
    if (typeof service[name] !== 'function') continue
    try {
      await service[name](childId)
      return true
    } catch {
      /* 尝试下一个命名 */
    }
  }
  return false
}

export function closeDispatchedChild(ctx, session, options = {}) {
  const child = typeof session === 'string' ? session.trim() : ''
  if (child === '') return null
  if (typeof ledgerTasks.listDispatches !== 'function' || typeof ledgerTasks.closeDispatch !== 'function') return null
  const input = isPlainObject(options) ? options : {}
  let entry = childDispatches.get(child)
  if (entry === undefined) entry = null
  childDispatches.delete(child)
  try {
    if (entry === null) {
      let root
      try {
        const ws = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
        root = ws !== null && ws !== undefined && typeof ws.get === 'function' ? ws.get() : undefined
      } catch {
        root = undefined
      }
      if (typeof root !== 'string' || root === '') return null
      const loaded = backendContract.loadContract(root)
      if (isPlainObject(loaded) === false) return null
      const rows = ledgerTasks.listDispatches(root, loaded.contract, { session: child })
      let row = null
      for (const item of Array.isArray(rows) ? rows : []) {
        if (isPlainObject(item) === false) continue
        if (typeof item.closedAt === 'string' && item.closedAt !== '') continue
        if (isPlainObject(item.claim) && item.claim.session === child) { row = item; break }
        if (row === null) row = item
      }
      if (row === null) return null
      entry = { root, contract: loaded.contract, taskId: row.taskId, agent: row.agent, role: row.role }
    }
    const task = ledgerTasks.getTask(entry.root, entry.contract, entry.taskId)
    if (isPlainObject(task) === false) return null
    const order = isPlainObject(task.dispatch) ? task.dispatch : null
    if (order === null) return null
    if (typeof order.closedAt === 'string' && order.closedAt !== '') return null
    const role = typeof entry.role === 'string' && entry.role !== '' ? entry.role : order.role
    /* 分析者收口：先校验结构化拆分；不合格 → 工单 failed（同批释放 claim、attempt+1），
       父卡留在 analyzing，把问题写进 notes/warning 交给下一轮分析者；连续 3 次 → needs-human。 */
    /* 审查打回（T-20261113210219-02）：reviewer 走既有 reviewing → queued-implementation 回退边后，
       工单以 ok 收口（round+1、attempt=1），把打回事实/意见落成 review 回执与 reviewer artifact。 */
    if (role === 'reviewer' && task.stage === 'queued-implementation') {
      const reason = input.reason === undefined ? '审查打回' : String(input.reason)
      const rejects = consecutiveReviewRejects(task) + 1
      const needsHuman = rejects >= 3
      const at = nowIso()
      /* R9：先 close 工单，成功后再写 review 回执/notes/artifact；close 抛错不会留下半开状态。 */
      ledgerTasks.closeDispatch(entry.root, entry.contract, entry.taskId, { outcome: 'ok', reason })
      try {
        const fresh = ledgerTasks.getTask(entry.root, entry.contract, entry.taskId)
        const list = fresh !== null && Array.isArray(fresh.checkpoints) ? fresh.checkpoints : []
        const marker = {
          kind: 'review',
          role: 'reviewer',
          decision: 'reject',
          outcome: 'aborted',
          reason,
          at,
          ...(needsHuman ? { needsHuman: true } : {}),
        }
        const notes = fresh !== null && typeof fresh.notes === 'string' ? fresh.notes.trimEnd() : ''
        const noteLine = needsHuman
          ? '[needs-human] 审查连续 ' + rejects + ' 次打回，停止自动重试：' + reason
          : '[review-reject] 第 ' + rejects + ' 次打回：' + reason
        ledgerTasks.updateTask(entry.root, entry.contract, entry.taskId, {
          checkpoints: [...list, marker],
          notes: (notes === '' ? '' : notes + '\n') + noteLine,
        }, { source: 'internal' })
        const artifactFile = typeof input.artifact === 'string' ? input.artifact.trim() : ''
        if (artifactFile !== '') {
          recordArtifact(entry.root, entry.contract, entry.taskId, {
            role: 'reviewer',
            summary: reason,
            file: artifactFile,
          })
        }
      } catch {
        /* 工单已关闭；辅助写入失败不改收口 */
      }
      if (needsHuman) noteWarning('review-reject-needs-human: ' + entry.taskId + ': 连续 ' + rejects + ' 次打回')
      return { taskId: entry.taskId, outcome: 'ok', decision: 'reject', rejects, needsHuman, root: entry.root, contract: entry.contract, task: ledgerTasks.getTask(entry.root, entry.contract, entry.taskId) }
    }
    if (role === 'analyzer' && task.stage === WORKING_STAGE_OF_ROLE.analyzer) {
      const issues = analyzerSplitIssues(entry.root, entry.contract, entry.taskId)
      if (issues.length > 0) {
        const reason = '分析产出校验失败：' + issues.join('；')
        const attempt = Number.isInteger(order.attempt) && order.attempt > 0 ? order.attempt : 1
        ledgerTasks.closeDispatch(entry.root, entry.contract, entry.taskId, { outcome: 'failed', reason })
        const current = ledgerTasks.getTask(entry.root, entry.contract, entry.taskId)
        const notes = typeof current.notes === 'string' ? current.notes.trimEnd() : ''
        const needsHuman = attempt >= 3
        const marker = needsHuman
          ? '[needs-human] 分析拆分连续 ' + attempt + ' 次不合法，停止自动重派：' + issues.join('；')
          : '[dispatch-gate] 分析拆分不合法（attempt ' + attempt + '/3）：' + issues.join('；')
        try {
          ledgerTasks.updateTask(entry.root, entry.contract, entry.taskId, {
            notes: (notes === '' ? '' : notes + '\n') + marker,
          }, { source: 'internal' })
        } catch {
          /* notes 写不进去不改变工单已 failed */
        }
        noteWarning(
          (needsHuman ? 'analyzer-split-needs-human: ' : 'analyzer-split-invalid: ') +
            entry.taskId + ': ' + issues.join('；'),
        )
        return { taskId: entry.taskId, outcome: 'failed', issues, needsHuman, root: entry.root, contract: entry.contract, task: ledgerTasks.getTask(entry.root, entry.contract, entry.taskId) }
      }
    }
    const outcome = input.outcome === 'failed'
      ? 'failed'
      : role === 'analyzer' ? 'ok'
      : task.stage === WORKING_STAGE_OF_ROLE[role] ? 'failed' : 'ok'
    ledgerTasks.closeDispatch(entry.root, entry.contract, entry.taskId, {
      outcome,
      reason: input.reason === undefined ? '子任务结束（插件自动关闭工单）' : String(input.reason),
    })
    return { taskId: entry.taskId, outcome, root: entry.root, contract: entry.contract, task: ledgerTasks.getTask(entry.root, entry.contract, entry.taskId) }
  } catch (error) {
    noteWarning('dispatch-close ' + (entry === null ? child : entry.taskId) + ': ' + messageOf(error))
    return null
  }
}

/**
 * 同一入口阶段的既有派工回执（幂等去重用）。
 *
 * T-20261112151319（Lead 裁决）把语义收窄成：**只有汇总轮**（`from === 'aggregate'`）
 * 才返回回执，其余入口一律返回 `null`，即「本轮未派过、可以派」。
 *
 * 为什么普通入口不再做台账级复用：派工回执只在「起子代理 + 写台账都成功」时才产生，
 * 而「卡回到入口阶段」这件事由别的写入造成（审查打回、实现完成、CLI/直连 core 改
 * stage、派工失败或 CAS 冲突），它们都不产生回执。仅凭 `{checkpoints, stage}` 两个
 * 字段**不可能**区分「本轮已派过」与「上一轮同入口回执」：trace A（派工成功后有人把
 * stage 手改回入口）与 trace B（派工后经另一个入口回到同入口、中间那轮没落回执）落盘
 * 状态逐字节相同。旧判据于是把上一轮的同入口回执当成本轮，审查轮永远起不来
 * （T-20261111191429 实测）。现在按「回到入口阶段即新一轮」处理，紧接重复的防护由
 * `dispatchTaskRecord` 的进程内在途表承担（见 `inFlightDispatches`）。
 *
 * 汇总轮保留台账复用：父任务 `dispatchRound === 'aggregate'` 时 `dispatchPlan` 给出
 * `round: AGGREGATE_ROUND`、回执记 `from: 'aggregate'`，「最后一条 `from:'aggregate'`
 * 且未失败」确实是本轮已派过；删掉它聚合会被重复触发（汇总轮起两个分析者）。
 *
 * `failed: true` 是「这次没派成」的显式标记，带在最后一条上允许重派。
 */
export function priorDispatch(task, from) {
  const stage = typeof from === 'string' ? from : ''
  /* 非汇总入口：台账里没有可区分轮次的差异，不做复用（见上）。 */
  if (stage !== AGGREGATE_ROUND) return null
  if (isPlainObject(task) === false || Array.isArray(task.checkpoints) === false) return null
  for (let index = task.checkpoints.length - 1; index >= 0; index -= 1) {
    const item = task.checkpoints[index]
    if (isPlainObject(item) === false) continue
    if (item.kind !== 'dispatch') continue
    if ((typeof item.from === 'string' ? item.from : '') !== stage) return null
    if (item.failed === true) return null
    return item
  }
  return null
}

/**
 * 派工一条任务记录（可复用的完整写回路径，2026-11-11）：起子代理 → 追加 checkpoint
 * → 用 plugin 边把任务推进到 working 阶段。`lib/tools/tasks.mjs` 的 `dispatchOnce`
 * 与宿主侧的"捕获即派工"共用这一条，避免两套语义。
 *
 * 竞态窗口（T-20261111182128）在这里收口，三道闸 + 一道进程内去重按顺序执行：
 * 1. **派工前重读**：用 `c.getTask` 拿最新记录，按最新 `stage` 重新 `dispatchPlan`；
 *    最新阶段已不是排队入口（例如已被别人推到 `done`）→ `conflict`，不起子代理；
 * 2. **台账幂等（只剩汇总轮）**：最新记录的最后一条派工回执是 `from: 'aggregate'`
 *    且未失败 → 直接返回它（见 `priorDispatch`）。普通入口「回到入口即新一轮」，
 *    不查台账——旧行为会在「上一轮同入口回执」上误判 reused，审查轮死锁
 *    （T-20261112151319）；
 * 2b. **进程内在途去重**：同一任务的同一入口已有一轮派工在途 → 等它完成并复用结果
 *    （只在进程内有效，跨进程双派工风险已知并接受，见 `inFlightDispatches`）；
 * 3. **写回执前 CAS**：`updateTask` 带 `expectedRevision`（起子代理前读到的记录签名），
 *    任何人在这中间改过记录都会在锁内被拒——别人的写入不被覆盖。
 */
export async function dispatchTaskRecord({ c, ctx, agent, root, contract, task, provider, model, requireModel, signal, config }) {
  const snapshot = dispatchPlan(task, { allowSameStage: true })
  if (snapshot.ok === false) throw new FlowError('usage', snapshot.reason)
  const id = task.id
  const entryStage = typeof task.stage === 'string' ? task.stage.trim() : ''

  /* 闸 1：派工前重读。手里的是旧快照，台账才是真源。 */
  const fresh = rereadTask(c, root, contract, id)
  const plan = dispatchPlan(fresh !== null && fresh !== undefined ? fresh : task, { allowSameStage: true })
  if (plan.ok === false) {
    const now = fresh !== null && fresh !== undefined && typeof fresh.stage === 'string' ? fresh.stage : task.stage
    throw new FlowError(
      'conflict',
      `派工放弃：任务 ${id} 已被推进到「${stageZh(now)}」，不再是待派工入口（期望入口「${stageZh(entryStage)}」）；` +
        `不再起${ROLE_ZH[snapshot.role] ?? snapshot.role}子代理，用 flow_task show ${id} 核对最新状态`,
    )
  }
  /* 重读后阶段换了入口（例如退回成另一个 queued-*）：角色随最新阶段走，不按旧快照派错人。 */
  const record = fresh !== null && fresh !== undefined ? fresh : task
  const from = typeof record.stage === 'string' ? record.stage.trim() : entryStage
  const role = plan.role
  const workingStage = plan.workingStage
  const scopeIn = scopedDispatchOf(config, contract) ? scopeOfTask(record, root) : ''

  /* 闸 2：**汇总轮**仍按台账复用；普通入口不查台账。
     T-20261112151319（Lead 裁决）：派工回执只在「起子代理 + 写台账都成功」时才产生，
     而「卡回到入口阶段」由审查打回、实现完成、CLI/直连 core 改 stage、派工失败等写入
     造成，它们都不产生回执。于是只要上一轮同入口的回执仍是最后一条，它就会被当成本轮
     ——审查轮永远起不来（T-20261111191429 实测）。在「离开入口写状态」进 core.updateTask
     之前，按「回到入口阶段即新一轮」处理：这里不再做非汇总入口的台账复用。
     汇总轮（T-20261111170544）的幂等仍由 `from: 'aggregate'` 认——它的入口也是
     queued-analysis，但回执的 from 是另一个值，采信台账不会误伤。 */
  const round = plan.round === AGGREGATE_ROUND ? AGGREGATE_ROUND : ''
  const existing = priorDispatch(record, round === AGGREGATE_ROUND ? AGGREGATE_ROUND : from)
  if (existing !== null) {
    return { task: record, dispatch: { ...existing, role, reused: true }, reused: true }
  }

  /* 闸 2b：**同进程内**的在途去重。同一任务的同一入口已经有一轮派工在途（update 的
     自动派工与显式 dispatch 并发、宿主重复捕获等）→ 等它完成并复用其结果，不再起
     第二个 worker。只有进程内有效：CLI 与插件是两个进程，跨进程双派工的风险已知并
     接受（根治要把「离开入口写状态」做进 core.updateTask，另卡）。 */
  const inFlightKey = `${root}\u0000${id}\u0000${from}`
  const running = inFlightDispatches.get(inFlightKey)
  if (running !== undefined) {
    const done = await running
    return { task: done.task, dispatch: { ...done.dispatch, role, reused: true }, reused: true }
  }

  const work = (async () => {

    /* 工单队列（阶段 2）：先下单再 spawn；同卡未关闭工单 / 同轮 attempt 上限 → 跳过，卡留原阶段。 */
    const caller = resolveParentAgent(ctx, agent, record)
    const requesterSession = caller !== undefined && typeof caller.id === 'string' ? caller.id : ''
    const canQueue =
      typeof c.queueDispatch === 'function' &&
      typeof c.ackDispatch === 'function' &&
      typeof c.closeDispatch === 'function'
    if (canQueue) {
      try {
        const ttl = queueTtlOf(config)
        c.queueDispatch(root, contract, id, {
          agent: scopeIn !== '' ? role + '@' + scopeIn : dispatchAgentOf(role, id),
          role,
          ...(scopeIn === '' ? {} : { scope: scopeIn }),
          requester: requesterSession,
          ...(ttl === undefined ? {} : { ttl }),
        })
      } catch (queueError) {
        if (isQueueSkip(queueError)) {
          const reason = messageOf(queueError)
          noteWarning('dispatch-queue skipped: ' + reason)
          return { task: record, skipped: true, dispatch: { skipped: true, role, from, reason } }
        }
        throw queueError
      }
    }

    /* saga intent（T-20261112183138-02）：**先落 intent 再起子代理**。中间崩溃时
       "已 spawn 但没写回执" 才会留下可恢复的线索（孤儿子代理），而不是只存在于
       抛出的错误消息里。intent 记账是旁路：失败只降级为"没有线索"，绝不阻断派工。 */
    let intent = null
    try {
      intent = beginIntent(root, contract, {
        kind: 'dispatch',
        target: { task: id, role, from, to: workingStage },
        steps: ['spawn', 'receipt'],
        session: requesterSession,
        note: '派工 ' + id + ' ' + role + '（' + from + '→' + workingStage + '）',
      })
    } catch {
      intent = null
    }

    /* aspect 锁（裁定 6）：任务声明的文件域（scope.allow）命中 aspect 定义时自动占用，
       有界排队 aspectLockWaitMs(config)（默认 1500ms）。等不到不阻断派工——把 pending
       带进结果/warning，面板与调用方都能看见"和谁撞了、等了多久"；空 scope 或没有
       aspect 定义时不占用（no-op，可接受：多数卡 scope 为空）。 */
    let aspect = null
    try {
      aspect = await acquireTaskAspects(root, contract, {
        task: record,
        session: requesterSession,
        waitMs: aspectLockWaitMs(config),
      })
    } catch {
      aspect = null
    }
    if (aspect !== null && Array.isArray(aspect.pending) && aspect.pending.length > 0) {
      noteWarning(
        'aspect-pending: ' +
          aspect.pending
            .map((entry) => entry.aspect + '（占用方 ' + String(entry.holder === null || entry.holder === undefined ? '?' : entry.holder) + '）')
            .join('、') +
          ' 等不到锁，按裁定 6 放行派工',
      )
    }

    /* `model` 只在配置显式声明 model/models 时非空（调用方判定）；空串时请求不带
       agentOptions、回执也不写 model 键——零回归。 */
    let started
    /* T-20261115195451：手动/auto/settle 任一入口都在 spawn 前重读契约，避免用派工快照里的旧 presets。 */
    let spawnContract = contract
    try {
      const live = backendContract.loadContract(root)
      if (isPlainObject(live) && isPlainObject(live.contract)) spawnContract = live.contract
    } catch { /* 保持调用方 contract */ }
    try {
      started = await dispatchTask({ ctx, agent: caller, task: record, root, contract: spawnContract, provider, model, requireModel, signal, config })
    } catch (error) {
      // 子代理没起来：台账未动，intent 直接放弃（补偿器对 "spawn 未打勾" 也这么判）。
      if (intent !== null) {
        try {
          abortIntent(root, contract, intent.id, {
            reason: 'spawn 失败：' + (error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error === undefined ? '' : error)),
          })
        } catch {
          /* 线索丢失不改变派工失败本身 */
        }
      }
      if (canQueue) {
        try {
          c.closeDispatch(root, contract, id, { outcome: 'failed', reason: 'spawn 失败：' + messageOf(error) })
        } catch {
          /* TTL 兜底 */
        }
      }
      throw error
    }
    /* 同 scope 已在跑：不 spawn、不写工单，任务留在入口阶段等前一个结束。 */
    if (started.queued === true) {
      return { task: record, queued: true, dispatch: { queued: true, role, scope: started.scope ?? scopeIn, agent: started.agentId ?? '' } }
    }
    /* spawn 后立即 ack：显式传会话/requester，不依赖 DSH_SESSION_ID。 */
    const childId = typeof started.childId === 'string' ? started.childId : ''
    if (canQueue) {
      try {
        c.ackDispatch(root, contract, id, { agent: scopeIn !== '' ? role + '@' + scopeIn : dispatchAgentOf(role, id), session: childId, requester: requesterSession })
      } catch (ackError) {
        const ackMessage = messageOf(ackError)
        /* R2：ack 失败（如无 mount 主卡被挂载门拒）时子代理已起，必须尽力终止，避免泄漏。 */
        const terminated = await terminateChildSession(ctx, childId)
        try {
          c.closeDispatch(root, contract, id, {
            outcome: 'failed',
            reason: 'dispatch-ack 失败：' + ackMessage + (terminated ? '；已终止子代理' : '；未能终止子代理，需人工清理'),
          })
        } catch {
          /* TTL 兜底 */
        }
        noteWarning('dispatch-ack 失败，子代理 ' + childId + ' 终止=' + String(terminated) + '：' + ackMessage)
        throw new FlowError('conflict', '派工冲突：子代理 ' + (childId === '' ? '?' : childId) + ' 已启动，但派工-ack 失败（' + ackMessage + '）；' + (terminated ? '已终止该子代理，' : '') + '不推进阶段，用 flow_task show ' + id + ' 核对工单状态')
      }
      rememberChildDispatch(childId, { root, contract, taskId: id, agent: scopeIn !== '' ? role + '@' + scopeIn : dispatchAgentOf(role, id), scope: scopeIn })
    }
    if (intent !== null) {
      try {
        recordIntentStep(root, contract, intent.id, 'spawn', {
          data: {
            childId: started.childId,
            provider: started.provider,
            ...(aspect === null ? {} : { aspect: { acquired: aspect.acquired, pending: aspect.pending } }),
          },
        })
      } catch {
        /* 旁路记账失败不阻断派工 */
      }
    }
    /* ack 已写台账：CAS 基准/回执基数组在 ack 之后取；open claim 必须排在最后一条本角色回执。 */
    const expectedRevision = revisionOf(c, root, contract, id)
    const postAck = canQueue ? rereadTask(c, root, contract, id) : null
    const baseCheckpoints = isPlainObject(postAck) && Array.isArray(postAck.checkpoints) ? postAck.checkpoints : record.checkpoints
    const checkpoints = Array.isArray(baseCheckpoints) ? baseCheckpoints.slice() : []
    let ackClaim = null
    if (canQueue) {
      for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
        const item = checkpoints[index]
        if (isPlainObject(item) === false) continue
        if (item.kind !== 'claim' || item.session !== childId) continue
        if (typeof item.closedAt === 'string' && item.closedAt !== '') continue
        if (item.outcome !== undefined && item.outcome !== null) continue
        ackClaim = item
        checkpoints.splice(index, 1)
        break
      }
    }
    const receipt = dispatchCheckpoint({
      childId: started.childId,
      role,
      provider: started.provider,
      model: typeof started.model === 'string' ? started.model : '',
      ...(scopeIn === '' ? {} : { scope: scopeIn }),
      from: round === AGGREGATE_ROUND ? AGGREGATE_ROUND : from,
      to: workingStage,
      auto: resolveAutoDispatch(config, undefined, contract),
      ...(started.preset === undefined ? {} : { preset: started.preset }),
      ...(Array.isArray(started.tools) ? { tools: started.tools } : {}),
      ...(typeof started.surfaceSource === 'string' ? { surfaceSource: started.surfaceSource } : {}),
      ...(typeof started.runCodeDeclared === 'boolean' ? { runCodeDeclared: started.runCodeDeclared } : {}),
      ...(typeof started.sdkHasWriteShellDeclared === 'boolean' ? { sdkHasWriteShellDeclared: started.sdkHasWriteShellDeclared } : {}),
      ...(started.reused === true ? { reused: true } : {}),
    })
    if (canQueue) {
      receipt.closedAt = receipt.at
      receipt.outcome = 'ok'
    }
    checkpoints.push(receipt)
    if (ackClaim !== null) checkpoints.push(ackClaim)
    let updated
    try {
      /* 闸 3：写回执前再校验。先按最新记录确认 stage 仍是入口阶段；若已不是，
         直接拒绝——不覆盖他人写入。 */
      if (round !== AGGREGATE_ROUND) revalidateStage(c, root, contract, id, from)
      /* `expectedRevision` 在 store 锁内比对整条记录签名（CAS）：起子代理期间任何人
         改过记录（notes/checkpoints/stage）都会被拒。两项任一失败都抛 conflict。 */
      updated = c.updateTask(
        root,
        contract,
        id,
        { checkpoints, ...(from === workingStage ? {} : { stage: workingStage }) },
        {
          source: 'plugin',
          ...(expectedRevision === '' ? {} : { expectedRevision }),
        },
      )
    } catch (error) {
      const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
      let current = null
      try {
        current = rereadTask(c, root, contract, id)
      } catch {
        current = null
      }
      const now = current !== null && current !== undefined && typeof current.stage === 'string' ? current.stage : ''
      const advance = now === '' || now === from ? '' : `任务已被推进到「${stageZh(now)}」，`
      /* R2：阶段写入失败（挂载门等）时子代理已起，必须尽力终止，避免泄漏存活子会话。 */
      const terminated = await terminateChildSession(ctx, childId)
      if (canQueue) {
        try {
          c.closeDispatch(root, contract, id, { outcome: 'failed', reason: '阶段写入冲突，关闭工单：' + message })
        } catch {
          /* TTL 兜底 */
        }
      }
      childDispatches.delete(childId)
      throw new FlowError(
        'conflict',
        `派工冲突：子代理 ${started.childId} 已启动，但${advance}放弃本次派工的台账写入，未覆盖他人的改动` +
          `（${message}）；用 flow_task show ${id} 核对最新状态`,
      )
    }
    if (intent !== null) {
      try {
        recordIntentStep(root, contract, intent.id, 'receipt', { data: { stage: workingStage } })
        finishIntent(root, contract, intent.id, { result: { childId: started.childId, stage: workingStage } })
      } catch {
        /* 旁路记账失败不阻断派工 */
      }
    }
    return {
      task: updated,
      dispatch: {
        childId: started.childId,
        role,
        provider: started.provider,
        model: typeof started.model === 'string' ? started.model : '',
        ...(started.preset === undefined ? {} : { preset: started.preset }),
        ...(Array.isArray(started.tools) ? { tools: started.tools } : {}),
        ...(typeof started.surfaceSource === 'string' ? { surfaceSource: started.surfaceSource } : {}),
        ...(typeof started.runCodeDeclared === 'boolean' ? { runCodeDeclared: started.runCodeDeclared } : {}),
        ...(typeof started.sdkHasWriteShellDeclared === 'boolean' ? { sdkHasWriteShellDeclared: started.sdkHasWriteShellDeclared } : {}),
        ...(started.reused === true ? { reused: true } : {}),
        ...(typeof started.degraded === 'string' && started.degraded !== '' ? { degraded: started.degraded } : {}),
        from,
        to: workingStage,
        ...(isPlainObject(updated.dispatch) && typeof updated.dispatch.id === 'string' ? { order: updated.dispatch.id } : {}),
        /* aspect 占用结果（additive，T-20261112183138）：{aspects, acquired, pending, skipped?}；
           pending 非空 = 有别的活会话占着，本次按裁定 6 放行。契约登记由 contract 负责。 */
        ...(aspect === null ? {} : { aspect }),
      },
    }
  })()
  inFlightDispatches.set(inFlightKey, work)
  try {
    return await work
  } finally {
    inFlightDispatches.delete(inFlightKey)
  }
}

/**
 * 阶段入口自动派工（共享实现，2026-11-11）：任务处于 queued-* 时按角色起子代理，
 * 失败返回 `{dispatch:{ok:false,error}}` 而不是抛出（台账已写成功，调用方决定重试）。
 *
 * T-20261111182128：派工前重读发现任务已不在入口阶段时，结果里带 `ok:false` +
 * `code:'conflict'` + 原因（「已被推进到 X」），调用方/日志能看出「这张卡没派」，
 * 而不是把它当成派过了。
 */
export async function autoDispatchTask({ c, ctx, agent, root, contract, task, config, signal }) {
  if (autoDispatchEnabled(config, contract) === false) return null
  /* R4：显式 dispatch 的同阶段重派也要走这里（settle analyzer 重派），不能只认 queued-*。 */
  if (dispatchPlan(task, { allowSameStage: true }).ok === false) return null
  try {
    /* 派工模型（2026-11-12 任务书【B 派工模型】）：只有 config.dispatch 显式声明了
       model/models 才按角色取模型透传；没声明时传空串，请求里不出现 agentOptions
       （与今天逐字节一致）。 */
    const role = dispatchPlan(task, { allowSameStage: true }).role
    const result = await dispatchTaskRecord({
      c, ctx, agent, root, contract, task, config,
      provider: dispatchProvider(config),
      model: dispatchModelExplicit(config) ? dispatchRoleModel(config, role) : '',
      requireModel: dispatchModelRequired(config),
      signal,
    })
    return { task: result.task, dispatch: { ...result.dispatch, auto: true } }
  } catch (error) {
    const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
    const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
    return { task, dispatch: { auto: true, ok: false, code, error: message } }
  }
}

/**
 * 从宿主 ctx 取子代理服务：`ctx.get('subagents')` 或 `ctx.subagents`。
 * 缺失是正常状态（TUI/headless 没有该服务），返回 `null` 由调用方给可执行文案。
 */
export function subagentServiceOf(ctx) {
  if (ctx === null || ctx === undefined) return null
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get(SUBAGENT_SERVICE) : undefined
    if (viaGet !== undefined && viaGet !== null) return viaGet
    const direct = ctx[SUBAGENT_SERVICE]
    return direct === undefined || direct === null ? null : direct
  } catch {
    return null
  }
}

/**
 * 真正起一个角色子代理。
 *
 * @param deps `{ctx, agent, task, root, provider?, model?, requireModel?, signal?}`
 *   - `model`：**显式配置时才传**（裸模型名）。有值时请求里加
 *     `agentOptions: { model }`；没值时请求与今天逐字节一致，一个 `agentOptions`
 *     键都不出现（零回归）。provider 仍走顶层 `provider` 字段，不进 agentOptions。
 *   - `requireModel`：`true` 时「能力缺失 → 降级」改为报错（`config.dispatch.requireModel`）。
 * @returns `{childId, provider, model}`——`model` 是子代理**实际**用的模型，
 *   降级（按父模型起）时是空串；服务缺失/调用失败都转成带下一步的 FlowError。
 */

/**
 * 解析 spawn 的 parent（T-20261114134237）：exec.agent → 工单 requester → agents.roots()[0]。
 * 解析不到返回 undefined（调用方不传 parent，而不是传 undefined 给宿主读 id）。
 */
function resolveParentAgent(ctx, agent, task) {
  const agents = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  if (agents === null || agents === undefined || typeof agents.get !== 'function') return undefined
  const lookup = (id) => {
    if (typeof id !== 'string' || id.trim() === '') return undefined
    try {
      const found = agents.get(id.trim())
      return isPlainObject(found) && typeof found.id === 'string' && found.id.trim() !== '' ? found : undefined
    } catch {
      return undefined
    }
  }
  if (isPlainObject(agent) && typeof agent.id === 'string') {
    const live = lookup(agent.id)
    if (live !== undefined) return live
  }
  const requester = isPlainObject(task) && isPlainObject(task.dispatch) && typeof task.dispatch.requester === 'string'
    ? task.dispatch.requester
    : ''
  const fromRequester = lookup(requester)
  if (fromRequester !== undefined) return fromRequester
  let roots = []
  try {
    roots = typeof agents.roots === 'function' ? agents.roots() : []
  } catch {
    roots = []
  }
  for (const candidate of Array.isArray(roots) ? roots : []) {
    const id = isPlainObject(candidate) ? candidate.id : candidate
    const live = lookup(id)
    if (live !== undefined) return live
  }
  return undefined
}


/** 角色表（T-20261114210721）：项目契约 dispatch.presets 优先于插件 config，与 dispatch.auto 同源。 */
function presetTableFor(config, contract) {
  if (isPlainObject(contract) && isPlainObject(contract.dispatch) && isPlainObject(contract.dispatch.presets)) {
    return contract.dispatch.presets
  }
  if (isPlainObject(config) && isPlainObject(config.dispatch) && isPlainObject(config.dispatch.presets)) {
    return config.dispatch.presets
  }
  return {}
}


/** 作用域派工（T-20261114214939-02）：config/contract dispatch.scoped 优先，默认 false。 */
function scopedDispatchOf(config, contract) {
  try {
    if (isPlainObject(contract) && isPlainObject(contract.dispatch) && typeof contract.dispatch.scoped === "boolean") return contract.dispatch.scoped
    if (isPlainObject(config) && isPlainObject(config.dispatch) && typeof config.dispatch.scoped === "boolean") return config.dispatch.scoped
  } catch { /* default */ }
  return false
}

/** 角色+作用域的在跑代理（只在本进程内有效；台账的 open claim 是最终判据）。 */
const scopedAgents = new Map()

/** 测试隔离：清空进程内作用域代理表（生产无需调用）。 */
export function resetScopedAgentsForTests() {
  scopedAgents.clear()
}

/** docs/module-domain.json 的模块→layer；读不到时返回空表。 */
function layerMapOf(root) {
  try {
    const raw = readFileSync(join(root, "docs", "module-domain.json"), "utf8")
    const parsed = JSON.parse(raw)
    const layers = isPlainObject(parsed) && isPlainObject(parsed.layers) ? parsed.layers : {}
    const table = {}
    for (const [layer, spec] of Object.entries(layers)) {
      for (const mod of Array.isArray(spec?.modules) ? spec.modules : []) {
        if (typeof mod === "string") table[mod] = layer
      }
    }
    return table
  } catch { return {} }
}

/** 任务作用域：aspect:<id> | layer:<layer> | module:<id>；未声明 mount 时为空。 */
function scopeOfTask(task, root) {
  const mount = isPlainObject(task) && isPlainObject(task.mount) ? task.mount : null
  if (mount === null || typeof mount.id !== "string" || mount.id.trim() === "") return ""
  if (mount.kind === "aspect") return "aspect:" + mount.id.trim()
  if (mount.kind === "module") {
    const layer = layerMapOf(root)[mount.id.trim()]
    if (typeof layer === "string" && layer !== "") return "layer:" + layer
    return "module:" + mount.id.trim()
  }
  return ""
}

/** 该代理是否还有 open claim（跨任务扫描；台账是最终判据）。 */
function agentHasOpenClaim(c, root, contract, agentId) {
  if (agentId === "") return false
  try {
    const tasks = typeof c.listTasks === "function" ? c.listTasks(root, contract) : []
    for (const task of Array.isArray(tasks) ? tasks : []) {
      if (isPlainObject(task) === false || Array.isArray(task.checkpoints) === false) continue
      for (const point of task.checkpoints) {
        if (isPlainObject(point) === false || point.kind !== "claim") continue
        if (point.session !== agentId) continue
        if (typeof point.closedAt === "string" && point.closedAt !== "") continue
        return true
      }
    }
  } catch { return false }
  return false
}

/** 复用已有代理：发送新卡提示词（宿主服务方法名兼容多种）。 */
async function reuseScopedAgent(service, agentId, prompt) {
  const signal = new AbortController().signal
  /* 宿主公开的续聊入口是 deliverPrompt(childId, contentBlocks, {signal})。 */
  if (typeof service.deliverPrompt === "function") {
    try {
      await service.deliverPrompt(agentId, [{ type: "text", text: prompt }], { signal })
      return true
    } catch { /* 回落 */ }
  }
  for (const method of ["sendMessage", "send", "resume", "deliver"]) {
    if (typeof service[method] !== "function") continue
    try {
      const result = method === "sendMessage" || method === "send"
        ? await service[method](agentId, prompt)
        : await service[method]({ agentId, prompt })
      if (result !== false && result !== null) return true
    } catch { /* 下一个方法 */ }
  }
  return false
}


/** T-20261115104803-02：分析与实现合并开关（contract > config，默认 false）。 */
function mergeAnalysisImplementationOf(config, contract) {
  try {
    if (isPlainObject(contract) && isPlainObject(contract.dispatch) && typeof contract.dispatch.mergeAnalysisImplementation === "boolean") return contract.dispatch.mergeAnalysisImplementation
    if (isPlainObject(config) && isPlainObject(config.dispatch) && typeof config.dispatch.mergeAnalysisImplementation === "boolean") return config.dispatch.mergeAnalysisImplementation
  } catch { /* default */ }
  return false
}

/** 同一张卡的 builder 代理（只在本进程内有效；回执角色仍是 analyzer/implementer）。 */
const builderAgents = new Map()

/** 测试隔离。 */
export function resetBuilderAgentsForTests() {
  builderAgents.clear()
}
/** 角色 → preset（T-20261114144117）：contract > config；未配置时返回空串（不带 preset）。 */
function presetForRole(config, role, contract) {
  const table = presetTableFor(config, contract)
  if (typeof table[role] === 'string') return table[role].trim()
  return ''
}

/**
 * T-20261115195451：宿主子代理后端是否支持独立 preset 选择。
 * 宿主契约（dsh-subagent）要求 provider 声明 capabilities.agentPreset 且不继承父上下文；
 * 没声明 capabilities 的测试替身返回 undefined（不预先拦截，交给宿主判定）。
 */
function supportsAgentPreset(service) {
  try {
    const capabilities = service !== null && typeof service === 'object' ? service.capabilities : undefined
    if (isPlainObject(capabilities) === false) return undefined
    return capabilities.agentPreset === true
  } catch {
    return undefined
  }
}

/**
 * T-20261115195451：从已注册 preset 定义读出实际工具面，供派工回执落盘。
 * 只认 compositionInventory()（宿主 preset registry 的真源）；读不到返回
 * {source:'unknown'}，不猜——写入错误的工具面比不写更糟。
 * 注意：inventory 的 row 只给 moduleName/enabled，看不到 dsh-tool-fs 的 write/edit
 * 配置，所以 sdkHasWriteShell 只覆盖 bash/PTC 两包；实现者 fs 写入口的关闭情况见
 * CONTRACT 的 pf-worker 组合一节。
 */
async function presetSurfaceOf(ctx, preset) {
  if (preset === '') return null
  const registry = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
  if (registry === null || registry === undefined || typeof registry.compositionInventory !== 'function') {
    return { source: 'unknown' }
  }
  try {
    const inventory = await registry.compositionInventory()
    const entry = (Array.isArray(inventory) ? inventory : []).find((item) => isPlainObject(item) && item.id === preset)
    if (entry === undefined) return { source: 'unknown' }
    if (typeof entry.broken === 'string' && entry.broken !== '') return { source: 'broken', reason: entry.broken }
    const rows = Array.isArray(entry.rows) ? entry.rows : []
    const modules = rows
      .filter((row) => isPlainObject(row) && row.enabled !== false && typeof row.moduleName === 'string' && row.moduleName !== '')
      .map((row) => row.moduleName.replace(/^@deepseek-ai\//, ''))
    return {
      source: 'registry',
      modules,
      runCode: modules.some((name) => /dsh-tool-executor-ptc/.test(name)),
      sdkHasWriteShell: modules.some((name) => /dsh-tool-bash|dsh-tool-executor-ptc/.test(name)),
    }
  } catch (error) {
    return { source: 'unknown', reason: messageOf(error) }
  }
}

/** 回执里与 preset 工具面相关的附加字段（读不到就只留来源，避免谎报）。 */
function presetSurfaceReceipt(preset, surface) {
  const presetField = preset === '' ? {} : { preset }
  if (surface === null || surface === undefined) return presetField
  if (surface.source === 'registry') {
    return {
      ...presetField,
      tools: surface.modules,
      surfaceSource: 'registry',
      runCodeDeclared: surface.runCode,
      sdkHasWriteShellDeclared: surface.sdkHasWriteShell,
    }
  }
  return { ...presetField, surfaceSource: surface.source === 'broken' ? 'broken' : 'unknown' }
}

export async function dispatchTask(deps) {
  const input = isPlainObject(deps) ? deps : {}
  const task = input.task
  const plan = dispatchPlan(task, { allowSameStage: true })
  if (plan.ok === false) throw invalidDispatch(plan.reason)
  const resolvedAgent = resolveParentAgent(input.ctx, input.agent, task)
  const service = subagentServiceOf(input.ctx)
  if (service === null || typeof service.startActivation !== 'function') {
    throw new FlowError(
      'usage',
      `宿主没有 subagents 服务，无法派工；在缺少该服务的宿主（TUI/headless）里请改为手工处理任务 ${task.id}`,
    )
  }
  const provider = typeof input.provider === 'string' && input.provider.trim() !== '' ? input.provider.trim() : DEFAULT_PROVIDER
  const root = typeof input.root === 'string' ? input.root : ''
  const requireModel = input.requireModel === true
  const requestedModel = typeof input.model === 'string' ? input.model.trim() : ''
  /* 能力探测：服务没声明 `capabilities.agentOptions` 时不带 agentOptions 起子代理
     （按今天的父模型行为），回执 `model` 留空；只有 requireModel 才改成报错。 */
  const modelSupported = supportsAgentOptions(service)
  const model = requestedModel !== '' && modelSupported === true ? requestedModel : ''
  const degradation =
    requestedModel !== '' && model === '' ? '宿主子代理服务不支持 agentOptions（按父会话模型起子代理）' : ''
  if (requestedModel !== '' && model === '' && requireModel === true) {
    throw invalidDispatch(
      `派工放弃：配置要求按模型 ${requestedModel} 起子代理（config.dispatch.requireModel=true），` +
        `但宿主的 subagents 服务没有 capabilities.agentOptions；把 requireModel 设为 false 可按父会话模型派工`,
    )
  }
  const scoped = scopedDispatchOf(input.config, input.contract)
  const scope = scoped ? scopeOfTask(task, root) : ''
  const scopedKey = scoped && scope !== '' ? plan.role + '@' + scope : ''
  const merged = mergeAnalysisImplementationOf(input.config, input.contract)
  const builderRole = merged && (plan.role === 'analyzer' || plan.role === 'implementer')
  const label = builderRole
    ? `${task.id} builder`
    : scopedKey !== ''
      ? scopedKey
      : `${task.id} ${ROLE_ZH[plan.role] ?? plan.role}`
  const preset = presetForRole(input.config, plan.role, input.contract)
  const presetTable = presetTableFor(input.config, input.contract)
  if (preset === '' && Object.prototype.hasOwnProperty.call(presetTable, plan.role) && presetTable[plan.role] === '') {
    throw new FlowError('usage', `派工失败（role=${plan.role}, task=${task.id}）：dispatch.presets.${plan.role} 为空，拒绝静默回退`)
  }
  /* T-20261115195451：宿主契约字段是 agentPreset（旧实现传 preset，被宿主静默忽略——
     这是「settle 派出的实现者仍有 bash/write」的真因）。显式不支持时拒绝起一个没有
     工具隔离的子代理；capabilities 未声明（测试替身）时交给宿主判定。 */
  const presetSupported = supportsAgentPreset(service)
  if (preset !== '' && presetSupported === false) {
    throw new FlowError(
      'usage',
      `派工失败（role=${plan.role}, task=${task.id}）：PRESET_UNAVAILABLE dispatch.presets.${plan.role}=${preset} 需要宿主子代理后端声明 capabilities.agentPreset（且不继承父上下文），provider=${provider} 不支持独立 preset；拒绝在没有工具隔离的情况下起子代理——换支持的后端或清空该配置`,
    )
  }
  const surface = await presetSurfaceOf(input.ctx, preset)
  // 每线一 worktree：best-effort（非 git/脏树/已存在都只是 warning，不阻断派工）。
  // T-20261115195135-02：scoped 开启且卡有 scope 时按 (role, scope) 命名线；
  // 否则（默认/scoped 关闭/无 mount）仍是一卡一树（task.id.toLowerCase()）。
  let lineWorktree = null
  if (root !== '' && task !== null && typeof task.id === 'string' && task.id !== '') {
    try {
      // 线名：默认一卡一树（task.id）；manifest 的 config.naming=scope 时按 (role, scope) 共线。
      const lineRole = merged && (plan.role === 'analyzer' || plan.role === 'implementer') ? 'builder' : plan.role
      const naming = worktreeNaming(root)
      // scoped 开启且卡有 scope：优先按 (role, scope) 共线（分支语义）；config naming=scope 时也按 scope。
      const lineName = scopedKey !== ''
        ? scopeLineName(lineRole, scope) || task.id.toLowerCase()
        : lineNameForTask(task, { naming, role: plan.role, scope })
      lineWorktree = ensureLineWorktree(root, { name: lineName, card: task.id })
    } catch (error) {
      noteWarning('worktree-skip: ' + (error?.message || String(error)))
    }
  }
  const prompt = dispatchPrompt(task, { root, worktree: lineWorktree })
  /* T-20261114142011：宿主读的是 spec.parent（顶层）且要求 agents.get(id) 返回同一实例；
     解析不到活父会话时不发非法参数，直接给可读错误。 */
  if (resolvedAgent === undefined) {
    throw new FlowError(
      'conflict',
      `派工失败（provider=${provider}, role=${plan.role}, task=${task.id}, parent=未解析）：` +
        '自动派工需要活父会话（exec.agent / 工单 requester / agents.roots() 都解析不到同一 Agent 实例）',
    )
  }
  /* T-20261115104803-02：implementer 复用同一张卡的 analyzer builder（无 open claim 时）。 */
  if (merged && plan.role === 'implementer') {
    const builder = builderAgents.get(task.id)
    /* T-20261115195451：复用前必须确认 builder 的工具面就是目标 preset；否则 merge
       开启时 preset 会被完全绕过（实现者拿到 analyzer 的父组合）。 */
    const builderPreset = builder === undefined ? '' : typeof builder.preset === 'string' ? builder.preset : ''
    if (builder !== undefined && builderPreset === preset && !agentHasOpenClaim(ledgerTasks, root, input.contract, builder.agentId)) {
      if (await reuseScopedAgent(service, builder.agentId, prompt)) {
        return { childId: builder.agentId, reused: true, merged: true, provider, model: '', ...presetSurfaceReceipt(preset, surface) }
      }
    }
  }
  if (scopedKey !== '') {
    const hit = scopedAgents.get(scopedKey)
    if (hit !== undefined) {
      if (agentHasOpenClaim(ledgerTasks, root, input.contract, hit.agentId)) {
        return { queued: true, scope, role: plan.role, agentId: hit.agentId }
      }
      if (hit.preset === preset && await reuseScopedAgent(service, hit.agentId, prompt)) {
        return { childId: hit.agentId, reused: true, scope, provider, model: '', ...presetSurfaceReceipt(preset, surface) }
      }
    }
  }
  /* T-20261115103404：宿主 startActivation 直接解引用 spec.signal（signal.throwIfAborted），
     省略 signal 会在 settle 等无调用方信号的路径崩溃；没有外部信号时给一个永不 abort 的。 */
  const abortSignal = input.signal !== undefined && input.signal !== null
    ? input.signal
    : new AbortController().signal
  const startWith = (body) =>
    service.startActivation({
      provider,
      label,
      /* T-20261115195451：宿主读 agentPreset（SubagentStartRequest），不是 preset。 */
      ...(preset === '' ? {} : { agentPreset: preset }),
      ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
      prompt: body.prompt,
      parent: body.parent,
      ...(body.agentOptions === undefined ? {} : { agentOptions: body.agentOptions }),
      signal: abortSignal,
      delivery: 'parent',
    })
  const request = {
    ...(lineWorktree !== null && typeof lineWorktree.path === 'string'
      ? { cwd: lineWorktree.path }
      : root === ''
        ? {}
        : { cwd: root }),
    prompt: [{ type: 'text', text: prompt }],
    parent: resolvedAgent,
    ...(model === '' ? {} : { agentOptions: { model } }),
  }
  let activation
  try {
    activation = await startWith(request)
  } catch (error) {
    /* 能力探测只认声明；运行时以「不支持 agentOptions」拒绝时同样降级重试一次
       （同样的提示词、同样的 provider，只是不带模型），而不是把这次派工判失败。 */
    if (model !== '' && isAgentOptionsRejection(error)) {
      try {
        activation = await startWith(withoutAgentOptions(request))
      } catch (retryError) {
        const retryMessage = retryError !== null && typeof retryError === 'object' && typeof retryError.message === 'string' ? retryError.message : String(retryError)
        throw new FlowError('conflict', `派工失败（provider=${provider}）：${retryMessage}`)
      }
      const retryChildId = childIdOf(activation)
      if (retryChildId === '') throw new FlowError('conflict', `派工失败（provider=${provider}）：宿主没有返回 childId`)
      return { childId: retryChildId, provider, model: '', degraded: '宿主子代理服务拒绝 agentOptions（按父会话模型起子代理）' }
    }
    /* T-20261115195451：preset 挂载失败（未注册/后端不支持）要给可执行文案，不能混成普通派工失败。 */
    const presetMessage = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : ''
    if (preset !== '' && /agentPreset|agent preset|agent-presets|PRESET_UNAVAILABLE/i.test(presetMessage)) {
      throw new FlowError('usage', `派工失败（provider=${provider}, role=${plan.role}, task=${task.id}）：preset ${preset} 无法挂载（${presetMessage}）；检查该 preset 是否已注册且后端支持独立 preset 选择`)
    }
    const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
    const parentLabel = resolvedAgent === undefined ? '未解析' : String(resolvedAgent.id)
    const stack = error !== null && typeof error === 'object' && typeof error.stack === 'string'
      ? error.stack.split('\n').slice(0, 3).join(' | ')
      : ''
    throw new FlowError(
      'conflict',
      `派工失败（provider=${provider}, role=${plan.role}, task=${task.id}, parent=${parentLabel}）：${message}` +
        (stack === '' ? '' : `；stack: ${stack}`),
    )
  }
  const childId = childIdOf(activation)
  if (childId === '') throw new FlowError('conflict', `派工失败（provider=${provider}）：宿主没有返回 childId`)
  if (scopedKey !== '') scopedAgents.set(scopedKey, { agentId: childId, taskId: task.id, preset, at: nowIso() })
  if (merged && plan.role === 'analyzer') builderAgents.set(task.id, { agentId: childId, preset, at: nowIso() })
  /* reviewer 独立：绝不复用 builder。 */
  if (merged && plan.role === 'reviewer' && builderAgents.get(task.id)?.agentId === childId) {
    throw new FlowError('conflict', `审查必须由独立代理执行：任务 ${task.id} 的 builder ${childId} 不能同时当 reviewer`)
  }
  return {
    childId,
    provider,
    model,
    ...(scopedKey === '' ? {} : { scope }),
    ...presetSurfaceReceipt(preset, surface),
    ...(degradation === '' ? {} : { degraded: degradation }),
  }
}
