// 配置命令（T-20261114105732）：只做 dispatch.auto 的读写与生效来源解释。
//
// 写路径纪律：读契约走 store（唯一锁定义处），写走 writeContractConfig（CAS + 写锁 +
// config-audit.jsonl 审计），本文件不自己碰 fs。注意：按本卡写域，这里直接 import
// store 域（没有改 lib/backend/api.mjs 的接缝）；后续若给 api 加 config 域，再迁过去。

import { CliError, loadContractFor, out, readString, requireString } from './shared.mjs'
import { contractRevision, writeContractConfig } from '../store/contract.mjs'
import { autoDispatchSource, resolveAutoDispatch } from '../dispatch.mjs'

const CONFIG_KEY = 'dispatch.auto'

function requireConfigKey(flags) {
  const key = requireString(flags, 'key', '用法: flow config get|explain <key> · 当前只支持 dispatch.auto')
  if (key !== CONFIG_KEY) {
    throw new CliError('usage', '不支持的配置键 ' + JSON.stringify(key) + '；当前只支持 ' + CONFIG_KEY)
  }
  return key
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
    const stored = contract.dispatch !== null && typeof contract.dispatch === 'object' && typeof contract.dispatch.auto === 'boolean'
      ? contract.dispatch.auto
      : null
    const revision = contractRevision(ctx.root)
    if (!ctx.json) {
      out(key + ' = ' + (stored === null ? '（未设置）' : String(stored)) + (revision === null ? '' : '（revision ' + revision + '）'))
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
        throw new CliError('usage', '用法: flow config set dispatch.auto true|false（或用 --unset 清除）')
      }
      const text = rawValue.trim().toLowerCase()
      if (text !== 'true' && text !== 'false') {
        throw new CliError('usage', 'dispatch.auto 只接受 true|false（收到 ' + JSON.stringify(rawValue) + '）')
      }
      value = text === 'true'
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
    const value = resolveAutoDispatch(contract, settings)
    const source = autoDispatchSource(contract, settings)
    if (!ctx.json) out(key + ' 生效值 = ' + String(value) + '（来源：' + source + '）')
    return { key, value, source }
  }

  throw new CliError('usage', '用法: flow config <get|set|explain> <key>')
}
