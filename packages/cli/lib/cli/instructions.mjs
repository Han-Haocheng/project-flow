// 指令收件箱命令实现（T-20261115110334）
//
// `flow instruction list|ack` 只包装 lib/instructions.mjs 的共享实现：list 读
// inbox，ack 调 `ackInstructions`（与 HTTP ack 路由同一份归档逻辑，审计 actor
// 由调用方指定为 cli）。本模块不做 host/ctx 装配，也不复制 rename 逻辑。

import { CliError, clip, fmtTime, out, readString, table } from './shared.mjs'
import { ackInstructions, readInbox } from '../../../core/entry/state.mjs'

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

  throw new CliError('usage', `未知子命令 instruction ${sub}（可用 list|ack）`)
}
