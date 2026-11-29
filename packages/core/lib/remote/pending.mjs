/**
 * 待提交缓冲（pending outbox，M1 / T-20261129191458）。
 *
 * 一个 pending 文件 = 一条「任务已落本地、issue 还没建成」的待提交请求：
 *
 *   `.agents/flow/pending/<uuid>.json`
 *   { uuid, id, createdAt, attempts, lastError, payload: { title, body, labels, assignee } }
 *
 * 生命周期（只在 sync 层推进，本模块只负责读写）：
 *   1. `task add --remote`：先写 pending，再去建 issue —— 顺序不能反，崩溃时宁可多一条
 *      待提交，也不能出现「issue 建了、本地没留痕、下次又建一条」；
 *   2. 建/查到 issue 编号后：把 `remote` 写进任务卡，**最后**删 pending；
 *   3. 删除失败不影响正确性：下次 sync 先按 body 里的幂等标记查重，命中就只 link。
 *
 * 所有写入都走 store 层（`withLock` + `writeJsonAtomic`）：不手写 JSON、不建索引；
 * 文件本身就是唯一状态，读不到就是没有。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import { writeJsonAtomic } from '../atomic.mjs'
import { storePaths, withLock } from '../store/contract.mjs'
import { readCollection } from '../store/records.mjs'
import { FlowError, formatIso, invalid, isPlainObject, timeValue, toPosix } from '../util.mjs'
import { assertTaskUuid } from './adapter.mjs'

/** pending 在 store 下的子目录（`.agents/flow/pending`）。 */
export const PENDING_DIRNAME = 'pending'

export function pendingDirOf(paths) {
  return join(paths.store, PENDING_DIRNAME)
}

/** 项目视角的 pending 目录（只读命令用；不创建目录）。 */
export function pendingDir(root, contract) {
  return pendingDirOf(storePaths(root, contract))
}

/** 新 pending 的幂等键：uuid v4，写进 issue body 的 `<!-- flow:task=<uuid> -->`。 */
export function newPendingUuid() {
  return randomUUID()
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(label + ' 必须是非空字符串')
  return value.trim()
}

function optionalText(value, label, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw invalid(label + ' 必须是字符串')
  return value
}

/** 规范化并校验一条 pending 记录（写盘前唯一入口）。 */
export function normalizePendingRecord(record) {
  if (isPlainObject(record) === false) throw invalid('pending 记录必须是对象')
  const uuid = assertTaskUuid(record.uuid)
  const id = requireText(record.id, 'pending.id')
  const createdAt = requireText(record.createdAt, 'pending.createdAt')
  const attempts = record.attempts === undefined || record.attempts === null ? 0 : record.attempts
  if (Number.isInteger(attempts) === false || attempts < 0) throw invalid('pending.attempts 必须是非负整数')
  const lastError = optionalText(record.lastError, 'pending.lastError', '')
  const payload = isPlainObject(record.payload) ? record.payload : null
  if (payload === null) throw invalid('pending.payload 必须是对象 {title, body, labels, assignee}')
  const title = requireText(payload.title, 'pending.payload.title')
  const body = optionalText(payload.body, 'pending.payload.body', '')
  const labels = payload.labels === undefined || payload.labels === null ? [] : payload.labels
  if (Array.isArray(labels) === false || labels.some((item) => typeof item !== 'string')) {
    throw invalid('pending.payload.labels 必须是字符串数组')
  }
  const assignee = payload.assignee === undefined || payload.assignee === null ? null : payload.assignee
  if (assignee !== null && typeof assignee !== 'string') throw invalid('pending.payload.assignee 必须是字符串或 null')
  return {
    uuid,
    id,
    createdAt,
    attempts,
    lastError,
    payload: { title, body, labels: labels.slice(), assignee: assignee === null ? null : assignee },
  }
}

/** 组装一条新 pending（不写盘；由 writePending 落盘）。 */
export function buildPendingRecord({ uuid, id, createdAt, payload }) {
  return normalizePendingRecord({
    uuid: uuid === undefined ? newPendingUuid() : uuid,
    id,
    createdAt: createdAt === undefined ? formatIso() : createdAt,
    attempts: 0,
    lastError: '',
    payload,
  })
}

/** 全部 pending，按创建时间升序（最老的排最前）。 */
export function listPending(root, contract, options = {}) {
  const paths = storePaths(root, contract)
  const unreadable = isPlainObject(options) && Array.isArray(options.unreadable) ? options.unreadable : undefined
  return readCollection(pendingDirOf(paths), unreadable)
    .map((item) => item.record)
    .filter((record) => isPlainObject(record) && typeof record.uuid === 'string')
    .sort((left, right) => {
      const delta = timeValue(left.createdAt) - timeValue(right.createdAt)
      return delta !== 0 ? delta : String(left.uuid).localeCompare(String(right.uuid))
    })
}

/** 读一条 pending；不存在返回 null（幂等删除/重放的正常路径）。 */
export function readPending(root, contract, uuid) {
  const paths = storePaths(root, contract)
  const file = join(pendingDirOf(paths), assertTaskUuid(uuid) + '.json')
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return isPlainObject(parsed) ? parsed : null
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new FlowError('io', 'cannot read ' + toPosix(file) + ': ' + (error?.message ?? String(error)))
  }
}

/** 写一条 pending（同 uuid 覆盖写：重放同一请求不产生第二条）。 */
export function writePending(root, contract, record) {
  const value = normalizePendingRecord(record)
  return withLock(root, contract, (paths) => {
    writeJsonAtomic(join(pendingDirOf(paths), value.uuid + '.json'), value)
    return value
  })
}

/**
 * 更新一条 pending 的 attempts/lastError 等字段；不存在返回 null。
 * 只合并白名单字段，payload 需要整块替换时显式给。
 */
export function updatePending(root, contract, uuid, patch) {
  return withLock(root, contract, (paths) => {
    const file = join(pendingDirOf(paths), assertTaskUuid(uuid) + '.json')
    let current
    try {
      current = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw new FlowError('io', 'cannot read ' + toPosix(file) + ': ' + (error?.message ?? String(error)))
    }
    if (isPlainObject(current) === false) throw invalid('pending 记录损坏：' + toPosix(file))
    const next = normalizePendingRecord({ ...current, ...(isPlainObject(patch) ? patch : {}) })
    writeJsonAtomic(file, next)
    return next
  })
}

/** 删除一条 pending；文件不存在也算成功（幂等），返回是否真的删了。 */
export function removePending(root, contract, uuid) {
  return withLock(root, contract, (paths) => {
    try {
      unlinkSync(join(pendingDirOf(paths), assertTaskUuid(uuid) + '.json'))
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw new FlowError('io', 'cannot remove pending ' + uuid + ': ' + (error?.message ?? String(error)))
    }
  })
}
