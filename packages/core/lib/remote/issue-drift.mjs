/**
 * issue ↔ 任务卡漂移检查（M2-lite / T-20261129212045）。
 *
 * **只报告，不改卡**：本模块不写任何记录、不取写锁，返回一份纯数据报告；把「远程
 * 说了什么」和「本地卡怎么写」摆在一起看是人的判断，不是自动改写——自动改卡会让
 * 一次离线的误读变成台账永久漂移。
 *
 * 判定口径（用户 2026-11-29 定的 M2-lite 范围）：
 *   - 范围：`status` 不是 `done`/`cancelled`、且卡上有 `remote{number}` 的任务；
 *     薄卡（`projectedFrom:remote`）改按**派生阶段**判：派生 done（PR merged）或 cancelled（issue closed
 *     且无 PR）的卡同样不在范围内——否则每张正常撤销/完成的薄卡都会被报成 state 漂移；
 *   - 远程 `state === 'closed'` 而本地未 done → `field:'state'` 漂移；
 *   - 远程与本地标题不同 → `field:'title'` 漂移（远程标题为空时跳过，不拿空串当差异）；
 *   - 远程读不到（离线/凭据/不存在）→ 记进 `errors`（带 `RemoteError.kind`），
 *     **不当成「没有漂移」**：读不到就说读不到，绝不假绿。
 */

import { isPlainObject } from '../util.mjs'
import { asRemoteError, createAdapterFor } from './adapter.mjs'
import { listTasks } from '../tasks/records.mjs'
/* M4（T-20261202131547）：薄卡的阶段是派生的，漂移范围必须按派生阶段判，不按本地 status 猜。 */
import { deriveStage, factsOf } from '../tasks/stage-derive.mjs'

/** 不参与漂移检查的本地 status：这两类已经终结，远程状态不再有判决意义。 */
export const ISSUE_DRIFT_SKIP_STATUSES = Object.freeze(['done', 'cancelled'])

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 卡上的 remote 投影：拿不到合法编号就返回 null（视为「没有远程」）。 */
export function remoteLinkOf(record) {
  const remote = isPlainObject(record?.remote) ? record.remote : null
  if (remote === null) return null
  const number = Number(remote.number)
  if (Number.isInteger(number) === false || number <= 0) return null
  return {
    provider: textOf(remote.provider),
    owner: textOf(remote.owner),
    repo: textOf(remote.repo),
    number,
  }
}

/**
 * 扫一遍「未完成且有 remote」的卡，比对远程 state/title。
 *
 * @param {string} root 项目根
 * @param {object} contract 已加载的契约
 * @param {{createAdapter?: Function}} [options] `createAdapter({provider,owner,repo})` 可注入（测试零网络）
 * @returns {{ok: boolean, scanned: number, drift: Array<{id: string, number: number, field: string, local: string, remote: string}>, errors: Array<{id: string, number: number, kind: string, message: string}>}}
 */
export function checkIssueDrift(root, contract, options = {}) {
  const createAdapter =
    typeof options?.createAdapter === 'function'
      ? options.createAdapter
      // provider 显式传：卡上的 remote 说什么就查什么，不靠 origin 重新猜（origin 可能是别家）。
      : (config) => createAdapterFor(root, { adapterName: config.provider, owner: config.owner, repo: config.repo, contract })
  const records = listTasks(root, contract)
  const drift = []
  const errors = []
  let scanned = 0

  for (const record of records) {
    const status = textOf(record?.status)
    if (ISSUE_DRIFT_SKIP_STATUSES.includes(status)) continue
    const link = remoteLinkOf(record)
    if (link === null) continue
    const id = String(record?.id ?? '')
    /* M4：薄卡的终结态是派生出来的（issue closed 且无 PR = cancelled、PR merged = done）。
       这两类不再有判决意义；厚卡仍按本地 status 判（九段状态机一字不动）。 */
    const thin = record?.projectedFrom === 'remote' && isPlainObject(record?.remote)

    let issue
    try {
      const adapter = createAdapter({ provider: link.provider, owner: link.owner, repo: link.repo })
      issue = adapter.getIssue({ number: link.number })
    } catch (error) {
      const remote = asRemoteError(error, { provider: link.provider })
      errors.push({ id, number: link.number, kind: remote.kind, message: remote.message })
      scanned += 1
      continue
    }

    const remoteState = textOf(issue?.state).toLowerCase()
    if (thin) {
      const known = isPlainObject(record?.lastKnown) ? record.lastKnown : {}
      const derived = deriveStage(factsOf({ ...record, lastKnown: { ...known, issueState: remoteState } }))
      if (derived === 'done' || derived === 'cancelled') continue
    }
    scanned += 1
    const remoteTitle = textOf(issue?.title)
    const localTitle = textOf(record?.title)
    if (remoteState === 'closed' && status !== 'done') {
      drift.push({ id, number: link.number, field: 'state', local: status, remote: textOf(issue?.state) })
    }
    if (remoteTitle !== '' && remoteTitle !== localTitle) {
      drift.push({ id, number: link.number, field: 'title', local: localTitle, remote: remoteTitle })
    }
  }

  return { ok: drift.length === 0, scanned, drift, errors }
}
