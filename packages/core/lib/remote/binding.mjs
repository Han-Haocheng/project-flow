/**
 * 项目 ↔ 远程仓绑定（M3 / T-20261201233719）。
 *
 * 「这个项目连到哪个仓」以前没有概念：`task add --remote` 是每命令 opt-in，实际没人用。
 * 本模块把它落成一份**项目级绑定**：`.agents/flow/remote.json`（gitignore 内，不进 git），
 * 结构 `{schema, provider, owner, repo, labels[], boundAt}`。
 *
 * 三条纪律：
 *   1. 推导只认一处：origin 解析复用 `adapter.mjs` 的 `detectRemote`（支持
 *      `git@github.com:o/r.git` 与 `https://github.com/o/r.git`），不在 CLI 里另写一套；
 *   2. 绑定前先证明能连上（`pingAdapter`）：探针失败不落文件；只有显式 `--no-verify`
 *      才强制绑定，并由调用方打印警告——**静默绑定一个连不上的仓**是最坏的默认；
 *   3. 写盘只经 store 锁 + 原子写（与台账其余文件同一路径），不手写 JSON。
 *
 * provider 只登记 `github` / `local`（注册表里只有这两家实现）：origin 是 github 记 github，
 * 其余（含无 remote）记 local——local 是「本地就是远端」的伪 issue 实现，正好用来在没有远程仓
 * 的项目里把同一条路径跑通。
 */

import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join, relative } from 'node:path'

import { writeJsonAtomic } from '../atomic.mjs'
import { storePaths, withLock } from '../store/contract.mjs'
import { formatIso, isPlainObject } from '../util.mjs'
import { RemoteError, asRemoteError, createAdapterFor, detectRemote, pingAdapter } from './adapter.mjs'

/** 绑定文件名（与 flow.json / worktrees.json 同在 `.agents/flow/` 下，被 .gitignore 覆盖）。 */
export const REMOTE_BINDING_FILE = 'remote.json'
/** 绑定文件 schema（不是 CLI 契约版本）。 */
export const REMOTE_BINDING_SCHEMA = 1
/** 可绑定的 provider（适配器注册表里的实现名）。 */
export const REMOTE_BINDING_PROVIDERS = Object.freeze(['github', 'local'])
/** 无远程仓时 local 适配器的默认坐标（与 local.mjs 的默认一致，用于绑定记录）。 */
export const REMOTE_LOCAL_OWNER = 'local'
export const REMOTE_LOCAL_REPO = 'local-issues'

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** labels 归一：去空、去重、保持顺序；非数组视为空。 */
function labelsOf(value) {
  if (Array.isArray(value) === false) return []
  const out = []
  for (const item of value) {
    const text = textOf(item)
    if (text === '' || out.includes(text)) continue
    out.push(text)
  }
  return out
}

/** `--repo <owner>/<repo>`：恰好两段且都非空；其余是用法/配置错误。 */
function splitRepo(value) {
  const text = textOf(value)
  if (text === '') return null
  const parts = text.split('/')
  if (parts.length !== 2 || textOf(parts[0]) === '' || textOf(parts[1]) === '') {
    throw new RemoteError('invalid', '--repo 需要 <owner>/<repo> 形式：' + JSON.stringify(value))
  }
  return { owner: parts[0].trim(), repo: parts[1].trim() }
}

/** 绑定的绝对路径（store 根由契约决定，不硬编码 .agents/flow）。 */
export function remoteBindingPath(root, contract) {
  return join(storePaths(root, contract).store, REMOTE_BINDING_FILE)
}

/** 校验并归一一份绑定记录；boundAt/schema 缺省补齐。 */
export function normalizeRemoteBinding(input) {
  if (isPlainObject(input) === false) {
    throw new RemoteError('invalid', 'remote binding 必须是对象')
  }
  const provider = textOf(input.provider) || 'local'
  if (REMOTE_BINDING_PROVIDERS.includes(provider) === false) {
    throw new RemoteError('invalid', 'provider 只接受 ' + REMOTE_BINDING_PROVIDERS.join('|') + '：' + JSON.stringify(input.provider))
  }
  const owner = textOf(input.owner)
  if (owner === '') throw new RemoteError('invalid', 'remote binding 缺少 owner')
  const repo = textOf(input.repo)
  if (repo === '') throw new RemoteError('invalid', 'remote binding 缺少 repo')
  return {
    schema: Number.isInteger(input.schema) ? input.schema : REMOTE_BINDING_SCHEMA,
    provider,
    owner,
    repo,
    labels: labelsOf(input.labels),
    boundAt: textOf(input.boundAt) || formatIso(),
  }
}

/** 读绑定；没有文件返回 null，文件坏了抛 invalid（不把坏文件当「未绑定」）。 */
export function readRemoteBinding(root, contract) {
  const file = remoteBindingPath(root, contract)
  if (existsSync(file) === false) return null
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new RemoteError('invalid', 'remote.json 读不出来：' + error.message)
  }
  try {
    return normalizeRemoteBinding(raw)
  } catch (error) {
    throw new RemoteError('invalid', 'remote.json 结构非法：' + error.message)
  }
}

/** 写绑定（store 锁 + 原子写），返回绑定与项目内相对路径。 */
export function writeRemoteBinding(root, contract, binding) {
  const normalized = normalizeRemoteBinding(binding)
  const store = withLock(root, contract, (paths) => {
    writeJsonAtomic(join(paths.store, REMOTE_BINDING_FILE), normalized)
    return paths.store
  })
  return { binding: normalized, path: relative(root, join(store, REMOTE_BINDING_FILE)) }
}

/**
 * `flow remote bind` 的实现。
 *
 * 推导优先级：`--adapter` > origin 的 provider（github → github，其余 → local）；
 * owner/repo 优先 `--repo`，其次 origin，最后 local 默认坐标。
 *
 * @param {string} root
 * @param {object} contract
 * @param {{adapterName?: string, repo?: string, labels?: string[], verify?: boolean}} [options]
 * @returns {{binding: object, path: string, origin: object|null, verified: boolean, warning?: string}}
 */
export function bindRemote(root, contract, options = {}) {
  const origin = detectRemote(root, options)
  const explicitAdapter = textOf(options.adapterName)
  const adapterName = explicitAdapter !== '' && explicitAdapter !== 'auto' ? explicitAdapter : ''
  if (adapterName !== '' && REMOTE_BINDING_PROVIDERS.includes(adapterName) === false) {
    throw new RemoteError('invalid', '--adapter 只接受 ' + REMOTE_BINDING_PROVIDERS.join('|') + '：' + JSON.stringify(options.adapterName))
  }
  const provider = adapterName !== '' ? adapterName : origin !== null && origin.provider === 'github' ? 'github' : 'local'
  const overrideRepo = splitRepo(options.repo)
  let owner = ''
  let repo = ''
  if (overrideRepo !== null) {
    owner = overrideRepo.owner
    repo = overrideRepo.repo
  } else if (origin !== null) {
    owner = origin.owner
    repo = origin.repo
  } else if (provider === 'local') {
    owner = REMOTE_LOCAL_OWNER
    repo = REMOTE_LOCAL_REPO
  } else {
    throw new RemoteError('invalid', '推导不出 owner/repo：origin 不是可解析的远程地址；用 --repo <owner>/<repo> 指定')
  }

  let verified = false
  let warning = ''
  if (options.verify === false) {
    warning = '未验证远程可达性（--no-verify）：绑定已写入，但没有确认能连上。'
  } else {
    let adapter
    try {
      adapter = createAdapterFor(root, { contract, adapterName: provider, owner, repo })
    } catch (error) {
      throw asRemoteError(error, { provider })
    }
    try {
      pingAdapter(adapter)
    } catch (error) {
      const remote = asRemoteError(error, { provider })
      throw new RemoteError(
        remote.kind,
        '远程可达性探针失败（' + remote.kind + '）：' + remote.message +
          '；没有写绑定。确认网络/凭据后重试，或用 --no-verify 强制绑定（会打印警告）。',
        { provider },
      )
    }
    verified = true
  }

  const written = writeRemoteBinding(root, contract, {
    schema: REMOTE_BINDING_SCHEMA,
    provider,
    owner,
    repo,
    labels: labelsOf(options.labels),
    boundAt: formatIso(),
  })
  return {
    binding: written.binding,
    path: written.path,
    origin,
    verified,
    ...(warning === '' ? {} : { warning }),
  }
}

/** `flow remote unbind`：没有绑定不算错误（removed=false）。 */
export function unbindRemote(root, contract) {
  const file = remoteBindingPath(root, contract)
  if (existsSync(file) === false) return { removed: false, path: relative(root, file) }
  withLock(root, contract, () => {
    try {
      unlinkSync(file)
    } catch (error) {
      throw new RemoteError('io', '删除 remote.json 失败：' + error.message)
    }
    return null
  })
  return { removed: true, path: relative(root, file) }
}

/**
 * 只读投影：绑定 + 当前 origin + 两者是否一致。
 *
 * `matchesOrigin` 为 `null` 表示**判不出**（未绑定，或 origin 读不出来）——不把「判不出」
 * 当成「一致」，doctor 只对 `=== false` 报警。
 */
export function remoteBindingStatus(root, contract) {
  let binding = null
  let error
  try {
    binding = readRemoteBinding(root, contract)
  } catch (failure) {
    error = failure.message
  }
  let origin = null
  try {
    origin = detectRemote(root, {})
  } catch {
    origin = null
  }
  let matchesOrigin = null
  if (binding !== null && origin !== null) {
    matchesOrigin =
      binding.owner === origin.owner &&
      binding.repo === origin.repo &&
      (binding.provider === 'local' || binding.provider === origin.provider)
  }
  const file = remoteBindingPath(root, contract)
  return {
    bound: binding !== null,
    path: relative(root, file),
    binding,
    origin,
    matchesOrigin,
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * 把「显式参数」与「项目绑定」合并成 adapter 选项：显式优先，其余取绑定。
 *
 * 没有任何绑定时原样返回显式参数（`undefined` 表示「按 origin 推导」，与既有行为一致）。
 */
export function resolveRemoteOptions(root, contract, options = {}) {
  const explicit = {
    adapterName: textOf(options.adapterName),
    owner: textOf(options.owner),
    repo: textOf(options.repo),
    labels: labelsOf(options.labels),
  }
  let binding = null
  try {
    binding = readRemoteBinding(root, contract)
  } catch {
    binding = null
  }
  if (binding === null) {
    return {
      adapterName: explicit.adapterName === '' ? undefined : explicit.adapterName,
      owner: explicit.owner === '' ? undefined : explicit.owner,
      repo: explicit.repo === '' ? undefined : explicit.repo,
      labels: explicit.labels,
    }
  }
  return {
    adapterName: explicit.adapterName === '' ? binding.provider : explicit.adapterName,
    owner: explicit.owner === '' ? binding.owner : explicit.owner,
    repo: explicit.repo === '' ? binding.repo : explicit.repo,
    labels: explicit.labels.length > 0 ? explicit.labels : binding.labels,
  }
}
