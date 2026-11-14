// 单元命令（T-20261114212257）：只读查看与校验；派生结果写 docs/units.json。

import { CliError, out, readString, requireString, table } from './shared.mjs'
import { UNITS_REL, deriveUnits, writeUnits } from '../units/derive.mjs'

function fmtRange(range) {
  return range === null ? '-' : range.from + '..' + range.to
}

export async function cmdUnit(ctx, sub) {
  const flags = ctx.flags
  if (sub === 'list') {
    const file = readString(flags, 'file')
    const module = readString(flags, 'module')
    const { units } = deriveUnits(ctx.root)
    const filtered = units.filter((unit) => {
      if (file !== undefined && unit.file !== file) return false
      if (module !== undefined && unit.module !== module) return false
      return true
    })
    if (!ctx.json) {
      if (filtered.length === 0) out('（没有匹配的单元）')
      else {
        out(table(
          ['单元 id', '模块', '行范围', '切片'],
          filtered.map((unit) => [unit.id, unit.module ?? '-', fmtRange(unit.range), unit.aspects.join(',') || '-']),
        ))
      }
    }
    return filtered
  }

  if (sub === 'show') {
    const id = readString(flags, 'id')
    if (id === undefined || String(id).trim() === '') {
      throw new CliError('usage', '用法: flow unit show <file#section>')
    }
    const { units } = deriveUnits(ctx.root)
    const unit = units.find((item) => item.id === id)
    if (unit === undefined) throw new CliError('not-found', '单元不存在：' + id + '（先 flow unit list 查看）')
    if (!ctx.json) {
      out(unit.id)
      out('  文件   ' + unit.file)
      out('  锚点   ' + unit.anchor)
      out('  范围   ' + fmtRange(unit.range))
      out('  模块   ' + (unit.module ?? '-'))
      out('  切片   ' + (unit.aspects.join(',') || '-'))
    }
    return unit
  }

  if (sub === 'verify') {
    const { units, problems } = deriveUnits(ctx.root)
    if (problems.length > 0) {
      const lines = problems.slice(0, 10).map((item) => '  - ' + item)
      if (problems.length > 10) lines.push('  …（另有 ' + (problems.length - 10) + ' 条）')
      throw new CliError(
        'invalid',
        'unit verify 失败（' + problems.length + ' 个问题）：\n' + lines.join('\n') +
          '\n旧 ' + UNITS_REL + ' 未被覆盖（保留旧值）。',
      )
    }
    const checkOnly = flags.check === true
    if (checkOnly === false) writeUnits(ctx.root, units)
    const files = new Set(units.map((unit) => unit.file)).size
    if (!ctx.json) {
      out('unit verify：OK（' + units.length + ' 个单元 · ' + files + ' 个文件' + (checkOnly ? ' · --check 未写盘' : ' · 已写 ' + UNITS_REL) + '）')
    }
    return { ok: true, units: units.length, files, written: checkOnly ? null : UNITS_REL }
  }

  throw new CliError('usage', '用法: flow unit <list|show|verify>（list [--file F] [--module M] · show <id> · verify [--check]）')
}
