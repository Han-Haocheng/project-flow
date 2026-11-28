// T-20261116：simple 三命令的插件工具面（无 bash 的 pf-lead 也能建卡/收口）。
// 返回形状与 CLI --json 的 data 同构，避免两套契约。
import path from 'node:path'

import { createCard, doneCard, listCards, modeOf } from '../../core/lib/simple/cards.mjs'
import { isPlainObject } from '../../core/lib/util.mjs'

function rootOf(args, exec) {
  const session = exec !== null && exec !== undefined && exec.agent !== undefined ? exec.agent.session : undefined
  const base = path.resolve(session !== null && session !== undefined && typeof session.cwd === 'string' ? session.cwd : process.cwd())
  const requested = isPlainObject(args) && typeof args.root === 'string' && args.root.trim() !== '' ? args.root : ''
  if (requested === '') return base
  const resolved = path.resolve(base, requested)
  const rel = path.relative(base, resolved)
  /* P0-1b：工具 root 只允许会话 cwd 或其子目录，不能指向别的项目仓库。 */
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('flow_* 工具：root 必须是会话工作目录或其子目录（拒绝越界：' + resolved + '）')
  return resolved
}

function ensureSimple(root, name) {
  if (modeOf(root) !== 'simple') {
    throw new Error(name + ' 只在 mode=simple 下可用；full 模式请用 flow_task 系列（切换：flow mode simple）')
  }
}

function render(name, value) {
  const ok = value !== null && typeof value === 'object' && value.ok === false ? false : true
  const text = ok
    ? name + ' — ' + JSON.stringify(value)
    : name + ' 失败：' + String(value?.error?.message ?? value?.error ?? '')
  return [{ type: 'text', text }]
}

export function buildFlowNewTool() {
  return {
    name: 'flow_new',
    description: 'mode=simple：建一张卡（.agents/cards/<id>.md）并创建分支与 worktree。无 bash/run_code 的主会话用它代替 flow new。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '卡标题' },
        goal: { type: 'string' },
        acceptance: { type: 'string' },
        root: { type: 'string' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 60_000,
    output: { schema: { type: 'object' }, render: (args, value) => render('flow_new', value) },
    async execute(args, exec) {
      const root = rootOf(args, exec)
      ensureSimple(root, 'flow_new')
      return createCard(root, { title: String(args?.title ?? ''), goal: args?.goal ?? '', acceptance: args?.acceptance ?? '' })
    },
  }
}

export function buildFlowDoneTool() {
  return {
    name: 'flow_done',
    description: 'mode=simple：rebase main → 固定 node --test test/ → git merge --no-ff → 写回 sha → 删 worktree。不接受任意 shell 命令；成功返回 before/sha/state；失败主线不变。confirm 必须为 true（它会真的合并）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        keep: { type: 'boolean' },
        confirm: { type: 'boolean', description: '必须显式 true：确认允许 rebase+测试+合并' },
        root: { type: 'string' },
      },
      required: ['id', 'confirm'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 600_000,
    output: { schema: { type: 'object' }, render: (args, value) => render('flow_done', value) },
    async execute(args, exec) {
      if (args?.confirm !== true) throw new Error('flow_done: 需要 confirm=true（会 rebase+测试+merge 到主分支）')
      const root = rootOf(args, exec)
      ensureSimple(root, 'flow_done')
      /* P0-1a/c：工具面固定默认测试命令，不接受 testCmd/forceUnlock；CLI 仍保留这俩参数。 */
      return doneCard(root, String(args?.id ?? ''), { keep: args?.keep === true })
    },
  }
}

export function buildFlowListTool() {
  return {
    name: 'flow_list',
    description: 'mode=simple：列卡（id/state/sha/merged_at/worktree），返回 {cards:[...]}；state 由 git 推导：active/pending-merge/done。',
    parameters: {
      type: 'object',
      properties: { root: { type: 'string' } },
      required: [],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 30_000,
    output: { schema: { type: 'object' }, render: (args, value) => render('flow_list', value) },
    async execute(args, exec) {
      return { cards: listCards(rootOf(args, exec)) }
    },
  }
}
