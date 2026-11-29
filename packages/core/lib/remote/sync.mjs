/**
 * 同步编排（M1 / T-20261129191458）：pending → 远程 issue → 任务卡 remote 字段。
 *
 * 三条硬约束（这张卡踩过的坑，改动前先读）：
 *
 *   1. **先查后建**。每一条 pending 在 create 之前必须先按幂等标记查一次
 *      （`adapter.findIssue({uuid})`）。提交超时/半通时远端可能已经有这条 issue，
 *      盲重试会建出第二条——「重放只认 body 里的 `<!-- flow:task=<uuid> -->`」。
 *   2. **拿到编号才删 pending**。顺序永远是 create/find → 写任务卡 remote → 删 pending。
 *      中间任何一步失败，pending 都还在，下次 sync 靠查重收敛，不会丢也不会重。
 *   3. **离线不阻塞**。`OfflineError` 只把 pending 留着并返回 `state:'pending'`；
 *      凭据/权限失败（auth）必须抛出来让人修——两者混在一起会让「网断了」和
 *      「token 过期」都变成静默排队。
 *
 * 本模块不做内容双向同步（M2）：issue 是任务真源，但读回 issue 正文/评论、
 * 把评论写进任务卡，都不在本卡范围。
 */

import { FlowError } from '../util.mjs'
import { markTaskSyncState, recordTaskRemote } from '../tasks/records.mjs'
import { asRemoteError, createAdapterFor, pingAdapter, taskMarker } from './adapter.mjs'
import { buildPendingRecord, listPending, newPendingUuid, readPending, removePending, updatePending, writePending } from './pending.mjs'

/** 需要联网时的统一提示：明确说「需要联网」，绝不返回空列表冒充「没有任务」。 */
export const NEEDS_NETWORK_MESSAGE =
  '需要联网：任务真源在远程 issue，离线时看不到任务列表/详情（本地没有缓存）。恢复网络后重试；' +
  '本地待提交缓冲用 flow sync --status 查看，联网后 flow sync 提交。'

/** 人读时长（{days}d{hours}h / {hours}h{minutes}m / {minutes}m / {seconds}s）。 */
export function formatAge(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000))
  if (Number.isFinite(total) === false) return '0s'
  if (total < 60) return total + 's'
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return minutes + 'm'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h' + (minutes % 60 === 0 ? '' : ' ' + (minutes % 60) + 'm')
  const days = Math.floor(hours / 24)
  return days + 'd' + (hours % 24 === 0 ? '' : ' ' + (hours % 24) + 'h')
}

/** 失败分桶：这五类是已知类别，其余（not-found/conflict/…）归 other。 */
const FAILURE_KINDS = Object.freeze(['offline', 'auth', 'invalid', 'unsupported', 'io'])

function emptyFailures() {
  return { offline: 0, auth: 0, invalid: 0, unsupported: 0, io: 0, other: 0 }
}

function bucketOf(kind) {
  return FAILURE_KINDS.includes(kind) ? kind : 'other'
}

/**
 * 一轮同步的失败摘要（CLI 用它决定退出码与 stderr 那行汇总）。
 *
 * `fatal` = 需要人处理的数量：**离线不算**（等网络即可），其余都算。
 * 返回 `{total, text, fatal}`；text 形如 `auth 2 / io 1`，只列非零类别。
 */
export function describeSyncFailures(failures) {
  const counts = failures !== null && typeof failures === 'object' ? failures : {}
  const parts = []
  let total = 0
  for (const kind of [...FAILURE_KINDS, 'other']) {
    const count = Number(counts[kind]) || 0
    if (count > 0) {
      parts.push(kind + ' ' + count)
      total += count
    }
  }
  const offline = Number(counts.offline) || 0
  return { total, text: parts.join(' / '), fatal: total - offline }
}

function ageMsOf(createdAt, now) {
  const parsed = Date.parse(typeof createdAt === 'string' ? createdAt : '')
  if (Number.isFinite(parsed) === false) return -1
  return Math.max(0, now - parsed)
}

/**
 * issue 正文：任务正文（没有就用任务书路径占位）+ 元信息 + **幂等标记**（最后一行）。
 * 标记必须在正文里，重放只认它，不认标题/创建时间。
 */
export function issueBodyOf(record, uuid) {
  const id = typeof record?.id === 'string' ? record.id : '?'
  const notes =
    typeof record?.notes === 'string' && record.notes.trim() !== ''
      ? record.notes.trim()
      : '（任务书见 docs/cards/' + id + '.md）'
  const meta = [
    '- task: ' + id,
    '- type: ' + (typeof record?.type === 'string' && record.type !== '' ? record.type : '-'),
    '- stage: ' + (typeof record?.stage === 'string' && record.stage !== '' ? record.stage : (typeof record?.status === 'string' ? record.status : '-')),
  ]
  return notes + '\n\n' + meta.join('\n') + '\n\n' + taskMarker(uuid) + '\n'
}

/** 写一条 pending（不触网）。任务卡同步状态置 `pending`，便于 `task list` 看出还没同步。 */
export function enqueueTask(root, contract, record, options = {}) {
  const uuid = options.uuid === undefined || options.uuid === null ? newPendingUuid() : options.uuid
  const entry = buildPendingRecord({
    uuid,
    id: record.id,
    createdAt: options.createdAt,
    payload: {
      title: record.title,
      body: issueBodyOf(record, uuid),
      labels: Array.isArray(options.labels) ? options.labels : [],
      assignee: typeof options.assignee === 'string' ? options.assignee : null,
    },
  })
  return writePending(root, contract, entry)
}

function describeOf(adapter) {
  if (adapter !== null && typeof adapter === 'object' && typeof adapter.describe === 'function') return adapter.describe() ?? {}
  return {}
}

/** 把 issue 编号写进任务卡（`remote` + `syncState`）。 */
function linkIssue(root, contract, taskId, adapter, issue, state) {
  const info = describeOf(adapter)
  const remote = {
    provider: typeof info.provider === 'string' && info.provider !== '' ? info.provider : (adapter.provider ?? 'local'),
    owner: typeof info.owner === 'string' ? info.owner : '',
    repo: typeof info.repo === 'string' ? info.repo : '',
    number: Number(issue?.number),
  }
  const task = recordTaskRemote(root, contract, taskId, remote, { syncState: state ?? 'linked' })
  return { remote, url: typeof issue?.url === 'string' ? issue.url : '', task: task.id }
}

/**
 * `task add --remote` 的即时提交路径。
 *
 * 顺序：写 pending → 查重 → （未命中）create → 写任务卡 → 删 pending。
 * 离线：pending 留着，返回 `{state:'pending'}`（调用方据此 exit 0 并提示）；
 * 其它远程错误：pending 留着、任务卡标 failed、抛出（数据不丢，但必须让人看到）。
 *
 * @returns {{state: 'linked'|'pending', replay: boolean, uuid: string, remote: object|null, url: string, message: string}}
 */
export function submitTask(root, contract, record, options = {}) {
  const adapter = createAdapterFor(root, { ...options, contract })
  const descriptor = describeOf(adapter)
  const provider = typeof descriptor.provider === 'string' ? descriptor.provider : ''
  const entry = enqueueTask(root, contract, record, options)
  try {
    markTaskSyncState(root, contract, record.id, 'pending')
  } catch {
    // 状态投影失败不该挡住提交：pending 已落盘，sync 仍可收敛。
  }
  try {
    const found = adapter.findIssue({ uuid: entry.uuid })
    if (found !== null && found !== undefined) {
      const linked = linkIssue(root, contract, record.id, adapter, found, 'linked')
      removePending(root, contract, entry.uuid)
      return {
        state: 'linked', replay: true, uuid: entry.uuid, remote: linked.remote, url: linked.url,
        message: '已在远程存在（按幂等标记命中），只补链接，未重复创建',
      }
    }
    const created = adapter.createIssue(entry.payload)
    const linked = linkIssue(root, contract, record.id, adapter, created, 'linked')
    removePending(root, contract, entry.uuid)
    return {
      state: 'linked', replay: false, uuid: entry.uuid, remote: linked.remote, url: linked.url,
      message: '已提交远程 issue #' + String(linked.remote.number),
    }
  } catch (error) {
    const remote = asRemoteError(error, { provider })
    const current = readPending(root, contract, entry.uuid)
    if (current !== null) {
      updatePending(root, contract, entry.uuid, {
        attempts: (Number(current.attempts) || 0) + 1,
        lastError: remote.kind + ': ' + remote.message,
      })
    }
    if (remote.kind === 'offline') {
      return {
        state: 'pending', replay: false, uuid: entry.uuid, remote: null, url: '',
        message: '已存本地，恢复网络后 flow sync',
      }
    }
    try {
      markTaskSyncState(root, contract, record.id, 'failed')
    } catch {
      // 同上：状态写失败不改变「pending 还在」这个事实。
    }
    throw remote
  }
}

/**
 * 跑一轮 pending 同步。
 *
 * @param {{dryRun?: boolean, adapter?: object, adapterName?: string, owner?: string, repo?: string}} [options]
 * @returns {{dryRun: boolean, provider: string, scanned: number, created: number, existing: number, failed: number, kept: number, items: object[]}}
 */
export function syncPending(root, contract, options = {}) {
  const dryRun = options !== null && typeof options === 'object' && options.dryRun === true
  const entries = listPending(root, contract)
  if (entries.length === 0) {
    return { dryRun, provider: '', scanned: 0, created: 0, existing: 0, failed: 0, kept: 0, failures: emptyFailures(), items: [] }
  }
  const adapter = createAdapterFor(root, { ...options, contract })
  const descriptor = describeOf(adapter)
  const provider = typeof descriptor.provider === 'string' ? descriptor.provider : ''
  const items = []
  const failures = emptyFailures()
  let created = 0
  let existing = 0
  let failed = 0
  for (const entry of entries) {
    const base = { uuid: entry.uuid, id: entry.id }
    try {
      /* 先查：提交超时/上次建成但没删 pending，都靠这一步收敛。 */
      const found = adapter.findIssue({ uuid: entry.uuid })
      if (found !== null && found !== undefined) {
        if (dryRun === false) {
          linkIssue(root, contract, entry.id, adapter, found, 'linked')
          removePending(root, contract, entry.uuid)
        }
        existing += 1
        items.push({ ...base, action: 'link', number: Number(found.number) })
        continue
      }
      if (dryRun) {
        created += 1
        items.push({ ...base, action: 'create' })
        continue
      }
      const issue = adapter.createIssue(entry.payload)
      linkIssue(root, contract, entry.id, adapter, issue, 'linked')
      removePending(root, contract, entry.uuid)
      created += 1
      items.push({ ...base, action: 'create', number: Number(issue.number) })
    } catch (error) {
      const remote = asRemoteError(error, { provider })
      if (dryRun === false) {
        const current = readPending(root, contract, entry.uuid)
        if (current !== null) {
          updatePending(root, contract, entry.uuid, {
            attempts: (Number(current.attempts) || 0) + 1,
            lastError: remote.kind + ': ' + remote.message,
          })
        }
        if (remote.kind !== 'offline') {
          try {
            markTaskSyncState(root, contract, entry.id, 'failed')
          } catch {
            // 状态写失败不改变 pending 仍在的事实。
          }
        }
      }
      failed += 1
      failures[bucketOf(remote.kind)] += 1
      items.push({ ...base, action: remote.kind === 'offline' ? 'offline' : 'failed', error: remote.kind + ': ' + remote.message })
    }
  }
  return {
    dryRun,
    provider,
    scanned: entries.length,
    created,
    existing,
    failed,
    kept: listPending(root, contract).length,
    failures,
    items,
  }
}

/** `flow sync --status`：pending 数量与最老一条等了多久（不触网）。 */
export function pendingStatusOf(root, contract) {
  const entries = listPending(root, contract)
  const now = Date.now()
  const items = entries.map((entry) => {
    const ageMs = ageMsOf(entry.createdAt, now)
    return {
      uuid: entry.uuid,
      id: entry.id,
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
      attempts: Number(entry.attempts) || 0,
      lastError: typeof entry.lastError === 'string' ? entry.lastError : '',
      ageMs: ageMs < 0 ? 0 : ageMs,
      ageText: ageMs < 0 ? 'unknown' : formatAge(ageMs),
    }
  })
  return { count: items.length, oldest: items.length === 0 ? null : items[0], items }
}

/**
 * 远程连通性门（`task list/show --remote` 用）：不通就明确报「需要联网」。
 * 只读探针，不写台账；`--adapter local` 时本地永远可达。
 */
export function assertRemoteReachable(root, contract, options = {}) {
  const adapter = createAdapterFor(root, { ...options, contract })
  const descriptor = describeOf(adapter)
  const provider = typeof descriptor.provider === 'string' ? descriptor.provider : ''
  try {
    pingAdapter(adapter)
  } catch (error) {
    const remote = asRemoteError(error, { provider })
    if (remote.kind === 'offline') throw new FlowError('io', NEEDS_NETWORK_MESSAGE)
    if (remote.kind === 'auth') {
      throw new FlowError('io', '远程凭据/权限失败：' + remote.message + '（任务卡没动；修好 gh 凭据后重试）')
    }
    throw new FlowError('io', '远程不可用（' + remote.kind + '）：' + remote.message)
  }
  return descriptor
}
