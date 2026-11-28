// 配置命令（T-20261114105732）：只做 dispatch.auto 的读写与生效来源解释。
//
// 写路径纪律：读契约走 store（唯一锁定义处），写走 writeContractConfig（CAS + 写锁 +
// config-audit.jsonl 审计），本文件不自己碰 fs。注意：按本卡写域，这里直接 import
// store 域（没有改 lib/backend/api.mjs 的接缝）；后续若给 api 加 config 域，再迁过去。

import { CliError, loadContractFor, out, readString, requireString } from './shared.mjs'
import { MODES, contractRevision, resolveMode, writeContractConfig } from '../../../core/entry/records.mjs'
import { resolvePluginMode, setPluginMode } from '../../../core/entry/dispatch.mjs'
import { autoDispatchSource, resolveAutoDispatch } from '../../../core/entry/dispatch.mjs'

const CONFIG_KEY = 'dispatch.auto'
const BOOLEAN_KEYS = ['dispatch.auto', 'dispatch.scoped', 'dispatch.mergeAnalysisImplementation']
const KEY_HELP = 'dispatch.auto | dispatch.scoped | dispatch.mergeAnalysisImplementation | dispatch.presets[.<role>] | runtime.mode'

const PRESET_ROLES = ['analyzer', 'implementer', 'reviewer']
const PRESET_ID = /^[A-Za-z0-9-]{1,40}$/

function requireConfigKey(flags) {
  const key = requireString(flags, 'key', '用法: flow config get|set|explain ' + KEY_HELP)
  if (key === 'runtime.mode' || BOOLEAN_KEYS.includes(key) || key === 'dispatch.presets') return key
  const match = /^dispatch\.presets\.(analyzer|implementer|reviewer)$/.exec(key)
  if (match !== null) return key
  throw new CliError('usage', '不支持的配置键 ' + JSON.stringify(key) + '；支持 ' + KEY_HELP)
}

function roleOfKey(key) {
  const match = /^dispatch\.presets\.(analyzer|implementer|reviewer)$/.exec(key)
  return match === null ? '' : match[1]
}

function actorOf(flags) {
  const explicit = readString(flags, 'actor')
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim()
  return typeof process.env.DSH_SESSION_ID === 'string' && process.env.DSH_SESSION_ID !== ''
    ? process.env.DSH_SESSION_ID
    : 'cli'
}

function parseSettings(flags) {
  const raw = readString(flags, 'settings-json')
  if (raw === undefined || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not a JSON object')
    }
    return parsed
  } catch (error) {
    throw new CliError('usage', '--settings-json 必须是 JSON 对象：' + error.message)
  }
}

export async function cmdConfig(ctx, sub) {
  const flags = ctx.flags
  if (sub === 'get') {
    const key = requireConfigKey(flags)
    const contract = loadContractFor(ctx, ctx.root)
    const role = roleOfKey(key)
    const presets = contract.dispatch !== null && typeof contract.dispatch === 'object' && contract.dispatch.presets !== null && typeof contract.dispatch.presets === 'object'
      ? contract.dispatch.presets
      : null
    let stored
    if (key === 'runtime.mode') {
      const resolved = resolvePluginMode({ root: ctx.root })
      stored = resolved.mode
      if (resolved.source === 'legacy' && !ctx.json) out('警告：' + resolved.reason)
    } else if (key === 'dispatch.presets') {
      stored = presets === null ? null : Object.fromEntries(Object.entries(presets).filter(([name, value]) => PRESET_ROLES.includes(name) && typeof value === 'string'))
    } else if (role !== '') {
      stored = presets !== null && typeof presets[role] === 'string' ? presets[role] : null
    } else {
      const field = key.slice('dispatch.'.length)
      stored = contract.dispatch !== null && typeof contract.dispatch === 'object' && typeof contract.dispatch[field] === 'boolean' ? contract.dispatch[field] : null
    }
    const revision = contractRevision(ctx.root)
    if (!ctx.json) {
      const shown = stored === null ? '（未设置）' : typeof stored === 'object' ? JSON.stringify(stored) : String(stored)
      out(key + ' = ' + shown + (revision === null ? '' : '（revision ' + revision + '）'))
    }
    return { key, value: stored, revision }
  }

  if (sub === 'set') {
    const key = requireConfigKey(flags)
    const unset = flags.unset === true
    const rawValue = readString(flags, 'value')
    let value
    if (unset) {
      if (rawValue !== undefined && rawValue.trim() !== '') {
        throw new CliError('usage', 'config set --unset 不能再给 value')
      }
      value = null
    } else {
      if (rawValue === undefined || rawValue.trim() === '') {
        throw new CliError('usage', '用法: flow config set ' + KEY_HELP + ' true|false | dispatch.presets.<role> <preset-id> | dispatch.presets <json-object>（或用 --unset 清除）')
      }
      if (key === 'runtime.mode') {
        const text = rawValue.trim()
        const mapped = text === 'off' ? '' : text === 'single' ? 'simple' : text === 'multi' ? 'multi' : text
        if (mapped !== 'simple' && mapped !== 'multi') {
          throw new CliError('usage', 'runtime.mode 已废弃：只接受 single|multi 作为别名（off 不可 set，uninitialized 请直接留空）')
        }
        setPluginMode(ctx.root, mapped)
        if (!ctx.json) out('警告：runtime.mode 已废弃，改用 flow mode set ' + mapped)
        return { key, value: mapped, deprecated: true }
      } else if (BOOLEAN_KEYS.includes(key)) {
        const text = rawValue.trim().toLowerCase()
        if (text !== 'true' && text !== 'false') {
          throw new CliError('usage', key + ' 只接受 true|false（收到 ' + JSON.stringify(rawValue) + '）')
        }
        value = text === 'true'
      } else if (key === 'dispatch.presets') {
        let parsed
        try {
          parsed = JSON.parse(rawValue)
        } catch (error) {
          throw new CliError('usage', 'dispatch.presets 需要 JSON 对象：' + error.message)
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CliError('usage', 'dispatch.presets 需要 JSON 对象')
        for (const [name, preset] of Object.entries(parsed)) {
          if (PRESET_ROLES.includes(name) === false) throw new CliError('usage', '未知 role ' + JSON.stringify(name) + '（analyzer|implementer|reviewer）')
          if (typeof preset !== 'string' || (preset !== '' && PRESET_ID.test(preset) === false)) throw new CliError('usage', 'preset id 必须是 1–40 位字母数字连字符或空串（' + JSON.stringify(preset) + '）')
        }
        value = parsed
      } else {
        const preset = rawValue.trim()
        if (preset !== '' && PRESET_ID.test(preset) === false) throw new CliError('usage', 'preset id 必须是 1–40 位字母数字连字符或空串（' + JSON.stringify(preset) + '）')
        value = preset
      }
    }
    const expectedRevision = readString(flags, 'expected-revision')
    const reason = readString(flags, 'reason')
    const result = writeContractConfig(ctx.root, {
      key,
      value,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      actor: actorOf(flags),
      ...(reason === undefined ? {} : { reason }),
    })
    if (!ctx.json) {
      const before = result.before === null ? '（未设置）' : String(result.before)
      const after = result.after === null ? '（已清除）' : String(result.after)
      out(key + ': ' + before + ' → ' + after + '（revision ' + result.revision + '）')
    }
    return result
  }

  if (sub === 'explain') {
    const key = requireConfigKey(flags)
    const contract = loadContractFor(ctx, ctx.root)
    const settings = parseSettings(flags)
    const role = roleOfKey(key)
    if (key === 'runtime.mode') {
      const resolved = resolvePluginMode({ root: ctx.root })
      if (!ctx.json) out('runtime.mode 生效值 = ' + resolved.mode + '（来源：' + resolved.source + '；已废弃，改用 flow mode）')
      return { key, value: resolved.mode, source: resolved.source }
    }
    if (BOOLEAN_KEYS.includes(key) === false) {
      const presets = contract.dispatch !== null && typeof contract.dispatch === 'object' && contract.dispatch.presets !== null && typeof contract.dispatch.presets === 'object'
        ? contract.dispatch.presets
        : null
      const value = key === 'dispatch.presets'
        ? (presets === null ? null : Object.fromEntries(Object.entries(presets).filter(([name, preset]) => PRESET_ROLES.includes(name) && typeof preset === 'string')))
        : (presets !== null && typeof presets[role] === 'string' ? presets[role] : null)
      const source = value === null ? 'default' : 'project'
      if (!ctx.json) out(key + ' 生效值 = ' + (value === null ? '（未设置）' : JSON.stringify(value)) + '（来源：' + source + '）')
      return { key, value, source }
    }
    const field = key.slice('dispatch.'.length)
    const stored = contract.dispatch !== null && typeof contract.dispatch === 'object' && typeof contract.dispatch[field] === 'boolean' ? contract.dispatch[field] : null
    const value = key === 'dispatch.auto' ? resolveAutoDispatch(contract, settings) : (stored ?? false)
    const source = key === 'dispatch.auto' ? autoDispatchSource(contract, settings) : (stored === null ? 'default' : 'project')
    if (!ctx.json) out(key + ' 生效值 = ' + String(value) + '（来源：' + source + '）')
    return { key, value, source }
  }

  throw new CliError('usage', '用法: flow config <get|set|explain> <key>')
}
