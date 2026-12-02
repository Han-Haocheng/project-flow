// flow_cli（长尾透传，D-20261130-01 hybrid 口径）的守卫。
//
// 这组用例钉三件事：
//   1) 参数编码：flags 对象 → argv 是**数组**（无 shell），--json/--root 恒在末尾；
//   2) 信封归一：成功只认「退出码 0 + ok===true」，失败一律返回结构化 error（不抛栈），
//      stderr 只留尾部 ≤2KB；
//   3) 判权不是后门：结构化命令 / absent 命令 / 未登记命令 / 写类越权全部在 spawn 之前拒。
//      最后一类是重点——透传能改台账，判错一次就等于把阶段守卫与字段白名单全绕了。
//
// 用例不 spawn 真 CLI：`buildFlowCliTool({ run })` 注入执行器，断言 argv 与返回形状。

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildCliArgv,
  buildFlowCliTool,
  cliEntry,
  flagArgv,
  normalizeResult,
  parseEnvelope,
  tailOf,
} from '../packages/dsh-plugin/tools/cli.mjs'
import {
  READ_ONLY_COMMANDS,
  READ_ONLY_FLAGS,
  commandClass,
  commandKey,
  readOnlyAllowedFlags,
  readOnlyFlagVerdict,
} from '../packages/dsh-plugin/host/parity.mjs'
import { cliProxyDenyReason } from '../packages/dsh-plugin/host/enforce.mjs'
import { FULL_SURFACE_TOOLS, SURFACE_TOOLS, inFullSurface, surfaceAllows } from '../packages/dsh-plugin/host/surface.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * spawn 的 cwd 必须是**本仓真实根**：按绝对路径比较，不看目录名。
 *
 * 旧断言 `cwd.endsWith('project-flow')` 把「根目录叫什么」当了判据——本仓的分支都在
 * `.worktrees/<卡号>` 上工作，目录名是 `t-xxxx`，于是每个分支跑全量都会看到一条假红。
 */
function assertSpawnCwd(call) {
  assert.equal(path.resolve(call.options.cwd), path.resolve(REPO))
}

/** 一个假会话：preset 决定角色，header.origin='subagent' 让它不是主会话。 */
function agentOf(preset, header = {}) {
  return { id: 'sess-proxy', session: { cwd: REPO, header: { agentPreset: preset, origin: 'subagent', ...header } } }
}

/** 宿主 agents 注册表的最小替身：roots() 决定「是不是主会话」。 */
function ctxOf(roots) {
  return {
    get: (name) =>
      name === 'agents'
        ? { roots: () => roots, get: (id) => roots.find((agent) => agent.id === id) }
        : undefined,
  }
}

function envelopeOf(data, warnings = []) {
  return JSON.stringify({ schemaVersion: 1, ok: true, data, warnings })
}

function execOf(agent, ctx) {
  return { name: 'flow_cli', agent, ctx, arguments: {} }
}

/** 记录 argv 的假执行器。 */
function recorder(result) {
  const calls = []
  const run = async (argv, options) => {
    calls.push({ argv, options })
    return typeof result === 'function' ? result(argv, options) : result
  }
  return { run, calls }
}

test('flagArgv：true 是布尔 flag、数组重复、false/null 省略、键名必须 kebab-case', () => {
  assert.deepEqual(
    flagArgv({ confirm: true, card: 'T-1', 'expected-revision': 'abc', keep: false, n: 3, tags: ['a', 'b'], skip: null }),
    ['--card', 'T-1', '--confirm', '--expected-revision', 'abc', '--n', '3', '--tags', 'a', '--tags', 'b'],
  )
  assert.deepEqual(flagArgv(undefined), [])
  // 非法键名必须抛错：静默跳过会让调用方以为参数生效了（也可能拼出 -- 注入面）。
  assert.throws(() => flagArgv({ 'Bad Key': 1 }), /kebab-case/)
  assert.throws(() => flagArgv({ '_x': 1 }), /kebab-case/)
  assert.throws(() => flagArgv(['--x']), /flags 必须是对象/)
  assert.throws(() => flagArgv({ x: { nested: 1 } }), /只能是 string\/number\/boolean\/数组/)
})

test('commandKey：空格/带点/单段三种写法都归一到契约键，未知命令返回空串', () => {
  assert.equal(commandKey('worktree merge'), 'worktree.merge')
  assert.equal(commandKey('worktree.merge'), 'worktree.merge')
  assert.equal(commandKey('  check   list '), 'check.list')
  assert.equal(commandKey('state'), 'state')
  assert.equal(commandKey('task show T-20261130'), 'task.show')
  assert.equal(commandKey('frobnicate'), '')
  assert.equal(commandKey(''), '')
  assert.equal(commandKey(undefined), '')
})

test('buildCliArgv：位置参数原样、flag 数组化、--json 与 --root 恒在末尾', () => {
  const argv = buildCliArgv({ command: 'check list', flags: { state: 'open' }, root: '/tmp/root', entry: '/bin/flow.mjs' })
  assert.deepEqual(argv, ['/bin/flow.mjs', 'check', 'list', '--state', 'open', '--json', '--root', '/tmp/root'])
  // flag 写进 command 必须拒绝（否则能绕过 flags 校验塞 --root 之类）
  assert.throws(() => buildCliArgv({ command: 'state --root /etc', root: '/tmp' }), /flags 参数/)
  assert.throws(() => buildCliArgv({ command: '   ', root: '/tmp' }), /command 必填/)
})

test('cliEntry：默认指向本仓 packages/cli/bin/flow.mjs（插件不 import CLI，只 spawn）', () => {
  const previous = process.env.PROJECT_FLOW_CLI_BIN
  try {
    delete process.env.PROJECT_FLOW_CLI_BIN
    const entry = cliEntry()
    assert.equal(path.isAbsolute(entry), true)
    assert.equal(entry.endsWith(path.join('packages', 'cli', 'bin', 'flow.mjs')), true)
    process.env.PROJECT_FLOW_CLI_BIN = '/opt/other/flow.mjs'
    assert.equal(cliEntry(), '/opt/other/flow.mjs')
  } finally {
    if (previous === undefined) delete process.env.PROJECT_FLOW_CLI_BIN
    else process.env.PROJECT_FLOW_CLI_BIN = previous
  }
})

test('成功路径：解析 --json 信封，data 原样交回，exitCode=0', async () => {
  const { run, calls } = recorder({ code: 0, stdout: envelopeOf({ rows: [1, 2] }), stderr: '' })
  const tool = buildFlowCliTool({ run })
  const result = await tool.execute({ command: 'state' }, execOf(agentOf('pf-analyzer'), ctxOf([])))
  assert.equal(result.ok, true)
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.data, { rows: [1, 2] })
  assert.deepEqual(result.warnings, [])
  assert.equal(result.stderrTail, '')
  assert.deepEqual(calls[0].argv, [cliEntry(), 'state', '--json', '--root', REPO])
  // --root 由会话 cwd（本用例即本仓根）推得；spawn cwd 与它必须是同一个真实根
  const cliRoot = calls[0].argv[calls[0].argv.indexOf('--root') + 1]
  assert.equal(path.resolve(cliRoot), path.resolve(REPO))
  assertSpawnCwd(calls[0])
})

test('工作树形态：会话 cwd 在 .worktrees/<卡号> 下，spawn cwd 仍按真实根断言成立', async () => {
  // 目录形状照抄分支工作树：<tmp>/.worktrees/t-x。旧断言（endsWith('project-flow')）在这里必假，
  // 说明它测的是「目录叫什么」而不是「cwd 对不对」。
  const base = mkdtempSync(path.join(tmpdir(), 'flow-worktree-'))
  const worktree = path.join(base, '.worktrees', 't-x')
  mkdirSync(worktree, { recursive: true })
  try {
    const { run, calls } = recorder({ code: 0, stdout: envelopeOf({ rows: [] }), stderr: '' })
    const tool = buildFlowCliTool({ run })
    const agent = { id: 'sess-wt', session: { cwd: worktree, header: { agentPreset: 'pf-analyzer', origin: 'subagent' } } }
    const result = await tool.execute({ command: 'state' }, execOf(agent, ctxOf([])))
    assert.equal(result.ok, true, JSON.stringify(result.error ?? result.stderrTail))
    // --root 跟着会话 cwd 走（工作树路径）；spawn cwd 不跟，恒为本仓真实根
    const cliRoot = calls[0].argv[calls[0].argv.indexOf('--root') + 1]
    assert.equal(path.resolve(cliRoot), path.resolve(worktree))
    assertSpawnCwd(calls[0])
    assert.notEqual(path.resolve(calls[0].options.cwd), path.resolve(cliRoot))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('失败路径：非零退出 + ok:false 信封 → ok:false、error 原样、warnings 保留', async () => {
  const stdout = JSON.stringify({ schemaVersion: 1, ok: false, error: { code: 'invalid', message: 'bad input' }, warnings: ['w1'] })
  const { run } = recorder({ code: 2, stdout, stderr: 'trace\n' })
  const tool = buildFlowCliTool({ run })
  const result = await tool.execute({ command: 'check list' }, execOf(agentOf('pf-analyzer'), ctxOf([])))
  assert.equal(result.ok, false)
  assert.equal(result.exitCode, 2)
  assert.equal(result.error.code, 'invalid')
  assert.deepEqual(result.warnings, ['w1'])
  assert.equal(result.stderrTail, 'trace')
})

test('非 JSON 输出 / 巨大 stderr：不抛异常，stderrTail 截到 2KB', async () => {
  assert.equal(parseEnvelope('not json\n'), null)
  assert.equal(tailOf('x'.repeat(5000)).length, 2048)
  const { run } = recorder({ code: 1, stdout: 'boom\n', stderr: 'y'.repeat(5000) })
  const tool = buildFlowCliTool({ run })
  const result = await tool.execute({ command: 'unit list' }, execOf(agentOf('pf-reviewer'), ctxOf([])))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'cli-exit')
  assert.equal(result.stderrTail.length, 2048)
  // 混入警告行时按「最后一个可解析信封」兜底
  assert.deepEqual(parseEnvelope('warn: x\n' + envelopeOf({ a: 1 })).data, { a: 1 })
})

test('执行器抛错也被归一（spawn 失败不是栈）', async () => {
  const tool = buildFlowCliTool({
    run: async () => {
      throw new Error('spawn EACCES')
    },
  })
  const result = await tool.execute({ command: 'state' }, execOf(agentOf('pf-analyzer'), ctxOf([])))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'spawn-failed')
  assert.match(result.error.message, /EACCES/)
})

test('判权：结构化 / absent / 未登记 / 写类越权都在 spawn 之前拒', async () => {
  const { run, calls } = recorder({ code: 0, stdout: envelopeOf({}), stderr: '' })
  const tool = buildFlowCliTool({ run })

  const structured = await tool.execute({ command: 'task update', flags: { id: 'T-1' } }, execOf(agentOf('pf-implementer'), ctxOf([])))
  assert.equal(structured.ok, false)
  assert.equal(structured.error.code, 'use-structured-tool')
  assert.match(structured.error.message, /flow_task action=update/)

  const absent = await tool.execute({ command: 'heartbeat start' }, execOf(agentOf('pf-implementer'), ctxOf([])))
  assert.equal(absent.ok, false)
  assert.equal(absent.error.code, 'absent-command')
  assert.match(absent.error.message, /心跳/)

  const unknown = await tool.execute({ command: 'frobnicate' }, execOf(agentOf('pf-implementer'), ctxOf([])))
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'unknown-command')

  const readOnlyRole = await tool.execute({ command: 'worktree merge', flags: { card: 'T-1' } }, execOf(agentOf('pf-lead'), ctxOf([])))
  assert.equal(readOnlyRole.ok, false)
  assert.equal(readOnlyRole.error.code, 'denied')

  const noRole = await tool.execute({ command: 'worktree merge' }, execOf(agentOf(''), ctxOf([])))
  assert.equal(noRole.ok, false)
  assert.equal(noRole.error.code, 'denied')

  const mainSession = agentOf('pf-implementer')
  const mainDenied = await tool.execute({ command: 'worktree gc' }, execOf(mainSession, ctxOf([mainSession])))
  assert.equal(mainDenied.ok, false)
  assert.equal(mainDenied.error.code, 'denied')
  assert.match(mainDenied.error.message, /主会话/)

  const flagInCommand = await tool.execute({ command: 'state --root /etc' }, execOf(agentOf('pf-analyzer'), ctxOf([])))
  assert.equal(flagInCommand.ok, false)
  assert.equal(flagInCommand.error.code, 'usage')

  // 一次 CLI 都没起：这些拒绝全部发生在 spawn 之前。
  assert.deepEqual(calls, [])
})

test('放行路径：只读命令任何角色可调，写类命令给实现者子会话可调', async () => {
  const { run, calls } = recorder({ code: 0, stdout: envelopeOf({ ok: true }), stderr: '' })
  const tool = buildFlowCliTool({ run })

  const read = await tool.execute({ command: 'check list' }, execOf(agentOf('pf-reviewer'), ctxOf([])))
  assert.equal(read.ok, true)

  const write = await tool.execute({ command: 'worktree merge', flags: { card: 'T-1', confirm: true } }, execOf(agentOf('pf-implementer'), ctxOf([])))
  assert.equal(write.ok, true)
  assert.deepEqual(calls[1].argv, [cliEntry(), 'worktree', 'merge', '--card', 'T-1', '--confirm', '--json', '--root', REPO])
})

test('root 越界拒绝：只允许会话 cwd 或其子目录', async () => {
  const { run, calls } = recorder({ code: 0, stdout: envelopeOf({}), stderr: '' })
  const tool = buildFlowCliTool({ run })
  const result = await tool.execute({ command: 'unit list', root: '/etc' }, execOf(agentOf('pf-reviewer'), ctxOf([])))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'usage')
  assert.match(result.error.message, /越界/)
  assert.deepEqual(calls, [])
})

test('cliProxyDenyReason：命令分类 + 角色/会话的完整矩阵', () => {
  const ctx = ctxOf([])
  assert.equal(cliProxyDenyReason(ctx, agentOf('pf-reviewer'), { command: 'check list' }), undefined)
  assert.equal(cliProxyDenyReason(ctx, agentOf('pf-reviewer'), { command: 'desc plan' }), undefined)
  assert.match(cliProxyDenyReason(ctx, agentOf('pf-reviewer'), { command: 'desc render' }), /只读/)
  assert.match(cliProxyDenyReason(ctx, agentOf('pf-analyzer'), { command: 'worktree new' }), /只读/)
  assert.match(cliProxyDenyReason(ctx, agentOf('pf-lead'), { command: 'worktree new' }), /只读/)
  assert.equal(cliProxyDenyReason(ctx, agentOf('pf-implementer'), { command: 'worktree new' }), undefined)
  assert.equal(cliProxyDenyReason(ctx, agentOf('pf-worker'), { command: 'mode' }), undefined)
  assert.match(cliProxyDenyReason(ctx, agentOf(''), { command: 'worktree new' }), /未识别/)
  const main = agentOf('pf-implementer')
  assert.match(cliProxyDenyReason(ctxOf([main]), main, { command: 'worktree new' }), /主会话/)
  assert.match(cliProxyDenyReason(ctx, agentOf('pf-implementer'), { command: 'gate run' }), /结构化工具/)
  assert.match(cliProxyDenyReason(ctx, agentOf('pf-implementer'), { command: 'init' }), /不在工具面提供/)
  assert.match(cliProxyDenyReason(ctx, agentOf('pf-implementer'), { command: 'nope' }), /parity 表登记/)
  assert.match(cliProxyDenyReason(ctx, agentOf('pf-implementer'), undefined), /parity 表登记/)
  // 分类表本身的判据：只读白名单每条都真的是透传命令
  assert.equal(commandClass('state'), 'read')
  assert.equal(commandClass('worktree.merge'), 'write')
  assert.equal(commandClass('nope'), 'unknown')
  assert.ok(READ_ONLY_COMMANDS.size > 0)
})

test('工具面：flow_cli 在 full 清单、不在 minimal/simple，注册名与文件一致', async () => {
  assert.equal(FULL_SURFACE_TOOLS.includes('flow_cli'), true)
  assert.equal(inFullSurface('flow_cli'), true)
  assert.equal(inFullSurface('flow_not_a_tool'), false)
  assert.equal(SURFACE_TOOLS.minimal.includes('flow_cli'), false)
  assert.equal(SURFACE_TOOLS.simple.includes('flow_cli'), false)
  assert.equal(surfaceAllows('full', 'flow_cli'), true)
  assert.equal(surfaceAllows('simple', 'flow_cli'), false)
  assert.equal(buildFlowCliTool().name, 'flow_cli')
  const tool = buildFlowCliTool()
  assert.deepEqual(tool.parameters.required, ['command'])
  assert.equal(tool.parameters.additionalProperties, false)
  // description 必须写明判权限制（模型据此选路，不读源码）
  assert.match(tool.description, /核心写动作仍走结构化工具/)
  assert.match(tool.description, /fail-closed/)
})

test('normalizeResult：ok 只在「退出码 0 且信封 ok===true」时成立', () => {
  assert.equal(normalizeResult({ code: 0, stdout: envelopeOf({ v: 1 }), stderr: '' }).ok, true)
  assert.equal(normalizeResult({ code: 0, stdout: JSON.stringify({ ok: false, error: { code: 'x' } }), stderr: '' }).ok, false)
  // 信封 ok:true 但退出码非 0：以退出码为准（CLI 契约里两者必须一致，不一致就是失败）
  assert.equal(normalizeResult({ code: 3, stdout: envelopeOf({}), stderr: '' }).ok, false)
  // data 超预算就换成截断标记 + 预览（长尾可能返回整份快照，不能把上下文撑爆）
  // 门槛 1MB：实测 flow state 约 310KB 必须原样通过，只有真·巨量 payload 才截断
  const normal = normalizeResult({ code: 0, stdout: envelopeOf({ rows: 'x'.repeat(310_000) }), stderr: '' })
  assert.equal(normal.ok, true)
  assert.equal(normal.data.truncated, undefined)
  const huge = normalizeResult({ code: 0, stdout: envelopeOf({ rows: 'x'.repeat(1_200_000) }), stderr: '' })
  assert.equal(huge.ok, true)
  assert.equal(huge.data.truncated, true)
  assert.equal(huge.data.bytes > 1_000_000, true)
  assert.equal(huge.data.preview.length, 4000)
})

test('红-1：只读白名单命令 + 写 flag 必须 denied（desc plan 的写模式）', async () => {
  const { run, calls } = recorder({ code: 0, stdout: envelopeOf({}), stderr: '' })
  const tool = buildFlowCliTool({ run })
  const exec = execOf(agentOf('pf-reviewer'), ctxOf([]))
  // 这些 flag 全部会经 setDescriptionPlan 写 .agents/description 计划文件
  const writeFlags = [
    { 'accept-current': true, reason: '现状为准' },
    { input: '{}' },
    { rebuild: true },
    { amend: true, reason: 'x', files: 'a.mjs,b.mjs' },
    { rebase: true },
    { 'no-semantic-change': true, reason: 'x' },
    { template: 'src/x.mjs' },
  ]
  for (const flags of writeFlags) {
    const result = await tool.execute({ command: 'desc plan', flags }, exec)
    assert.equal(result.ok, false, JSON.stringify(flags))
    assert.equal(result.error.code, 'denied', JSON.stringify(flags))
    assert.match(result.error.message, /不放行 flag --/)
  }
  // 空白名单命令（state）任何 flag 都拒，并点名是哪个 flag
  const stateFlag = await tool.execute({ command: 'state', flags: { json: true } }, exec)
  assert.equal(stateFlag.error.code, 'denied')
  assert.match(stateFlag.error.message, /--json/)
  // 白名单内的只读 flag 放行（unit list --module 是 read-only）
  const unitOk = await tool.execute({ command: 'unit list', flags: { module: 'host' } }, exec)
  assert.equal(unitOk.ok, true)
  assert.deepEqual(calls.length, 1)
  assert.deepEqual(calls[0].argv, [cliEntry(), 'unit', 'list', '--module', 'host', '--json', '--root', REPO])
  // flags 形状非法同样 fail-closed
  assert.deepEqual(readOnlyFlagVerdict('state', ['x']), { ok: false, flag: null, shape: true })
  const shape = await tool.execute({ command: 'state', flags: ['--json'] }, exec)
  assert.equal(shape.error.code, 'denied')
  assert.match(shape.error.message, /flags 必须是对象/)
  // 全部拒绝路径都不该起 CLI
  assert.equal(calls.length, 1)
})

test('红-1b：白名单命令无 flag、或只给只读 flag，仍然 allowed（既有放行路径不误伤）', async () => {
  const { run, calls } = recorder({ code: 0, stdout: envelopeOf({}), stderr: '' })
  const tool = buildFlowCliTool({ run })
  const exec = execOf(agentOf('pf-analyzer'), ctxOf([]))
  const allowedCalls = [
    { command: 'state' },
    { command: 'desc plan' },
    { command: 'desc plan', flags: { show: true } },
    { command: 'desc show', flags: { graph: true } },
    { command: 'desc status' },
    { command: 'check list' },
    { command: 'unit list', flags: { file: 'x' } },
    { command: 'worktree list', flags: { stale: true } },
    { command: 'doctor', flags: { 'stale-hours': 12 } },
    { command: 'config get', flags: { key: 'gates.enabled' } },
  ]
  for (const args of allowedCalls) {
    const result = await tool.execute(args, exec)
    assert.equal(result.ok, true, JSON.stringify(args))
  }
  assert.equal(calls.length, allowedCalls.length)
  // 帮助函数本身：空数组命令只允许无 flag，desc.plan 只放行 show
  assert.deepEqual(readOnlyAllowedFlags('state'), [])
  assert.deepEqual(readOnlyAllowedFlags('desc.plan'), ['show'])
  assert.deepEqual(READ_ONLY_FLAGS['desc.plan'], ['show'])
  assert.equal(READ_ONLY_COMMANDS.has('desc.plan'), true)
  assert.deepEqual(readOnlyFlagVerdict('desc.plan', undefined), { ok: true })
  assert.deepEqual(readOnlyFlagVerdict('desc.plan', { show: true }), { ok: true })
  assert.deepEqual(readOnlyFlagVerdict('desc.plan', { 'accept-current': true }), { ok: false, flag: 'accept-current' })
  // 值为 false/null 的键等于没给（与 flagArgv 的省略语义一致）
  assert.deepEqual(readOnlyFlagVerdict('desc.plan', { 'accept-current': false }), { ok: true })
})

test('红-8：真 spawn 端到端（不注入 run）——state 信封解析 + ok:true', async (t) => {
  if (existsSync(cliEntry()) === false) {
    t.skip('CLI 入口不存在：' + cliEntry())
    return
  }
  if (existsSync(path.join(REPO, '.agents', 'flow')) === false) {
    t.skip('仓库没有 .agents/flow store：真 spawn 的 state 会返回 ok:false')
    return
  }
  const tool = buildFlowCliTool()
  const result = await tool.execute({ command: 'state' }, execOf(agentOf('pf-reviewer'), ctxOf([])))
  assert.equal(result.ok, true, JSON.stringify(result.error ?? result.stderrTail))
  assert.equal(result.exitCode, 0)
  assert.equal(result.stderrTail, '')
  assert.equal(typeof result.data, 'object')
  assert.equal(result.data === null, false)
  assert.equal(Array.isArray(result.warnings), true)
})
