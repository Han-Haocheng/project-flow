// T-20261118：工具面唯一清单（模式 → 工具名）。预设与注册都从这里派生。
export const SURFACE_TOOLS = Object.freeze({
  minimal: Object.freeze(['flow_status']),
  simple: Object.freeze(['flow_status', 'flow_new', 'flow_list', 'flow_done']),
})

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
