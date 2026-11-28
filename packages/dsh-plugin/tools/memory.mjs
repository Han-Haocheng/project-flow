// T-20261118：记忆桥接（方案 B）。只转发到宿主 mnemon 服务，不自建存储。
import { isPlainObject } from '../../core/entry/fs.mjs'

const WRITE_ROLES = new Set(['lead', 'analyzer', 'reviewer'])

function sessionOf(exec) {
  const agent = exec !== null && exec !== undefined ? exec.agent : undefined
  const session = isPlainObject(agent) ? agent.session : undefined
  const id = isPlainObject(session) && typeof session.id === 'string' ? session.id : ''
  return { id, header: isPlainObject(session) && isPlainObject(session.header) ? session.header : {} }
}

function roleOf(exec) {
  const header = sessionOf(exec).header
  const preset = typeof header.agentPreset === 'string' ? header.agentPreset : ''
  if (preset === 'pf-lead') return 'lead'
  if (preset === 'pf-analyzer') return 'analyzer'
  if (preset === 'pf-reviewer') return 'reviewer'
  if (preset === 'pf-implementer' || preset === 'pf-worker') return 'implementer'
  return 'main'
}

function mnemonOf(ctx) {
  const service = ctx !== null && typeof ctx.get === 'function' ? ctx.get('mnemon') : undefined
  if (service === null || service === undefined) throw new Error('记忆服务不可用：宿主未挂载 mnemon 服务（flow_memory_* 需要 mnemon）')
  if (typeof service.recall !== 'function' || typeof service.remember !== 'function') throw new Error('记忆服务不可用：mnemon 服务缺少 recall/remember 接口')
  return service
}

function render(name, value) {
  const ok = value !== null && typeof value === 'object' && value.ok === false ? false : true
  const text = ok
    ? name + ' — ' + JSON.stringify(value)
    : name + ' 失败：' + String(value?.error?.message ?? value?.error ?? '')
  return [{ type: 'text', text }]
}

export function buildMemoryRecallTool(ctx) {
  return {
    name: 'flow_memory_recall',
    description: 'project-flow 记忆桥：召回宿主 mnemon 中已有结论（只读）。服务不可用时明确报错。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
        mode: { type: 'string', enum: ['smart', 'keyword', 'basic'] },
      },
      required: ['query'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 30_000,
    output: { schema: { type: 'object' }, render: (args, value) => render('flow_memory_recall', value) },
    async execute(args, exec) {
      const service = mnemonOf(ctx)
      const session = sessionOf(exec)
      if (session.id === '') throw new Error('flow_memory_recall: 缺少 session id，无法定位 mnemon 记忆空间')
      const request = { query: String(args?.query ?? ''), ...(args?.limit === undefined ? {} : { limit: args.limit }), ...(args?.mode === undefined ? {} : { mode: args.mode }) }
      if (request.query.trim() === '') throw new Error('flow_memory_recall: query 不能为空')
      return service.recall(session.id, request)
    },
  }
}

export function buildMemoryRememberTool(ctx) {
  return {
    name: 'flow_memory_remember',
    description: 'project-flow 记忆桥：把分析结论写入宿主 mnemon 并透传写入回执（receipt）。implementer 角色被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        category: { type: 'string' },
        importance: { type: 'integer' },
        tags: { type: 'array', items: { type: 'string' } },
        entities: { type: 'array', items: { type: 'string' } },
        memoryBodyId: { type: 'string' },
      },
      required: ['content'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: 30_000,
    output: { schema: { type: 'object' }, render: (args, value) => render('flow_memory_remember', value) },
    async execute(args, exec) {
      const role = roleOf(exec)
      if (role === 'implementer') throw new Error('flow_memory_remember: implementer 角色只读记忆（不写结论）；用 flow_memory_recall')
      const service = mnemonOf(ctx)
      const session = sessionOf(exec)
      if (session.id === '') throw new Error('flow_memory_remember: 缺少 session id，无法定位 mnemon 记忆空间')
      const request = { ...args, source: 'agent' }
      if (typeof request.content !== 'string' || request.content.trim() === '') throw new Error('flow_memory_remember: content 不能为空')
      return service.remember(session.id, request)
    },
  }
}

export { roleOf }
