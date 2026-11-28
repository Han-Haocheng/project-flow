// 单元命令（T-20261114212257）：只读查看与校验；派生结果写 docs/units.json。

import { CliError, out, printListFooter, readString, requireString, sliceForHuman, table } from './shared.mjs'
import { UNITS_REL, deriveUnits, writeUnits } from '../../../core/entry/records.mjs'
import { addUnit } from '../../../core/entry/records.mjs'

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
        const { shown, total } = sliceForHuman(filtered, ctx.flags)
        out(table(
          ['单元 id', '模块', '行范围', '切片'],
          shown.map((unit) => [unit.id, unit.module ?? '-', fmtRange(unit.range), unit.aspects.join(',') || '-']),
        ))
        printListFooter(total, shown.length)
      }
    }
    return filtered
  }

  if (sub === 'add') {
    const file = readString(flags, 'file')
    if (file === undefined || file.trim() === '') {
      throw new CliError('usage', '用法: flow unit add <file> --anchor <名> --module <id> --from <锚点行> [--to <锚点行>] [--aspect <id>] [--semantics <文字>]')
    }
    const anchor = requireString(flags, 'anchor', 'flow unit add 需要 --anchor <section 名>')
    const moduleId = requireString(flags, 'module', 'flow unit add 需要 --module <模块 id>')
    const from = requireString(flags, 'from', 'flow unit add 需要 --from <锚点行原文>')
    const to = readString(flags, 'to')
    const aspect = readString(flags, 'aspect')
    const semantics = readString(flags, 'semantics')
    const result = addUnit(ctx.root, {
      file: file.trim(),
      anchor,
      module: moduleId,
      from,
      ...(to === undefined ? {} : { to }),
      ...(aspect === undefined ? {} : { aspect }),
      ...(semantics === undefined ? {} : { semantics }),
    })
    if (!ctx.json) {
      out('已注册单元 ' + result.unit.id + '（' + fmtRange(result.unit.range) + '，module=' + (result.unit.module ?? '-') + '）')
      out('  切片：' + (result.aspects.inherited.join(',') || '-') + ' · ' + result.aspects.verdict)
      out('  ' + result.aspects.note)
    }
    return result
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
