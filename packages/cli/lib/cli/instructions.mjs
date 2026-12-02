// 指令收件箱命令实现（T-20261115110334 / G5 T-20261202171525）
//
// `flow instruction list|ack|add` 都只包装 core 的共享实现：list 读 inbox，ack 调
// `ackInstructions`（与 HTTP ack 路由同一份归档逻辑，审计 actor 由调用方指定为 cli），
// add 用 `inboxDir` + `appendInstructionAudit` 落盘（目录与审计路径的真源在 core）。
// 本模块不做 host/ctx 装配，也不复制 rename 逻辑。
//
// G5 的边界：CLI 只负责「入队 + 审计」，**不做投递到活会话**——那是宿主能力（HTTP 路由
// 里的 tryInjectInstruction）。插件投递面板指令时改调本命令，收件箱与审计从此只有一处写法。

import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CliError, clip, fmtTime, out, readString, table } from './shared.mjs'
import { ackInstructions, appendInstructionAudit, inboxDir, readInbox } from '../../../core/entry/state.mjs'

/** 指令正文上限：与 HTTP 投递路由同一条判据（一条短指令，不是文档）。 */
const INSTRUCTION_TEXT_MAX = 4000

/** 人类可读列表：ID / 时间 / 卡 / 内容；空态给可执行提示。 */
function printList(items, unreadCount) {
  out(`未读指令 ${unreadCount}`)
  if (items.length === 0) {
    out('（没有未读指令；处理完面板指令后用 flow instruction ack --id <I-id> 归档）')
    return
  }
  const rows = items.map((item) => [
    item.id,
    fmtTime(item.at),
    item.cardId ?? '-',
    clip(item.text, 60),
  ])
  out(table(['ID', '时间', '卡片', '内容'], rows))
}

/**
 * `flow instruction add`：投递一条面板指令。
 *
 * 幂等判据与 HTTP 路由同一条：**同正文 + 同卡**且仍未归档 = 同一条指令，返回已存在的 id 并
 * 记一条 `delivery:'deduplicated'` 审计（不重复入队，否则面板重试会刷出重复指令）。
 * 文件形状与路线一致（`{id, at, text, cardId?}`，`readInbox` 同源解析）。
 */
function addInstruction(ctx) {
  const { flags } = ctx
  const rawText = readString(flags, 'text')
  const text = rawText === undefined ? '' : rawText.trim()
  if (text === '') throw new CliError('usage', 'flow instruction add 需要 --text <指令正文>')
  if (text.length > INSTRUCTION_TEXT_MAX) {
    throw new CliError('usage', `--text 最多 ${INSTRUCTION_TEXT_MAX} 字符（实际 ${text.length}）：一次只投递一条短指令`)
  }
  const rawCard = readString(flags, 'card-id')
  const cardId = rawCard === undefined ? '' : rawCard.trim()
  const rawActor = readString(flags, 'actor')
  const actor = rawActor === undefined || rawActor.trim() === '' ? 'cli' : rawActor.trim()
  const at = new Date().toISOString()

  const existing = readInbox(ctx.root).find((item) => item.text === text && (item.cardId ?? '') === cardId)
  if (existing !== undefined && typeof existing.id === 'string') {
    appendInstructionAudit(ctx.root, { at, text, actor, delivery: 'deduplicated' })
    const unreadCount = readInbox(ctx.root).length
    if (!ctx.json) out('指令已在收件箱里（' + existing.id + '；未读 ' + unreadCount + '），本次不重复投递')
    return {
      id: existing.id,
      at: existing.at,
      text,
      ...(cardId === '' ? {} : { cardId }),
      actor,
      delivery: 'deduplicated',
      deduplicated: true,
      unreadCount,
    }
  }

  const hash = createHash('sha256').update(text + '|' + cardId).digest('hex').slice(0, 8)
  const id = 'I-' + String(Date.now()) + '-' + hash
  const dir = inboxDir(ctx.root)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ id, at, text, ...(cardId === '' ? {} : { cardId }) }, null, 2) + '\n', 'utf8')
  } catch (error) {
    throw new CliError('io', '写入指令收件箱失败：' + (error?.message || String(error)))
  }
  appendInstructionAudit(ctx.root, { at, text, actor, delivery: 'inbox' })
  const unreadCount = readInbox(ctx.root).length
  if (!ctx.json) out('已投递指令 ' + id + '（未读 ' + unreadCount + '；宿主动态投递需经面板 HTTP 路由）')
  return {
    id,
    at,
    text,
    ...(cardId === '' ? {} : { cardId }),
    actor,
    delivery: 'inbox',
    deduplicated: false,
    unreadCount,
  }
}

export async function cmdInstruction(ctx, sub) {
  const { flags } = ctx

  if (sub === 'list') {
    // inbox 是「读走即归档」的未读队列：readInbox 只返回未归档项，所以
    // `--unread` 与默认列表是同一集合，不做二次过滤（没有已读态可过滤）。
    // 该 flag 保留为脚本里的显式口径，而不是依赖默认值。
    const rows = readInbox(ctx.root)
    if (!ctx.json) printList(rows, rows.length)
    return { items: rows, unreadCount: rows.length }
  }

  if (sub === 'add') return addInstruction(ctx)

  if (sub === 'ack') {
    const rawId = readString(flags, 'id')
    const id = rawId === undefined ? '' : rawId.trim()
    const all = flags.all === true
    if (id === '' && all === false) {
      throw new CliError('usage', 'flow instruction ack 需要 --id <I-id> 或 --all')
    }
    if (id !== '' && all === true) {
      throw new CliError('usage', 'flow instruction ack 的 --id 与 --all 不能同时使用')
    }
    let result
    try {
      result = ackInstructions(ctx.root, { id, all, actor: 'cli' })
    } catch (error) {
      throw new CliError('io', `归档指令失败：${error?.message || String(error)}`)
    }
    if (all === false && result.acked.length === 0) {
      throw new CliError('not-found', `指令 ${id} 不存在或已归档`)
    }
    if (!ctx.json) {
      out(`已归档指令 ${result.acked.length} 条（未读 ${result.unreadCount}）`)
      for (const ackedId of result.acked) out(`  - ${ackedId}`)
    }
    return result
  }

  throw new CliError('usage', `未知子命令 instruction ${sub}（可用 list|ack|add）`)
}
