// T-20261116：simple 三命令的插件工具面（无 bash 的 pf-lead 也能建卡/收口）。
// 返回形状与 CLI --json 的 data 同构，避免两套契约。
import path from 'node:path'

import { createCard, doneCard, listCards, modeOf } from '../simple/cards.mjs'
import { isPlainObject } from '../util.mjs'

function rootOf(args, exec) {
  const requested = isPlainObject(args) && typeof args.root === 'string' && args.root.trim() !== '' ? args.root : ''
  if (requested !== '') return path.resolve(requested)
  const session = exec !== null && exec !== undefined && exec.agent !== undefined ? exec.agent.session : undefined
  return path.resolve(session !== null && session !== undefined && typeof session.cwd === 'string' ? session.cwd : process.cwd())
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
    description: 'mode=simple：rebase main → 跑测试 → git merge --no-ff → 写回 sha → 删 worktree。成功返回 before/sha/state；失败主线不变。confirm 必须为 true（它会真的合并）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        testCmd: { type: 'string' },
        keep: { type: 'boolean' },
        forceUnlock: { type: 'boolean' },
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
      return doneCard(root, String(args?.id ?? ''), { testCmd: args?.testCmd, keep: args?.keep === true, forceUnlock: args?.forceUnlock === true })
    },
  }
}

export function buildFlowListTool() {
  return {
    name: 'flow_list',
    description: 'mode=simple：列卡（id/state/sha/merged_at/worktree），state 由 git 推导：active/pending-merge/done。',
    parameters: {
      type: 'object',
      properties: { root: { type: 'string' } },
      required: [],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 30_000,
    output: { schema: { type: 'array' }, render: (args, value) => render('flow_list', value) },
    async execute(args, exec) {
      return listCards(rootOf(args, exec))
    },
  }
}
