// 插件三种运行模式（T-20261118-modes）：唯一真源。
// uninitialized / simple / multi；旧 runtime.mode(off|single|multi) 与顶层 mode(simple|full) 只读兼容。

import fs from 'node:fs'
import path from 'node:path'

import { writeJsonAtomic } from '../atomic.mjs'
import { FlowError } from '../util.mjs'

export const MODES = Object.freeze(['uninitialized', 'simple', 'multi'])

const CAPABILITIES = Object.freeze({
  uninitialized: Object.freeze({ canWrite: false, canGate: false, canDispatch: false, toolSurface: 'minimal' }),
  simple: Object.freeze({ canWrite: true, canGate: false, canDispatch: false, toolSurface: 'simple' }),
  multi: Object.freeze({ canWrite: true, canGate: true, canDispatch: true, toolSurface: 'full' }),
})

function resultOf(mode, source, reason) {
  return { mode, source, reason, capabilities: { ...CAPABILITIES[mode] } }
}

function contractPath(root) {
  return path.join(root, '.agents', 'flow', 'flow.json')
}

/** 读 flow.json；返回 {state:'missing'|'no-flow'|'bad-json'|'ok', raw?, error?}。 */
function readManifest(root) {
  const agents = path.join(root, '.agents')
  const file = contractPath(root)
  if (fs.existsSync(agents) === false) return { state: 'missing' }
  if (fs.existsSync(file) === false) return { state: 'no-flow' }
  try {
    return { state: 'ok', raw: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    return { state: 'bad-json', error: error.message }
  }
}

/** 旧值 → 新模式 + 是否废弃。 */
function migrateLegacy(raw) {
  const runtime = raw && typeof raw.runtime === 'object' && raw.runtime !== null ? raw.runtime.mode : undefined
  const legacyTop = raw && (raw.mode === 'simple' || raw.mode === 'full') ? raw.mode : undefined
  if (runtime === 'off') return { mode: 'uninitialized', deprecated: 'runtime.mode=off' }
  if (runtime === 'single') return { mode: 'simple', deprecated: 'runtime.mode=single' }
  if (runtime === 'multi') return { mode: 'multi', deprecated: 'runtime.mode=multi' }
  if (legacyTop === 'simple') return { mode: 'simple', deprecated: 'mode=simple' }
  if (legacyTop === 'full') return { mode: 'multi', deprecated: 'mode=full' }
  return null
}

/** 冻结接口：按优先级判定模式与能力。 */
export function resolvePluginMode(input = {}) {
  const root = typeof input.root === 'string' && input.root.trim() !== '' ? path.resolve(input.root) : process.cwd()
  const manifest = readManifest(root)
  if (manifest.state === 'missing') {
    return resultOf('uninitialized', 'no-store', '未找到 .agents/：先运行 flow init（或 flow init --multi）')
  }
  if (manifest.state === 'no-flow') {
    return resultOf('uninitialized', 'no-flow-json', '有 .agents/ 但没有 .agents/flow/flow.json：运行 flow init')
  }
  if (manifest.state === 'bad-json') {
    return resultOf('uninitialized', 'corrupt', 'flow.json 无法解析（' + String(manifest.error).slice(0, 120) + '）：修 JSON 或备份后用 flow init --force')
  }
  const raw = manifest.raw
  const legacy = migrateLegacy(raw)
  if (legacy !== null) {
    return resultOf(legacy.mode, 'legacy', '旧值 ' + legacy.deprecated + ' 已废弃，改用 flow mode set simple|multi')
  }
  const flowMode = raw && typeof raw.flowMode === 'string' ? raw.flowMode.trim() : ''
  if (flowMode === 'simple') return resultOf('simple', 'flowMode', '已初始化且 flowMode=simple')
  if (flowMode === 'multi') return resultOf('multi', 'flowMode', '已初始化且 flowMode=multi')
  if (flowMode === 'full') return resultOf('multi', 'flowMode', 'flowMode=full（旧命名，等价 multi）')
  return resultOf('multi', 'default', '已初始化，未显式设置 flowMode → multi')
}

/** init 后落默认模式：默认 simple，--multi 落 multi。 */
export function applyInitMode(root, options = {}) {
  const mode = options.multi === true ? 'multi' : 'simple'
  return setPluginMode(root, mode, { init: true })
}

/** 写模式：uninitialized 不可 set；写 flowMode 并清掉旧键。 */
export function setPluginMode(root, mode, options = {}) {
  if (mode !== 'simple' && mode !== 'multi') {
    throw new FlowError('usage', 'mode 只接受 simple | multi（uninitialized 不可 set；先运行 flow init）')
  }
  const current = resolvePluginMode({ root })
  if (current.mode === 'uninitialized' && options.init !== true) {
    throw new FlowError('usage', '未初始化：先运行 flow init，再用 flow mode set ' + mode)
  }
  const file = contractPath(root)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const next = { ...raw, flowMode: mode }
  if (next.mode === 'simple' || next.mode === 'full') delete next.mode
  if (next.runtime && typeof next.runtime === 'object') {
    delete next.runtime.mode
    if (Object.keys(next.runtime).length === 0) delete next.runtime
  }
  writeJsonAtomic(file, next)
  return { mode, changed: current.mode !== mode, previous: current.mode }
}