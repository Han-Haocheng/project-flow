// 工具面 ↔ CLI 命令面 parity 守卫（D-20261130-01 hybrid 口径）。
//
// 判据三条：
//   a) packages/cli/lib/cli/contract.mjs 的 commandKeys()（105 条）与
//      packages/dsh-plugin/host/parity.mjs 的 MAPPING **双向相等**：CLI 新命令没登记 →
//      红（长尾黑洞）；parity 表里留着契约已删的命令 → 红（死条目）。
//   b) MAPPING 引用的 {tool, action} 必须在**注册的工具面**真实存在：工具名从
//      host/tools.mjs 与 tools/*.mjs 的定义里解析，action 取该工具的 enum；
//      指向不存在的工具、或工具里没有该 action → 红（改名/删动作后 parity 表就失联了）。
//   c) absent 条目必须带非空理由（「故意不提供」必须写清楚为什么，否则就是漏项）。
//
// 包边界说明：本文件 import packages/cli/lib/cli/contract.mjs 是**唯一允许**的跨包读，
// 而且只做断言（运行期插件绝不 import CLI；见 tools/cli.mjs 头部注释与
// test/t-20261130-cli-proxy.test.mjs）。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { commandKeys } from '../packages/cli/lib/cli/contract.mjs'
import { MAPPING, READ_ONLY_COMMANDS, commandClass, mappedCommandKeys } from '../packages/dsh-plugin/host/parity.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 注册面可能出现的工具文件（新增工具文件要同步这里，否则断言会漏）。 */
const TOOL_SOURCES = [
  'packages/dsh-plugin/host/tools.mjs',
  'packages/dsh-plugin/tools/tasks.mjs',
  'packages/dsh-plugin/tools/gates.mjs',
  'packages/dsh-plugin/tools/experiments.mjs',
  'packages/dsh-plugin/tools/subtasks.mjs',
  'packages/dsh-plugin/tools/memory.mjs',
  'packages/dsh-plugin/tools/simple.mjs',
  'packages/dsh-plugin/tools/cli.mjs',
]

/** tool 名 → action 集合（单动作工具为空集合）。解析源：name: 'flow_x' 起到下一个定义为止。 */
function toolActions() {
  const map = new Map()
  for (const rel of TOOL_SOURCES) {
    const text = readFileSync(path.join(REPO, rel), 'utf8')
    const hits = [...text.matchAll(/name: '(flow_[a-z_]+)'/g)]
    hits.forEach((hit, index) => {
      const end = index + 1 < hits.length ? hits[index + 1].index : text.length
      const block = text.slice(hit.index, end)
      const enumMatch = /action: \{[^}]*enum: \[([^\]]*)\]/.exec(block)
      const actions = enumMatch === null ? [] : [...enumMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1])
      map.set(hit[1], new Set(actions))
    })
  }
  return map
}

test('a) commandKeys() 与 MAPPING 双向相等（CLI 105 条命令都有归属）', () => {
  const contract = commandKeys()
  assert.equal(contract.length, 105, 'CLI 命令数变了：先补 MAPPING，再同步本数字')
  const missing = contract.filter((key) => Object.hasOwn(MAPPING, key) === false)
  assert.deepEqual(missing, [], '这些 CLI 命令没有 parity 归属（长尾黑洞）：' + missing.join(', '))
  const stale = mappedCommandKeys().filter((key) => contract.includes(key) === false)
  assert.deepEqual(stale, [], 'parity 表里留着契约已删除的命令：' + stale.join(', '))
})

test('b) MAPPING 引用的 {tool, action} 在注册的工具面真实存在', () => {
  const tools = toolActions()
  assert.ok(tools.size >= 10, '一个工具定义都没解析到：解析规则失效了')
  const unresolved = []
  for (const [key, entry] of Object.entries(MAPPING)) {
    if (typeof entry.tool !== 'string') continue
    const actions = tools.get(entry.tool)
    assert.ok(actions !== undefined, key + ' 指向未注册的工具 ' + entry.tool)
    if (entry.action === undefined) {
      assert.equal(actions.size, 0, key + ' 是单动作工具，但 ' + entry.tool + ' 声明了 action enum')
      continue
    }
    if (actions.has(entry.action)) continue
    unresolved.push(key + ' → ' + entry.tool + '.' + entry.action)
  }
  assert.deepEqual(
    unresolved,
    [],
    '结构化动作在注册面不存在（工具改名/删动作后 parity 表就失联了）：' + unresolved.join('; '),
  )
})

test('c) absent 条目必须带非空理由；三态互斥', () => {
  for (const [key, entry] of Object.entries(MAPPING)) {
    const shapes = ['tool', 'proxy', 'absent'].filter((name) => Object.hasOwn(entry, name))
    assert.equal(shapes.length, 1, key + ' 必须是 {tool} / {proxy} / {absent} 三选一')
    if (Object.hasOwn(entry, 'proxy')) assert.equal(entry.proxy, true, key + ' 的 proxy 只能为 true')
    if (Object.hasOwn(entry, 'absent')) {
      assert.equal(typeof entry.absent, 'string', key + ' 的 absent 理由必须是字符串')
      assert.ok(entry.absent.trim().length >= 10, key + ' 的 absent 理由太短（等于没写）')
    }
  }
})

test('d) 只读白名单只能列透传命令，且分类默认写类（fail-closed）', () => {
  for (const key of READ_ONLY_COMMANDS) {
    const entry = MAPPING[key]
    assert.ok(entry !== undefined, 'READ_ONLY_COMMANDS 里有未登记命令：' + key)
    assert.equal(entry.proxy, true, '只读白名单不该列结构化命令（结构化动作自带判权）：' + key)
    assert.equal(commandClass(key), 'read')
  }
  // 默认写类：任何没进白名单的命令都不是 read
  const notRead = mappedCommandKeys().filter((key) => READ_ONLY_COMMANDS.has(key) === false)
  for (const key of notRead) assert.equal(commandClass(key), 'write')
  assert.equal(commandClass('contract-removed'), 'unknown')
})

test('e) 目标结构化面覆盖到位（flow_task 14 / flow_gate 10 / flow_exp 9 / flow_decision 7 / flow_heartbeat 5 / flow_subtask 3 / flow_veto 2）', () => {
  const expected = {
    flow_task: ['list', 'show', 'add', 'update', 'remove', 'dispatch', 'done', 'next', 'verify', 'claim', 'release', 'art', 'analysis', 'review'],
    flow_gate: ['list', 'show', 'add', 'update', 'remove', 'run', 'enable', 'disable', 'logs', 'rules'],
    flow_exp: ['list', 'show', 'tree', 'add', 'update', 'review', 'productize', 'cleanup', 'remove'],
    flow_decision: ['ask', 'list', 'show', 'answer', 'withdraw', 'gc', 'update'],
    flow_heartbeat: ['update', 'list', 'status', 'gc', 'rm'],
  }
  for (const [tool, actions] of Object.entries(expected)) {
    const declared = actions.map((action) => ({ tool, action }))
    for (const entry of declared) {
      const key = Object.keys(MAPPING).find(
        (candidate) => MAPPING[candidate].tool === entry.tool && MAPPING[candidate].action === entry.action,
      )
      assert.ok(key !== undefined, '目标结构化面缺归属：' + entry.tool + ' action=' + entry.action)
    }
  }
  // flow_subtask / flow_veto 是**工具专有面**（CLI 没有 subtask/veto 命令，没有契约键）：
  // 它们只能在注册面里核对动作齐全。
  const toolOnly = {
    flow_subtask: ['add', 'update', 'remove'],
    flow_veto: ['veto', 'answer'],
  }
  const tools = toolActions()
  for (const [tool, actions] of Object.entries(toolOnly)) {
    const declared = tools.get(tool)
    assert.ok(declared !== undefined, '工具专有面缺工具：' + tool)
    for (const action of actions) assert.equal(declared.has(action), true, tool + ' 缺动作 ' + action)
  }
  // 单动作工具：契约命令 → 工具名（无 action）
  const single = Object.entries(MAPPING)
    .filter(([, entry]) => typeof entry.tool === 'string' && entry.action === undefined)
    .map(([key]) => key)
    .sort()
  assert.deepEqual(single, ['done', 'list', 'new', 'status'])
})
