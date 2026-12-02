/**
 * 薄卡阶段同步（M4 / T-20261202131547）。
 *
 * 分工：
 *   - `stage-derive.mjs` 是**纯**派生（无 IO）：事实 → 阶段 + 待审项；
 *   - 本文件负责把「远端事实」搬进卡（`remote.pr` / `lastKnown`），以及三件写远端的事：
 *     `task note`（issue 评论）、`task review --manual-*`（PR 评论标记）、以及收口前的核对。
 *
 * 纪律：
 *   - **adapter 由调用方注入**（CLI 从 `remote.createAdapterFor` 拿）：本文件不选 provider、
 *     不 spawn 子进程，测试用假 adapter 即可全程零网络；
 *   - 离线不是错误：sync 返回 `{offline:true}` 且**一字不写**（lastKnown 保持上一次快照），
 *     由 CLI 打提示；其它远程失败（凭据/不存在/解析）照常抛 RemoteError，错误类型就是分支依据；
 *   - 薄卡不写 `stage`：阶段永远是派生的，收口事实记在 `syncState:'closed'`。
 */

import { FlowError, formatIso, isPlainObject } from '../util.mjs'
import { asRemoteError } from '../remote/adapter.mjs'
import { MANUAL_REVIEW_MARKER, deriveStage, factsOf, manualReviewOfComments, normalizeChecksConclusion, reviewPendingOf } from './stage-derive.mjs'
import { getTask, updateTask } from './records.mjs'

/** 卡上的 `remote` 投影；拿不到合法编号视为「没有远程」（与 CLI/漂移检查同口径）。 */
export function remoteLinkOf(record) {
  const value = record?.remote
  if (isPlainObject(value) === false) return null
  const number = Number(value.number)
  if (Number.isInteger(number) === false || number <= 0) return null
  const text = (item) => (typeof item === 'string' ? item.trim() : '')
  return { provider: text(value.provider), owner: text(value.owner), repo: text(value.repo), number }
}

/** 人工验证评论的正文：标记在首行（解析只认它），证据紧随其后（必填且非空）。 */
export function manualMarkerBody(verdict, evidence) {
  const value = verdict === 'fail' ? 'fail' : 'pass'
  return MANUAL_REVIEW_MARKER + value + '\n\n人工验证证据（' + formatIso() + '）：\n' + String(evidence ?? '').trim() + '\n'
}

function commentsOf(adapter, number) {
  if (typeof adapter?.listIssueComments !== 'function') return []
  let list
  try {
    list = adapter.listIssueComments({ number })
  } catch (error) {
    const remote = asRemoteError(error)
    if (remote.kind === 'offline') throw remote
    // 读评论失败只影响「有没有分析评论 / 有没有人工记录」这两项判据：按**没有**处理（fail-closed）。
    return []
  }
  return Array.isArray(list) ? list : []
}

/** checks 聚合结论：优先 adapter 的 getChecks（PR 头提交），读不到按 pending（fail-closed）。 */
function checksOf(adapter, pr) {
  const sha = typeof pr?.headSha === 'string' ? pr.headSha.trim() : ''
  if (sha !== '' && typeof adapter?.getChecks === 'function') {
    try {
      const checked = adapter.getChecks({ ref: sha })
      if (isPlainObject(checked)) return normalizeChecksConclusion(checked.conclusion ?? '')
    } catch {
      // 读不到 checks 不是「通过」：落到 pending。
    }
  }
  return normalizeChecksConclusion(pr?.checksConclusion ?? '')
}

/**
 * `flow task sync <id> [--pr <n>]`：拉 issue（+关联 PR）状态，写 lastKnown，返回 old→new。
 *
 * @returns {{id:string, offline:boolean, before:string, after:string, record:object, reviewPending:string[], url:string}}
 */
export function syncTaskRemote(root, contract, id, options = {}) {
  const adapter = options.adapter
  if (adapter === null || typeof adapter !== 'object') throw new FlowError('invalid', 'sync 需要 adapter（由 CLI 注入，core 不选 provider）')
  const record = getTask(root, contract, id)
  const link = remoteLinkOf(record)
  if (link === null) {
    throw new FlowError('invalid', '这张卡没有远程真源（remote 缺失）：厚卡走九段状态机，不需要 sync')
  }
  const before = deriveStage(factsOf(record))
  const explicitPr = Number(options.pr)
  const storedPr = isPlainObject(record.remote?.pr) ? Number(record.remote.pr.number) : 0
  const prNumber = Number.isInteger(explicitPr) && explicitPr > 0 ? explicitPr : Number.isInteger(storedPr) && storedPr > 0 ? storedPr : 0

  const offlineResult = { id, offline: true, before, after: before, record, reviewPending: [], url: '' }
  let issue
  let comments
  try {
    issue = adapter.getIssue({ number: link.number })
    comments = commentsOf(adapter, link.number)
  } catch (error) {
    const remote = asRemoteError(error, { provider: link.provider })
    if (remote.kind === 'offline') return offlineResult
    throw remote
  }

  let pr = null
  let manual = null
  if (prNumber > 0) {
    let raw
    try {
      raw = adapter.getPullRequest({ number: prNumber })
    } catch (error) {
      const remote = asRemoteError(error, { provider: link.provider })
      if (remote.kind === 'offline') return offlineResult
      throw remote
    }
    if (isPlainObject(raw) === false) throw new FlowError('io', 'remote 返回的 PR 投影不是对象：#' + String(prNumber))
    manual = manualReviewOfComments(commentsOf(adapter, prNumber))
    pr = {
      number: prNumber,
      state: typeof raw.state === 'string' ? raw.state.trim().toLowerCase() : '',
      checksConclusion: checksOf(adapter, raw),
      mergedAt: typeof raw.mergedAt === 'string' && raw.mergedAt !== '' ? raw.mergedAt : null,
      reviewRequested: raw.requestedReviewers === undefined ? raw.reviewRequested === true : Array.isArray(raw.requestedReviewers) && raw.requestedReviewers.length > 0,
    }
    /* merged 只认 REST 布尔：state=closed 却没合并**不算合并**（M2-lite 的口径，这里沿用）。 */
    if (raw.merged === true && pr.mergedAt === null) pr.mergedAt = formatIso()
  }

  const remote = { ...record.remote, issue: link.number }
  if (pr !== null) {
    remote.pr = { number: pr.number, state: pr.state, checksConclusion: pr.checksConclusion, mergedAt: pr.mergedAt }
  }
  const lastKnown = {
    issueState: typeof issue?.state === 'string' ? issue.state.trim().toLowerCase() : '',
    prState: pr === null ? '' : pr.state,
    mergedAt: pr === null ? null : pr.mergedAt,
    syncedAt: formatIso(),
    hasAnalysisComment: comments.length > 0,
    checksConclusion: pr === null ? '' : pr.checksConclusion,
    manualReview: manual === null ? null : { verdict: manual.verdict, at: manual.at },
  }
  const updated = updateTask(root, contract, id, { remote, lastKnown })
  const facts = factsOf(updated)
  return {
    id,
    offline: false,
    before,
    after: deriveStage(facts),
    record: updated,
    reviewPending: reviewPendingOf(facts),
    url: typeof issue?.url === 'string' ? issue.url : '',
  }
}

/**
 * `flow task note <id> --text …`：往 issue 发一条评论（分析/审查记录落 issue，本地不存）。
 *
 * 写完把 `hasAnalysisComment` 置真：这条评论本身就是「已有分析评论」的事实，
 * 不必再跑一次 sync（少一次网络往返，且这个事实是确定的）。
 */
export function noteTaskRemote(root, contract, id, text, options = {}) {
  const adapter = options.adapter
  const body = String(text ?? '').trim()
  if (body === '') throw new FlowError('invalid', 'task note 需要非空 --text')
  const record = getTask(root, contract, id)
  const link = remoteLinkOf(record)
  if (link === null) throw new FlowError('invalid', '这张卡没有远程真源（remote 缺失）：评论无处可发')
  if (typeof adapter?.commentIssue !== 'function') throw new FlowError('invalid', 'adapter 不支持评论（commentIssue 缺失）')
  let posted
  try {
    posted = adapter.commentIssue({ number: link.number, body })
  } catch (error) {
    throw asRemoteError(error, { provider: link.provider })
  }
  const known = isPlainObject(record.lastKnown) ? record.lastKnown : {}
  const updated = updateTask(root, contract, id, {
    lastKnown: { ...known, issueState: known.issueState === 'closed' ? 'closed' : 'open', hasAnalysisComment: true, syncedAt: formatIso() },
  })
  return { id, url: typeof posted?.url === 'string' ? posted.url : '', stage: deriveStage(factsOf(updated)), record: updated }
}

/**
 * `flow task review <id> --manual-pass|--manual-fail --evidence …`：人工验证记录落 PR。
 *
 * 同一 PR 多次记录以**最后一条**为准（读取端 {@link manualReviewOfComments} 取最后），
 * 所以 `fail` 覆盖 `pass`、`pass` 也能覆盖 `fail`；标签按语义打/换（best-effort）。
 */
export function manualReviewTaskRemote(root, contract, id, input = {}, options = {}) {
  const adapter = options.adapter
  const verdict = input.verdict === 'fail' ? 'fail' : input.verdict === 'pass' ? 'pass' : ''
  if (verdict === '') throw new FlowError('invalid', '人工验证只接受 pass|fail')
  const evidence = String(input.evidence ?? '').trim()
  if (evidence === '') {
    throw new FlowError('invalid', '--evidence 必填且非空：真机/设备/手感类验证要有读数、截图路径或命令输出，不接受「已验证」三个字')
  }
  const record = getTask(root, contract, id)
  const link = remoteLinkOf(record)
  if (link === null) throw new FlowError('invalid', '这张卡没有远程真源（remote 缺失）：人工验证无处可记')
  const prNumber = Number(record.remote?.pr?.number)
  if (Number.isInteger(prNumber) === false || prNumber <= 0) {
    throw new FlowError('invalid', '这张卡还没有关联 PR：先 flow task sync ' + id + ' --pr <n> 关联，再记录人工验证')
  }
  if (typeof adapter?.commentIssue !== 'function') throw new FlowError('invalid', 'adapter 不支持评论（commentIssue 缺失）')
  let posted
  try {
    posted = adapter.commentIssue({ number: prNumber, body: manualMarkerBody(verdict, evidence) })
  } catch (error) {
    throw asRemoteError(error, { provider: link.provider })
  }
  if (typeof adapter.addLabels === 'function') {
    try {
      adapter.addLabels({ number: prNumber, labels: ['flow:manual-review', 'flow:manual-review-' + verdict] })
    } catch {
      // 标签只是过滤便利；记不下来不影响评论这条真源，不把标签失败升级成命令失败。
    }
  }
  const known = isPlainObject(record.lastKnown) ? record.lastKnown : {}
  const at = formatIso()
  const updated = updateTask(root, contract, id, {
    lastKnown: { ...known, manualReview: { verdict, at }, syncedAt: at },
  })
  const facts = factsOf(updated)
  return { id, url: typeof posted?.url === 'string' ? posted.url : '', verdict, stage: deriveStage(facts), reviewPending: reviewPendingOf(facts), record: updated }
}
