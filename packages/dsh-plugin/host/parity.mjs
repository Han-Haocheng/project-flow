// project-flow — 工具面 ↔ CLI 命令面 parity 表（D-20261130-01 hybrid 口径）。
//
// 为什么需要这张表：插件工具面刻意窄于 CLI（命令面 113 条），长尾由 flow_cli 透传，
// 核心动作留在结构化工具里。没有表就会出现两种无声退化：
//   1) CLI 新增命令，插件永远看不见（长尾成了黑洞）；
//   2) 结构化工具改名/删动作，parity 表仍指向它（透传被拒、又没有替代）。
// 所以 `test/t-20261130-tool-cli-parity.test.mjs` 逐条断言
// commandKeys() 与 MAPPING 双向相等，且 {tool,action} 在注册的工具面真实存在。
//
// 本文件**不 import packages/cli/**：包边界（docs/module-boundaries.md）规定插件只走
// packages/core/entry/，CLI 是独立包。命令键的真源（contract.mjs 的 commandKeys()）
// 只在用例里读——用例是唯一允许跨包读 CLI 的地方，且只为断言，不参与运行期逻辑。
//
// 三种取值：
//   { tool, action }    结构化工具承载（省略 action = 单动作工具，如 flow_status）
//   { proxy: true }     长尾透传（flow_cli 调 flow <cmd> --json）
//   { absent: '理由' }   明确不在工具面提供（理由必填，用例会断言非空）

/** 一个 mapping 值对象；冻结以免运行期被改写（表是判权与守卫的依据）。 */
function entry(value) {
  return Object.freeze(value)
}

/**
 * 109 条命令 → 工具面归属（M4 新增 task.sync / task.note；B5 删 gate.rules）。
 *
 * 覆盖口径：结构化面 = flow_task(14)/flow_gate(9)/flow_exp(9)/flow_decision(7)/
 * flow_heartbeat(5)/flow_subtask(3)/flow_veto(2)/flow_new/flow_done/flow_list/
 * flow_status/flow_memory_recall/flow_memory_remember；其余长尾一律 proxy。
 */
export const MAPPING = Object.freeze({
  aspect: entry({ proxy: true }),
  backup: entry({ proxy: true }),
  // G6（T-20261202161503）：阶段表/角色表只读投影，插件经它取常量而不是 import core。
  contract: entry({ proxy: true }),

  // 只读机械检查族（check 只跑检查、不写 store；mcp-server.mjs 也把它标成 read-only）。
  'check.decisions': entry({ proxy: true }),
  'check.description': entry({ proxy: true }),
  'check.doc': entry({ proxy: true }),
  'check.experiments': entry({ proxy: true }),
  'check.issue-drift': entry({ proxy: true }),
  'check.list': entry({ proxy: true }),
  'check.release-baseline': entry({ proxy: true }),
  'check.staged': entry({ proxy: true }),
  'check.state': entry({ proxy: true }),
  'check.tasks': entry({ proxy: true }),

  'config.explain': entry({ proxy: true }),
  'config.get': entry({ proxy: true }),
  'config.set': entry({ proxy: true }),

  'decision.answer': entry({ tool: 'flow_decision', action: 'answer' }),
  'decision.ask': entry({ tool: 'flow_decision', action: 'ask' }),
  'decision.gc': entry({ tool: 'flow_decision', action: 'gc' }),
  'decision.list': entry({ tool: 'flow_decision', action: 'list' }),
  'decision.show': entry({ tool: 'flow_decision', action: 'show' }),
  'decision.update': entry({ tool: 'flow_decision', action: 'update' }),
  'decision.withdraw': entry({ tool: 'flow_decision', action: 'withdraw' }),

  // 描述文件（T-20261116215422「工具面缺 desc 计划动作」正是这条长尾）：
  // desc plan/show/status 只读，apply/build/render/set 写盘，故整体走透传、不复制进结构化面。
  'desc.apply': entry({ proxy: true }),
  'desc.build': entry({ proxy: true }),
  'desc.plan': entry({ proxy: true }),
  'desc.render': entry({ proxy: true }),
  'desc.set': entry({ proxy: true }),
  'desc.show': entry({ proxy: true }),
  'desc.status': entry({ proxy: true }),

  doctor: entry({ proxy: true }),
  done: entry({ tool: 'flow_done' }),

  'exp.add': entry({ tool: 'flow_exp', action: 'add' }),
  'exp.cleanup': entry({ tool: 'flow_exp', action: 'cleanup' }),
  'exp.list': entry({ tool: 'flow_exp', action: 'list' }),
  'exp.productize': entry({ tool: 'flow_exp', action: 'productize' }),
  'exp.review': entry({ tool: 'flow_exp', action: 'review' }),
  'exp.rm': entry({ tool: 'flow_exp', action: 'remove' }),
  'exp.show': entry({ tool: 'flow_exp', action: 'show' }),
  'exp.tree': entry({ tool: 'flow_exp', action: 'tree' }),
  'exp.update': entry({ tool: 'flow_exp', action: 'update' }),

  'gate.add': entry({ tool: 'flow_gate', action: 'add' }),
  'gate.card-format': entry({ proxy: true }),
  'gate.disable': entry({ tool: 'flow_gate', action: 'disable' }),
  'gate.docs-sync': entry({ proxy: true }),
  'gate.enable': entry({ tool: 'flow_gate', action: 'enable' }),
  'gate.install-hook': entry({ proxy: true }),
  'gate.list': entry({ tool: 'flow_gate', action: 'list' }),
  'gate.logs': entry({ tool: 'flow_gate', action: 'logs' }),
  'gate.rm': entry({ tool: 'flow_gate', action: 'remove' }),
  'gate.run': entry({ tool: 'flow_gate', action: 'run' }),
  'gate.seed-migrate': entry({ proxy: true }),
  'gate.show': entry({ tool: 'flow_gate', action: 'show' }),
  'gate.update': entry({ tool: 'flow_gate', action: 'update' }),

  // 心跳生命周期归插件（agent/created 开、agent/disposed 关），工具面不给模型开关。
  'heartbeat.end': entry({
    absent:
      '心跳由插件在 agent/created 与 agent/disposed 自动开关；模型侧只经 flow_heartbeat update/list/status/gc/rm 读写内容。手工 start/end 只留 CLI 逃生口，不进工具面（否则模型能伪造/掐断会话心跳）。',
  }),
  'heartbeat.gc': entry({ tool: 'flow_heartbeat', action: 'gc' }),
  'heartbeat.list': entry({ tool: 'flow_heartbeat', action: 'list' }),
  'heartbeat.rm': entry({ tool: 'flow_heartbeat', action: 'rm' }),
  'heartbeat.start': entry({
    absent: '同 heartbeat.end：生命周期归插件；主会话心跳在 agent/created 自动开启，工具面不提供 start。',
  }),
  'heartbeat.status': entry({ tool: 'flow_heartbeat', action: 'status' }),
  'heartbeat.update': entry({ tool: 'flow_heartbeat', action: 'update' }),

  init: entry({
    absent:
      'flow init 是装机/建 store 的一次性入口（由 mount config 与宿主面板触发）；模型侧透传会在任意 cwd 造出 .agents/flow，属于越界写，故不在工具面提供。',
  }),

  'instruction.add': entry({ proxy: true }),
  'instruction.ack': entry({ proxy: true }),
  'instruction.list': entry({ proxy: true }),

  list: entry({ tool: 'flow_list' }),
  mode: entry({ proxy: true }),
  new: entry({ tool: 'flow_new' }),

  /* M3（T-20261201233719）：项目 ↔ 远程仓绑定是**运维动作**——变的是「本机工作副本连哪个
     远程仓」，不是模型可改的账本状态。三个命令一律登记 absent：不新增模型可见工具，也不进
     flow_cli 透传白名单；只读投影已并入 flow_status 的 data.remote 与 flow doctor 的
     remote-binding 项，模型照旧看得到结论。 */
  'remote.bind': entry({
    absent:
      '运维动作：绑定写的是本机工作副本与远程仓的对应关系（.agents/flow/remote.json），不属于模型可改的账本状态；由人/运维在 CLI 侧执行。',
  }),
  'remote.unbind': entry({
    absent:
      '运维动作：解绑会改变项目「连哪个仓」的对应关系，模型会话不应替项目做这个决定；CLI 侧运维执行。',
  }),
  'remote.status': entry({
    absent:
      '只读投影已并入 flow_status 的 data.remote 与 flow doctor 的 remote-binding 项，单独一个命令不重复进工具面。',
  }),

  state: entry({ proxy: true }),
  status: entry({ tool: 'flow_status' }),

  'task.add': entry({ tool: 'flow_task', action: 'add' }),
  'task.analysis': entry({ tool: 'flow_task', action: 'analysis' }),
  'task.archive': entry({ proxy: true }),
  'task.art': entry({ tool: 'flow_task', action: 'art' }),
  'task.claim': entry({ tool: 'flow_task', action: 'claim' }),
  'task.dispatch': entry({ tool: 'flow_task', action: 'dispatch' }),
  'task.dispatch-ack': entry({ proxy: true }),
  'task.dispatch-close': entry({ proxy: true }),
  'task.dispatch-list': entry({ proxy: true }),
  'task.dispatch-queue': entry({ proxy: true }),
  'task.done': entry({ tool: 'flow_task', action: 'done' }),
  'task.link': entry({ proxy: true }),
  'task.list': entry({ tool: 'flow_task', action: 'list' }),
  /* M4（T-20261202131547）：薄卡派生阶段的两条命令——写的是远端（issue 评论 / PR 状态）
     与本地 lastKnown，不是台账状态迁移；工具面经 flow_cli 透传给实现者/运维用，不另开结构化动作。 */
  'task.note': entry({ proxy: true }),
  'task.sync': entry({ proxy: true }),
  // G4：task.veto 同键承载 veto/answer 两个 action，这里只登记 veto（flow_veto 的另一个 action 走 flow_cli 不收）。
  'task.veto': entry({ tool: 'flow_veto', action: 'veto' }),
  // G3：工具留痕是写盘动作，不给只读白名单。
  'trace.record': entry({ proxy: true }),
  'task.next': entry({ tool: 'flow_task', action: 'next' }),
  'task.normalize': entry({ proxy: true }),
  'task.prune': entry({
    absent:
      '物理删除任务卡是破坏性操作（task prune）：工具面不提供，避免模型批删台账；只保留 CLI 人手执行（默认 dry-run，--apply 前强制 backup，非终态一律拒绝）。',
  }),
  'task.release': entry({ tool: 'flow_task', action: 'release' }),
  'task.review': entry({ tool: 'flow_task', action: 'review' }),
  'task.rm': entry({ tool: 'flow_task', action: 'remove' }),
  'task.show': entry({ tool: 'flow_task', action: 'show' }),
  'task.sweep': entry({ proxy: true }),
  'task.unlink': entry({ proxy: true }),
  'task.update': entry({ tool: 'flow_task', action: 'update' }),
  'task.verify': entry({ tool: 'flow_task', action: 'verify' }),

  'trace.summary': entry({ proxy: true }),

  'unit.add': entry({ proxy: true }),
  'unit.list': entry({ proxy: true }),
  'unit.show': entry({ proxy: true }),
  'unit.verify': entry({ proxy: true }),

  'worktree.adopt': entry({ proxy: true }),
  'worktree.config': entry({ proxy: true }),
  'worktree.gc': entry({ proxy: true }),
  'worktree.list': entry({ proxy: true }),
  'worktree.merge': entry({ proxy: true }),
  'worktree.new': entry({ proxy: true }),
  'worktree.remove': entry({ proxy: true }),
})

/**
 * 只读白名单：**命令键 → 允许的 flag 名**（不是「命令键集合」，复审打回红-1）。
 *
 * 为什么必须带 flag 维度：`desc plan` 的只读形态只有 `--show`；同一个命令的
 * `--accept-current / --input / --rebuild / --amend / --rebase / --no-semantic-change`
 * 会经 `setDescriptionPlan` → `writeJsonAtomic` **写计划文件**。命令键相同、flag 不同，
 * 一个只是读、一个写盘 —— 只按命令键放行就等于给透传开后门。
 *
 * 口径（fail-closed）：
 *   - 数组里没列的 flag 一律拒，拒绝理由点名是哪个 flag；
 *   - 空数组 = 只允许「无 flag」调用；
 *   - `--root / --json / --help` 是全局 flag，由 flow_cli 自己补，不允许调用方在 flags 里给；
 *   - 表里只收「我确认过 handler 不写台账/计划/文件」的 flag（值本身仍可能是路径，见用例与风险说明）。
 */
export const READ_ONLY_FLAGS = Object.freeze({
  state: Object.freeze([]),
  contract: Object.freeze([]),
  doctor: Object.freeze(['stale-hours']),
  'config.get': Object.freeze(['key']),
  'config.explain': Object.freeze(['key', 'settings-json']),
  'trace.summary': Object.freeze(['since']),
  'check.list': Object.freeze([]),
  'check.staged': Object.freeze(['timeout', 'allow']),
  'check.release-baseline': Object.freeze(['marker', 'threshold', 'timeout']),
  'check.state': Object.freeze(['file', 'timeout']),
  'check.doc': Object.freeze(['file', 'type', 'timeout']),
  'check.decisions': Object.freeze([]),
  'check.experiments': Object.freeze([]),
  'check.tasks': Object.freeze(['type-map']),
  'check.description': Object.freeze(['task', 'strict']),
  'check.issue-drift': Object.freeze([]),
  // desc plan 只放行 --show（纯读 getDescriptionPlan）；其余模式全是写计划。
  'desc.plan': Object.freeze(['show']),
  'desc.show': Object.freeze(['path', 'graph']),
  'desc.status': Object.freeze([]),
  'instruction.list': Object.freeze(['unread']),
  'task.dispatch-list': Object.freeze(['stale', 'orphan', 'session', 'agent']),
  'unit.list': Object.freeze(['file', 'module', 'verbose', 'limit']),
  'unit.show': Object.freeze(['id']),
  'worktree.list': Object.freeze(['stale', 'verbose', 'limit']),
})

/** 只读命令键集合（由 READ_ONLY_FLAGS 派生，保持既有调用方与用例的形状不变）。 */
export const READ_ONLY_COMMANDS = Object.freeze(new Set(Object.keys(READ_ONLY_FLAGS)))

/** 某只读命令允许的 flag 名（未登记/非只读返回空数组）。 */
export function readOnlyAllowedFlags(key) {
  const list = READ_ONLY_FLAGS[key]
  return Array.isArray(list) ? list : []
}

/**
 * 只读命令的 flag 校验：`{ok:true}` 放行，`{ok:false, flag}` 拒绝（flag 为 null = flags 形状非法）。
 *
 * 值为 false/null/undefined 的键视为「没给这个 flag」，不参与判定（与 flagArgv 的省略语义一致）。
 */
export function readOnlyFlagVerdict(key, flags) {
  if (flags === undefined || flags === null) return { ok: true }
  if (typeof flags !== 'object' || Array.isArray(flags)) return { ok: false, flag: null, shape: true }
  const allowed = new Set(readOnlyAllowedFlags(key))
  for (const name of Object.keys(flags)) {
    const value = flags[name]
    if (value === undefined || value === null || value === false) continue
    if (allowed.has(name) === false) return { ok: false, flag: name }
  }
  return { ok: true }
}

const KEYS = new Set(Object.keys(MAPPING))

/** parity 表配的命令键集合（用例用来做双向相等断言）。 */
export function mappedCommandKeys() {
  return [...KEYS].sort()
}

/**
 * 把 flow_cli 的 `command` 归一成契约命令键。
 *
 * 接受三种写法：`"worktree merge"`（空格，工具推荐）、`"worktree.merge"`（带点）、
 * `"state"`（单段）。命令后的位置参数（如 `"task show T-1"`）不影响键解析：
 * 先试「前两段」键，再退「首段」键。**解析不出来就返回空串**，调用方据此 fail-closed，
 * 绝不猜一个相近命令去执行。
 */
export function commandKey(command) {
  if (typeof command !== 'string') return ''
  const text = command.trim().replace(/\s+/g, ' ')
  if (text === '') return ''
  if (KEYS.has(text)) return text
  const tokens = text.split(' ')
  if (tokens.length >= 2) {
    const two = tokens[0] + '.' + tokens[1]
    if (KEYS.has(two)) return two
  }
  return KEYS.has(tokens[0]) ? tokens[0] : ''
}

/** 读/写/未登记三分类；未登记不是写类，是「不许执行」。 */
export function commandClass(key) {
  if (KEYS.has(key) === false) return 'unknown'
  return READ_ONLY_COMMANDS.has(key) ? 'read' : 'write'
}

/** 一个命令键的 mapping 值；未登记返回 undefined（调用方 fail-closed）。 */
export function mappingOf(key) {
  return KEYS.has(key) ? MAPPING[key] : undefined
}