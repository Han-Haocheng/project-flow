// mode=simple：三个命令 flow new / done / list。
import { CliError, out, readString, table } from './shared.mjs'
import { createCard, doneCard, listCards } from '../../../core/entry/dispatch.mjs'

export async function cmdNew(ctx, sub) {
  const title = sub
  if (typeof title !== 'string' || title.trim() === '') throw new CliError('usage', '用法: flow new <title> [--goal <text>] [--acceptance <text>]')
  const card = createCard(ctx.root, { title, goal: readString(ctx.flags, 'goal') ?? '', acceptance: readString(ctx.flags, 'acceptance') ?? '' })
  if (!ctx.json) {
    out('已建卡 ' + card.id + '：' + card.title)
    out('  worktree：' + card.worktree)
    out('  分支：' + card.branch)
    out('  下一步：cd 到 worktree 干活并提交，然后 flow done ' + card.id)
  }
  return card
}

export async function cmdDone(ctx, sub) {
  const id = sub
  if (typeof id !== 'string' || id.trim() === '') throw new CliError('usage', '用法: flow done <id> [--test-cmd <cmd>] [--keep]')
  const card = doneCard(ctx.root, id, { testCmd: readString(ctx.flags, 'test-cmd'), keep: ctx.flags.keep === true, forceUnlock: ctx.flags['force-unlock'] === true })
  if (!ctx.json) {
    out('已完成 ' + id + '：merge ' + String(card.sha).slice(0, 12))
    out('  测试：通过；diff --check：干净')
  }
  return card
}

export async function cmdList(ctx, sub) {
  const cards = listCards(ctx.root)
  if (!ctx.json) {
    out(table(['id', '状态', '标题'], cards.map((card) => [card.id, card.state, card.title])))
  }
  return cards
}
