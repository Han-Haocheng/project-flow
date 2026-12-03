// T-20261115111549：flow trace summary。
// G3（T-20261202171525）：flow trace record —— 工具留痕的**写入面**（此前只有汇总读面）。
//
// 行形状必须与宿主埋点同一份（core/lib/tool-trace.mjs 的 registerToolTrace），否则同一个
// tool-trace.jsonl 里会出现两种行，summary 的失败率就不可信。写入也复用 core 的
// appendToolTrace：5MB 轮转（→ .1）与 `FLOW_TOOL_TRACE=0` 的关闭语义都在 core，这里不
// 复制第二份。appendToolTrace 尚未进 core 公开面（entry/records.mjs 只导出 register/summarize），
// 只能深引用——cli→core 深引用在包方向矩阵里放行（同 contract-cmd.mjs 的 stage/dispatch）。
import { CliError, collectWarnings, out, readInteger, readJsonObject, readString, requireString, table } from './shared.mjs'
import { summarizeToolTrace } from '../../../core/entry/records.mjs'
import { appendToolTrace, TRACE_REL } from '../../../core/lib/tool-trace.mjs'

/** `--status` 的可选值（core 的行状态只有这两个真值）。 */
const TRACE_STATUS = ['ok', 'error']

function sinceMsOf(raw) {
  if (raw === undefined || raw === '') return 24 * 60 * 60 * 1000
  const match = /^(\d+)([mhd])$/.exec(raw.trim())
  if (match === null) throw new CliError('usage', '--since 只接受 30m/24h/7d 这类时间窗')
  const n = Number(match[1])
  return n * (match[2] === 'm' ? 60_000 : match[2] === 'h' ? 3_600_000 : 86_400_000)
}

/**
 * `--args-json` → 行里的 `args`：`{keys:[…], lengths:{…}}`。
 * 只记参数名与长度，**不记参数内容**（core 的埋点纪律，密钥不进 jsonl）。
 */
function argsSummaryOf(flags) {
  const parsed = readJsonObject(flags, 'args-json')
  if (parsed === undefined) return { keys: [], lengths: {} }
  const keys = parsed.keys === undefined ? [] : parsed.keys
  if (Array.isArray(keys) === false) throw new CliError('usage', '--args-json 的 keys 必须是字符串数组')
  for (const key of keys) {
    if (typeof key !== 'string' || key.trim() === '') {
      throw new CliError('usage', '--args-json 的 keys 里只能是非空字符串')
    }
  }
  const lengths = parsed.lengths === undefined ? {} : parsed.lengths
  if (lengths === null || typeof lengths !== 'object' || Array.isArray(lengths)) {
    throw new CliError('usage', '--args-json 的 lengths 必须是 {参数名: 长度} 对象')
  }
  const normalized = {}
  for (const [key, value] of Object.entries(lengths)) {
    if (Number.isInteger(value) === false || value < 0) {
      throw new CliError('usage', '--args-json 的 lengths.' + key + ' 必须是非负整数')
    }
    normalized[key] = value
  }
  return { keys: keys.slice(), lengths: normalized }
}

/** `flow trace record`：追加一行工具留痕（形状与宿主埋点同源）。 */
function recordTrace(ctx) {
  const { flags } = ctx
  const tool = requireString(flags, 'tool', 'flow trace record 需要 --tool <工具名>')
  const rawStatus = readString(flags, 'status')
  const status = rawStatus === undefined ? 'ok' : rawStatus.trim().toLowerCase()
  if (TRACE_STATUS.includes(status) === false) {
    throw new CliError('usage', '--status 只接受 ' + TRACE_STATUS.join('|') + '：' + rawStatus)
  }
  const durationMs = readInteger(flags, 'duration-ms')
  const rawErrorCode = readString(flags, 'error-code')
  const errorCode = rawErrorCode === undefined ? '' : rawErrorCode.trim()
  if (status === 'ok' && errorCode !== '') {
    throw new CliError('usage', '--error-code 只在 --status error 时有意义（ok 行不记错误码）')
  }
  const rawSession = readString(flags, 'session')
  const session = rawSession === undefined ? '' : rawSession.trim()
  const rawAgent = readString(flags, 'agent')
  // 与宿主埋点同口径：agent 缺省取会话 id（宿主那边 agent 恒等于 sid），都没有则记 cli。
  const agent = rawAgent === undefined ? (session === '' ? 'cli' : session) : rawAgent.trim()
  const at = new Date().toISOString()
  const record = {
    at,
    tool: tool.trim(),
    agent,
    session,
    args: argsSummaryOf(flags),
    status,
    durationMs: durationMs === undefined ? null : durationMs,
    ...(errorCode === '' ? {} : { errorCode }),
  }
  const recorded = appendToolTrace(ctx.root, record) === true
  if (recorded === false) collectWarnings(['tool-trace-disabled: FLOW_TOOL_TRACE=0，未写入 ' + TRACE_REL])
  if (!ctx.json) {
    out(
      recorded
        ? '已记录工具调用 ' + record.tool + '（status=' + status + '）→ ' + TRACE_REL
        : '未写入：工具留痕已关闭（FLOW_TOOL_TRACE=0）',
    )
  }
  return {
    recorded,
    path: TRACE_REL,
    at,
    tool: record.tool,
    status,
    session,
    agent,
    durationMs: record.durationMs,
    ...(errorCode === '' ? {} : { errorCode }),
  }
}

export async function cmdTrace(ctx, sub) {
  if (sub === 'record') return recordTrace(ctx)
  if (sub !== 'summary') throw new CliError('usage', '用法: flow trace summary [--since 24h] | flow trace record --tool <名> [--status ok|error]')
  const since = readString(ctx.flags, 'since')
  const summary = summarizeToolTrace(ctx.root, { sinceMs: sinceMsOf(since) })
  if (!ctx.json) {
    out('工具调用 ' + summary.total + ' 条（since ' + (since ?? '24h') + '）')
    out(table(['工具', '次数', '失败', '失败率'], summary.tools.map((row) => [row.key, String(row.count), String(row.failed), row.failureRate.toFixed(2)])))
    out(table(['agent', '次数', '失败', '失败率'], summary.agents.map((row) => [row.key, String(row.count), String(row.failed), row.failureRate.toFixed(2)])))
  }
  return summary
}
