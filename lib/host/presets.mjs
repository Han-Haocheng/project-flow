// T-20261116：预设组成从标准预设行继承 config，只做筛选；不重建裸行。
// 失败根因：旧实现只复制 plugin name，必需 config 全丢，且重复带上 pwsh。
import { isPlainObject } from '../util.mjs'

const FORBIDDEN = [/^(?:@deepseek-ai\/)?dsh-tool-bash$/, /^(?:@deepseek-ai\/)?dsh-tool-bash-persistent$/, /^(?:@deepseek-ai\/)?dsh-tool-pwsh$/, /^(?:@deepseek-ai\/)?dsh-tool-pwsh-persistent$/, /^(?:@deepseek-ai\/)?dsh-tool-executor-ptc$/, /^(?:@deepseek-ai\/)?dsh-ops$/]
const FS = /^(?:@deepseek-ai\/)?dsh-tool-fs$/

export function cloneRows(value) {
  return JSON.parse(JSON.stringify(value))
}

/** 递归筛选 Cordis 行：保留每行 config/disabled/group，仅按模块名排除；group 子行同样处理。 */
export function filterPresetPlugins(rows, seen = new Set()) {
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (isPlainObject(row) === false || typeof row.name !== 'string') continue
    if (row.group === true) {
      const children = filterPresetPlugins(Array.isArray(row.config) ? row.config : [], seen)
      if (children.length === 0) continue
      out.push({ ...cloneRows(row), config: children })
      continue
    }
    if (FORBIDDEN.some((pattern) => pattern.test(row.name))) continue
    if (seen.has(row.name)) continue
    seen.add(row.name)
    if (FS.test(row.name)) {
      out.push({ ...cloneRows(row), config: { ...(isPlainObject(row.config) ? cloneRows(row.config) : {}), read: true, readImage: true, write: false, edit: false, applyPatch: false } })
      continue
    }
    out.push(cloneRows(row))
  }
  return out
}

export function duplicateModuleNames(rows, found = []) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (isPlainObject(row) === false) continue
    if (row.group === true) { duplicateModuleNames(row.config ?? [], found); continue }
    if (typeof row.name === 'string') found.push(row.name)
  }
  return found.filter((name, index) => found.indexOf(name) !== index)
}

/** 从 Cordis loader 树里找标准预设的行（保留 config）。 */
export function findStandardPresetRows(ctx, preferred = 'standard') {
  let loader
  try { loader = typeof ctx?.get === 'function' ? ctx.get('loader') : undefined } catch { loader = undefined }
  const root = loader?.tree ?? loader?.root ?? loader
  if (root === undefined || root === null || typeof root.entries !== 'function') return null
  const candidates = []
  for (const entry of root.entries()) {
    const options = entry?.options
    if (isPlainObject(options) === false) continue
    if (options.name !== '@deepseek-ai/dsh-agent-preset') continue
    const config = isPlainObject(options.config) ? options.config : {}
    if (Array.isArray(config.plugins)) candidates.push({ id: config.id, plugins: config.plugins })
  }
  if (candidates.length === 0) return null
  return (candidates.find((item) => item.id === preferred) ?? candidates[0]).plugins
}

/** 两个 preset 共用同一套筛选结果（lead 与 worker 工具面一致，理由见 docs/lead-mode.md）。 */
export function buildPresetPlugins(standardRows) {
  if (Array.isArray(standardRows) === false || standardRows.length === 0) return null
  const worker = filterPresetPlugins(standardRows)
  const lead = filterPresetPlugins(standardRows)
  const duplicates = duplicateModuleNames(worker)
  if (duplicates.length > 0) throw new Error('preset 组合含重复模块：' + [...new Set(duplicates)].join(','))
  return { worker, lead }
}

/** 降级回退：宿主不暴露 loader 时只能拿到 moduleName 清单（无 config）。
 *  仅用于保持 preset 可解析（避免工具面 unknown）；真机首选 loader 行。 */
export function buildInventoryPlugins(rows) {
  const make = () => {
    const seen = new Set()
    const out = []
    for (const row of Array.isArray(rows) ? rows : []) {
      const name = row?.moduleName
      if (typeof name !== 'string' || FORBIDDEN.some((pattern) => pattern.test(name)) || seen.has(name)) continue
      seen.add(name)
      out.push(FS.test(name)
        ? { name, config: { read: true, readImage: true, write: false, edit: false, applyPatch: false } }
        : { name })
    }
    return out
  }
  const worker = make()
  if (worker.length === 0) return null
  return { worker, lead: make() }
}
