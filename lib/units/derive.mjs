// 单元模型（T-20261114212257）：从 docs/module-domain.json 的 sections 派生单元。
//
// 单元 id 用「文件 + 语义锚点（section 名）」：`lib/dispatch.mjs#settle-branch`。
// 行范围只是派生结果：重构后锚点不变、id 不变，range 重算。
// 校验：锚点必须唯一可定位、区间不越界、同文件单元不重叠；失败时调用方不得覆盖 docs/units.json。

import fs from 'node:fs'
import path from 'node:path'

import { writeJsonAtomic } from '../atomic.mjs'
import { FlowError, invalid, isPlainObject } from '../util.mjs'

export const UNITS_REL = 'docs/units.json'
export const UNITS_SCHEMA = 1
const DOMAIN_REL = 'docs/module-domain.json'

export function unitsPath(root) {
  return path.join(root, UNITS_REL)
}

export function readDomainFile(root) {
  const file = path.join(root, DOMAIN_REL)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new FlowError('io', '找不到 ' + DOMAIN_REL + '：' + error.message)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw invalid(DOMAIN_REL + ' 不是合法 JSON：' + error.message)
  }
  if (isPlainObject(parsed) === false) throw invalid(DOMAIN_REL + ' 必须是 JSON 对象')
  return parsed
}

function moduleOf(domain, file) {
  for (const [id, module] of Object.entries(domain.modules ?? {})) {
    const owns = Array.isArray(module?.owns) ? module.owns : []
    for (const pattern of owns) {
      if (pattern === file) return id
      if (pattern.endsWith('/') && file.startsWith(pattern)) return id
    }
  }
  return null
}

function aspectsOf(domain, file) {
  const ids = []
  for (const [id, aspect] of Object.entries(domain.aspects ?? {})) {
    const files = Array.isArray(aspect?.files) ? aspect.files : []
    for (const pattern of files) {
      if (pattern === file || (pattern.endsWith('/') && file.startsWith(pattern))) {
        ids.push(id)
        break
      }
    }
  }
  ids.sort()
  return ids
}

function locateAnchor(lines, anchor) {
  const wanted = anchor.trim()
  const hits = []
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === wanted) hits.push(index + 1)
  }
  return hits
}

/**
 * 派生单元。返回 {units, problems}；problems 非空时不得写 docs/units.json。
 * @param {string} root 项目根
 */
/** @deprecated 旧名（描述台账成员表已登记）；等价于 readDomainFile。 */
function readDomain(root) {
  return readDomainFile(root)
}

export function deriveUnits(root) {
  return deriveFromDomain(root, readDomainFile(root))
}

/** 用已加载的 domain 对象派生（flow unit add 先在内存里试算，避免写坏文件）。 */
export function deriveFromDomain(root, domain) {
  const sections = isPlainObject(domain.sections) ? domain.sections : {}
  const units = []
  const problems = []
  for (const [file, named] of Object.entries(sections)) {
    if (isPlainObject(named) === false) {
      problems.push(file + '：sections 必须是对象')
      continue
    }
    let lines
    try {
      lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n')
    } catch (error) {
      problems.push(file + '：读不到源码（' + error.message + '）')
      continue
    }
    const fileUnits = []
    for (const [anchor, spec] of Object.entries(named)) {
      /* null 锚点表示文件边界（module-domain 的 entry 段常用 from + to:null）。 */
      const from = typeof spec?.from === 'string' && spec.from.trim() !== '' ? spec.from : null
      const to = typeof spec?.to === 'string' && spec.to.trim() !== '' ? spec.to : null
      if (from === null && to === null) {
        problems.push(file + '#' + anchor + '：from/to 不能同时为空')
        continue
      }
      let start = 1
      if (from !== null) {
        const fromHits = locateAnchor(lines, from)
        if (fromHits.length !== 1) {
          problems.push(
            file + '#' + anchor + '：from 锚点' + (fromHits.length === 0 ? '丢失' : '命中 ' + fromHits.length + ' 次') +
              '（期望唯一）：' + from,
          )
          continue
        }
        start = fromHits[0] + 1
      }
      let end = lines.length
      if (to !== null) {
        const toHits = locateAnchor(lines, to)
        if (toHits.length !== 1) {
          problems.push(
            file + '#' + anchor + '：to 锚点' + (toHits.length === 0 ? '丢失' : '命中 ' + toHits.length + ' 次') +
              '（期望唯一）：' + to,
          )
          continue
        }
        end = toHits[0] - 1
      }
      if (end < start) {
        problems.push(file + '#' + anchor + '：区间为空（from 与 to 相邻或顺序反了）')
        continue
      }
      fileUnits.push({
        id: file + '#' + anchor,
        file,
        anchor,
        range: { from: start, to: end },
        module: moduleOf(domain, file),
        aspects: aspectsOf(domain, file),
      })
    }
    fileUnits.sort((left, right) => left.range.from - right.range.from || left.id.localeCompare(right.id))
    for (let index = 1; index < fileUnits.length; index += 1) {
      const previous = fileUnits[index - 1]
      const current = fileUnits[index]
      /* 完全包含视为「嵌套段」（父段 + 子段），不算错误；部分交叠才是问题。 */
      const contains = previous.range.from <= current.range.from && previous.range.to >= current.range.to
      if (contains === false && current.range.from <= previous.range.to) {
        problems.push(
          file + '：单元部分重叠 ' + previous.id + ' [' + previous.range.from + ',' + previous.range.to + '] 与 ' +
            current.id + ' [' + current.range.from + ',' + current.range.to + ']',
        )
      }
    }
    units.push(...fileUnits)
  }
  units.sort((left, right) => left.file.localeCompare(right.file) || left.range.from - right.range.from)
  return { units, problems }
}

/** 仅当无问题时写 docs/units.json（生成物，确定性：不含时间戳）。 */
export function writeUnits(root, units) {
  const output = { schema: UNITS_SCHEMA, units }
  writeJsonAtomic(unitsPath(root), output)
  return output
}
