// `flow remote` 命令面（M3 / T-20261201233719）：项目 ↔ 远程仓绑定。
//
// 三个动作，一个真源：`.agents/flow/remote.json`（core 的 remote/binding.mjs 读写，
// CLI 只做参数归一与输出，不碰 fs）。
//
// 绑定是**项目级**事实，不是每命令 opt-in：`task add` 默认按它走远程，`--local` 才降级。
// 本命令面只负责把这份事实建起来、看得到、删得掉。

import { CliError, collectWarnings, loadContractFor, out, readString } from './shared.mjs'
import { api } from '../../../core/entry/backend.mjs'

/** terminal 状态/阶段：统计「已链接 / 本地」时按用户口径排除 archived 与 cancelled 噪声。 */
const TERMINAL_STATUSES = new Set(['archived', 'cancelled'])

/**
 * 绑定相关的失败一律带 kind：invalid 是用法（exit 2），其余是 IO/环境（exit 4）。
 * 文案保留 core 的原始 message，不吞掉「探针失败/凭据」这类关键信息。
 */
function failureOf(error, action) {
  const kind = typeof error?.kind === 'string' ? error.kind : 'io'
  const message = error instanceof Error ? error.message : String(error)
  const prefix = action === '' ? '' : action + ' 失败（' + kind + '）：'
  if (kind === 'invalid') return new CliError('usage', prefix + message)
  return new CliError('io', prefix + message)
}

/**
 * 按卡上 `remote` 是否存在分两个计数（用户口径）：
 *   - linked：有合法 remote 编号的卡（内容在 issue）；
 *   - local：没有 remote 的卡（纯本地厚卡或 --local 降级）。
 * archived / cancelled 是噪声（历史归档 + 撤销），两项都不计，单独给 excluded。
 */
export function remoteCountsOf(records) {
  let linked = 0
  let local = 0
  let excluded = 0
  for (const record of Array.isArray(records) ? records : []) {
    if (TERMINAL_STATUSES.has(record?.status) || TERMINAL_STATUSES.has(record?.stage)) {
      excluded += 1
      continue
    }
    const number = Number(record?.remote?.number)
    if (Number.isInteger(number) && number > 0) linked += 1
    else local += 1
  }
  return { linked, local, excluded }
}

/** 一张远程卡的定位文本（`github owner/repo#N`）。 */
export function remoteLabelOf(binding) {
  if (binding === null || typeof binding !== 'object') return ''
  const where = [binding.owner, binding.repo].filter((part) => typeof part === 'string' && part !== '').join('/')
  return [binding.provider, where].filter((part) => part !== '').join(' ')
}

export async function cmdRemote(ctx, sub) {
  const { flags } = ctx
  const contract = loadContractFor(ctx, ctx.root)
  if (!sub) {
    throw new CliError('usage', '用法: flow remote bind [--repo o/r] [--adapter github|local] [--no-verify] [--labels a,b] | flow remote unbind | flow remote status')
  }

  if (sub === 'bind') {
    /* --labels a --labels b 与 --labels a,b 等价（repeat flag 里逐 token 收，逗号再拆）。 */
    const labels = (Array.isArray(ctx.labels) ? ctx.labels : []).flatMap((item) => String(item).split(','))
    let result
    try {
      result = api.remote.bindRemote(ctx.root, contract, {
        adapterName: readString(flags, 'adapter'),
        repo: readString(flags, 'repo'),
        labels,
        verify: flags['no-verify'] !== true,
      })
    } catch (error) {
      throw failureOf(error, 'remote bind')
    }
    if (typeof result.warning === 'string' && result.warning !== '') collectWarnings([result.warning])
    if (!ctx.json) {
      out('已绑定远程 ' + remoteLabelOf(result.binding) + ' → ' + result.path)
      out('  可达性：' + (result.verified ? '已探针通过' : '未验证（--no-verify，警告已记录）'))
      if (result.binding.labels.length > 0) out('  labels：' + result.binding.labels.join(', '))
    }
    return {
      bound: true,
      binding: result.binding,
      path: result.path,
      verified: result.verified,
      ...(typeof result.warning === 'string' && result.warning !== '' ? { warning: result.warning } : {}),
    }
  }

  if (sub === 'unbind') {
    let result
    try {
      result = api.remote.unbindRemote(ctx.root, contract)
    } catch (error) {
      throw failureOf(error, 'remote unbind')
    }
    if (!ctx.json) out(result.removed ? '已解除远程绑定（' + result.path + '）' : '没有绑定（无需解除）')
    return { bound: false, removed: result.removed, path: result.path }
  }

  if (sub === 'status') {
    let info
    try {
      info = api.remote.remoteBindingStatus(ctx.root, contract)
    } catch (error) {
      throw failureOf(error, 'remote status')
    }
    const tasks = remoteCountsOf(await api.tasks.listTasks(ctx.root, contract))
    if (!ctx.json) {
      if (info.error !== undefined) out('! 绑定文件读不出来：' + info.error)
      if (info.bound) {
        out('远程  ' + remoteLabelOf(info.binding) + '（已绑定，' + info.path + '）')
        out('  绑定于 ' + info.binding.boundAt + (info.binding.labels.length > 0 ? ' · labels ' + info.binding.labels.join(', ') : ''))
        out('  origin  ' + (info.origin === null ? '读不到（不在 git 仓或没有 origin）' : remoteLabelOf(info.origin)))
        if (info.matchesOrigin === false) out('  ! origin 与绑定不一致：绑定指向 ' + remoteLabelOf(info.binding))
      } else {
        out('远程  未绑定（任务只存本地）')
      }
      out('任务  已链接 ' + tasks.linked + ' / 本地 ' + tasks.local + '（排除 archived/cancelled ' + tasks.excluded + '）')
    }
    return {
      bound: info.bound,
      path: info.path,
      binding: info.binding,
      origin: info.origin,
      matchesOrigin: info.matchesOrigin,
      tasks,
      ...(info.error === undefined ? {} : { error: info.error }),
    }
  }

  throw new CliError('usage', 'remote 不支持子命令 ' + JSON.stringify(sub) + '（可用 bind|unbind|status）')
}
