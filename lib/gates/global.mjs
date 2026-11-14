// project-flow — 全局门禁模板（T-20261114161527-02）。
//
// 全局门禁 = 插件随 profile 提供的内置门禁：不依赖项目 `.agents/gates/`，因此
// **未初始化**的项目也能 `flow gate list` 看到、`flow gate run` 运行。项目门禁
// 只能新增（scope=project），不能删除/改写全局模板；若项目要禁用某个全局门禁，
// 必须在 `.agents/flow/flow.json` 的 `gates.disabled.${id}` 写明理由（store 的
// sanitize 会拒绝无理由条目），改 flow.json 本身由 rule-guard 要求 `--record` 留痕。
//
// 模板只描述「运行环境就绪」这类与项目无关的前置条件；项目本身的门禁仍走 store。

import { isPlainObject } from '../util.mjs'

const EPOCH = '1970-01-01T00:00:00+08:00'
export const GATE_SCOPES = Object.freeze(['global', 'project'])
/** 禁用理由的下限，与 rule-guard 的 MIN_REASON_CHARS 同口径。 */
export const GLOBAL_GATE_DISABLE_REASON_MIN = 4

function template(def) {
  const kind = def.kind ?? 'structure'
  return Object.freeze({
    schema: 1,
    scope: 'global',
    kind,
    mount: def.mount ?? { level: 'layer' },
    failFast: false,
    enabled: true,
    phase: def.phase ?? 'manual',
    created_at: EPOCH,
    updated_at: EPOCH,
    ...def,
    scope: 'global',
    kind,
    steps: def.steps.map((step) => ({
      id: step.id,
      run: step.run,
      expect: step.expect ?? 'exit 0',
      timeoutSeconds: step.timeoutSeconds ?? 600,
      kind: step.kind ?? kind,
    })),
  })
}

export const GLOBAL_GATES = Object.freeze([
  template({
    id: 'global-runtime',
    title: '运行时：Node 可用',
    description: '插件与门禁步骤依赖的 Node 运行时能在当前工作目录启动。',
    steps: [{ id: 'node', run: 'node --version' }],
  }),
  template({
    id: 'global-git',
    title: '运行时：Git 可用',
    description: '提交/差异类门禁依赖的 git 命令可用。',
    steps: [{ id: 'git', run: 'git --version' }],
  }),
  template({
    id: 'global-worktree',
    title: '运行时：处于 Git 工作树内',
    description: 'flow 的提交门禁与归档依赖当前目录是 git 工作树（子目录亦可）。',
    steps: [{ id: 'worktree', run: 'git rev-parse --show-toplevel' }],
  }),
])

const GLOBAL_IDS = new Set(GLOBAL_GATES.map((gate) => gate.id))

export function isGlobalGateId(id) {
  return typeof id === 'string' && GLOBAL_IDS.has(id)
}

/** 从契约取 `gates.disabled[id]`；形状不合法（无理由/非对象）视为未禁用。 */
export function globalGateDisabledEntry(contract, id) {
  const disabled = contract !== null && isPlainObject(contract) && isPlainObject(contract.gates) ? contract.gates.disabled : null
  if (!isPlainObject(disabled)) return null
  const entry = disabled[id]
  if (!isPlainObject(entry)) return null
  if (typeof entry.reason !== 'string' || entry.reason.trim().length < GLOBAL_GATE_DISABLE_REASON_MIN) return null
  return entry
}

/** 解析后的全局门禁：模板 + 契约里的禁用覆盖（enabled=false）。 */
export function listGlobalGates(contract) {
  return GLOBAL_GATES.map((gate) => {
    const entry = globalGateDisabledEntry(contract, gate.id)
    return entry === null ? { ...gate } : { ...gate, enabled: false }
  })
}

export function getGlobalGate(contract, id) {
  if (!isGlobalGateId(id)) return null
  return listGlobalGates(contract).find((gate) => gate.id === id) ?? null
}
