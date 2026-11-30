// T-20261118：工具面唯一清单（模式 → 工具名）。预设与注册都从这里派生。
export const SURFACE_TOOLS = Object.freeze({
  minimal: Object.freeze(['flow_status']),
  simple: Object.freeze(['flow_status', 'flow_new', 'flow_list', 'flow_done']),
})

/**
 * full 面的显式清单（含 flow_cli 长尾透传，D-20261130-01 hybrid 口径）。
 *
 * 为什么 full 也要有一份清单：`filterToolsBySurface` 对 full 是恒真、不看本表，
 * 而 mode-runtime 的 restrictFor/guardToolCall 用的是它自带的 ALL_NAMES 名单。
 * 两条路都没登记 flow_cli 时，将来谁把 full 改成白名单制，flow_cli 会**静默消失**
 * （症状是长尾命令突然全部不可用，且没有任何报错）。这里显式登记一条，
 * 用例断言 flow_cli 在 full 清单里、且不在 minimal/simple 里——「别漏在过滤表外」。
 */
export const FULL_SURFACE_TOOLS = Object.freeze([
  'flow_status',
  'flow_task',
  'flow_subtask',
  'flow_gate',
  'flow_exp',
  'flow_decision',
  'flow_heartbeat',
  'flow_veto',
  'flow_new',
  'flow_list',
  'flow_done',
  'flow_memory_recall',
  'flow_memory_remember',
  'flow_cli',
  'run_tests',
  'git_read',
  'edit_unit',
])

/** 该工具名是否属于 full 面（minimal/simple 的成员关系仍以 SURFACE_TOOLS 为准）。 */
export function inFullSurface(name) {
  return typeof name === 'string' && FULL_SURFACE_TOOLS.includes(name)
}

export function surfaceOf(modeResult) {
  const surface = modeResult?.capabilities?.toolSurface
  return typeof surface === 'string' ? surface : 'full'
}

export function surfaceAllows(surface, name) {
  if (surface === 'full') return true
  const list = SURFACE_TOOLS[surface]
  return Array.isArray(list) ? list.includes(name) : false
}

export function filterToolsBySurface(surface, definitions) {
  const list = Array.isArray(definitions) ? definitions : []
  return surface === 'full' ? list : list.filter((tool) => surfaceAllows(surface, tool?.name))
}
