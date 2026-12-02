// `flow contract`（G6，T-20261202161503）：把 CLI 契约表、阶段机与派工角色表一次性导出。
//
// 为什么需要这个命令：D-20261202-01 定了 strict——插件与 CLI 之间只经 CLI 连接，插件不得
// import packages/core。插件做守卫与渲染时需要 STAGE_IDS / 中文名 / 阶段边表 / 角色表，
// 这些真源都在 core；没有导出面时只能 vendored 一份，两份真源迟早漂移。本命令把
// contractDocument()（信封/退出码/记录形状/命令表）+ 阶段表 + 角色表打成一个 --json
// 载荷，插件只读它、不 import core。
//
// 真源：阶段机 packages/core/lib/stage.mjs、派工角色 packages/core/lib/dispatch.mjs
// （后者经公开面 packages/core/entry/dispatch.mjs 进入）。本文件只做投影，不复制常量，
// 也不读写台账：`flow contract --json` 在未初始化的目录同样可用。

import { NEXT_TERMINAL_STAGES, STAGE_IDS, STAGE_MACHINE } from '../../../core/lib/stage.mjs'
// WORKING_STAGE 尚未出现在 core 公开面；cli→core 深引用在包方向矩阵里是被放行的。
import { AGGREGATE_ROUND, DISPATCH_ROLES, ROLE_ZH, WORKING_STAGE } from '../../../core/lib/dispatch.mjs'
import { contractDocument } from './contract.mjs'
import { CliError, out } from './shared.mjs'

/** 阶段表的行：id/中文名/默认推进者/终态/出边（每条边带 actor、可选的 key 与 back 标记）。 */
function stageRows() {
  return STAGE_IDS.map((id) => {
    const node = STAGE_MACHINE[id]
    return {
      id,
      zh: node.zh,
      actor: node.actor === undefined ? null : node.actor,
      terminal: node.terminal === true,
      next: node.next.map((edge) => ({
        to: edge.to,
        actor: edge.actor,
        key: edge.key === undefined ? null : edge.key,
        back: edge.back === true,
      })),
    }
  })
}

/** 角色表的行：id/中文名/该角色负责派工的阶段（排队入口与 working 阶段同属一个角色）。 */
function roleRows() {
  return Object.keys(ROLE_ZH).map((id) => ({
    id,
    zh: ROLE_ZH[id],
    stages: STAGE_IDS.filter((stage) => DISPATCH_ROLES[stage] === id),
  }))
}

/**
 * `flow contract --json` 的 data。
 *
 * contractDocument() 保持纯数据（不 import core）；阶段/角色表在这里从真源投影，
 * 所以两边不会各抄一份。字段形状登记在 lib/cli/contract.mjs 的 DATA_SHAPES.contract。
 */
export function contractPayload() {
  const document = contractDocument()
  const stages = stageRows()
  return {
    ...document,
    stageIds: [...STAGE_IDS],
    stages,
    roles: roleRows(),
    dispatchRoles: { ...DISPATCH_ROLES },
    workingStages: { ...WORKING_STAGE },
    terminalStages: [...NEXT_TERMINAL_STAGES],
    aggregateRound: AGGREGATE_ROUND,
  }
}

/** 命令入口：无子命令；--json 给机器，默认只打一行摘要（形状与 `--json` 完全同源）。 */
export function cmdContract(ctx, sub) {
  if (sub !== undefined) throw new CliError('usage', '用法: flow contract [--json]（导出契约/阶段表/角色表，无子命令）')
  const data = contractPayload()
  if (ctx.json !== true) {
    out(
      '契约 v' + data.schemaVersion + '：命令 ' + Object.keys(data.commands).length +
        ' 条，记录 ' + Object.keys(data.records).length +
        ' 种，阶段 ' + data.stages.length +
        ' 个，角色 ' + data.roles.length + ' 个（--json 看全量）',
    )
  }
  return data
}
