// T-20261115111549：flow trace summary。
import { CliError, out, readString, table } from './shared.mjs'
import { summarizeToolTrace } from '../../../core/entry/records.mjs'

function sinceMsOf(raw) {
  if (raw === undefined || raw === '') return 24 * 60 * 60 * 1000
  const match = /^(\d+)([mhd])$/.exec(raw.trim())
  if (match === null) throw new CliError('usage', '--since 只接受 30m/24h/7d 这类时间窗')
  const n = Number(match[1])
  return n * (match[2] === 'm' ? 60_000 : match[2] === 'h' ? 3_600_000 : 86_400_000)
}

export async function cmdTrace(ctx, sub) {
  if (sub !== 'summary') throw new CliError('usage', '用法: flow trace summary [--since 24h]')
  const since = readString(ctx.flags, 'since')
  const summary = summarizeToolTrace(ctx.root, { sinceMs: sinceMsOf(since) })
  if (!ctx.json) {
    out('工具调用 ' + summary.total + ' 条（since ' + (since ?? '24h') + '）')
    out(table(['工具', '次数', '失败', '失败率'], summary.tools.map((row) => [row.key, String(row.count), String(row.failed), row.failureRate.toFixed(2)])))
    out(table(['agent', '次数', '失败', '失败率'], summary.agents.map((row) => [row.key, String(row.count), String(row.failed), row.failureRate.toFixed(2)])))
  }
  return summary
}
