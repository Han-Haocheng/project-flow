// flow mode：三模状态展示与切换（T-20261118-modes）。
import { CliError, out } from './shared.mjs'
import { resolvePluginMode, setPluginMode } from '../../../core/entry/dispatch.mjs'

export function cmdMode(ctx, sub, args = []) {
  if (sub === undefined) {
    const status = resolvePluginMode({ root: ctx.root })
    if (!ctx.json) {
      out('mode: ' + status.mode + '  （来源：' + status.source + '）')
      out('  ' + status.reason)
      out('  capabilities: canWrite=' + String(status.capabilities.canWrite) +
        ' canGate=' + String(status.capabilities.canGate) +
        ' canDispatch=' + String(status.capabilities.canDispatch) +
        ' toolSurface=' + status.capabilities.toolSurface)
    }
    return status
  }
  let value = ''
  if (sub === 'set') value = typeof args[0] === 'string' ? args[0].trim() : ''
  else if (sub === 'simple' || sub === 'full') value = sub === 'simple' ? 'simple' : 'multi'
  if (value === '') throw new CliError('usage', '用法: flow mode | flow mode set simple|multi（uninitialized 不可 set）')
  const mapped = value === 'single' ? 'simple' : value === 'multi' ? 'multi' : value
  if (mapped !== 'simple' && mapped !== 'multi') {
    throw new CliError('usage', 'mode 只接受 simple | multi（收到 ' + JSON.stringify(value) + '；uninitialized 先 flow init）')
  }
  const result = setPluginMode(ctx.root, mapped)
  const status = resolvePluginMode({ root: ctx.root })
  if (!ctx.json) out('mode: ' + result.previous + ' → ' + result.mode)
  return { ...result, ...status }
}