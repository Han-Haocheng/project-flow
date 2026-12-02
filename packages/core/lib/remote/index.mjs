/**
 * 远程 issue 层入口（M1 已收窄，T-20261129202339）。
 *
 * 本文件只做三件事：把两个实现 import 进来（它们自注册到 adapter 注册表）、re-export
 * 适配层接口、给出「建卡即建 issue」的**唯一**提交入口 `submitTask`。core.mjs /
 * backend/api.mjs 只从这里取，不直指子文件——「实现有几家」「提交走哪条路」只在一处回答。
 *
 * 设计（用户 2026-11-29 决定，推翻 M1 的离线缓冲）：**任务推进必须在线**。
 * 没有 pending outbox、没有幂等重放、没有离线同步命令：建 issue 成功就把编号写进卡，
 * 失败就直接报错并回滚本次新建的卡——本地不缓存任何「待提交」状态（设计如此）。
 *
 * 唯一补偿：issue 已经建成、写任务卡却失败时，关闭刚建的 issue 并留一条评论说明，
 * 绝不留孤儿 issue（此时那张卡也回滚，本地不剩半成品）。
 */

// 自注册：'github' 与 'local' 两个 provider（顺序无关，只填注册表）。
import './github.mjs'
import './local.mjs'

import { FlowError } from '../util.mjs'
import { addTask, previewTaskId, recordTaskRemote, removeTask } from '../tasks/records.mjs'
import { RemoteError, asRemoteError, createAdapterFor, pingAdapter } from './adapter.mjs'
import { resolveRemoteOptions } from './binding.mjs'

export * from './adapter.mjs'
// M3（T-20261201233719）：项目 ↔ 远程仓绑定（.agents/flow/remote.json）。
export * from './binding.mjs'
// M2-lite（T-20261129212045）：issue ↔ 任务卡漂移检查（只报告，不改卡）。
export * from './issue-drift.mjs'

/** 需要联网时的统一提示：明确说「需要联网」，绝不返回空列表冒充「没有任务」。 */
export const NEEDS_NETWORK_MESSAGE =
  '需要联网：任务真源在远程 issue，离线时看不到任务列表/详情（本地没有缓存，设计如此）。恢复网络后重试。'

/** `task add --remote` 失败时的统一文案（CLI 映射到 exit 4）。 */
export const NEEDS_ONLINE_MESSAGE = '任务真源在远程 issue，需要联网；本地不缓存（设计如此）。'

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function describeOf(adapter) {
  if (adapter !== null && typeof adapter === 'object' && typeof adapter.describe === 'function') {
    const info = adapter.describe()
    if (info !== null && typeof info === 'object') return info
  }
  return {}
}

/** 远程定位投影：provider/owner/repo（adapter 的 describe 优先，其次对象自身的 provider）。 */
function locationOf(adapter) {
  const info = describeOf(adapter)
  const provider = textOf(info.provider) || textOf(adapter?.provider) || 'local'
  return { provider, owner: textOf(info.owner), repo: textOf(info.repo) }
}

/**
 * issue 正文：任务正文（没有就用任务书路径占位）+ 元信息。
 *
 * 这里**不再写幂等标记**（`<!-- flow:task=<uuid> -->`）：没有 pending 缓冲就没有重放，
 * 建 issue 是一次性的直接写入；标记留在 adapter 接口里只为 `findIssue` 的探针/查重语义。
 */
export function issueBodyOf(record) {
  const id = typeof record?.id === 'string' ? record.id : '?'
  const notes =
    typeof record?.notes === 'string' && record.notes.trim() !== ''
      ? record.notes.trim()
      : '（任务书见 docs/cards/' + id + '.md）'
  const meta = [
    '- task: ' + id,
    '- type: ' + (typeof record?.type === 'string' && record.type !== '' ? record.type : '-'),
    '- stage: ' +
      (typeof record?.stage === 'string' && record.stage !== ''
        ? record.stage
        : (typeof record?.status === 'string' ? record.status : '-')),
  ]
  return notes + '\n\n' + meta.join('\n') + '\n'
}

/**
 * 回滚本次新建的任务卡（物理撤销 + 审计）：远程路径失败时本地不留半成品。
 *
 * 只删「刚由本次 add 建出来的那一张」，删不掉（记录不存在等）不掩盖真正的原因——
 * 回滚是 best-effort，原始错误照常抛。
 */
function rollbackCard(root, contract, id, why) {
  try {
    removeTask(root, contract, id, {
      reason: why + '：回滚本次新建的任务卡（远程路径不留本地残留）',
      purge: true,
    })
    return true
  } catch {
    return false
  }
}

/** 补偿：issue 已建成但写卡失败 → 评论说明 + 关闭；任何一步失败都不掩盖原错误。 */
function closeOrphanIssue(adapter, issue, taskId, cause) {
  const number = Number(issue?.number)
  if (Number.isInteger(number) === false || number <= 0) return false
  const reason = cause !== null && typeof cause === 'object' && typeof cause.message === 'string' ? cause.message : String(cause)
  try {
    if (typeof adapter?.commentIssue === 'function') {
      adapter.commentIssue({
        number,
        body:
          'flow：任务卡 ' + taskId + ' 写台账失败，本 issue 由「建卡即建 issue」流程自动关闭（不留孤儿）。\n' +
          '原因：' + reason + '\n任务书见 docs/cards/' + taskId + '.md。',
      })
    }
  } catch {
    // 评论只是说明；关不掉 issue 才是真问题，所以继续走 close。
  }
  try {
    adapter.closeIssue({ number })
    return true
  } catch {
    return false
  }
}

/**
 * `task add --remote` 的即时提交：**直接建 issue**，建成才写卡。
 *
 * 顺序（只有三步，没有缓冲、没有重放）：
 *   1. createIssue；
 *   2. 拿到编号 → `recordTaskRemote` 把 `remote` + `syncState:'linked'` 写进卡；
 *   3. 返回写好的链接。
 *
 * 失败语义（用户 2026-11-29 决定）：
 *   - createIssue 失败（离线/凭据/其它）→ 回滚刚建的卡，抛 kind 保留的 RemoteError，
 *     本地不缓存、不留半成品；CLI 映射 exit 4；
 *   - 写卡失败 → 关闭刚建的 issue 并评论说明（绝不留孤儿），同样回滚卡并抛错。
 *
 * @returns {{remote: object, url: string, task: string}}
 */
export function submitTask(root, contract, record, options = {}) {
  const adapter = createAdapterFor(root, { ...options, contract })
  const location = locationOf(adapter)
  const payload = {
    title: record.title,
    body: issueBodyOf(record),
    labels: Array.isArray(options.labels) ? options.labels : [],
    assignee: typeof options.assignee === 'string' ? options.assignee : null,
  }

  let created
  try {
    created = adapter.createIssue(payload)
  } catch (error) {
    rollbackCard(root, contract, record.id, '远程 issue 未建成')
    const remote = asRemoteError(error, { provider: location.provider })
    throw new RemoteError(remote.kind, NEEDS_ONLINE_MESSAGE + ' ' + remote.message, { provider: location.provider })
  }

  const number = Number(created?.number)
  if (Number.isInteger(number) === false || number <= 0) {
    rollbackCard(root, contract, record.id, '远程 issue 编号非法')
    throw new RemoteError('io', NEEDS_ONLINE_MESSAGE + ' 远程返回的 issue 编号非法：' + JSON.stringify(created?.number), {
      provider: location.provider,
    })
  }

  const remote = { provider: location.provider, owner: location.owner, repo: location.repo, number }
  try {
    const task = recordTaskRemote(root, contract, record.id, remote, { syncState: 'linked' })
    return { remote, url: typeof created?.url === 'string' ? created.url : '', task: task.id }
  } catch (error) {
    const closed = closeOrphanIssue(adapter, created, record.id, error)
    rollbackCard(root, contract, record.id, '写卡失败，issue 已关闭')
    const detail = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
    throw new RemoteError(
      'io',
      '远程 issue #' + String(number) + ' 已创建但写任务卡失败（' + (closed ? '已关闭该 issue' : '关闭 issue 也失败，需人工处理') + '）：' + detail,
      { provider: location.provider },
    )
  }
}

/**
 * `task add`（有绑定/--remote）的「先建 issue、再写薄卡」单一入口
 * （M3 / T-20261201233719，用户 2026-12-01 确认的薄卡模型）。
 *
 * 与 {@link submitTask} 的区别：那边是「先写厚卡再建 issue」，且卡里带 notes/analysis/review；
 * 这里**内容归 issue**，本地只写白名单里的那几样（title/type 是投影，标记 projectedFrom）。
 *
 * 顺序（id 必须先有，因为 issue 正文带卡号）：
 *   1. `previewTaskId` 算下一个卡号（只读）；
 *   2. createIssue（body = 任务正文 + 元信息，labels 取绑定）；
 *   3. `addTask({...thin:true})` 写薄卡——校验仍走 validateTaskFields，写入前按白名单裁剪。
 *
 * 失败语义与 submitTask 一致：建 issue 失败 → 本地零残留（还没写任何东西）；写卡失败 →
 * 关闭刚建的 issue 并留评论（绝不留孤儿）。
 *
 * @returns {{remote: object, url: string, task: string, card: object}}
 */
export function submitThinTask(root, contract, input, options = {}) {
  const adapterOptions = resolveRemoteOptions(root, contract, options)
  const adapter = createAdapterFor(root, { ...adapterOptions, contract })
  const location = locationOf(adapter)
  const explicitId = typeof input?.id === 'string' ? input.id.trim() : ''
  const id = explicitId !== '' ? explicitId : previewTaskId(root, contract)
  const draft = {
    id,
    title: typeof input?.title === 'string' ? input.title : '',
    type: typeof input?.type === 'string' ? input.type : '',
    stage: typeof input?.stage === 'string' ? input.stage : 'created',
    notes: typeof input?.notes === 'string' ? input.notes : '',
  }
  const payload = {
    title: draft.title,
    body: issueBodyOf(draft),
    labels: Array.isArray(adapterOptions.labels) ? adapterOptions.labels : [],
    assignee: null,
  }

  let created
  try {
    created = adapter.createIssue(payload)
  } catch (error) {
    const remote = asRemoteError(error, { provider: location.provider })
    throw new RemoteError(remote.kind, NEEDS_ONLINE_MESSAGE + ' ' + remote.message, { provider: location.provider })
  }

  const number = Number(created?.number)
  if (Number.isInteger(number) === false || number <= 0) {
    throw new RemoteError('io', NEEDS_ONLINE_MESSAGE + ' 远程返回的 issue 编号非法：' + JSON.stringify(created?.number), {
      provider: location.provider,
    })
  }

  const remote = { provider: location.provider, owner: location.owner, repo: location.repo, number }
  const cardInput = {
    id,
    title: draft.title,
    type: draft.type,
    remote,
    syncState: 'linked',
    projectedFrom: 'remote',
  }
  /* M4（T-20261202131547）：`reviewMode` 也随薄卡落盘（人显式声明的审查方式）。 */
  for (const key of ['stage', 'status', 'owner', 'scope', 'acceptance', 'source', 'reviewMode']) {
    if (input?.[key] !== undefined) cardInput[key] = input[key]
  }
  try {
    const record = addTask(root, contract, cardInput, { thin: true })
    return { remote, url: typeof created?.url === 'string' ? created.url : '', task: record.id, card: record }
  } catch (error) {
    const closed = closeOrphanIssue(adapter, created, id, error)
    const detail = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
    throw new RemoteError(
      'io',
      '远程 issue #' + String(number) + ' 已创建但写薄卡失败（' + (closed ? '已关闭该 issue' : '关闭 issue 也失败，需人工处理') + '）：' + detail,
      { provider: location.provider },
    )
  }
}

/**
 * 远程连通性门（`task list/show --remote` 用）：不通就明确报「需要联网」。
 * 只读探针，不写台账；`--adapter local` 时本地永远可达。
 */
export function assertRemoteReachable(root, contract, options = {}) {
  const adapter = createAdapterFor(root, { ...options, contract })
  const location = locationOf(adapter)
  try {
    pingAdapter(adapter)
  } catch (error) {
    const remote = asRemoteError(error, { provider: location.provider })
    if (remote.kind === 'offline') throw new FlowError('io', NEEDS_NETWORK_MESSAGE)
    if (remote.kind === 'auth') {
      throw new FlowError('io', '远程凭据/权限失败：' + remote.message + '（任务卡没动；修好 gh 凭据后重试）')
    }
    throw new FlowError('io', '远程不可用（' + remote.kind + '）：' + remote.message)
  }
  return describeOf(adapter)
}
