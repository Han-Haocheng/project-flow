// project-flow — flow_cli：长尾透传工具（D-20261130-01 hybrid 口径）。
//
// 为什么是「透传」而不是「把 104 条命令都包成工具」：
// 1) 核心写动作留在结构化工具里（flow_task / flow_gate / flow_exp / flow_decision /
//    flow_heartbeat / flow_subtask / flow_veto / flow_new / flow_done / flow_list）。
//    它们的 schema、字段白名单、阶段守卫是**唯一真源**，复制成透传必然漂移。
// 2) 长尾命令（desc / check / worktree / unit / aspect / config / trace / mode ...）
//    零漂移地调 CLI：`node packages/cli/bin/flow.mjs <cmd> --json --root <root>`，
//    把 --json 信封原样交回（single source of truth 是 CLI 本体）。
// 3) 判权不在这里发明：命令分类在 host/parity.mjs（只读白名单 + 默认写类），
//    角色/会话判定复用 host/enforce.mjs 的 cliProxyDenyReason（与 guard 同一份谓词）。
//    结果：未登记命令、结构化命令、absent 命令、写类命令越权，全部在执行前拒掉，
//    连 spawn 都不会发生 —— 透传因此不是后门。
// 4) 包边界：本文件**绝不 import packages/cli/**（插件只走 packages/core/entry/），
//    只能 spawn 它。CLI 入口路径与 index.js 的 cliStateEntry() 同一条解析规则。
//
// 失败不抛异常：返回 { ok:false, exitCode, error, warnings, stderrTail }，
// 让模型看到判据（错误码）而不是一个栈。

import { execFile } from 'node:child_process'
import { isAbsolute, join, relative, resolve } from 'node:path'

import { PACKAGE_ROOT } from '../host/shared.mjs'
import { commandKey, mappingOf } from '../host/parity.mjs'
import { cliProxyDenyReason } from '../host/enforce.mjs'

/** 单次透传的上限：长尾命令都是短命令；gate run 这类长跑仍走结构化 flow_gate。 */
const TIMEOUT_MS = 120_000
const MAX_BYTES = 4 * 1024 * 1024
/** stderr 只留尾部：CLI 失败时前面全是上下文，判据在最后几行。 */
const STDERR_TAIL = 2048
const MAX_WARNINGS = 20

/**
 * 被 spawn 的 CLI 入口。
 *
 * 与 index.js 的 `cliStateEntry()` 同一口径：`PROJECT_FLOW_CLI_BIN` 显式设置时优先
 * （换仓库布局的部署可覆盖），否则按本仓布局拼绝对路径。这里重新实现而不是从
 * index.js 导入，是为了避免「工具 ← 入口」的循环 import（index.js 反过来要注册本工具）。
 */
export function cliEntry() {
  const override = typeof process.env.PROJECT_FLOW_CLI_BIN === 'string' ? process.env.PROJECT_FLOW_CLI_BIN.trim() : ''
  return override !== '' ? override : join(PACKAGE_ROOT, 'packages', 'cli', 'bin', 'flow.mjs')
}

/** 合法 flag 名（kebab-case）：拒绝 `--` 前缀、大写、空格、下划线，堵住拼串注入面。 */
const FLAG_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/

/**
 * `flags` 对象 → CLI argv 片段（**数组参数，绝不拼 shell**）。
 *
 * 编码口径：true → `--flag`；数组 → 重复 `--flag v`；字符串/数字 → `--flag v`；
 * false/null/undefined → 省略（与 CLI 的布尔 flag 语义一致）。键名非法直接抛错：
 * 静默跳过会让调用方以为参数生效了。
 */
export function flagArgv(flags) {
  const argv = []
  if (flags === undefined || flags === null) return argv
  if (typeof flags !== 'object' || Array.isArray(flags)) throw new Error('flow_cli: flags 必须是对象')
  for (const key of Object.keys(flags).sort()) {
    if (FLAG_NAME.test(key) === false) {
      throw new Error('flow_cli: flag 名必须是 kebab-case（例 expected-revision），收到 ' + JSON.stringify(key))
    }
    pushValue(argv, '--' + key, flags[key])
  }
  return argv
}

function pushValue(argv, name, value) {
  if (value === undefined || value === null || value === false) return
  if (value === true) {
    argv.push(name)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) pushValue(argv, name, item)
    return
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    argv.push(name, String(value))
    return
  }
  throw new Error('flow_cli: flag ' + name + ' 的值只能是 string/number/boolean/数组')
}

/**
 * 拼完整 argv：`[cliEntry, ...commandTokens, ...flags, --json, --root, root]`。
 *
 * `--json` 与 `--root` 恒在末尾：命令行里既拿不到「当前目录是哪个项目」，
 * 也不该让调用方决定输出格式（透传只解析 --json 信封）。
 */
export function buildCliArgv({ command, flags, root, entry = cliEntry() }) {
  const text = typeof command === 'string' ? command.trim().replace(/\s+/g, ' ') : ''
  if (text === '') throw new Error('flow_cli: command 必填（例 "worktree merge"）')
  const tokens = text.split(' ')
  if (tokens.some((token) => token.startsWith('-'))) {
    throw new Error('flow_cli: flag 要放 flags 参数，不要写进 command')
  }
  return [entry, ...tokens, ...flagArgv(flags), '--json', '--root', root]
}

/** stderr 尾部（不含整段），超过 STDERR_TAIL 从左侧截断。 */
export function tailOf(text) {
  const value = typeof text === 'string' ? text : ''
  const trimmed = value.endsWith('\n') ? value.slice(0, -1) : value
  return trimmed.length <= STDERR_TAIL ? trimmed : trimmed.slice(-STDERR_TAIL)
}

/**
 * 解析 CLI 的 JSON 输出。
 *
 * 契约是「一行信封」（emitJson 每次一行），但 CLI 子进程可能被前端警告混入 stdout，
 * 所以按「最后一个能解析成 {ok:boolean} 的行」兜底；都不行返回 null（调用方判失败）。
 */
export function parseEnvelope(stdout) {
  const text = typeof stdout === 'string' ? stdout : ''
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const candidates = [text.trim(), ...lines.slice().reverse()]
  for (const candidate of candidates) {
    if (candidate === '' || candidate.startsWith('{') === false) continue
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
    } catch {
      // 继续试下一行
    }
  }
  return null
}

/** 默认执行器：execFile + 数组参数（无 shell），永不 reject（失败归一成 code/stderr）。 */
export function runFlowCli(argv, options = {}) {
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : PACKAGE_ROOT
  const timeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : TIMEOUT_MS
  const entry = argv[0]
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [entry, ...argv.slice(1)],
      { cwd, timeout, maxBuffer: MAX_BYTES, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        // execFile：非零退出时 error.code 就是退出码；被超时/信号杀掉时没有退出码（null）。
        const code = error === null || error === undefined ? 0 : Number.isInteger(error.code) ? error.code : null
        const extra = error !== null && error !== undefined && String(stderr ?? '') === '' ? String(error.message ?? '') : ''
        resolvePromise({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') === '' ? extra : String(stderr ?? '') })
      },
    )
  })
}

function failure(code, message) {
  return { ok: false, exitCode: null, error: { code, message }, warnings: [], stderrTail: '' }
}

/**
 * data 上限（序列化字符数）：长尾命令可能返回整份快照，别把上下文撑爆（B1 输出预算）。
 * 实测 `flow state --json` 约 310KB，所以门槛定 1MB：正常读命令原样通过，
 * 真·巨量payload（如大 dump）才退化成「截断标记 + 预览」。
 */
const DATA_LIMIT = 1_000_000

/** 超限就换成「截断标记 + 预览」，而不是静默塞一个巨大 payload。 */
function capData(value) {
  if (value === undefined) return {}
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    return { data: { truncated: true, note: 'data 无法 JSON 序列化（循环引用或 BigInt），已丢弃' } }
  }
  if (typeof text !== 'string' || text.length <= DATA_LIMIT) return { data: value }
  return { data: { truncated: true, bytes: text.length, preview: text.slice(0, 4000) } }
}

/** 一个结果信封 → 工具的稳定返回形状；ok 只在「退出码 0 且信封 ok===true」时成立。 */
export function normalizeResult(result) {
  const envelope = parseEnvelope(result !== null && typeof result === 'object' ? result.stdout : '')
  const exitCode = Number.isInteger(result?.code) ? result.code : null
  const stderrTail = tailOf(result?.stderr)
  const warnings = Array.isArray(envelope?.warnings) ? envelope.warnings.slice(0, MAX_WARNINGS) : []
  if (envelope !== null && envelope.ok === true && exitCode === 0) {
    return { ok: true, exitCode, ...capData(envelope.data), warnings, stderrTail }
  }
  const error = envelope !== null && envelope.error !== null && typeof envelope.error === 'object'
    ? envelope.error
    : {
        code: 'cli-exit',
        message: stderrTail !== '' ? stderrTail : 'flow CLI 退出码 ' + String(exitCode === null ? 'null' : exitCode),
      }
  return { ok: false, exitCode, error, warnings, stderrTail }
}

/** 根目录：显式 --root 限定在会话 cwd 或其子目录（与 flow_new/flow_task 同一条越界规则）。 */
function resolveRoot(args, exec) {
  const session = exec !== null && exec !== undefined && exec.agent !== undefined ? exec.agent.session : undefined
  const base = resolve(session !== null && session !== undefined && typeof session.cwd === 'string' && session.cwd !== '' ? session.cwd : process.cwd())
  const requested = args !== null && typeof args === 'object' && typeof args.root === 'string' ? args.root.trim() : ''
  if (requested === '') return base
  const target = isAbsolute(requested) ? resolve(requested) : resolve(base, requested)
  const rel = relative(base, target)
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) {
    throw new Error('flow_cli: root 必须是会话工作目录或其子目录（拒绝越界：' + target + '）')
  }
  return target
}

/**
 * flow_cli 定义。
 *
 * `run` 可注入（只给用例）：真实路径恒为 spawn `process.execPath` + CLI 入口，
 * 不需要 shell、不依赖 PATH。`ctx` 是宿主 mount 期上下文，判权兜底时用；
 * 正常路径取 `exec.ctx`（本次调用所在会话）。
 */
export function buildFlowCliTool(options = {}) {
  const mountCtx = options.ctx
  const run = typeof options.run === 'function' ? options.run : (argv, runOptions) => runFlowCli(argv, runOptions)
  return {
    name: 'flow_cli',
    description:
      '长尾透传：按 command + flags 调 flow CLI 的 --json 信封（例 command="worktree merge"、flags={"card":"T-1","confirm":true}；true 为布尔 flag，数组表示重复 flag，字符串/数字为 --k v）。' +
      '核心写动作仍走结构化工具（flow_task/flow_gate/flow_exp/flow_decision/flow_heartbeat/flow_subtask/flow_veto/flow_new/flow_done/flow_list）：给结构化命令会直接拒绝并指向对应工具。' +
      '判权限制（fail-closed）：只有只读白名单命令（state/check.*/desc.show|plan|status/unit.list|show/worktree.list/config.get|explain/trace.summary/instruction.list/task.dispatch-list/doctor）任何角色可用；' +
      '写类命令要求实现者角色（pf-implementer/pf-worker）且不得是主会话，其余角色与未登记命令一律拒绝，且拒绝发生在 spawn 之前。',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'flow CLI 命令，空格分段（例 "worktree merge"、"check list"、"state"）；位置参数可跟在后面（例 "task show T-1"），--flag 一律放 flags',
        },
        flags: {
          type: 'object',
          description: 'kebab-case 键 → 值：true 表示布尔 flag，数组表示重复 flag，字符串/数字表示 --k v；false/null 省略',
          additionalProperties: {
            anyOf: [
              { type: 'boolean' },
              { type: 'string' },
              { type: 'number' },
              { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
            ],
          },
        },
        root: { type: 'string', description: '项目根（默认会话工作目录；只允许会话 cwd 或其子目录）' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    timeoutMs: TIMEOUT_MS + 10_000,
    output: {
      schema: { type: 'object' },
      render: (args, value) => {
        const ok = value !== null && typeof value === 'object' && value.ok === true
        const command = args !== null && typeof args === 'object' && typeof args.command === 'string' ? args.command : ''
        if (ok) return [{ type: 'text', text: 'flow_cli ' + command + ' → ok（exit 0）' }]
        const code = value?.error?.code ?? 'failed'
        const message = typeof value?.error?.message === 'string' ? value.error.message : ''
        return [{ type: 'text', text: 'flow_cli ' + command + ' 失败：' + String(code) + (message === '' ? '' : ' — ' + message) }]
      },
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      if (command === '') return failure('usage', 'flow_cli: command 必填（例 "worktree merge"）')
      if (command.split(/\s+/).some((token) => token.startsWith('-'))) {
        return failure('usage', 'flow_cli: flag 要放 flags 参数，不要写进 command')
      }
      const key = commandKey(command)
      if (key === '') {
        return failure('unknown-command', 'flow_cli: 命令 ' + JSON.stringify(command) + ' 没有在 parity 表登记（fail-closed）；先用只读命令探索或改用结构化工具')
      }
      const entry = mappingOf(key)
      if (entry === undefined) {
        return failure('unknown-command', 'flow_cli: ' + key + ' 没有 parity 登记（fail-closed）')
      }
      if (typeof entry.absent === 'string') {
        return failure('absent-command', 'flow_cli: ' + key + ' 不在工具面提供 —— ' + entry.absent)
      }
      if (typeof entry.tool === 'string') {
        const target = entry.action === undefined ? entry.tool : entry.tool + ' action=' + entry.action
        return failure(
          'use-structured-tool',
          'flow_cli: ' + key + ' 由结构化工具承载（' + target + '）；核心动作必须走结构化工具，透传只给长尾',
        )
      }
      // 判权兜底：guard 已判过一次（index.js 注册时挂），这里再判一次，宿主没有
      // tools.guard 时同样拦得住；写类命令在 spawn 之前就返回。
      const denial = cliProxyDenyReason(exec?.ctx ?? mountCtx, exec?.agent, input)
      if (typeof denial === 'string' && denial !== '') return failure('denied', denial)
      let root
      let argv
      try {
        root = resolveRoot(input, exec)
        argv = buildCliArgv({ command, flags: input.flags, root })
      } catch (error) {
        return failure('usage', error instanceof Error ? error.message : String(error))
      }
      let result
      try {
        result = await run(argv, { cwd: PACKAGE_ROOT, timeoutMs: TIMEOUT_MS })
      } catch (error) {
        return failure('spawn-failed', 'flow_cli: 无法启动 flow CLI：' + (error instanceof Error ? error.message : String(error)))
      }
      // 只读命令与写类命令走同一条归一（ok 判据只看退出码 + 信封，命令类别只影响判权）。
      return normalizeResult(result)
    },
  }
}
