// T-20261114212257-02：edit_unit —— 以单元为边界的编辑工具。
// 校验链：unitId 属于 path → path 属于调用者当前卡 scope.allow → 文件 hash → 每条改动落在单元行范围。

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { contract as backendContract, decisions as _decisions, tasks as ledgerTasks } from '../../core/lib/backend/api.mjs'
import { isPlainObject } from '../../core/lib/util.mjs'

const UNITS_REL = 'docs/units.json'

function rootOf(args, exec) {
  const requested = typeof args?.root === 'string' && args.root.trim() !== '' ? args.root : ''
  if (requested !== '') return path.resolve(requested)
  const session = exec !== null && exec !== undefined && exec.agent !== undefined ? exec.agent.session : undefined
  return path.resolve(session !== null && session !== undefined && typeof session.cwd === 'string' ? session.cwd : process.cwd())
}

function sessionOf(exec) {
  const agent = exec !== null && exec !== undefined ? exec.agent : undefined
  const id = isPlainObject(agent) && typeof agent.id === 'string' ? agent.id : ''
  return id
}

function normalizeRel(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function readUnits(root) {
  const file = path.join(root, UNITS_REL)
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error('edit_unit: 读不到 ' + UNITS_REL + '（先 flow unit verify 生成；新增单元用 flow unit add）：' + error.message)
  }
  const units = isPlainObject(parsed) && Array.isArray(parsed.units) ? parsed.units : []
  return units.filter((unit) => isPlainObject(unit) && typeof unit.id === 'string' && typeof unit.file === 'string')
}

function currentCard(root, contract, session) {
  let tasks
  try {
    tasks = ledgerTasks.listTasks(root, contract)
  } catch {
    return null
  }
  const live = (task) => task.status !== 'done' && task.status !== 'archived' && task.status !== 'cancelled'
  const byOwner = tasks.find((task) => isPlainObject(task) && live(task) && task.owner === session)
  if (byOwner !== undefined) return byOwner
  const byClaim = tasks.find((task) => isPlainObject(task) && live(task) && Array.isArray(task.checkpoints) && task.checkpoints.some(
    (point) => isPlainObject(point) && point.kind === 'claim' && point.session === session && (typeof point.closedAt !== 'string' || point.closedAt === ''),
  ))
  return byClaim ?? null
}

function pathAllowed(card, rel) {
  const allow = isPlainObject(card) && isPlainObject(card.scope) && Array.isArray(card.scope.allow) ? card.scope.allow : []
  for (const entry of allow) {
    if (typeof entry !== 'string' || entry.trim() === '') continue
    const scope = normalizeRel(entry)
    if (rel === scope) return true
    if (scope.endsWith('/') ? rel.startsWith(scope) : rel.startsWith(scope + '/')) return true
  }
  return false
}

function lineOfOffset(text, offset) {
  let line = 1
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === '\n') line += 1
  }
  return line
}

function unitAt(units, line) {
  for (const unit of units) {
    const range = isPlainObject(unit.range) ? unit.range : null
    if (range === null || Number.isInteger(range.from) === false || Number.isInteger(range.to) === false) continue
    if (line >= range.from && line <= range.to) return unit
  }
  return null
}

function hashOf(text) {
  return createHash('sha256').update(text).digest('hex')
}

export function buildEditUnitTool() {
  return {
    name: 'edit_unit',
    description: 'Edit one unit of a file atomically: unitId must belong to path, path must be inside the current card scope.allow, expectedRevision must match the file sha256, and every edit must stay inside the unit line range. On violation the whole edit is rejected with the offending line and owning unit.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the workspace' },
        unitId: { type: 'string', description: 'Unit id: <file>#<anchor>' },
        expectedRevision: { type: 'string', description: 'File sha256 (or its first 16 hex chars)' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
            required: ['oldText', 'newText'],
            additionalProperties: false,
          },
        },
        root: { type: 'string' },
      },
      required: ['path', 'unitId', 'expectedRevision', 'edits'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 30_000,
    output: {
      schema: { type: 'object' },
      render: (args, value) => [{
        type: 'text',
        text: value !== null && typeof value === 'object' && value.ok === true
          ? JSON.stringify(value)
          : 'edit_unit 失败：' + String(value !== null && typeof value === 'object' && value.error !== undefined ? value.error : ''),
      }],
    },
    async execute(args, exec) {
      try {
        const root = rootOf(args, exec)
        const rel = normalizeRel(args?.path)
        if (rel === '' || path.isAbsolute(rel) || rel.split('/').includes('..')) throw new Error('edit_unit: path must be a relative path inside the workspace')
        const units = readUnits(root)
        const unit = units.find((item) => item.id === args?.unitId)
        if (unit === undefined) {
          throw new Error('edit_unit: 单元不存在：' + String(args?.unitId) + '（先 flow unit list 查看；新增单元用 flow unit add）')
        }
        if (normalizeRel(unit.file) !== rel) {
          throw new Error('edit_unit: 单元 ' + unit.id + ' 属于 ' + unit.file + '，不能改 ' + rel)
        }
        const loaded = backendContract.loadContract(root)
        const session = sessionOf(exec)
        const card = session === '' ? null : currentCard(root, loaded.contract, session)
        if (card === null) throw new Error('edit_unit: 当前会话没有进行中的任务卡，无法校验 scope.allow')
        if (pathAllowed(card, rel) === false) {
          throw new Error('edit_unit: ' + rel + ' 不在当前卡 ' + card.id + ' 的 scope.allow 内')
        }
        const absolute = path.join(root, rel)
        let text
        try {
          text = fs.readFileSync(absolute, 'utf8')
        } catch (error) {
          throw new Error('edit_unit: 读不到文件 ' + rel + '：' + error.message)
        }
        const revision = hashOf(text)
        const expected = typeof args?.expectedRevision === 'string' ? args.expectedRevision.trim() : ''
        if (expected !== '' && expected !== revision && expected !== revision.slice(0, 16)) {
          throw new Error('edit_unit: 文件 hash 不匹配（expected ' + expected + '，actual ' + revision + '）；重新读取后再试')
        }
        const edits = Array.isArray(args?.edits) ? args.edits : []
        if (edits.length === 0) throw new Error('edit_unit: edits 不能为空')
        const range = isPlainObject(unit.range) ? unit.range : null
        if (range === null || Number.isInteger(range.from) === false || Number.isInteger(range.to) === false) {
          throw new Error('edit_unit: 单元 ' + unit.id + ' 没有有效 range')
        }
        const spans = []
        for (const edit of edits) {
          if (isPlainObject(edit) === false || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string' || edit.oldText === '') {
            throw new Error('edit_unit: 每条 edit 需要非空 oldText 与字符串 newText')
          }
          const start = text.indexOf(edit.oldText)
          if (start < 0) throw new Error('edit_unit: oldText 未命中（可能已被改动）：' + edit.oldText.slice(0, 60))
          if (text.indexOf(edit.oldText, start + 1) >= 0) throw new Error('edit_unit: oldText 命中多次，拒绝歧义：' + edit.oldText.slice(0, 60))
          const end = start + edit.oldText.length
          const fromLine = lineOfOffset(text, start)
          const toLine = lineOfOffset(text, Math.max(start, end - 1))
          if (fromLine < range.from || toLine > range.to) {
            const owner = unitAt(units.filter((item) => normalizeRel(item.file) === rel), fromLine)
            throw new Error(
              'edit_unit: 改动越界（行 ' + fromLine + '..' + toLine + '，单元 ' + unit.id + ' 范围 ' + range.from + '..' + range.to +
                '）；该行属于 ' + (owner === null ? '单元外区域（先 flow unit add）' : owner.id) + '，整笔拒绝',
            )
          }
          spans.push({ start, end, text: edit.newText })
        }
        spans.sort((left, right) => left.start - right.start)
        for (let index = 1; index < spans.length; index += 1) {
          if (spans[index].start < spans[index - 1].end) throw new Error('edit_unit: 多条 edits 位置重叠，整笔拒绝')
        }
        let next = ''
        let cursor = 0
        for (const span of spans) {
          next += text.slice(cursor, span.start) + span.text
          cursor = span.end
        }
        next += text.slice(cursor)
        const temp = absolute + '.edit-unit-' + process.pid
        fs.writeFileSync(temp, next, 'utf8')
        fs.renameSync(temp, absolute)
        return { ok: true, path: rel, unitId: unit.id, revision: hashOf(next), previousRevision: revision, applied: spans.length }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
