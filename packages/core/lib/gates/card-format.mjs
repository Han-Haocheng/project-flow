// 卡结构门禁（T-20261116）：目标/scope 三组/review 作者与实现者分离/长度上限。
// 契约来源：Lead 裁决口径（docs/card-schema.md 未合入前按此实现，fixture 测试）。
// 强度：scope.read 仅建议（不阻断）；scope.write / scope.deny 强制。

const MAX_CARD_LINES = 200
const MAX_CARD_CHARS = 20000

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function isEmptyGroup(group) {
  if (group === undefined || group === null) return true
  const list = Array.isArray(group) ? group : group.paths
  return !Array.isArray(list) || list.every((item) => textOf(item) === '')
}

function groupReason(card, name) {
  const scope = card?.scope ?? {}
  return textOf(scope[name]?.reason) || textOf(scope.reason) || textOf(card.scopeReason)
}

function cardLines(card) {
  return JSON.stringify(card, null, 2).split('\n').length
}

/**
 * 这张卡的内容是否由远程 issue 承载（薄卡 / 手动 task link 的卡）。
 *
 * 判据只看 `remote` 是否存在且编号合法：远程卡的任务正文、分析、审查都在 issue 上，
 * 本地没有 `analysis`/`review` 结构不是缺陷（M3 用户裁决，2026-12-01）。
 */
export function isRemoteBackedCard(card) {
  const remote = card?.remote
  if (remote === null || typeof remote !== 'object' || Array.isArray(remote)) return false
  return Number.isInteger(remote.number) && remote.number > 0
}

/**
 * 返回问题数组；空数组 = 通过。
 *
 * `options.skips`（可选数组）：远程卡跳过 analysis/review 内容检查时，把跳过项追加进去
 * （`{card, code, node:'remote'}`），调用方据此在输出里标注 `skipped(node=remote)`——
 * 跳过必须是**可见的**，不能和「检查通过」混为一谈。
 */
export function validateCard(card, options = {}) {
  const issues = []
  const remoteBacked = isRemoteBackedCard(card)
  const skips = options !== null && typeof options === 'object' && Array.isArray(options.skips) ? options.skips : null
  const skip = (code) => {
    if (skips !== null) skips.push({ card: textOf(card?.id) || '<id>', code, node: 'remote' })
  }
  const id = textOf(card?.id) || '<id>'
  if (card === null || typeof card !== 'object') {
    return [{ code: 'card-missing', id, message: '卡记录不是对象', fix: 'flow task show ' + id + ' --json' }]
  }
  const goal = textOf(card.goal) || textOf(card.title)
  if (goal === '') {
    issues.push({ code: 'goal-missing', id, message: '目标为空：卡必须有 goal（或至少 title）描述要达成什么', fix: 'flow task show ' + id + ' --json' })
  }
  const scope = card.scope
  if (scope === null || typeof scope !== 'object') {
    issues.push({ code: 'scope-missing', id, message: '缺少 scope：必须显式给出 scope.read / scope.write / scope.deny 三组', fix: 'flow task show ' + id + ' --json' })
  } else {
    for (const name of ['read', 'write', 'deny']) {
      if (!(name in scope)) {
        issues.push({ code: 'scope-group-missing', id, message: 'scope.' + name + ' 未显式声明（即使为空也要给空数组）', fix: 'flow task show ' + id + ' --json' })
        continue
      }
      if (isEmptyGroup(scope[name]) && groupReason(card, name) === '') {
        issues.push({ code: 'scope-empty-no-reason', id, message: 'scope.' + name + ' 为空但没给 reason（scope.' + name + '.reason 或 scope.reason）', fix: 'flow task show ' + id + ' --json' })
      }
    }
  }
  const analysis = card.analysis
  const review = card.review
  /* 远程卡的内容在 issue（正文 + 评论区）：本地没有 analysis/review 不是缺陷，只记录跳过。
     纯本地厚卡保持原判定——这条守卫不许被这次改动拆掉（用例双向我们钉住）。 */
  if (analysis === null || typeof analysis !== 'object') {
    if (remoteBacked) skip('analysis-missing')
    else issues.push({ code: 'analysis-missing', id, message: '缺少 analysis 节（分析与拒绝理由要留痕）', fix: 'flow task show ' + id + ' --json' })
  }
  if (review === null || typeof review !== 'object') {
    if (remoteBacked) skip('review-missing')
    else issues.push({ code: 'review-missing', id, message: '缺少 review 节（实现完成后必须有审查记录）', fix: 'flow task show ' + id + ' --json' })
  } else {
    const author = textOf(review.author)
    const role = textOf(review.role)
    if (author === '') issues.push({ code: 'review-author-missing', id, message: 'review.author 缺失：审查结果必须署名', fix: 'flow task show ' + id + ' --json' })
    if (role === '') issues.push({ code: 'review-role-missing', id, message: 'review.role 缺失：审查结果必须标角色', fix: 'flow task show ' + id + ' --json' })
    const implementers = [textOf(analysis?.author), textOf(card?.owner), textOf(card?.implementer)].filter((item) => item !== '')
    if (author !== '' && implementers.includes(author)) {
      issues.push({ code: 'review-self', id, message: 'review.author 是实现者（' + author + '）：审查必须由非实现者署名', fix: 'flow task show ' + id + ' --json' })
    }
  }
  if (cardLines(card) > MAX_CARD_LINES || JSON.stringify(card).length > MAX_CARD_CHARS) {
    issues.push({ code: 'card-too-long', id, message: '卡超过长度上限（' + MAX_CARD_LINES + ' 行 / ' + MAX_CARD_CHARS + ' 字符）：请把细节移到 notes 或报告', fix: 'flow task show ' + id + ' --json' })
  }
  return issues
}

function matches(pattern, file) {
  const value = textOf(pattern)
  if (value === '') return false
  if (value.endsWith('/')) return file.startsWith(value)
  return file === value || file.startsWith(value + '/')
}

/**
 * 按 scope 判路径越界。
 * - write：强制允许清单；不在清单内 → 阻断。
 * - deny：强制拒绝清单；命中 → 阻断。
 * - read：只作建议，**不参与阻断**。
 */
export function checkWriteScope(card, paths) {
  const scope = card?.scope ?? {}
  const write = Array.isArray(scope.write) ? scope.write : Array.isArray(scope.write?.paths) ? scope.write.paths : []
  const deny = Array.isArray(scope.deny) ? scope.deny : Array.isArray(scope.deny?.paths) ? scope.deny.paths : []
  const read = Array.isArray(scope.read) ? scope.read : Array.isArray(scope.read?.paths) ? scope.read.paths : []
  const violations = []
  for (const file of Array.isArray(paths) ? paths : []) {
    if (deny.some((item) => matches(item, file))) {
      violations.push({ kind: 'deny', path: file, reason: '命中 scope.deny' })
      continue
    }
    if (write.length > 0 && write.some((item) => matches(item, file)) === false) {
      violations.push({ kind: 'write', path: file, reason: '该路径不在 write 域' })
    }
  }
  return violations
}

/** 只读建议：read 清单外的路径（不阻断，仅提示）。 */
export function readScopeSuggestions(card, paths) {
  const scope = card?.scope ?? {}
  const read = Array.isArray(scope.read) ? scope.read : Array.isArray(scope.read?.paths) ? scope.read.paths : []
  if (read.length === 0) return []
  return (Array.isArray(paths) ? paths : []).filter((file) => read.some((item) => matches(item, file)) === false)
}
