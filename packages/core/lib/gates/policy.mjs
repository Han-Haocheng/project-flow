// project-flow — 提交策略文件的决策 trailer 判据（T-20261114211710-02，门 B）。
//
// 提交一旦包含「策略文件」（契约 / agent 纪律 / flow.json / 门禁定义 / 阶段机 / 默认值
// 注册表），commit message 必须带一条 `Decision: D-YYYYMMDD-NN` trailer，且该决策
// status=answered；否则 precommit 的 decision-trailer 步失败，并列出当前 open D 与示例。
// merge / revert / chore(deps) 是发布/回滚/依赖噪声，白名单放行。
//
// 本模块只做纯判定；staged 列表、commit message、决策记录由调用方（CLI）提供。

const POLICY_EXACT = Object.freeze([
  'CONTRACT.md',
  'docs/agent-context.md',
  '.agents/flow/flow.json',
  'packages/core/lib/stage.mjs',
  // 「改默认值」的两个注册表：契约默认值 / CLI JSON 形状默认值。
  'packages/core/lib/store/contract.mjs',
  'packages/core/lib/cli/contract.mjs',
])
const POLICY_PREFIXES = Object.freeze(['.agents/gates/'])

export const POLICY_PATHS = Object.freeze([...POLICY_EXACT])
export const POLICY_PREFIX_LIST = POLICY_PREFIXES

function normalizePath(value) {
  let text = String(value).replace(/\\/g, '/')
  while (text.startsWith('./')) text = text.slice(2)
  return text
}

/** 是否是受门 B 约束的策略文件（POSIX 路径，支持 .agents/gates/ 前缀）。 */
export function isPolicyPath(value) {
  const file = normalizePath(value)
  if (POLICY_EXACT.includes(file)) return true
  return POLICY_PREFIXES.some((prefix) => file.startsWith(prefix))
}

/** 从 commit message 里取所有 Decision trailer（返回 id 数组，按出现顺序）。 */
export function parseDecisionTrailers(message) {
  const text = typeof message === 'string' ? message : ''
  const ids = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*Decision:\s*(D-\d{8}-\d{2})\s*$/.exec(line)
    if (match !== null) ids.push(match[1])
  }
  return ids
}

/** 白名单：merge / revert / chore(deps)（只看首行，大小写按 git 惯例）。 */
export function isWhitelistedMessage(message) {
  const first = String(message ?? '').split(/\r?\n/).find((line) => line.trim() !== '') ?? ''
  const subject = first.trim()
  if (/^Merge\b/.test(subject)) return 'merge'
  if (/^Revert\s+"/.test(subject)) return 'revert'
  if (/^chore\(deps(-dev)?\)!?:/i.test(subject)) return 'chore-deps'
  return null
}

function decisionLabel(record) {
  const question = typeof record.question === 'string' ? record.question : ''
  return record.id + (question === '' ? '' : '（' + question + '）')
}

/**
 * 判定一次提交。
 * @returns {{ok:boolean, skipped:boolean, code:string, policyFiles:string[],
 *   trailer:string|null, decision:object|null, whitelist:string|null,
 *   open:object[], example:string, message:string}}
 */
export function evaluateDecisionTrailer(options = {}) {
  const staged = Array.isArray(options.stagedPaths) ? options.stagedPaths.map(normalizePath) : []
  const policyFiles = staged.filter((file) => isPolicyPath(file))
  const message = typeof options.message === 'string' ? options.message : ''
  const decisions = Array.isArray(options.decisions) ? options.decisions : []
  const open = decisions
    .filter((record) => record !== null && typeof record === 'object' && record.status === 'open')
    .slice(0, 5)
  const example = open.length > 0 ? open[0].id : 'D-20261114-01'
  const base = { policyFiles, open, example, trailer: null, decision: null, whitelist: null }

  if (policyFiles.length === 0) {
    return { ...base, ok: true, skipped: true, code: 'no-policy-files', message: '没有策略文件改动' }
  }
  const whitelist = isWhitelistedMessage(message)
  if (whitelist !== null) {
    return { ...base, ok: true, skipped: true, code: 'whitelisted', whitelist, message: '白名单提交（' + whitelist + '）' }
  }
  const trailers = parseDecisionTrailers(message)
  const trailer = trailers.length > 0 ? trailers[trailers.length - 1] : null
  if (options.deferMessageCheck === true) {
    // pre-commit 阶段的消息不可靠（-m 正文未落盘，COMMIT_EDITMSG 可能是旧内容）；
    // 装了本工具的 commit-msg hook 时，pre-commit 整段让路，由 commit-msg 用权威消息文件判定。
    return {
      ...base,
      ok: true,
      skipped: true,
      code: 'deferred-to-commit-msg',
      message: '提交消息由 commit-msg hook 检查（pre-commit 阶段消息不可靠）',
    }
  }
  if (trailer === null) {
    const lines = ['策略文件改动必须带已拍板的决策 trailer。']
    lines.push('  staged 策略文件：' + policyFiles.join(', '))
    if (message.trim() === '') lines.push('  未能读取 commit message（请设置 FLOW_COMMIT_MESSAGE，或让 hook/CI 传入消息文件）。')
    lines.push('  当前 open 决策：' + (open.length === 0 ? '（无）' : open.map(decisionLabel).join('；')))
    lines.push('  示例（必须指向 answered 的决策）：')
    lines.push('    Decision: ' + example)
    return { ...base, ok: false, skipped: false, code: 'missing-trailer', message: lines.join('\n') }
  }
  const record = decisions.find((item) => item !== null && typeof item === 'object' && item.id === trailer) ?? null
  if (record === null) {
    const lines = ['Decision: ' + trailer + ' 在决策台账里不存在。']
    lines.push('  当前 open 决策：' + (open.length === 0 ? '（无）' : open.map(decisionLabel).join('；')))
    lines.push('  示例：Decision: ' + example)
    return { ...base, ok: false, trailer, code: 'unknown-decision', message: lines.join('\n') }
  }
  if (record.status !== 'answered') {
    const lines = ['Decision: ' + trailer + ' 未拍板（status=' + record.status + '），不能作为策略文件改动的依据。']
    lines.push('  当前 open 决策：' + (open.length === 0 ? '（无）' : open.map(decisionLabel).join('；')))
    lines.push('  示例：Decision: ' + example)
    return { ...base, ok: false, trailer, decision: record, code: 'not-answered', message: lines.join('\n') }
  }
  return {
    ...base,
    ok: true,
    skipped: false,
    trailer,
    decision: record,
    code: 'ok',
    message: 'Decision: ' + trailer + ' 已拍板（' + record.id + '）',
  }
}
