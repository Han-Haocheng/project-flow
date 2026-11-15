// project-flow — flow worktree new|list|merge|remove（T-20261113153750）。
//
// 单一合流点：只有 Lead 在主工作区执行 merge；各线只在 line/<name> 上提交。
// 台账（.agents/**）永远在主树，本命令只写主树的 worktrees.json 清单。

import { CliError, out, readString, requireString } from './shared.mjs'
import { listWorktrees, mergeWorktree, newWorktree, removeWorktree, WORKTREE_STATUSES } from '../worktree.mjs'

function humanNew(record) {
  out('已建线 ' + record.name + '：' + record.path)
  out('  分支：' + record.branch + '（base ' + String(record.base).slice(0, 12) + '）')
  if (record.card !== '') out('  关联卡：' + record.card)
  out('  台账仍在主树：.agents/flow（树内不要跑 flow task/decision 写操作）')
  out('  合流：在主工作区运行 flow worktree merge ' + record.name)
}

function humanList(items) {
  if (items.length === 0) {
    out('（没有登记的工作线）')
    return
  }
  for (const item of items) {
    out(item.name + '  ' + item.status + (item.present ? '' : '（目录缺失）') + (item.dirty ? '（有未提交改动）' : ''))
    out('  分支 ' + item.branch + ' · ahead ' + item.ahead + ' · ' + item.path)
    if (item.card !== '') out('  卡 ' + item.card)
  }
}

export async function cmdWorktree(ctx, sub) {
  const { flags } = ctx
  const root = ctx.root
  if (sub === 'new') {
    const name = requireString(flags, 'name', '用法: flow worktree new <name> [--card T-xxx] [--base <rev>]')
    const record = newWorktree(root, {
      name,
      card: readString(flags, 'card') ?? '',
      base: readString(flags, 'base') ?? '',
    })
    if (!ctx.json) humanNew(record)
    return record
  }
  if (sub === 'list') {
    const items = listWorktrees(root)
    if (!ctx.json) humanList(items)
    return items
  }
  if (sub === 'merge') {
    const name = requireString(flags, 'name', '用法: flow worktree merge <name> [--skip-gates] [--message <msg>]')
    const record = mergeWorktree(root, {
      name,
      skipGates: flags['skip-gates'] === true,
      message: readString(flags, 'message') ?? '',
    })
    if (!ctx.json) {
      out('已合流 ' + record.name + ' → ' + record.branch + '（--no-ff）')
      out('  merge commit：' + String(record.merge_commit).slice(0, 12) + ' · ahead ' + record.ahead)
      for (const gate of record.gates) out('  门禁 ' + gate.label + '：' + (gate.code === 0 ? '通过' : '失败（' + gate.code + '）'))
      out('  分支与 worktree 保留为证据；清理：flow worktree remove ' + record.name + ' --delete-branch')
    }
    return record
  }
  if (sub === 'remove') {
    const name = requireString(flags, 'name', '用法: flow worktree remove <name> [--force] [--delete-branch]')
    const record = removeWorktree(root, {
      name,
      force: flags.force === true,
      deleteBranch: flags['delete-branch'] === true,
    })
    if (!ctx.json) {
      if (record.alreadyRemoved === true) out('已登记为 removed，无需重复删除：' + name)
      else out('已删除线 ' + name + (record.branchDeleted ? '（分支也删除）' : '（分支保留）'))
    }
    return record
  }
  throw new CliError('usage', '用法: flow worktree <new|list|merge|remove>（statuses: ' + WORKTREE_STATUSES.join('|') + '）')
}
