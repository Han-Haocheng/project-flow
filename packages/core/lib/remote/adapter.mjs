/**
 * 远程 issue 适配层（M1 / T-20261129191458）。
 *
 * 本模块只认两件事：**issue 的增改查评论关闭**，以及**按幂等标记查重**。它不认识任务
 * 记录、不碰台账、不决定提交策略——那些在 `index.mjs`。真正落地的实现有两个：
 *
 *   - `github.mjs`：只经 `gh` CLI（凭据交给 gh，本仓库不读任何 token 环境变量）；
 *   - `local.mjs`：没有远程仓时的伪 issue（`.agents/flow/local-issues/<n>.json`）。
 *
 * 两个实现在自己文件里调用 `registerAdapter()` 注册，`index.mjs`/调用方从注册表按
 * provider 名取实现；测试可以 `registerAdapter('fake', ...)` 或直接把 adapter 对象传进去，
 * 全程不碰真网络。
 *
 * 统一错误：`RemoteError.kind` 区分 offline | auth | not-found | conflict | invalid |
 * unsupported | io。**离线必须是独立类型**（`OfflineError`）：断网只写本地 pending、
 * 不报错退出；权限/凭据失败是配置错误，必须报出来让人修——两者混在一起会让「网断了」
 * 和「token 过期了」都变成静默排队。
 */

import { spawnSync } from 'node:child_process'

/** 适配层错误分类；不在表里的 kind 一律归 `io`。 */
export const REMOTE_ERROR_KINDS = Object.freeze([
  'offline', 'auth', 'not-found', 'conflict', 'invalid', 'unsupported', 'io',
])

/**
 * 远程调用失败。`kind` 是给调用方做分支的唯一判据（不要按 message 猜）：
 *   - offline     网络不可达/超时 → 写 pending，不阻塞；
 *   - auth        凭据/权限失败 → 必须报错让人修（pending 保留，不丢数据）；
 *   - not-found   issue 不存在；
 *   - conflict    远程状态与本地预期冲突；
 *   - invalid     入参或远程校验拒绝（422）；
 *   - unsupported 环境不具备（如没装 gh）；
 *   - io          其它执行/解析失败。
 */
export class RemoteError extends Error {
  constructor(kind, message, options = {}) {
    super(String(message))
    this.name = 'RemoteError'
    this.kind = REMOTE_ERROR_KINDS.includes(kind) ? kind : 'io'
    const provider = options !== null && typeof options === 'object' ? options.provider : ''
    this.provider = typeof provider === 'string' ? provider : ''
    if (options !== null && typeof options === 'object' && options.cause !== undefined) this.cause = options.cause
  }
}

/** 网络不可达/超时（含 DNS、连接被拒、TLS 超时）。与权限失败必须可区分。 */
export class OfflineError extends RemoteError {
  constructor(message, options = {}) {
    super('offline', message, options)
  }
}

/** 网络失败的特征串（gh / git / TLS 各自的典型文案）。 */
const OFFLINE_PATTERNS = Object.freeze([
  /could not resolve host/i,
  /dial tcp/i,
  /connection refused/i,
  /network is unreachable/i,
  /no such host/i,
  /i\/o timeout/i,
  /tls handshake timeout/i,
  /operation timed out/i,
  /context deadline exceeded/i,
  /proxyconnect/i,
  /failed to connect/i,
  /connection reset by peer/i,
  /server misbehaving/i,
  /remote end hung up/i,
])

/** 凭据/权限失败的特征串。 */
const AUTH_PATTERNS = Object.freeze([
  /gh auth login/i,
  /authentication failed/i,
  /bad credentials/i,
  /http 401/i,
  /http 403/i,
  /forbidden/i,
  /permission denied/i,
  /not authorized/i,
  /resource not accessible/i,
])

/**
 * 把一次子进程失败的输出分类成 RemoteError。**先判离线再判权限**：代理/网络错误的
 * 文案偶尔会带 "403"，反过来不会。
 *
 * @param {{status?: number|null, stdout?: string, stderr?: string, error?: Error, message?: string}} output
 * @param {{provider?: string}} [options]
 * @returns {RemoteError}
 */
export function classifyRemoteFailure(output, options = {}) {
  const provider = options !== null && typeof options === 'object' && typeof options.provider === 'string' ? options.provider : ''
  const error = output !== null && typeof output === 'object' ? output.error : undefined
  if (error !== undefined && error !== null) {
    const code = typeof error.code === 'string' ? error.code : ''
    if (code === 'ENOENT') {
      return new RemoteError('unsupported', 'gh CLI 不可用（找不到可执行的 gh）；安装 GitHub CLI 后重试：https://cli.github.com/', { provider, cause: error })
    }
    if (code === 'ETIMEDOUT' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      return new OfflineError('远程不可达（' + code + '）：' + String(error.message ?? error), { provider, cause: error })
    }
  }
  const parts = [output?.stderr, output?.stdout, output?.message].filter((item) => typeof item === 'string' && item.trim() !== '')
  const text = parts.join('\n').trim()
  const status = typeof output?.status === 'number' ? output.status : null
  const detail = text === '' ? '远程命令失败（exit ' + String(status ?? '?') + '）' : text
  const firstLine = detail.split('\n').find((line) => line.trim() !== '') ?? detail
  for (const pattern of OFFLINE_PATTERNS) {
    if (pattern.test(detail)) return new OfflineError('远程不可达：' + firstLine, { provider, cause: output?.error })
  }
  for (const pattern of AUTH_PATTERNS) {
    if (pattern.test(detail)) return new RemoteError('auth', '远程凭据/权限失败：' + firstLine, { provider })
  }
  if (/http 404/i.test(detail) || /\bnot found\b/i.test(firstLine)) {
    return new RemoteError('not-found', '远程对象不存在：' + firstLine, { provider })
  }
  if (/http 422/i.test(detail) || /validation failed/i.test(detail)) {
    return new RemoteError('invalid', '远程拒绝了这个请求：' + firstLine, { provider })
  }
  return new RemoteError('io', '远程命令失败：' + firstLine, { provider })
}

/** 任意异常归一成 RemoteError（已是的原样返回）。 */
export function asRemoteError(error, options = {}) {
  if (error instanceof RemoteError) return error
  const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
  return new RemoteError('io', message, { ...options, cause: error })
}

// ------------------------------------------------------------ 幂等标记

/** 幂等标记前缀：重放只认 body 里的这个注释，不认标题/时间。 */
export const TASK_MARKER_PREFIX = 'flow:task='
export const TASK_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MARKER_RE = /<!--\s*flow:task=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*-->/

/** 规范化并校验 uuid；非法输入是调用方的 bug（不是远程错误）。 */
export function assertTaskUuid(uuid) {
  if (typeof uuid !== 'string' || TASK_UUID_RE.test(uuid) === false) {
    throw new RemoteError('invalid', 'pending uuid 必须是 36 位小写 UUID：' + JSON.stringify(uuid))
  }
  return uuid
}

/** 写进 issue body 的幂等标记（HTML 注释，渲染后不可见）。 */
export function taskMarker(uuid) {
  return '<!-- ' + TASK_MARKER_PREFIX + assertTaskUuid(uuid) + ' -->'
}

/** 从 body 里取回 uuid；没有标记返回 ''。 */
export function markerUuidOf(body) {
  const text = typeof body === 'string' ? body : ''
  const match = MARKER_RE.exec(text)
  return match === null ? '' : match[1]
}

/** body 是否声明了这条 uuid 的幂等标记。 */
export function bodyHasMarker(body, uuid) {
  return markerUuidOf(body) === uuid
}

// ------------------------------------------------------------ 远程定位与注册表

/**
 * 解析 git remote URL（https / ssh / scp 三种形态）成 {provider, owner, repo}。
 * provider 就是主机名（`github.com` → `github`）；解析不出来返回 null。
 */
export function parseRemoteUrl(url) {
  const text = typeof url === 'string' ? url.trim() : ''
  if (text === '') return null
  const match = /^(?:ssh:\/\/git@|git@|https?:\/\/)([^/:]+)[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(text)
  if (match === null) return null
  const host = match[1].toLowerCase()
  const owner = match[2]
  const repo = match[3]
  if (owner === '' || repo === '') return null
  return { provider: host === 'github.com' ? 'github' : host, owner, repo, url: text }
}

/**
 * 读 `git remote get-url origin`。`options.runGit` 可注入（测试不碰真 git）。
 * 没有 remote（或不是 git 仓）返回 `''`——这正是 `local` adapter 的判定依据。
 */
export function readOriginUrl(root, options = {}) {
  const runGit =
    options !== null && typeof options === 'object' && typeof options.runGit === 'function'
      ? options.runGit
      : (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  let result
  try {
    result = runGit(['remote', 'get-url', 'origin'])
  } catch {
    return ''
  }
  if (result === null || result === undefined || result.status !== 0) return ''
  return String(result.stdout ?? '').trim()
}

/** 远程定位投影：{provider, owner, repo} 或 null。 */
export function detectRemote(root, options = {}) {
  return parseRemoteUrl(readOriginUrl(root, options))
}

/** 适配器工厂注册表（provider 名 → factory）。实现文件自注册。 */
const REGISTRY = new Map()

export function registerAdapter(name, factory) {
  if (typeof name !== 'string' || name.trim() === '') throw new RemoteError('invalid', 'adapter 名必须是非空字符串')
  if (typeof factory !== 'function') throw new RemoteError('invalid', 'adapter factory 必须是函数')
  REGISTRY.set(name.trim(), factory)
  return name.trim()
}

export function adapterNames() {
  return [...REGISTRY.keys()].sort()
}

/** 按 provider 名建实现；未注册的名字是 unsupported（不是 io）。 */
export function createAdapter(name, config = {}) {
  const key = typeof name === 'string' ? name.trim() : ''
  const factory = REGISTRY.get(key)
  if (factory === undefined) {
    throw new RemoteError(
      'unsupported',
      '未知的远程适配器：' + JSON.stringify(name) + '（可用：' + (adapterNames().join(', ') || '无') + '）',
      { provider: key },
    )
  }
  return factory({ ...config, name: key })
}

/** 传进来的对象是不是一个 adapter（测试注入 fake 用）。 */
export function isAdapter(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.createIssue === 'function' &&
    typeof value.findIssue === 'function' &&
    typeof value.getIssue === 'function'
  )
}

/**
 * 选实现：显式 adapter 对象 > 显式 adapterName > 按 origin 主机推导（github → github，
 * 其余/无远程 → local）。owner/repo 优先取显式参数，其次从 origin URL 解析。
 */
export function createAdapterFor(root, options = {}) {
  if (isAdapter(options.adapter)) return options.adapter
  const info = detectRemote(root, options)
  const explicitName = typeof options.adapterName === 'string' ? options.adapterName.trim() : ''
  const name = explicitName !== '' && explicitName !== 'auto' ? explicitName : (info !== null && info.provider === 'github' ? 'github' : 'local')
  const owner = typeof options.owner === 'string' && options.owner.trim() !== '' ? options.owner.trim() : (info?.owner ?? '')
  const repo = typeof options.repo === 'string' && options.repo.trim() !== '' ? options.repo.trim() : (info?.repo ?? '')
  return createAdapter(name, { root, contract: options.contract, owner, repo, runner: options.runner, runGit: options.runGit })
}

/**
 * 远程模式开关（opt-in）：显式 `options.remote === true`，或项目契约写了
 * `tasks.source='remote'`。缺省 `json` —— 既有项目行为一字不变。
 */
export function remoteModeOf(contract, options = {}) {
  if (options !== null && typeof options === 'object' && options.remote === true) return true
  const source = contract !== null && typeof contract === 'object' && contract.tasks !== null && typeof contract.tasks === 'object' ? contract.tasks.source : undefined
  return typeof source === 'string' && source.trim() === 'remote'
}

/** 一个不存在的 uuid：给「只读连通性探针」用（收不到任何 issue 是正常结果）。 */
export const PROBE_UUID = '00000000-0000-4000-8000-000000000000'

/**
 * 连通性探针：能不能读到远程。断网抛 OfflineError，权限失败抛 auth——调用方据此
 * 决定「报需要联网」还是「报凭据要修」。
 */
export function pingAdapter(adapter) {
  if (adapter !== null && typeof adapter === 'object' && typeof adapter.ping === 'function') return adapter.ping()
  return adapter.findIssue({ uuid: PROBE_UUID })
}
