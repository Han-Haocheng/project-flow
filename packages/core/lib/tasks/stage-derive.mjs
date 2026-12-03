/**
 * 任务阶段派生（M4 / T-20261202131547）。
 *
 * 用户 2026-12-02 定的五阶段口径：**阶段是事实的函数，不是手填字段**。
 * 薄卡（remote + projectedFrom:'remote'）本地只存「最近一次同步到的远端事实」（lastKnown），
 * 阶段由本文件从这些事实派生；老厚卡继续走 lib/stage.mjs 的九段状态机，一行不改。
 *
 * 纪律：本文件是**纯函数**——无 IO、无时钟、无隐式全局。输入只有 facts（见 {@link factsOf}），
 * 输出只有阶段 id 与待审项；同步（stage-sync.mjs）负责把远端事实写进卡。
 *
 * 派生规则（与用户口径逐条对应，边界写在每条注释里）：
 *   1. PR merged                → done（**最高优先级**：即使 issue 还 open 也是 done）；
 *   2. issue closed 且无关联 PR → cancelled；
 *   3. 关联 PR 未合并、checks 未全完成 → implementing；
 *   4. 关联 PR 未合并、checks 已结束/失败/有 review 请求 → reviewing；
 *   5. issue open 且有分析评论 → analyzing；
 *   6. 其余（issue open、无评论）→ created。
 *
 * 边界（故意这么定，写清楚免得以后当成 bug）：
 *   - issue closed 但**有**未合 PR：按 PR 规则判（implementing/reviewing），不判 cancelled——
 *     「closed 无 PR」才是撤销；有 PR 的 closed issue 往往是人手动关了但活还没合完。
 *   - issueState 未知（还没同步过 / 远端没回）：按 open 处理，派生 created。
 *   - checks 结论归一：只有 success 才算 remote 待审清空；neutral/skipped 视为「已结束但不算绿」，
 *     阶段仍判 reviewing，待审项仍列出 remote（合并前必须有人确认）。
 *   - 人工审查只由**人**显式声明（reviewMode）与显式记录（PR 评论标记），不按关键词猜验收条目。
 */

/** 派生阶段全集（与九段状态机**不是**同一张表：薄卡只有这六个值）。 */
export const DERIVED_STAGES = Object.freeze(['created', 'analyzing', 'implementing', 'reviewing', 'done', 'cancelled'])

/** 审查方式：remote = PR checks/review 自动判定；manual = 只能人工验证；both = 两者都要。 */
export const REVIEW_MODES = Object.freeze(['remote', 'manual', 'both'])

/** 待审项 id：与派生阶段同源，供 show/list/done 打印「还差什么」。 */
export const REVIEW_PENDING_KINDS = Object.freeze(['remote', 'manual'])

/** 人工验证评论的标记前缀（写在 PR 评论里，最后一条为准）。 */
export const MANUAL_REVIEW_MARKER = 'flow:manual-review='

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function isObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

/** 审查方式归一：缺省/未知一律 remote（用户口径的默认值），不静默变成 manual。 */
export function normalizeReviewMode(value) {
  const mode = textOf(value).toLowerCase()
  return REVIEW_MODES.includes(mode) ? mode : 'remote'
}

/** 这个审查方式是否要求人工验证。 */
export function reviewModeHasManual(value) {
  const mode = normalizeReviewMode(value)
  return mode === 'manual' || mode === 'both'
}

/** 这个审查方式是否要求远程（checks/review）判定。 */
export function reviewModeHasRemote(value) {
  const mode = normalizeReviewMode(value)
  return mode === 'remote' || mode === 'both'
}

/**
 * checks 结论归一成四种：pending（还没结束/未知）、success、failure、neutral。
 *
 * GitHub 的 check-runs 是逐 job 的（status: queued|in_progress|completed，
 * conclusion: success|failure|neutral|cancelled|timed_out|action_required|skipped），
 * 适配层把它压成一个总论；这里只认「聚合后的字符串」，不再按 job 判。
 */
export function normalizeChecksConclusion(value) {
  const text = textOf(value).toLowerCase()
  if (text === '') return 'pending'
  if (text === 'success') return 'success'
  if (text === 'neutral' || text === 'skipped') return 'neutral'
  if (text === 'failure' || text === 'failed' || text === 'cancelled' || text === 'timed_out' || text === 'action_required') {
    return 'failure'
  }
  // queued / in_progress / pending / 其它未知值：都还没结束。
  return 'pending'
}

/**
 * 把一张卡（磁盘形状或读投影）压成派生判据。
 *
 * 只读三个来源：`remote.pr`（关联 PR）、`lastKnown`（同步快照）、`reviewMode`。
 * 缺字段不是错误——没同步过就是 created，这正是「派生」而不是「猜」。
 */
export function factsOf(record) {
  const remote = isObject(record?.remote) ? record.remote : {}
  const known = isObject(record?.lastKnown) ? record.lastKnown : {}
  const pr = isObject(remote.pr) ? remote.pr : null
  const manual = isObject(known.manualReview) ? known.manualReview : null
  return {
    issueState: textOf(known.issueState).toLowerCase(),
    hasAnalysisComment: known.hasAnalysisComment === true,
    reviewMode: normalizeReviewMode(record?.reviewMode),
    pr:
      pr === null
        ? null
        : {
            number: Number.isInteger(Number(pr.number)) ? Number(pr.number) : null,
            state: textOf(pr.state).toLowerCase(),
            merged: pr.merged === true || textOf(known.mergedAt) !== '',
            mergedAt: textOf(pr.mergedAt) || textOf(known.mergedAt),
            checksConclusion: normalizeChecksConclusion(pr.checksConclusion ?? known.checksConclusion),
            reviewRequested: pr.reviewRequested === true,
          },
    manualReview: manual === null ? null : { verdict: textOf(manual.verdict).toLowerCase(), at: textOf(manual.at) },
  }
}

/** 事实里的「有没有关联 PR」。 */
export function hasPullRequest(facts) {
  return isObject(facts?.pr) === true && Number.isInteger(facts.pr.number) === true
}

/**
 * 派生阶段。规则见文件头；这里是唯一实现（别在 CLI/插件里再抄一遍）。
 * @returns {'created'|'analyzing'|'implementing'|'reviewing'|'done'|'cancelled'}
 */
export function deriveStage(facts) {
  const pr = isObject(facts?.pr) ? facts.pr : null
  /* 规则 1：PR merged 最高优先级——issue 还开着也是 done（合并才是「完成」的事实）。 */
  if (pr !== null && pr.merged === true) return 'done'
  /* 规则 2：closed 且**无** PR 才是撤销；有 PR 的 closed 落到下面的 PR 规则。 */
  if (textOf(facts?.issueState).toLowerCase() === 'closed' && pr === null) return 'cancelled'
  if (pr !== null) {
    const checks = normalizeChecksConclusion(pr.checksConclusion)
    /* 规则 4：checks 已结束（含失败/neutral）或有人被请求 review → 进入审查。 */
    if (checks !== 'pending' || pr.reviewRequested === true) return 'reviewing'
    /* 规则 3：checks 还没跑完 → 实现中。 */
    return 'implementing'
  }
  /* 规则 5/6：没有 PR 时只看 issue 状态与**是否已有分析评论**。 */
  if (facts?.hasAnalysisComment === true) return 'analyzing'
  return 'created'
}

/**
 * 待审项（不是阶段）：`reviewing` 下还差哪几类审查。
 *
 *   - remote：checks 未完成 / 失败 / neutral / 有待 review 请求；
 *   - manual：reviewMode 含 manual，且 PR 评论里最后一条 manual 标记不是 pass。
 *
 * 两者都清空才算「审查完成」，但**阶段仍由 PR merged 决定 done**（用户口径）。
 */
export function reviewPendingOf(facts) {
  const pr = isObject(facts?.pr) ? facts.pr : null
  if (pr === null || pr.merged === true) return []
  const pending = []
  const checks = normalizeChecksConclusion(pr.checksConclusion)
  if (checks !== 'success' || pr.reviewRequested === true) pending.push('remote')
  if (reviewModeHasManual(facts?.reviewMode) === true && textOf(facts?.manualReview?.verdict) !== 'pass') pending.push('manual')
  return pending
}

/**
 * 一张卡的派生视图（show/list 打印的就是它）。
 *
 * `derived: true` 只在卡确实是薄卡（remote + projectedFrom:'remote'）时为真；
 * 厚卡返回 `derived:false`，调用方继续用九段状态机的 stage。
 */
export function derivedViewOf(record) {
  const thin = isObject(record?.remote) === true && record?.projectedFrom === 'remote'
  if (thin === false) return { derived: false, stage: '', reviewPending: [], reviewMode: '' }
  const facts = factsOf(record)
  return {
    derived: true,
    stage: deriveStage(facts),
    reviewPending: reviewPendingOf(facts),
    reviewMode: facts.reviewMode,
  }
}

/**
 * 收口门（`flow task done` 对薄卡）：必须 PR merged（**不看 state 推断**），
 * 并且 reviewMode 含 manual 时最后一条人工验证记录必须是 pass。
 *
 * @returns {{ok: boolean, missing: string[], reasons: string[]}}
 */
export function doneGateOf(facts) {
  const missing = []
  const reasons = []
  const pr = isObject(facts?.pr) ? facts.pr : null
  if (pr === null || Number.isInteger(pr.number) === false) {
    missing.push('pr')
    reasons.push('没有关联 PR（先用 flow task sync <id> --pr <n> 关联）')
  } else if (pr.merged !== true) {
    missing.push('merge')
    reasons.push('PR #' + String(pr.number) + ' 未合并（state=' + (pr.state === '' ? 'unknown' : pr.state) + '）')
  }
  if (reviewModeHasManual(facts?.reviewMode) === true && textOf(facts?.manualReview?.verdict) !== 'pass') {
    missing.push('manual')
    reasons.push('reviewMode=' + normalizeReviewMode(facts?.reviewMode) + ' 需要人工验证（flow task review --manual-pass --evidence "…"）')
  }
  return { ok: missing.length === 0, missing, reasons }
}

/** 从评论体里解析人工验证标记：返回最后一次的 {verdict, at}，没有返回 null。 */
export function manualReviewOfComments(comments) {
  let last = null
  for (const item of Array.isArray(comments) ? comments : []) {
    const body = typeof item?.body === 'string' ? item.body : ''
    const at = body.lastIndexOf(MANUAL_REVIEW_MARKER)
    if (at < 0) continue
    const tail = body.slice(at + MANUAL_REVIEW_MARKER.length)
    const verdict = (/^(pass|fail)\b/i.exec(tail.trim()) ?? [])[1]
    if (verdict === undefined) continue
    last = { verdict: verdict.toLowerCase(), at: textOf(item?.createdAt) || textOf(item?.created_at) }
  }
  return last
}
