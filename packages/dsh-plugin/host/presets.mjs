// T-20261116：预设组成从标准预设行继承 config，只做"排除/只读化/去重"。
// 失败根因：旧实现只复制插件名，必需 config 全丢 → 界面每条 invalid config。
// 口径（Lead 2026-11-16）：宁可预设缺失，也不注册坏预设——loader 行不可得时直接不注册。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { isPlainObject } from '../../core/lib/util.mjs'

const PRESET_REL = 'node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml'

/* 排除族（不是精确名单，覆盖将来进入 standard 的同族插件）：
   - bash / pwsh 及其 persistent：pf 预设不给宿主 shell；
   - executor*：run_code / PTC，pf-lead 靠"无 run_code"做机制保险；
   - workflow*：模型侧执行 JS orchestration script，等价任意代码执行；
   - plugin-manager / plugin-market：可装卸 profile 插件，等价 profile 写；
   - dsh-ops：ops 写入口（ops_write_file/ops_edit_file/ops_remove）。 */
const BASH = /(?:^|\/)dsh-tool-(?:bash|pwsh)(?:-persistent)?$/
const FORBIDDEN = [
  /(?:^|\/)dsh-tool-(?:executor|executor-ptc|executor-native)/,
  /(?:^|\/)dsh-(?:tool-)?workflow(?:-ptc)?$/,
  /(?:^|\/)dsh-plugin-(?:manager|market)(?:\/tools)?$/,
  /(?:^|\/)dsh-ops$/,
]
const FS = /(?:^|\/)dsh-tool-fs$/

export function cloneRows(value) {
  return JSON.parse(JSON.stringify(value))
}

/** 去重键：行 id 为准（同模块可以合法挂多行，如 subagent + subagent-fork）；
 *  没有 id 时退化为 name+config 指纹。 */
function rowKey(row) {
  if (typeof row.id === 'string' && row.id !== '') return 'id:' + row.id
  return 'fp:' + String(row.name) + ':' + JSON.stringify(row.config ?? null)
}

/** 递归筛选 Cordis 行：保留每行 config/disabled/group，仅按模块族排除；group 子行同样处理。 */
export function filterPresetPlugins(rows, seen = new Set(), options = {}) {
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (isPlainObject(row) === false || typeof row.name !== 'string') continue
    if (row.group === true) {
      const children = filterPresetPlugins(Array.isArray(row.config) ? row.config : [], seen, options)
      if (children.length === 0) continue
      out.push({ ...cloneRows(row), config: children })
      continue
    }
    if (BASH.test(row.name) && options.keepBash !== true) continue
    if (FORBIDDEN.some((pattern) => pattern.test(row.name))) continue
    const key = rowKey(row)
    if (seen.has(key)) continue
    seen.add(key)
    if (FS.test(row.name)) {
      out.push({ ...cloneRows(row), config: { ...(isPlainObject(row.config) ? cloneRows(row.config) : {}), read: true, readImage: true, write: false, edit: false, applyPatch: false } })
      continue
    }
    out.push(cloneRows(row))
  }
  return out
}

/** 组合内重复行（按 id；无 id 按 name+config 指纹），用于自证"没有重复注册"。 */
export function duplicateRowKeys(rows, found = []) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (isPlainObject(row) === false) continue
    if (row.group === true) { duplicateRowKeys(row.config ?? [], found); continue }
    found.push(rowKey(row))
  }
  return found.filter((key, index) => found.indexOf(key) !== index)
}

/** 从 Cordis loader 树读预设候选（保留 config），只认 @deepseek-ai/dsh-agent-preset 行。 */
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
  const exact = candidates.find((item) => item.id === preferred)
  /* 没有 id===standard 时不退到 ptc/minimal：交给磁盘 standard 或 null。 */
  return exact === undefined ? null : exact.plugins
}

/** 两个 preset 共用同一套筛选结果。返回 null 表示"读不到标准行→不注册"（不降级造坏预设）。 */
export function buildPresetPlugins(standardRows) {
  if (Array.isArray(standardRows) === false || standardRows.length === 0) return null
  const withSubagentControl = (rows) => {
    /* T-20261118：显式保留子代理横向 send_message 能力（省两跳），标准行里已有则原样保留。 */
    const exists = rows.some((row) => row.name === '@deepseek-ai/dsh-tool-subagent-control' || (row.group === true && row.config.some((child) => child.name === '@deepseek-ai/dsh-tool-subagent-control')))
    return exists ? rows : [{ id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' }, ...rows]
  }
  const worker = withSubagentControl(filterPresetPlugins(standardRows))
  const lead = withSubagentControl(filterPresetPlugins(standardRows))
  const duplicates = duplicateRowKeys(worker)
  if (duplicates.length > 0) throw new Error('preset 组合含重复行：' + [...new Set(duplicates)].join(','))
  return { worker, lead }
}

/* ── 磁盘兜底：loader 不可用时读宿主自带的标准预设定义（含 group 与同模块双行）。 ── */

function hostRoots() {
  const roots = []
  const seen = new Set()
  const add = (value) => {
    if (typeof value !== 'string' || value === '') return
    let dir = path.resolve(value)
    for (let depth = 0; depth < 8; depth += 1) {
      if (seen.has(dir) === false) { seen.add(dir); roots.push(dir) }
      const next = path.dirname(dir)
      if (next === dir) break
      dir = next
    }
  }
  add(process.argv[1] ?? '')
  return roots
}

function diskCandidates(file) {
  if (typeof file === 'string' && file !== '') return [file]
  const out = hostInstallRoots().map((root) => path.join(root, PRESET_REL))
  try {
    const profiles = path.join(os.homedir(), '.dsh/profiles')
    for (const name of fs.readdirSync(profiles)) {
      out.push(path.join(profiles, name, 'presets/standard.patch.yml'))
      out.push(path.join(profiles, name, PRESET_REL))
    }
  } catch { /* no profiles dir */ }
  return out
}

function hostInstallRoots() {
  const roots = hostRoots()
  for (const fixed of ['/usr/lib/node_modules/@deepseek-ai/dsh', '/usr/local/lib/node_modules/@deepseek-ai/dsh']) roots.push(fixed)
  return roots
}

function loadYaml() {
  const bases = []
  for (const root of hostInstallRoots()) {
    bases.push(root)
    bases.push(path.join(root, 'node_modules/@deepseek-ai/dsh-agent-preset-registry'))
    bases.push(path.join(root, 'node_modules/@deepseek-ai/dsh-web-app'))
  }
  for (const base of bases) {
    try {
      return createRequire(path.join(base, 'package.json'))('js-yaml')
    } catch { /* try next base */ }
  }
  return null
}

/** 解析标准预设 YAML（!!js 表达式保留成字符串，不影响 plugins 行）。 */
export function parseStandardPresetDocument(text, yaml, baseUrl, warnings = []) {
  try {
    const parser = yaml ?? loadYaml()
    if (parser === null || parser === undefined) return null
    const JsExpression = new parser.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data) => '!!js ' + String(data) })
    const schema = parser.DEFAULT_SCHEMA.extend([JsExpression])
    const doc = parser.load(text, { schema })
    const inserted = doc?.[0]?.insert
    if (Array.isArray(inserted) === false) return null
    const row = inserted.find((item) => isPlainObject(item?.config) && Array.isArray(item.config.plugins))
    const plugins = Array.isArray(row?.config?.plugins) ? row.config.plugins : null
    if (plugins === null) return null
    resolveJsValues(plugins, baseUrl, warnings)
    return plugins
  } catch {
    return null
  }
}

/** 读磁盘标准预设的 plugins 行；路径缺失/解析失败一律返回 null（交给调用方跳过注册）。 */
export function readDiskStandardPlugins(file) {
  for (const candidate of diskCandidates(file)) {
    try {
      if (fs.existsSync(candidate) === false) continue
      const warnings = []
      const plugins = parseStandardPresetDocument(fs.readFileSync(candidate, 'utf8'), null, path.dirname(candidate), warnings)
      if (Array.isArray(plugins) && plugins.length > 0) return { source: 'disk', file: candidate, rows: plugins, warnings }
    } catch { /* try next */ }
  }
  return null
}

export const presetMeta = { source: null, file: null }

/** 三条路径：loader → 磁盘定义 → null（不注册）。 */
export function resolvePresetRows(ctx, file) {
  const fromLoader = findStandardPresetRows(ctx)
  if (Array.isArray(fromLoader) && fromLoader.length > 0) {
    presetMeta.source = 'loader'
    presetMeta.file = null
    return { source: 'loader', rows: fromLoader }
  }
  const disk = readDiskStandardPlugins(file)
  if (disk !== null) {
    presetMeta.source = 'disk'
    presetMeta.file = disk.file
    for (const line of disk.warnings ?? []) presetMeta.warnings = [...(presetMeta.warnings ?? []), line]
    return disk
  }
  presetMeta.source = null
  presetMeta.file = null
  return null
}

/** 递归把磁盘行里的 !!js 表达式求值成实际值；无法求值就删键并记一条 warning。 */
export function resolveJsValues(rows, baseUrl, warnings = []) {
  const walk = (value) => {
    if (typeof value === 'string') {
      if (value.startsWith('!!js ') === false) return value
      try {
        return new Function('process', 'baseUrl', '"use strict"; return (' + value.slice(5) + ');')(process, baseUrl)
      } catch (error) {
        warnings.push('!!js 表达式无法求值，已删除：' + value.slice(5, 80) + '（' + String(error?.message ?? error) + '）')
        return undefined
      }
    }
    if (Array.isArray(value)) {
      const out = []
      for (const item of value) {
        const next = walk(item)
        if (next !== undefined) out.push(next)
      }
      return out
    }
    if (isPlainObject(value)) {
      const out = {}
      for (const [key, item] of Object.entries(value)) {
        const next = walk(item)
        if (next !== undefined) out[key] = next
      }
      return out
    }
    return value
  }
  for (let index = 0; index < rows.length; index += 1) rows[index] = walk(rows[index])
  return rows
}

/** 权威兜底：registry 自己保存了标准预设定义（readDocument），
 *  不依赖插件作用域的 loader 树或安装路径。 */
export async function resolvePresetRowsAsync(ctx, registry, file) {
  const fromLoader = findStandardPresetRows(ctx)
  if (Array.isArray(fromLoader) && fromLoader.length > 0) {
    presetMeta.source = 'loader'
    presetMeta.file = null
    return { source: 'loader', rows: fromLoader }
  }
  if (registry !== null && registry !== undefined && typeof registry.readDocument === 'function') {
    try {
      const doc = await registry.readDocument('standard')
      const baseUrl = diskCandidates(file)[0] === undefined ? process.cwd() : path.dirname(diskCandidates(file)[0])
      const warnings = []
      const rows = typeof doc?.content === 'string' ? parseStandardPresetDocument(doc.content, null, baseUrl, warnings) : null
      if (Array.isArray(rows) && rows.length > 0) {
        presetMeta.source = 'registry'
        presetMeta.file = null
        presetMeta.warnings = warnings
        return { source: 'registry', rows, warnings }
      }
    } catch { /* fall through to disk */ }
  }
  return resolvePresetRows(ctx, file)
}

/* ── 四角色预设（用户 2026-11-18 冻结）──────────────────────────────
   角色工具面用行组合表达：fs 读写开关 + bash 行取舍 + subagent-control。
   flow_* 工具由插件按 mode 统一注册，角色级差异在 dispatch 层按 preset 选择。 */
const ROLE_RULES = Object.freeze({
  'pf-lead': { readOnlyFs: true, bash: false },
  'pf-analyzer': { readOnlyFs: true, bash: false },
  'pf-implementer': { readOnlyFs: false, bash: true },
  'pf-reviewer': { readOnlyFs: true, bash: false },
})

function fsRow(rows) {
  const find = (list) => list.find((row) => FS.test(row.name) || (row.group === true && row.config.some((child) => FS.test(child.name))))
  return find(rows)
}

function applyRole(rows, rule, skillsDir) {
  const out = []
  for (const row of rows) {
    if (/^(?:@deepseek-ai\/)?dsh-tool-bash(?:-persistent)?$/.test(row.name)) {
      if (rule.bash) out.push(cloneRows(row))
      continue
    }
    if (FS.test(row.name)) {
      const config = { ...(isPlainObject(row.config) ? cloneRows(row.config) : {}), read: true, readImage: true, write: false, edit: false, applyPatch: false }
      if (rule.readOnlyFs === false) { config.write = true; config.edit = true }
      out.push({ ...cloneRows(row), config })
      continue
    }
    if (row.name === '@deepseek-ai/dsh-skill-filesystem') {
      const config = { ...(isPlainObject(row.config) ? cloneRows(row.config) : {}), customSkillDirs: [skillsDir] }
      out.push({ ...cloneRows(row), config })
      continue
    }
    out.push(cloneRows(row))
  }
  return out
}

/** 四角色 + pf-worker 别名；skillsDir 指向仓库 skills/。 */
export function buildRolePresets(standardRows, skillsDir) {
  if (Array.isArray(standardRows) === false || standardRows.length === 0) return null
  const base = withSubagentControlRows(filterPresetPlugins(standardRows, new Set(), { keepBash: true }))
  const dir = typeof skillsDir === 'string' && skillsDir !== '' ? skillsDir : process.cwd() + '/skills'
  /* B：flow_task/flow_gate 由独立子插件行注册；角色预设必须显式挂这两行。
     experiments 仍按项目开关，预设不主动加（flow_exp 缺是预期）。 */
  const subPlugins = [{ id: 'project-flow-tasks', name: '@local/project-flow/tasks' }, { id: 'project-flow-gates', name: '@local/project-flow/gates' }]
  const withSub = (rows) => {
    const names = new Set(rows.map((row) => row.name))
    return [...rows, ...subPlugins.filter((row) => names.has(row.name) === false)]
  }
  const presets = {}
  for (const [id, rule] of Object.entries(ROLE_RULES)) presets[id] = withSub(applyRole(base, rule, dir))
  presets['pf-worker'] = withSub(applyRole(base, ROLE_RULES['pf-implementer'], dir))
  return presets
}

function withSubagentControlRows(rows) {
  const exists = rows.some((row) => row.name === '@deepseek-ai/dsh-tool-subagent-control' || (row.group === true && row.config.some((child) => child.name === '@deepseek-ai/dsh-tool-subagent-control')))
  return exists ? rows : [{ id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' }, ...rows]
}
