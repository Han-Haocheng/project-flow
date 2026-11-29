/**
 * GitHub issue 适配器（M1 / T-20261129191458）。
 *
 * 一切远程操作都交给 `gh` CLI：本文件不读 token、不碰 `GH_TOKEN`/`GITHUB_TOKEN`，
 * 凭据解析、SSO、代理全由 gh 自己负责（用户明确要求「禁止硬编码 token，凭据交给 gh」）。
 *
 * 为什么统一走 `gh api --input -` 而不是 `gh issue create`：`issue create` 只打印 URL，
 * 拿不到结构化结果；`api` 直接回 JSON（number/html_url），且 body 里能原样保留幂等标记
 * 的 HTML 注释，不用二次解析日志。
 *
 * `runner` 可注入：单测用假 runner 覆盖「离线 / 凭据失败 / 正常回包」三类分支，不碰网络。
 */

import { spawnSync } from 'node:child_process'

import { OfflineError, RemoteError, bodyHasMarker, classifyRemoteFailure, registerAdapter, taskMarker } from './adapter.mjs'

/** 单次 gh 调用的超时（毫秒）。超时按离线处理——重试由 sync 的「先查后建」兜。 */
export const GH_TIMEOUT_MS = 30_000

/** 默认 runner：spawnSync('gh', …)。`input` 走 stdin（`--input -`）。 */
export function defaultGhRunner(args, options = {}) {
  const result = spawnSync('gh', args, {
    cwd: options.cwd,
    encoding: 'utf8',
    timeout: GH_TIMEOUT_MS,
    input: options.input,
    env: options.env ?? process.env,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  }
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function parseJsonOutput(output, provider) {
  const raw = String(output ?? '').trim()
  if (raw === '') return null
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new RemoteError('io', 'gh 输出不是合法 JSON：' + (error?.message ?? String(error)), { provider })
  }
}

function issueOf(parsed, provider) {
  const number = Number(parsed?.number)
  if (Number.isInteger(number) === false || number < 1) {
    throw new RemoteError('io', 'gh 回包里没有合法的 issue number', { provider })
  }
  return {
    number,
    url: textOf(parsed?.html_url ?? parsed?.url),
    title: textOf(parsed?.title),
    body: typeof parsed?.body === 'string' ? parsed.body : '',
    state: textOf(parsed?.state),
  }
}

/**
 * 建一个 GitHub adapter。
 *
 * @param {{owner?: string, repo?: string, runner?: Function, cwd?: string, name?: string}} config
 */
export function createGithubAdapter(config = {}) {
  const provider = 'github'
  const owner = textOf(config.owner)
  const repo = textOf(config.repo)
  if (owner === '' || repo === '') {
    throw new RemoteError(
      'invalid',
      'github adapter 需要 owner/repo：origin 不是 github 仓库，或解析失败；用 --repo <owner>/<repo> 显式指定',
      { provider },
    )
  }
  const slug = owner + '/' + repo
  const run = typeof config.runner === 'function' ? config.runner : defaultGhRunner
  const cwd = typeof config.cwd === 'string' ? config.cwd : undefined

  /** 跑一次 gh，返回 stdout 文本；失败按 kind 抛 RemoteError/OfflineError。 */
  const invoke = (args, options = {}) => {
    let result
    try {
      result = run(args, { cwd, input: options.input })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'ETIMEDOUT' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
        throw new OfflineError('远程不可达（' + code + '）：' + String(error?.message ?? error), { provider, cause: error })
      }
      throw classifyRemoteFailure({ error }, { provider })
    }
    if (result === null || result === undefined) {
      throw new RemoteError('io', 'gh 没有返回结果', { provider })
    }
    if (result.error !== undefined && result.error !== null) throw classifyRemoteFailure(result, { provider })
    if (result.status !== 0) throw classifyRemoteFailure(result, { provider })
    return String(result.stdout ?? '')
  }

  const api = (method, path, payload) => {
    const args = ['api', '--method', method, 'repos/' + slug + path]
    if (payload === undefined) return invoke(args)
    return invoke([...args, '--input', '-'], { input: JSON.stringify(payload) })
  }

  return {
    name: typeof config.name === 'string' && config.name !== '' ? config.name : provider,
    provider,
    describe() {
      return { provider, owner, repo }
    },

    createIssue({ title, body, labels, assignee } = {}) {
      const payload = { title: textOf(title), body: typeof body === 'string' ? body : '' }
      if (payload.title === '') throw new RemoteError('invalid', 'issue 标题不能为空', { provider })
      if (Array.isArray(labels) && labels.length > 0) payload.labels = labels.map(String)
      if (typeof assignee === 'string' && assignee.trim() !== '') payload.assignees = [assignee.trim()]
      const parsed = parseJsonOutput(api('POST', '/issues', payload), provider)
      return issueOf(parsed, provider)
    },

    /**
     * 幂等查重：只认 body 里的 `<!-- flow:task=<uuid> -->`。
     * 搜索用 uuid 关键字缩小范围，命中后**再逐条校验标记**——搜索结果可能是正文里
     * 偶然提到 uuid 的 issue，不能直接当真。
     */
    findIssue({ uuid } = {}) {
      const marker = taskMarker(uuid)
      const output = invoke([
        'issue', 'list', '--repo', slug, '--state', 'all',
        '--search', uuid + ' in:body',
        '--json', 'number,url,body',
        '--limit', '20',
      ])
      const list = parseJsonOutput(output, provider)
      if (Array.isArray(list) === false) return null
      for (const item of list) {
        if (bodyHasMarker(item?.body, uuid)) return issueOf(item, provider)
      }
      return null
    },

    getIssue({ number } = {}) {
      const parsed = parseJsonOutput(api('GET', '/issues/' + String(number)), provider)
      return issueOf(parsed, provider)
    },

    updateIssue({ number, title, body, labels, assignee, state } = {}) {
      const payload = {}
      if (title !== undefined) payload.title = textOf(title)
      if (body !== undefined) payload.body = String(body)
      if (labels !== undefined) payload.labels = Array.isArray(labels) ? labels.map(String) : []
      if (assignee !== undefined) payload.assignees = assignee === null || assignee === '' ? [] : [String(assignee)]
      if (state !== undefined) payload.state = String(state)
      const parsed = parseJsonOutput(api('PATCH', '/issues/' + String(number), payload), provider)
      return issueOf(parsed, provider)
    },

    commentIssue({ number, body } = {}) {
      const parsed = parseJsonOutput(
        api('POST', '/issues/' + String(number) + '/comments', { body: String(body ?? '') }),
        provider,
      )
      return { id: Number(parsed?.id), url: textOf(parsed?.html_url) }
    },

    closeIssue({ number } = {}) {
      const parsed = parseJsonOutput(api('PATCH', '/issues/' + String(number), { state: 'closed' }), provider)
      return issueOf(parsed, provider)
    },
  }
}

registerAdapter('github', createGithubAdapter)
