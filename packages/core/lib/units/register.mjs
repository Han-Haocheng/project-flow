// 新单元注册（T-20261114213659）：写 docs/module-domain.json 的 sections（选定方案，见 CONTRACT）。
//
// 写入前在内存里试算派生结果：文件存在、锚点唯一、module.owns 覆盖、与既有单元不部分重叠；
// 任一失败不落盘。切片影响：默认继承文件已覆盖的 aspects；未覆盖 → 明确提示需人工指定。

import fs from 'node:fs'
import path from 'node:path'

import { writeJsonAtomic } from '../atomic.mjs'
import { invalid, isPlainObject } from '../util.mjs'
import { deriveFromDomain, readDomainFile } from './derive.mjs'

const DOMAIN_REL = 'docs/module-domain.json'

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

function aspectsCovering(domain, file) {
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

function countExactLine(lines, anchor) {
  const wanted = anchor.trim()
  let count = 0
  let line = 0
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === wanted) {
      count += 1
      line = index + 1
    }
  }
  return { count, line }
}

/**
 * 注册一个单元（新 section）。成功时写 module-domain.json 并返回派生单元 + 切片判定。
 * @param {string} root
 * @param {object} input {file, anchor, module, aspect?, semantics?, from, to?}
 */
export function addUnit(root, input) {
  const value = isPlainObject(input) ? input : {}
  const file = typeof value.file === 'string' ? value.file.trim() : ''
  const anchor = typeof value.anchor === 'string' ? value.anchor.trim() : ''
  const moduleId = typeof value.module === 'string' ? value.module.trim() : ''
  if (file === '') throw invalid('flow unit add 需要 <file>（仓库相对路径）')
  if (anchor === '') throw invalid('flow unit add 需要 --anchor <section 名>')
  if (anchor.includes('#') || anchor.trim() !== anchor) throw invalid('anchor 不能含 # 或首尾空白')
  if (moduleId === '') throw invalid('flow unit add 需要 --module <模块 id>')

  const absolute = path.join(root, file)
  if (fs.existsSync(absolute) === false || fs.statSync(absolute).isFile() === false) {
    throw invalid('文件不存在或不是普通文件：' + file)
  }
  const domain = readDomainFile(root)
  const modules = isPlainObject(domain.modules) ? domain.modules : {}
  if (Object.hasOwn(modules, moduleId) === false) throw invalid('模块不存在：' + moduleId)
  const owner = moduleOf(domain, file)
  if (owner !== moduleId) {
    throw invalid(
      '模块 ' + moduleId + ' 的 owns 不覆盖 ' + file +
        (owner === null ? '（该文件当前未被任何模块 owns 覆盖）' : '（当前归属模块：' + owner + '）') +
        '；先修 module-domain 的 owns 再注册单元',
    )
  }

  const lines = fs.readFileSync(absolute, 'utf8').split('\n')
  const from = typeof value.from === 'string' ? value.from.trim() : ''
  const to = typeof value.to === 'string' ? value.to.trim() : ''
  if (from === '') {
    throw invalid('flow unit add 需要 --from <锚点行原文>（与文件某一行 trim 后完全相等；--to 可选，缺省到文件尾）')
  }
  const fromHit = countExactLine(lines, from)
  if (fromHit.count !== 1) {
    throw invalid('from 锚点必须唯一命中（实际 ' + fromHit.count + ' 次）：' + from)
  }
  const toHit = to === '' ? null : countExactLine(lines, to)
  if (toHit !== null && toHit.count !== 1) {
    throw invalid('to 锚点必须唯一命中（实际 ' + toHit.count + ' 次）：' + to)
  }

  const sections = isPlainObject(domain.sections) ? domain.sections : {}
  const fileSections = isPlainObject(sections[file]) ? sections[file] : {}
  if (Object.hasOwn(fileSections, anchor)) throw invalid('该文件已存在同名单元：' + file + '#' + anchor)

  const semantics = typeof value.semantics === 'string' ? value.semantics.trim() : ''
  const nextDomain = JSON.parse(JSON.stringify(domain))
  if (isPlainObject(nextDomain.sections) === false) nextDomain.sections = {}
  if (isPlainObject(nextDomain.sections[file]) === false) nextDomain.sections[file] = {}
  nextDomain.sections[file][anchor] = {
    from,
    to: to === '' ? null : to,
    ...(semantics === '' ? {} : { semantics }),
  }

  const preview = deriveFromDomain(root, nextDomain)
  const relevant = preview.problems.filter((problem) => problem.includes(file))
  if (relevant.length > 0) {
    throw invalid('注册后派生失败（未写盘）：\n  - ' + relevant.join('\n  - '))
  }
  const unit = preview.units.find((item) => item.file === file && item.anchor === anchor)
  if (unit === undefined) throw invalid('注册后没有派生到目标单元（未写盘）：' + file + '#' + anchor)

  /* 只允许嵌套（完全包含），不允许部分重叠——deriveFromDomain 已按同一规则判过。 */
  const covered = aspectsCovering(domain, file)
  const requested = typeof value.aspect === 'string' ? value.aspect.trim() : ''
  if (requested !== '') {
    if (Object.hasOwn(domain.aspects ?? {}, requested) === false) throw invalid('aspect 不存在：' + requested)
    if (covered.includes(requested) === false) {
      throw invalid('aspect ' + requested + ' 没有覆盖文件 ' + file + '；不能给单元声明未覆盖该文件的切片')
    }
  }
  const inherited = requested === '' ? covered : [requested]
  const note =
    covered.length === 0
      ? '该文件未被任何 aspect 覆盖：无法判定切片，需人工指定（先补 aspect 或注册时显式 --aspect）'
      : requested === ''
        ? '未显式 --aspect：已默认继承文件覆盖的切片（' + covered.join(', ') + '）'
        : '显式声明切片：' + requested

  writeJsonAtomic(path.join(root, DOMAIN_REL), nextDomain)
  return {
    unit,
    aspects: {
      covered,
      inherited,
      verdict: covered.length === 0 ? 'unassigned' : requested === '' ? 'inherited' : 'declared',
      note,
    },
    semantics,
  }
}
