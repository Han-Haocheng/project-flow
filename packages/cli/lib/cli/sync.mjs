// `flow sync` 命令实现（M1 / T-20261129191458）。
//
// 只做两件事：把 pending 待提交缓冲里的请求推到远程 issue（`flow sync`），以及
// 不触网地报告缓冲规模（`flow sync --status`）。`--status` 在全局解析器里原本是
// 取值参数（exp/task 在用），bin 的 normalizeArgv 只在 `flow sync` 上把裸 `--status`
// 改写成内部开关名 `--sync-status`，所以这里读后者。
//
// 所有写都经 core：本文件不读写 JSON、不直接调 gh。

import { CliError, errOut, loadContractFor, out, readString, table } from './shared.mjs'
import { remote } from '../../../core/entry/backend.mjs'

/** `--repo <owner>/<repo>` 拆成 {owner, repo}；格式不对直接 usage 失败。 */
function repoPartsOf(flags) {
  const raw = readString(flags, 'repo')
  if (raw === undefined || raw.trim() === '') return {}
  const parts = raw.trim().split('/')
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
    throw new CliError('usage', '--repo 需要 <owner>/<repo> 形式：' + raw)
  }
  return { owner: parts[0], repo: parts[1] }
}

function optionsOf(flags) {
  return { adapterName: readString(flags, 'adapter'), ...repoPartsOf(flags) }
}

function printStatus(status) {
  if (status.count === 0) {
    out('待提交缓冲：0 条（没有等待同步的任务）')
    return
  }
  out(`待提交缓冲：${status.count} 条；最老一条 ${status.oldest.id} 已等待 ${status.oldest.ageText}`)
  out(
    table(
      ['ID', '等待', '尝试', '最后错误'],
      status.items.map((item) => [
        item.id,
        item.ageText,
        String(item.attempts),
        item.lastError === '' ? '-' : item.lastError.slice(0, 60),
      ]),
    ),
  )
}

function printSync(result) {
  if (result.scanned === 0) {
    out('待提交缓冲为空，无需同步')
    return
  }
  const suffix = result.dryRun ? '（dry-run，未写盘）' : ''
  out(`扫描 ${result.scanned} 条：新建 ${result.created}、已存在 ${result.existing}、失败 ${result.failed}、保留 ${result.kept}${suffix}`)
  for (const item of result.items) {
    if (item.action === 'create') out('  ✓ ' + item.id + '  新建 issue #' + String(item.number))
    else if (item.action === 'link') out('  = ' + item.id + '  已按幂等标记命中 #' + String(item.number) + '，只补链接')
    else out('  ✗ ' + item.id + '  ' + (item.error ?? '失败'))
  }
  if (result.failed > 0) {
    out('有失败项：离线项会在恢复网络后由 flow sync 继续；凭据/权限失败请先修好 gh 再重试（pending 不会丢）。')
  }
}

export async function cmdSync(ctx) {
  const contract = loadContractFor(ctx, ctx.root)
  const options = optionsOf(ctx.flags)
  if (ctx.flags['sync-status'] === true) {
    const status = remote.pendingStatusOf(ctx.root, contract)
    if (!ctx.json) printStatus(status)
    return status
  }
  const result = remote.syncPending(ctx.root, contract, { ...options, dryRun: ctx.flags['dry-run'] === true })
  /* 退出码按失败类别分：离线只是等网络（0），其余要人修（4）；--dry-run 恒 0。
     JSON 模式的判据是 data.failures + 退出码（信封仍只吐一行 JSON，不写 stderr）。 */
  const summary = remote.describeSyncFailures(result.failures)
  const fatal = result.dryRun !== true && summary.fatal > 0
  ctx.syncExitCode = fatal ? 4 : 0
  if (!ctx.json) {
    printSync(result)
    if (fatal) errOut(summary.total + ' 条待同步失败（原因：' + summary.text + '）')
  }
  return result
}
