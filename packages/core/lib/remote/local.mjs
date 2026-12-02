/**
 * 本地伪 issue 适配器（M1 / T-20261129191458）。
 *
 * 没有远程仓（origin 不是 github，或本来就没有 remote）时，任务真源没有可写的地方；
 * 为了把同一条同步路径跑通（pending → link → 任务卡 remote 字段），这里落一个本地
 * **伪 issue**：`.agents/flow/local-issues/<n>.json`，编号自增。
 *
 * 它不是缓存/索引（用户明确不建本地 issue 索引），只是一份「本地就是远端」的替身：
 * 写了 pending 也能立即可链接，`findIssue` 直接扫这几个文件按幂等标记查重，行为与
 * github 适配器同构。文件属于台账，只经 store 层写（withLock + writeJsonAtomic）。
 */

import { join } from 'node:path'

import { writeJsonAtomic } from '../atomic.mjs'
import { storePaths, withLock } from '../store/contract.mjs'
import { readCollection } from '../store/records.mjs'
import { formatIso, isPlainObject } from '../util.mjs'
import { RemoteError, bodyHasMarker, registerAdapter } from './adapter.mjs'

/** 伪 issue 在 store 下的子目录（`.agents/flow/local-issues`）。 */
export const LOCAL_ISSUES_DIRNAME = 'local-issues'
export const LOCAL_PROVIDER = 'local'

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function issueProjection(record) {
  return {
    number: Number(record.number),
    url: textOf(record.url),
    title: textOf(record.title),
    body: typeof record.body === 'string' ? record.body : '',
    state: textOf(record.state) === '' ? 'open' : textOf(record.state),
    labels: Array.isArray(record.labels) ? record.labels.map(String) : [],
  }
}

/**
 * 建一个 local adapter。
 * @param {{root?: string, contract?: object, owner?: string, repo?: string, name?: string}} config
 */
export function createLocalAdapter(config = {}) {
  const root = typeof config.root === 'string' ? config.root : ''
  if (root === '') throw new RemoteError('invalid', 'local adapter 需要 project root')
  const contract = config.contract
  const provider = LOCAL_PROVIDER
  const owner = textOf(config.owner) === '' ? 'local' : textOf(config.owner)
  const repo = textOf(config.repo) === '' ? LOCAL_ISSUES_DIRNAME : textOf(config.repo)
  const dirOf = (paths) => join(paths.store, LOCAL_ISSUES_DIRNAME)
  const urlOf = (number) => 'local://' + owner + '/' + repo + '#' + number

  const readAll = (paths) =>
    readCollection(dirOf(paths))
      .map((item) => item.record)
      .filter((record) => isPlainObject(record) && Number.isInteger(Number(record.number)) && Number(record.number) > 0)
      .sort((left, right) => Number(left.number) - Number(right.number))

  const readOne = (paths, number) => {
    const found = readAll(paths).find((record) => Number(record.number) === Number(number))
    if (found === undefined) {
      throw new RemoteError('not-found', '本地伪 issue 不存在：#' + String(number), { provider })
    }
    return found
  }

  const nextNumber = (paths) => {
    const numbers = readAll(paths).map((record) => Number(record.number))
    return numbers.length === 0 ? 1 : Math.max(...numbers) + 1
  }

  const write = (paths, record) => {
    writeJsonAtomic(join(dirOf(paths), String(record.number) + '.json'), record)
    return record
  }

  return {
    name: typeof config.name === 'string' && config.name !== '' ? config.name : provider,
    provider,
    describe() {
      return { provider, owner, repo }
    },

    createIssue({ title, body, labels, assignee } = {}) {
      const heading = textOf(title)
      if (heading === '') throw new RemoteError('invalid', 'issue 标题不能为空', { provider })
      return withLock(root, contract, (paths) => {
        const number = nextNumber(paths)
        const now = formatIso()
        const record = {
          schema: 1,
          provider,
          owner,
          repo,
          number,
          title: heading,
          body: typeof body === 'string' ? body : '',
          labels: Array.isArray(labels) ? labels.map(String) : [],
          assignee: typeof assignee === 'string' && assignee.trim() !== '' ? assignee.trim() : null,
          state: 'open',
          url: urlOf(number),
          comments: [],
          createdAt: now,
          updatedAt: now,
        }
        write(paths, record)
        return issueProjection(record)
      })
    },

    /** 按幂等标记查重：扫本地伪 issue，命中即返回（不建索引，文件本来就只有几个）。 */
    findIssue({ uuid } = {}) {
      const paths = storePaths(root, contract)
      for (const record of readAll(paths)) {
        if (bodyHasMarker(record.body, uuid)) return issueProjection(record)
      }
      return null
    },

    /** 读本地伪 issue；投影与 github 适配器同构（含 labels）。 */
    getIssue({ number } = {}) {
      const paths = storePaths(root, contract)
      return issueProjection(readOne(paths, number))
    },

    /**
     * PR 不在本地伪 issue 的范围内（本地没有 git 托管、也就没有 PR）。
     *
     * 返回一个**明确未合并**的投影而不是抛错，是为了让 `task done --pr` 走到
     * 统一的 fail-closed 分支：`merged:false` + `unsupported:true` → exit 4 并说清
     * 「local provider 没有 PR」。假装合并成功会让「合并即关闭」在本地模式下变成
     * 空校验，那正是要避免的假绿。
     */
    getPullRequest({ number } = {}) {
      return {
        number: Number(number),
        state: 'unknown',
        merged: false,
        title: '',
        mergedAt: null,
        unsupported: true,
      }
    },

    updateIssue({ number, title, body, labels, assignee, state } = {}) {
      return withLock(root, contract, (paths) => {
        const current = readOne(paths, number)
        const next = { ...current }
        if (title !== undefined) next.title = textOf(title)
        if (body !== undefined) next.body = String(body)
        if (labels !== undefined) next.labels = Array.isArray(labels) ? labels.map(String) : []
        if (assignee !== undefined) next.assignee = assignee === null || assignee === '' ? null : String(assignee)
        if (state !== undefined) next.state = String(state)
        next.updatedAt = formatIso()
        write(paths, next)
        return issueProjection(next)
      })
    },

    commentIssue({ number, body } = {}) {
      return withLock(root, contract, (paths) => {
        const current = readOne(paths, number)
        const comment = {
          id: Array.isArray(current.comments) ? current.comments.length + 1 : 1,
          body: String(body ?? ''),
          createdAt: formatIso(),
        }
        const next = {
          ...current,
          comments: [...(Array.isArray(current.comments) ? current.comments : []), comment],
          updatedAt: comment.createdAt,
        }
        write(paths, next)
        return { id: comment.id, url: urlOf(Number(current.number)) + '/comment-' + comment.id }
      })
    },

    /* M4（T-20261202131547）：评论读投影与 github 同构——分析评论 / 人工验证标记都从这里读。 */
    listIssueComments({ number } = {}) {
      const paths = storePaths(root, contract)
      const record = readOne(paths, number)
      const comments = Array.isArray(record.comments) ? record.comments : []
      return comments.map((item) => ({
        id: Number(item.id),
        body: String(item.body ?? ''),
        createdAt: textOf(item.createdAt),
      }))
    },

    /* 本地伪 issue 没有标签体系：打标签是 no-op（返回空数组，不假装打上了）。 */
    addLabels() {
      return []
    },

    /**
     * 本地没有 CI：checks 结论恒 pending（fail-closed）。
     * 假绿会让「审查完成」在本地模式下变成空校验，正是 M4 要避免的。
     */
    getChecks() {
      return { conclusion: 'pending', total: 0, completed: 0, unsupported: true }
    },

    closeIssue({ number } = {}) {
      return withLock(root, contract, (paths) => {
        const current = readOne(paths, number)
        const next = { ...current, state: 'closed', updatedAt: formatIso() }
        write(paths, next)
        return issueProjection(next)
      })
    },
  }
}

registerAdapter('local', createLocalAdapter)
