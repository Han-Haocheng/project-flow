// project-flow — 面板指令收件箱（T-20261115110334）
//
// 面板指令只投递、不执行：宿主 route 写 `.agents/flow/inbox/<id>.json`，读走即把
// 文件移进 `inbox/archive/` 并追加 `instruction-audit.jsonl`。本模块是**唯一的**
// 归档实现：HTTP ack 路由与 `flow instruction ack` CLI 都调用 `ackInstructions`，
// 不许各自再写一份 rename/计数逻辑。
//
// 这里只做文件操作（无 host ctx、无 core 锁）：inbox 是消息队列，不是台账记录，
// 它的读走语义天然幂等（归档后文件不在 inbox 里）。依赖方向保持叶子：只 import
// node:fs / node:path / util/time，任何 host/CLI 模块都可以安全复用。

import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { nowIso } from './util/time.mjs'

export const INBOX_REL = '.agents/flow/inbox'
export const INBOX_ARCHIVE_REL = '.agents/flow/inbox/archive'
export const INSTRUCTION_AUDIT_REL = '.agents/flow/instruction-audit.jsonl'

/** inbox 目录（未归档 = 未读）。 */
export function inboxDir(root) {
  return join(root, INBOX_REL)
}

/** 已归档指令目录；`unreadCount` 永远不会扫描它。 */
export function archiveDir(root) {
  return join(root, INBOX_ARCHIVE_REL)
}

/** 指令审计文件（JSONL，每行一条 `{at,text,actor,delivery}`）。 */
export function auditPath(root) {
  return join(root, INSTRUCTION_AUDIT_REL)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

/**
 * 追加一条指令审计。审计失败不改变投递/归档结果（与 route 原行为一致）。
 * `text` 对投递是待投递正文，对 ack 是逗号分隔的已归档 id 列表。
 */
export function appendInstructionAudit(root, entry) {
  try {
    mkdirSync(join(root, '.agents', 'flow'), { recursive: true })
    appendFileSync(auditPath(root), JSON.stringify(entry) + '\n', 'utf8')
  } catch {
    /* 审计失败不改变投递结果 */
  }
}

/**
 * 读一轮未归档（未读）指令，按 `at` 倒序（最新在前）。
 *
 * 返回 `[{id, at, text, cardId?}]`；坏 JSON、非对象、缺 `text` 的文件跳过——
 * 面板与 CLI 同口径降级，一条坏文件不能拖垮整份列表。`id` 缺省取文件名 stem。
 * 归档目录（`archive/`）是子目录且不以 `.json` 结尾，自然不在扫描结果里。
 */
export function readInbox(root) {
  const dir = inboxDir(root)
  const items = []
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return items
  }
  for (const name of names) {
    if (name.endsWith('.json') === false) continue
    let item
    try {
      item = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    if (isPlainObject(item) === false || typeof item.text !== 'string') continue
    items.push({
      id: typeof item.id === 'string' && item.id !== '' ? item.id : name.slice(0, -5),
      at: typeof item.at === 'string' ? item.at : '',
      text: item.text,
      ...(typeof item.cardId === 'string' && item.cardId !== '' ? { cardId: item.cardId } : {}),
    })
  }
  items.sort((left, right) => String(right.at).localeCompare(String(left.at)))
  return items
}

/** 未归档（未读）条数；目录不存在或不可读时按 0。 */
export function unreadCount(root) {
  try {
    return readdirSync(inboxDir(root)).filter((name) => name.endsWith('.json')).length
  } catch {
    return 0
  }
}

/**
 * 读走即归档：把匹配的 inbox JSON 移到 `inbox/archive/`，统计剩余未读，追加
 * `delivery:'ack'` 审计。`id` 为空且 `all:true` 时归档全部；两者都为空时不动。
 *
 * 返回 `{acked, unreadCount}`。显式 `id` 未命中返回 `acked: []`（由 CLI 转成
 * `not-found`，HTTP route 仍按 200 返回空列表）；没有实际归档时不写审计。
 */
export function ackInstructions(root, options = {}) {
  const id = typeof options.id === 'string' ? options.id.trim() : ''
  const all = options.all === true
  const actor =
    typeof options.actor === 'string' && options.actor.trim() !== '' ? options.actor.trim() : 'cli'
  if (id === '' && all === false) return { acked: [], unreadCount: unreadCount(root) }

  const dir = inboxDir(root)
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return { acked: [], unreadCount: 0 }
  }
  const matched = names.filter((name) => {
    if (name.endsWith('.json') === false) return false
    const itemId = name.slice(0, -5)
    return all === true || itemId === id
  })
  if (matched.length === 0) return { acked: [], unreadCount: unreadCount(root) }

  mkdirSync(archiveDir(root), { recursive: true })
  const acked = []
  for (const name of matched) {
    renameSync(join(dir, name), join(archiveDir(root), name))
    acked.push(name.slice(0, -5))
  }
  const remaining = unreadCount(root)
  appendInstructionAudit(root, { at: nowIso(), text: acked.join(','), actor, delivery: 'ack' })
  return { acked, unreadCount: remaining }
}
