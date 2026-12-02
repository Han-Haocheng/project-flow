// project-flow — flow worktree new|list|merge|remove|gc（T-20261113153750 / T-20261115195135-02）。
//
// 单一合流点：只有 Lead 在主工作区执行 merge；各线只在 line/<name> 上提交。
// 台账（.agents/**）永远在主树，本命令只写主树的 worktrees.json 清单。
//
// T-20261115195135-02 收尾：
//   - `list --stale` 只列「卡已 done 但树还活」的线，并标出有未合流提交的线；
//   - `gc [--dry-run]` 回收已合流线 / 卡全部 done 的线（跳过 dirty 与 ahead>0）；
//   - 卡状态由 CLI 从台账读出后传入核心模块（lib/worktree.mjs 不 import core）。

import { CliError, loadContractFor, out, printListFooter, readString, requireString, sliceForHuman } from './shared.mjs'
import { tasks as backendTasks } from '../../../core/entry/backend.mjs'
import {
  adoptLine,
  dropLineRecord,
  gcWorktrees,
  listStaleWorktrees,
  listWorktrees,
  mergeWorktree,
  newWorktree,
  removeWorktree,
  setWorktreeNaming,
  WORKTREE_STATUSES,
} from '../../../core/entry/dispatch.mjs'

function humanNew(record) {
  out('已建线 ' + record.name + '：' + record.path)
  out('  分支：' + record.branch + '（base ' + String(record.base).slice(0, 12) + '）')
  if (record.card !== '') out('  关联卡：' + record.card)
  out('  台账仍在主树：.agents/flow（树内不要跑 flow task/decision 写操作）')
  out('  合流：在主工作区运行 flow worktree merge ' + record.name)
}

/** T-20261128085512：adopt 的文本输出（幂等分支与首次登记分开说）。 */
function humanAdopt(record, card) {
  if (record.alreadyRegistered === true) {
    out('已登记，未重复追加：' + record.name + '（分支 ' + record.branch + '）')
    out('  base ' + String(record.base).slice(0, 12) + (record.updated === true ? '（已更新）' : '（未变化）'))
    out('  卡 ' + card + ' 的 source.line 已对齐')
    return
  }
  out('已登记线 ' + record.name + '：' + record.branch)
  out('  卡：' + record.card + ' · base ' + String(record.base).slice(0, 12))
  out('  路径：' + record.path + '（尚未创建工作树时，派工会自动挂回）')
  out('  台账仍在主树：.agents/flow/worktrees.json')
}

/** 卡的终态口径与 tasks 投影一致：stage 或兼容 status 任一为 done/archived。
 *  **cancelled 不算完成**：取消的卡不自动回收（卡 notes「done 后回收」），
 *  要丢弃就显式 `flow worktree remove --force --delete-branch`。 */
function isDoneTask(record) {
  if (record === null || typeof record !== 'object') return false
  return record.stage === 'done' || record.stage === 'archived' || record.status === 'done' || record.status === 'archived'
}

/** CLI 侧读台账，把卡 id → 是否终态；读不到台账时返回空表（gc/list 仍可用）。 */
function cardStatesFor(ctx) {
  try {
    const contract = loadContractFor(ctx, ctx.root)
    const states = {}
    for (const record of backendTasks.listTasks(ctx.root, contract)) {
      if (record !== null && typeof record === 'object' && typeof record.id === 'string') {
        states[record.id] = isDoneTask(record)
      }
    }
    return states
  } catch {
    return {}
  }
}

function humanItem(item) {
  const flags = [
    item.present ? '' : '目录缺失',
    item.dirty ? '有未提交改动' : '',
    item.unmerged === true ? '有未合流提交' : '',
  ].filter((text) => text !== '')
  out(
    item.name + '  ' + item.status +
      '  分支 ' + item.branch + ' · ahead ' + item.ahead + ' · ' + item.path +
      (Array.isArray(item.cards) && item.cards.length > 0 ? ' · 卡 ' + item.cards.join('、') : '') +
      (flags.length > 0 ? '（' + flags.join('；') + '）' : ''),
  )
}

function humanList(items, flags = {}) {
  if (items.length === 0) {
    out('（没有登记的工作线）')
    return
  }
  const { shown, total } = sliceForHuman(items, flags)
  for (const item of shown) humanItem(item)
  printListFooter(total, shown.length)
}

function humanStale(items, flags = {}) {
  if (items.length === 0) {
    out('（没有待回收的线：卡已 done 的线都已被清理或不可见）')
    return
  }
  const { shown, total } = sliceForHuman(items, flags)
  for (const item of shown) humanItem(item)
  out('共 ' + total + ' 条待回收线；回收：flow worktree gc（先看清单用 --dry-run）')
}

const SKIP_ZH = Object.freeze({
  removed: '已登记 removed',
  absent: '目录缺失',
  unmerged: '有未合流提交（ahead>0）',
  dirty: '有未提交改动',
  'card-open': '关联卡未 done',
  'no-card': '未关联卡',
  status: '状态不可回收',
  'remove-failed': '删除失败',
})

function humanGc(result) {
  if (result.dryRun === true) {
    if (result.candidates.length === 0) {
      out('（没有待清理的树）')
      return
    }
    out('待清理 ' + result.candidates.length + ' 条（--dry-run，未改动任何文件）：')
    const reasonZh = Object.freeze({
      merged: '（已合流）',
      'card-done': '（卡已 done）',
      'directory-missing': '（目录缺失，只收登记）',
    })
    for (const item of result.candidates) {
      out('  ' + item.name + '  ' + item.status + (reasonZh[item.reason] ?? '') + ' · ' + item.path)
    }
    return
  }
  if (result.cleaned.length === 0) out('（没有可清理的树）')
  else {
    out('已清理 ' + result.cleaned.length + ' 条：')
    for (const item of result.cleaned) {
      const note = item.reason === 'directory-missing' ? ' · 目录缺失，只收登记' : ''
      out('  ' + item.name + '（' + item.status + note + '）')
    }
  }
  const skipped = result.skipped.filter((item) => item.reason !== 'removed')
  if (skipped.length > 0) {
    out('跳过 ' + skipped.length + ' 条：')
    for (const item of skipped) out('  ' + item.name + '：' + (SKIP_ZH[item.reason] ?? item.reason))
  }
}

export async function cmdWorktree(ctx, sub) {
  const { flags } = ctx
  const root = ctx.root
  if (sub === 'new') {
    /* M4（T-20261202131547）：线名**从卡派生**，不再要求卡里存 source.line。
       薄卡（远程投影）本地没有 source.line，命名就按卡号现场推导（line/<T-id 小写>）；
       厚卡照旧用 <name>（或显式 --name），行为一字不变。 */
    const card = readString(flags, 'card') ?? ''
    const raw = readString(flags, 'name')
    const name = raw !== undefined && raw.trim() !== '' ? raw.trim() : card.trim() !== '' ? card.trim().toLowerCase() : ''
    if (name === '') {
      throw new CliError('usage', '用法: flow worktree new <name> [--card T-xxx] [--base <rev>]（给了 --card 时 <name> 可省略，按卡号派生线名）')
    }
    const record = newWorktree(root, {
      name,
      card,
      base: readString(flags, 'base') ?? '',
    })
    if (!ctx.json) humanNew(record)
    return record
  }
  if (sub === 'adopt') {
    /* T-20261128085512：把已存在但未登记的线登记进 worktrees.json，并给卡补 source.line。
       位置参数 <branch> 由 main 归一到 flags.name（worktree 通用归一，packages/cli/bin/flow.mjs）。 */
    const branch = requireString(flags, 'name', '用法: flow worktree adopt <branch> --card <T-id> [--base <rev>]')
    const card = requireString(flags, 'card', 'flow worktree adopt 需要 --card <T-id>（这条线绑定到哪张卡）')
    const contract = loadContractFor(ctx, ctx.root)
    let task = null
    try {
      task = backendTasks.getTask(ctx.root, contract, card)
    } catch {
      task = null
    }
    if (task === null || task === undefined) throw new CliError('not-found', '卡不存在：' + card)
    const record = adoptLine(ctx.root, { branch, card, base: readString(flags, 'base') ?? '' })
    /* M4：薄卡不存 source.line（本地结构归厚卡）——线名从卡号派生，线↔卡关联只留 worktrees.json。
       写 source.line 会让薄卡多一份「本地流程事实」，与「内容归 issue、薄卡只存派生输入」冲突。 */
    if (task !== null && task !== undefined && task.projectedFrom === 'remote') {
      if (!ctx.json) out('薄卡（远程投影）不写 source.line：线名按卡号派生，关联只记 worktrees.json')
      humanAdopt(record, card)
      return record
    }
    const records = await import('../../../core/entry/records.mjs')
    try {
      records.bindTaskLine(ctx.root, contract, card, { branch: record.branch, base: record.base })
    } catch (error) {
      /* 补偿：卡没绑上就撤销刚登记的记录（已登记的老记录保持原样）。 */
      if (record.adopted === true) {
        try {
          dropLineRecord(ctx.root, { name: record.name, branch: record.branch })
        } catch {
          /* 保留现场：回滚失败比丢证据好，错误照抛 */
        }
      }
      throw new CliError(error?.code ?? 'io', '给卡补 source.line 失败：' + (error?.message ?? String(error)))
    }
    if (!ctx.json) humanAdopt(record, card)
    return record
  }
  if (sub === 'config') {
    const naming = readString(flags, 'naming')
    if (naming === undefined) throw new CliError('usage', '用法: flow worktree config --naming task|scope')
    const result = setWorktreeNaming(root, naming)
    if (!ctx.json) out('已设置线命名：' + result.naming + '（默认 task = 一卡一树；scope = role-scope 共线）')
    return result
  }
  if (sub === 'list') {
    if (flags.stale === true) {
      const items = listStaleWorktrees(root, { cardStates: cardStatesFor(ctx) })
      if (!ctx.json) humanStale(items, ctx.flags)
      return items
    }
    const items = listWorktrees(root)
    if (!ctx.json) humanList(items, ctx.flags)
    return items
  }
  if (sub === 'gc') {
    const record = gcWorktrees(root, {
      dryRun: flags['dry-run'] === true,
      cardStates: cardStatesFor(ctx),
    })
    if (!ctx.json) humanGc(record)
    return record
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
      out('  分支与 worktree 保留为证据；清理：flow worktree gc（或 remove ' + record.name + ' --delete-branch）')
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
  throw new CliError('usage', '用法: flow worktree <new|list|merge|remove|gc>（statuses: ' + WORKTREE_STATUSES.join('|') + '）')
}
