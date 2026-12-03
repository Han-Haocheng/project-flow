// project-flow TUI side panel: pure model + registration surface.
//
// No host, no React: the fixture is a trimmed copy of the /api/project-flow/state
// shape so the assertions stay readable and do not pin the whole payload.

/* 面板模型按宿主本地时区渲染固定时间戳（快照哈希随之变）：先钉时区再 import 面板模块。 */
import './helpers/pin-tz.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { panelModel, registerProjectFlowPanel } from '../packages/dsh-plugin/tui-panel.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const NOW = Date.parse('2026-10-31T18:30:00+08:00')

function fixture() {
  return {
    ok: true,
    generatedAt: '2026-10-31T18:28:26+08:00',
    contract: { source: '.agents/flow/flow.json', schema: 2, name: 'project-flow' },
    root: '/proj/project-flow',
    head: { sha: '7bb0fe0', branch: 'main', dirty: 0 },
    experiments: {
      enabled: true,
      total: 1,
      counts: { total: 1, open: 1, confirmed: 0, refuted: 0, abandoned: 0, inconclusive: 0, pivoted: 0 },
      items: [{ id: 'E-20261030-01', title: '队列延迟与吞吐', status: 'open' }],
      tree: [],
      groups: [],
    },
    tasks: {
      total: 3,
      counts: { draft: 1, active: 1, done: 1, archived: 0, other: 0 },
      current: null,
      active: [{ id: 'T-20261030-23', title: '实现：决策台账核心', status: 'active', branch: 'feat/tui-badge' }],
      recentDone: [{ id: 'T-20261030-22', title: '冻结决策契约', status: 'done', gate: 'pass' }],
      draft: [{ id: 'T-20261030-15', title: '实现侧栏面板的视图层与宽度截断边界', status: 'draft' }],
    },
    gates: [{
      id: 'precommit',
      title: '提交前暂存区检查',
      phase: 'commit',
      enabled: true,
      lastRun: { ok: true, started_at: '2026-10-31T11:59:32+08:00', durationMs: 59 },
    }],
    heartbeats: [
      { session: 'abc', title: '实现面板', goal: '让侧栏显示台账', status: 'working', stale: false, ageSeconds: 12 },
    ],
    decisions: {
      items: [{
        id: 'D-20261031-01',
        kind: 'choice',
        status: 'open',
        question: '面板是否隐藏空闲决策段？',
        blocks: ['T-20261030-23'],
        escalated: false,
        ageSeconds: 60,
      }],
      counts: { open: 1, blocking: 1, escalated: 0, answered: 0, withdrawn: 0, superseded: 0, total: 1 },
    },
    warnings: [],
  }
}

function allLines(model) {
  const lines = [model.header, model.meta, ...model.counters]
  for (const section of model.sections) {
    lines.push(section.title)
    for (const entry of section.rows) lines.push(entry.text)
  }
  lines.push(...model.footer.split('\n'))
  return lines.filter((line) => line !== '')
}

test('uninitialized payloads name the root and render no sections', () => {
  const shapes = [
    {},
    { ok: false, root: '/tmp/ws', error: { code: 'not-initialized', message: 'no flow store' } },
    { ok: true, root: '/tmp/ws', contract: null, tasks: null },
  ]
  for (const payload of shapes) {
    const model = panelModel(payload, { width: 60, height: 20, now: NOW })
    assert.match(model.header, /未初始化/)
    assert.deepEqual(model.sections, [])
    assert.deepEqual(model.counters, [])
    assert.match(model.footer, /flow init/)
  }
  const model = panelModel(shapes[1], { width: 60, height: 20, now: NOW })
  assert.match(model.footer, /未初始化：\/tmp\/ws/)
})

test('a read failure keeps the header and reports the error in the footer', () => {
  const model = panelModel({ ok: false, error: 'boom' }, { width: 60, height: 20, now: NOW })
  assert.equal(model.header, '项目流程 · project-flow')
  assert.deepEqual(model.sections, [])
  assert.match(model.footer, /读取失败：boom/)
})

test('ready payload counters, section order and task rows follow the web panel', () => {
  const model = panelModel(fixture(), { width: 60, height: 40, now: NOW })
  assert.match(model.meta, /main · 7bb0fe0 · 干净/)

  const counters = model.counters.join('\n')
  assert.match(counters, /任务 3（草稿 1 \/ 进行 1 \/ 完成 1）/)
  assert.match(counters, /实验 1/)
  assert.match(counters, /门禁 1/)

  assert.deepEqual(model.sections.map((section) => section.title), ['任务', '实验', '门禁', '心跳', '决策'])

  const taskRows = model.sections[0].rows
  assert.ok(taskRows.some((entry) => entry.text.includes('实现：决策台账核心')))
  const branchRow = taskRows.find((entry) => entry.text.includes('实现：决策台账核心'))
  assert.ok(branchRow.text.includes('· feat/tui-badge'), '任务行应带分支后缀：' + branchRow.text)
  assert.ok(!taskRows.find((entry) => entry.text.includes('冻结决策契约')).text.includes('· feat/'), '无分支的行不加后缀')
  assert.ok(taskRows.some((entry) => entry.text.includes('冻结决策契约')))
  assert.equal(taskRows.find((entry) => entry.text.includes('冻结决策契约')).text, '✓ 冻结决策契约')
  for (const entry of taskRows) {
    assert.ok(!entry.text.startsWith('T-'), 'task rows must not lead with the raw id: ' + entry.text)
    assert.ok(!entry.text.includes('T-20261030-23'), 'task ids stay out of the compact row: ' + entry.text)
  }

  const gateRow = model.sections[2].rows[0]
  assert.match(gateRow.text, /提交前暂存区检查/)
  assert.equal(gateRow.tone, 'success')
})

test('心跳计数行用「活跃」，dead 判据同时认 liveness 与布尔 dead:true', () => {
  const payload = fixture();
  payload.heartbeats = [
    { session: 'a', goal: '还活着', status: 'working' },
    { session: 'b', goal: '只有布尔标记', status: 'working', dead: true },
    { session: 'c', goal: '有 liveness', status: 'working', liveness: 'dead' },
  ];
  const model = panelModel(payload, { width: 80, height: 40, now: NOW });
  const heartbeat = model.sections.find((section) => section.title === '心跳');
  assert.ok(heartbeat, 'heartbeat section missing');
  const header = heartbeat.rows[0].text;
  assert.equal(header, '活跃 1 · 已结束 2 / 共 3', 'the count line must use the web panel wording');
  assert.ok(!header.includes('working'), 'the count line must not mix English: ' + header);
  assert.equal(heartbeat.rows.filter((entry) => entry.text.startsWith('×')).length, 0, 'T-13：dead 行默认隐藏');
  assert.equal(heartbeat.rows.filter((entry) => entry.text.startsWith('▶')).length, 1, 'only the live beat is working');
  assert.ok(
    !heartbeat.rows.some((entry) => entry.text.includes('只有布尔标记')),
    'a beat with only `dead: true` must be hidden too'
  );
  assert.ok(
    heartbeat.rows.some((entry) => entry.text.includes('+2 条已隐藏（--all 见 CLI）')),
    'hidden count must be disclosed'
  );
});

test('实验区可选：enabled 非 strict-true 时无「实验」计数与区段，六态 tone 兜底', () => {
  for (const experiments of [undefined, { enabled: false, counts: {} }, { counts: {} }]) {
    const payload = fixture();
    if (experiments === undefined) delete payload.experiments;
    else payload.experiments = experiments;
    const model = panelModel(payload, { width: 80, height: 40, now: NOW });
    assert.ok(!model.counters.join(' ').includes('实验'), 'a closed area must drop the experiment counter');
    assert.ok(!model.sections.some((section) => section.title === '实验'), 'a closed area must drop the experiment section');
    assert.deepEqual(model.sections.map((section) => section.title), ['任务', '门禁', '心跳', '决策']);
  }

  const payload = fixture();
  payload.experiments = {
    enabled: true,
    total: 2,
    counts: { total: 2, open: 0, confirmed: 0, refuted: 0, abandoned: 0, inconclusive: 1, pivoted: 1 },
    items: [
      { id: 'E-1', title: '未定论实验', status: 'inconclusive' },
      { id: 'E-2', title: '转向实验', status: 'pivoted' },
    ],
    tree: [],
  };
  const model = panelModel(payload, { width: 80, height: 40, now: NOW });
  const section = model.sections.find((entry) => entry.title === '实验');
  assert.ok(section, 'an open area must render the experiment section');
  const rows = section.rows.filter((entry) => entry.text.includes('未定论实验') || entry.text.includes('转向实验'));
  assert.equal(rows.length, 2, 'both six-state rows must render');
  for (const entry of rows) assert.equal(entry.tone, 'accent', 'inconclusive/pivoted must fall back to the accent tone');
});

test('心跳计数行：dead=0 时不再输出「已结束 0」', () => {
  const model = panelModel(fixture(), { width: 80, height: 40, now: NOW });
  const heartbeat = model.sections.find((section) => section.title === '心跳');
  assert.equal(heartbeat.rows[0].text, '活跃 1 / 共 1');
});

test('心跳隐藏计数：hostHidden 计入总数并单列一行，=0 或缺省不显示', () => {
  const payload = fixture();
  payload.heartbeatsHidden = 2;
  const model = panelModel(payload, { width: 80, height: 40, now: NOW });
  const heartbeat = model.sections.find((section) => section.title === '心跳');
  assert.equal(heartbeat.rows[0].text, '活跃 1 / 共 3', 'the total must include host-hidden rows');
  assert.ok(
    heartbeat.rows.some((entry) => entry.text.includes('+2 条已隐藏（--all 见 CLI）')),
    'the hidden count line is missing: ' + heartbeat.rows.map((entry) => entry.text).join(' | ')
  );

  const plain = panelModel(fixture(), { width: 80, height: 40, now: NOW });
  assert.ok(!plain.sections.find((section) => section.title === '心跳').rows.some((entry) => entry.text.includes('已隐藏')));
  const zero = fixture();
  zero.heartbeatsHidden = 0;
  const zeroModel = panelModel(zero, { width: 80, height: 40, now: NOW });
  assert.ok(!zeroModel.sections.find((section) => section.title === '心跳').rows.some((entry) => entry.text.includes('已隐藏')));
});

test('every line is clipped to the requested width (CJK counted as one)', () => {
  const model = panelModel(fixture(), { width: 20, height: 40, now: NOW })
  const lines = allLines(model)
  for (const line of lines) {
    assert.ok(Array.from(line).length <= 20, 'line overflows width 20: ' + JSON.stringify(line))
  }
  assert.ok(lines.some((line) => line.endsWith('…')), 'expected at least one ellipsized row')
})

test('panelModel tolerates missing and malformed fields', () => {
  const payloads = [
    null,
    'nope',
    { ok: true, contract: { name: 'x' }, tasks: {} },
    { ok: true, contract: { name: 'x' }, tasks: { counts: null, active: 'no', draft: [null], recentDone: [{}] } },
    {
      ok: true,
      contract: { name: 'x' },
      tasks: {},
      experiments: null,
      gates: 'no',
      heartbeats: [null],
      decisions: { counts: null },
      warnings: 'no',
    },
  ]
  for (const payload of payloads) {
    let model
    assert.doesNotThrow(() => {
      model = panelModel(payload, { width: 28, height: 20, now: NOW })
    })
    assert.equal(typeof model.header, 'string')
    assert.ok(Array.isArray(model.sections))
  }
})

test('registerProjectFlowPanel registers the fixed descriptor', () => {
  let captured = null
  const dispose = () => {}
  const ctx = {
    get(name) {
      assert.equal(name, 'tuiPanels')
      return {
        register(descriptor) {
          captured = descriptor
          return dispose
        },
      }
    },
  }
  const result = registerProjectFlowPanel(ctx, { readState: async () => ({ ok: false, error: 'x' }) })
  assert.equal(result, dispose)
  assert.equal(captured.apiVersion, 1)
  assert.equal(captured.id, 'flow')
  assert.equal(captured.title, '项目流程')
  assert.equal(Array.from(captured.icon).length, 1)
  assert.equal(captured.order, 40)
  assert.equal(captured.minColumns, 28)
  assert.equal(typeof captured.component, 'function')
})

test('registration degrades to undefined when the service is absent or rejects', () => {
  assert.equal(registerProjectFlowPanel({ get() { return undefined } }, {}), undefined)
  assert.equal(registerProjectFlowPanel({ get() { return {} } }, {}), undefined)
  assert.equal(registerProjectFlowPanel({ get() { throw new Error('no service') } }, {}), undefined)
  assert.equal(registerProjectFlowPanel({ get() { return { register() { throw new Error('denied') } } } }, {}), undefined)
  assert.equal(registerProjectFlowPanel({}, {}), undefined)
})

// ------------------------------------------- last-good / stale（T-20261104-05）
//
// 组件本身要靠宿主 React 才能跑；这里用最小 hook 模拟器驱动真实的读链
// （useState/useRef/useEffect），断言「失败保留 last-good、只加一行 stale」。

/** 最小 React：按 hook 顺序保存槽位，state setter 标脏后重渲染。 */
function fakeReact() {
  const slots = []
  let cursor = 0
  let dirty = false
  const React = {
    useState(initial) {
      const index = cursor++
      if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = slots[index]
      return [
        slot.value,
        (next) => {
          slot.value = typeof next === 'function' ? next(slot.value) : next
          dirty = true
        },
      ]
    },
    useRef(initial) {
      const index = cursor++
      if (!slots[index]) slots[index] = { ref: { current: initial } }
      return slots[index].ref
    },
    useEffect(fn, deps) {
      const index = cursor++
      const slot = slots[index] || (slots[index] = {})
      const nextDeps = Array.isArray(deps) ? deps : []
      slot.fn = fn
      slot.nextDeps = nextDeps
      slot.changed =
        slot.deps === undefined ||
        nextDeps.length !== slot.deps.length ||
        nextDeps.some((dep, position) => !Object.is(dep, slot.deps[position]))
    },
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }
    },
  }
  return {
    React,
    render(component, props) {
      cursor = 0
      dirty = false
      return component(props)
    },
    runEffects() {
      for (const slot of slots) {
        if (!slot || typeof slot.fn !== 'function' || slot.changed !== true) continue
        if (typeof slot.cleanup === 'function') slot.cleanup()
        const cleanup = slot.fn()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null
        slot.deps = slot.nextDeps
        slot.changed = false
      }
    },
    isDirty: () => dirty === true,
  }
}

function mountPanel(options = {}) {
  const hostState = { cwd: options.cwd || '/ws/one' }
  let tick = 0
  const ui = {
    useAnimationTime: () => tick,
    Box: function Box() {},
    Text: function Text() {},
    Divider: function Divider() {},
  }
  const engine = fakeReact()
  let descriptor = null
  const ctx = {
    get() {
      return {
        register(value) {
          descriptor = value
          return () => {}
        },
      }
    },
  }
  registerProjectFlowPanel(ctx, {
    readState: options.readState,
    refreshMs: options.refreshMs === undefined ? 3000 : options.refreshMs,
    log: options.log,
  })
  const props = {
    React: engine.React,
    ui,
    host: { snapshot: () => ({ cwd: hostState.cwd }) },
    visible: true,
    focused: false,
    width: 60,
    height: 40,
  }
  let tree = null
  async function settle() {
    for (let round = 0; round < 20; round += 1) {
      tree = engine.render(descriptor.component, props)
      engine.runEffects()
      // 让 readState 的 promise 链落地；setState 会再次标脏。
      await new Promise((resolve) => setImmediate(resolve))
      if (engine.isDirty() === false) break
    }
    return tree
  }
  return {
    descriptor,
    settle,
    async tick(steps = 1) {
      tick += steps
      return settle()
    },
    setCwd(next) {
      hostState.cwd = next
    },
    tree: () => tree,
  }
}

/** 依次返回值；数组用尽后重复最后一项。Error 实例按 reject 处理。 */
function sequenceReader(sequence) {
  const calls = []
  return {
    calls,
    async readState(dir) {
      calls.push(dir)
      const value = sequence[Math.min(calls.length - 1, sequence.length - 1)]
      if (value instanceof Error) throw value
      if (typeof value === 'function') return value(dir)
      return value
    },
  }
}

function panelTexts(tree) {
  const found = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string' || typeof node === 'number') return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node !== 'object') return
    if (typeof node.type === 'function' && node.type.name === 'Text') {
      const children = node.props.children
      found.push({ text: typeof children === 'string' ? children : String(children ?? ''), color: node.props.color })
      return
    }
    if (typeof node.type === 'function' && node.type.name === 'Divider') return
    walk(node.props.children)
  }
  walk(tree)
  return found
}

const TIMEOUT = { ok: false, error: { code: 'state-timeout', message: 'state read timed out after 1800ms' } }
const NO_LEDGER = {
  ok: false,
  root: '/tmp/plain',
  error: { code: 'not-initialized', message: 'no flow store in /tmp/plain' },
}

function staleLines(lines) {
  return lines.filter((line) => line.text.startsWith('数据过期：'))
}

test('TUI last-good：ok:false 超时保留 good，只在 meta 后加一行 stale', async () => {
  const reader = sequenceReader([fixture(), TIMEOUT])
  const panel = mountPanel({ readState: reader.readState })
  await panel.settle()
  let lines = panelTexts(panel.tree())
  assert.ok(lines.some((line) => line.text.includes('任务 3')), '首读应显示 good 数据')
  assert.equal(staleLines(lines).length, 0)

  await panel.tick()
  lines = panelTexts(panel.tree())
  const stale = staleLines(lines)
  assert.equal(stale.length, 1, 'stale 必须只有一行：' + lines.map((line) => line.text).join(' | '))
  assert.match(stale[0].text, /^数据过期：state read timed out after 1800ms（上次成功 /)
  assert.equal(stale[0].color, 'yellow', 'stale 行 tone 必须是 warning')
  assert.ok(lines.some((line) => line.text.includes('任务 3')), 'last-good 数据仍在')
  assert.equal(lines.filter((line) => line.text.startsWith('读取失败：')).length, 0, '有 good 时不得显示错误卡')
  const texts = lines.map((line) => line.text)
  const metaIndex = texts.findIndex((text) => text.startsWith('main ·'))
  const staleIndex = texts.findIndex((text) => text.startsWith('数据过期：'))
  assert.equal(staleIndex, metaIndex + 1, 'stale 行紧跟 meta')
  assert.equal(reader.calls.length, 2)
})

test('连续多次超时：stale 不堆叠、画面不抖动，恢复成功后 stale 消失并刷新数据', async () => {
  const recovered = fixture()
  recovered.contract.name = 'recovered'
  recovered.tasks.total = 5
  recovered.tasks.counts = { draft: 0, active: 0, done: 5, archived: 0, other: 0 }
  recovered.tasks.active = []
  recovered.tasks.draft = []
  const reader = sequenceReader([fixture(), TIMEOUT, TIMEOUT, TIMEOUT, recovered])
  const panel = mountPanel({ readState: reader.readState })
  await panel.settle()
  const goodTexts = panelTexts(panel.tree()).map((line) => line.text)
  assert.equal(staleLines(panelTexts(panel.tree())).length, 0)

  await panel.tick()
  const firstStale = panelTexts(panel.tree())
  const snapshot = firstStale.map((line) => line.text)
  assert.equal(staleLines(firstStale).length, 1)
  await panel.tick()
  await panel.tick()
  const lines = panelTexts(panel.tree())
  assert.equal(staleLines(lines).length, 1, '连续超时只保留一行 stale')
  assert.deepEqual(lines.map((line) => line.text), snapshot, '连续超时不得堆叠或抖动')
  assert.deepEqual(
    snapshot.filter((text) => !text.startsWith('数据过期：')),
    goodTexts,
    '数据行保持首读快照',
  )

  await panel.tick()
  const afterRecovery = panelTexts(panel.tree())
  assert.equal(staleLines(afterRecovery).length, 0, '恢复成功后 stale 必须消失')
  assert.ok(
    afterRecovery.some((line) => line.text.includes('任务 5')),
    '恢复后应显示新数据：' + afterRecovery.map((line) => line.text).join(' | '),
  )
})

test('抛异常与 ok:false 同一条路径：都保留 good、只记一次日志', async () => {
  for (const failure of [TIMEOUT, new Error('state read timed out after 1800ms')]) {
    const logs = []
    const reader = sequenceReader([fixture(), failure])
    const panel = mountPanel({ readState: reader.readState, log: (message) => logs.push(message) })
    await panel.settle()
    await panel.tick()
    const lines = panelTexts(panel.tree())
    assert.ok(lines.some((line) => line.text.includes('任务 3')), '两种失败都必须保留 last-good')
    assert.equal(staleLines(lines).length, 1, '两种失败都必须只加一行 stale')
    assert.equal(lines.filter((line) => line.text.startsWith('读取失败：')).length, 0, '有 good 时不显示错误卡')
    await panel.tick()
    assert.equal(logs.length, 1, '同一失败只 log 一次，不随每次轮询重复')
    assert.match(logs[0], /^panel read failed: state read timed out after 1800ms$/)
  }
})

test('cwd 切换清空 last-good 与 stale：新工作区首读失败只显示错误卡', async () => {
  const calls = []
  let aReads = 0
  const readState = async (dir) => {
    calls.push(dir)
    if (dir === '/ws/a') {
      aReads += 1
      return aReads === 1 ? fixture() : TIMEOUT
    }
    return TIMEOUT
  }
  const panel = mountPanel({ cwd: '/ws/a', readState })
  await panel.settle()
  assert.ok(panelTexts(panel.tree()).some((line) => line.text.includes('任务 3')))
  await panel.tick()
  assert.equal(staleLines(panelTexts(panel.tree())).length, 1, '同一工作区超时应标 stale')

  panel.setCwd('/ws/b')
  await panel.tick()
  const lines = panelTexts(panel.tree())
  assert.deepEqual(calls, ['/ws/a', '/ws/a', '/ws/b'])
  assert.equal(staleLines(lines).length, 0, '不得把 /ws/a 的 stale 带到 /ws/b')
  assert.equal(lines.filter((line) => line.text.includes('任务 3')).length, 0, '不得显示 /ws/a 的 last-good')
  assert.ok(
    lines.some((line) => line.text.startsWith('读取失败：')),
    '/ws/b 首读失败应显示错误卡：' + lines.map((line) => line.text).join(' | '),
  )
})

test('首读失败才显示错误卡；not-initialized 仍是正常空态（不标 stale）', async () => {
  const timeoutFirst = mountPanel({ readState: sequenceReader([TIMEOUT]).readState })
  await timeoutFirst.settle()
  let lines = panelTexts(timeoutFirst.tree())
  assert.ok(lines.some((line) => line.text.startsWith('读取失败：')))
  assert.equal(staleLines(lines).length, 0)

  const throwFirst = mountPanel({ readState: sequenceReader([new Error('宿主张量失败')]).readState })
  await throwFirst.settle()
  lines = panelTexts(throwFirst.tree())
  assert.ok(lines.some((line) => line.text.startsWith('读取失败：宿主张量失败')))

  const uninitialized = mountPanel({ readState: sequenceReader([NO_LEDGER]).readState })
  await uninitialized.settle()
  lines = panelTexts(uninitialized.tree())
  assert.ok(lines.some((line) => line.text.includes('未初始化')), 'not-initialized 应渲染空态卡')
  assert.equal(lines.filter((line) => line.text.startsWith('读取失败：')).length, 0)
  assert.equal(staleLines(lines).length, 0)
})

test('panelModel 可选 staleNote：单参逐字节不变，只追加 staleNote 字段', () => {
  const single = panelModel(fixture())
  // 与 T-05 之前（HEAD 版 tui-panel.js）的输出逐字节一致。
  // task-88：心跳计数行由 `working N` 改为与 web 一致的 `活跃 N`（T-10 文案对齐）。
  // task-99（T-12 B3）：心跳计数行恒带「已结束 D」（与 web 的 hb.counts 对齐），
  // 其余字段未变；单参调用仍然不产出 `staleNote`。
  // 2026-11-08 心跳会话化：心跳行标题优先（title 先于 goal），活跃数计
  // working|idle|waiting；其余字段未变，单参调用依旧不产出 `staleNote`。
  // 2026-11-09 任务行分支徽标：fixture 的 active 行加了 `branch: 'feat/tui-badge'`，
  // 行文本随之带 ` · feat/tui-badge` 后缀；除此之外输出逐字节不变。
  const digest = createHash('sha256').update(JSON.stringify(single)).digest('hex')
  assert.equal(digest, '0006a0f40884dcbd713c45aaf9df7434c6d421ad40643dc2d7a4b25958a5005d')
  assert.equal(Object.hasOwn(single, 'staleNote'), false)

  const plain = panelModel(fixture(), { width: 60, height: 40, now: NOW })
  const withNote = panelModel(fixture(), {
    width: 60,
    height: 40,
    now: NOW,
    staleNote: { message: 'timed out', at: NOW - 60_000 },
  })
  assert.equal(withNote.staleNote, '数据过期：timed out（上次成功 1m 前）')
  const { staleNote, ...rest } = withNote
  assert.deepEqual(rest, plain, 'staleNote 不得改变其它字段')
  assert.equal(staleNote, '数据过期：timed out（上次成功 1m 前）')

  const clipped = panelModel(fixture(), {
    width: 20,
    height: 40,
    now: NOW,
    staleNote: { message: 'state read timed out after 1800ms', at: NOW },
  })
  assert.ok(Array.from(clipped.staleNote).length <= 20, 'staleNote 也必须按宽度裁剪')
  assert.ok(clipped.staleNote.startsWith('数据过期：'))
})

test('TUI 与 web 用同一 Host fixture 对照：store 与 not-initialized 同形', () => {
  const storeFixture = JSON.parse(fs.readFileSync(path.join(ROOT, '.selftest', 'state-store.json'), 'utf8'))
  const storeModel = panelModel(storeFixture, { width: 80, height: 40, now: NOW })
  assert.match(storeModel.header, new RegExp(storeFixture.contract.name))
  assert.ok(
    storeModel.counters.join(' ').includes('任务 ' + storeFixture.tasks.total),
    'TUI 计数必须与 Host/web 同一 fixture 的 tasks.total 一致',
  )
  const fixtureExpEnabled = storeFixture.experiments && storeFixture.experiments.enabled === true
  assert.deepEqual(
    storeModel.sections.map((section) => section.title).slice(0, 3),
    fixtureExpEnabled ? ['任务', '实验', '门禁'] : ['任务', '门禁', '心跳'],
    'TUI section 顺序与 web 面板一致（实验区是否出现由 fixture 的 enabled 决定）',
  )
  assert.equal(Object.hasOwn(storeModel, 'staleNote'), false)

  const noLedger = JSON.parse(fs.readFileSync(path.join(ROOT, '.selftest', 'state-not-initialized.json'), 'utf8'))
  const noLedgerModel = panelModel(noLedger, { width: 80, height: 40, now: NOW })
  assert.match(noLedgerModel.header, /未初始化/)
  assert.match(noLedgerModel.footer, /flow init/)
  assert.deepEqual(noLedgerModel.sections, [])
})

test('web 零回归：client.js 的 stale/错误面未被 TUI 改动波及', () => {
  const webSource = fs.readFileSync(path.join(ROOT, 'packages', 'dsh-plugin', 'client.js'), 'utf8')
  // web 端自己的快照 + stale 机制仍在。
  assert.ok(webSource.includes('setErrorInfo'), 'web 面板仍用 errorInfo 保留快照')
  assert.ok(webSource.includes("'stale.text'"), 'web 的 stale 文案仍在')
  assert.ok(webSource.includes('setLastOkAt'), 'web 仍记录上次成功时间')
  // TUI 的 stale 只在客户端：不得把 TUI 概念/模块塞进 web 源码。
  assert.equal(/tui-panel|staleNote/.test(webSource), false, 'TUI stale 概念不得泄漏到 web client')
})


test('T-13 心跳可见性：stale 与 dead 默认隐藏，live/新鲜行保留，计数口径不变', () => {
  const payload = fixture();
  payload.heartbeats = [
    { session: 'live', goal: '活着', status: 'working', liveness: 'live', ageSeconds: 5 },
    { session: 'stale', goal: '可能已停', status: 'working', liveness: 'stale', stale: true, ageSeconds: 7 * 3600 },
    { session: 'dead', goal: '已结束', status: 'working', liveness: 'dead', dead: true, ageSeconds: 60 },
  ];
  const model = panelModel(payload, { width: 80, height: 40, now: NOW });
  const heartbeat = model.sections.find((section) => section.title === '心跳');
  const texts = heartbeat.rows.map((row) => row.text);
  assert.equal(texts[0], '活跃 1 · 已结束 1 / 共 3', 'counts 仍统计全部行');
  assert.ok(texts.some((text) => text.includes('活着')));
  assert.ok(!texts.some((text) => text.includes('可能已停')), 'stale 行隐藏');
  assert.ok(!texts.some((text) => text.includes('已结束 · ')), 'dead 行隐藏（标题不再作为行出现）');
  assert.ok(texts.some((text) => text.includes('+2 条已隐藏（--all 见 CLI）')), texts.join(' | '));
});

// ------------------------------------------------- T-13 A4：TUI 任务树前缀
function taskTreePayload({ active = [], draft = [], recentDone = [] } = {}) {
  const payload = fixture();
  payload.tasks = {
    total: active.length + draft.length + recentDone.length,
    counts: { draft: draft.length, active: active.length, done: recentDone.length, archived: 0, other: 0 },
    current: null,
    active,
    draft,
    recentDone,
  };
  return payload;
}

function taskSectionRows(payload) {
  const model = panelModel(payload, { width: 80, height: 40, now: NOW });
  const section = model.sections.find((item) => item.title === '任务');
  assert.ok(section, '任务段缺失');
  return section.rows.map((entry) => entry.text);
}

test('T-13 A4：链 A→B→C 的层级前缀，深度截断 3', () => {
  const texts = taskSectionRows(taskTreePayload({
    active: [
      { id: 'A', title: 'A', status: 'active', parent: null, depth: 0 },
      { id: 'B', title: 'B', status: 'active', parent: 'A', depth: 1 },
      { id: 'C', title: 'C', status: 'active', parent: 'B', depth: 2 },
      { id: 'D', title: 'D', status: 'active', parent: 'C', depth: 4 }, // 截断到 3
    ],
    draft: [],
  }));
  assert.equal(texts[0], '▶ A');
  assert.equal(texts[1], '▶ └─ B');
  assert.equal(texts[2], '▶ │ └─ C', 'depth 2 = 一层可见缩进 + └─');
  assert.equal(texts[3], '▶ │ │ └─ D', 'depth 4 截断到 3，与 depth 3 同缩进');
})

test('T-13 A4：跨组子任务按根行渲染并标 [父在{组}]', () => {
  const texts = taskSectionRows(taskTreePayload({
    active: [
      { id: 'A1', title: '活跃根', status: 'active', parent: null, depth: 0 },
      { id: 'A-child', title: '活跃子', status: 'active', parent: 'D1', depth: 1 },
    ],
    draft: [
      { id: 'D1', title: '草稿根', status: 'draft', parent: null, depth: 0 },
      { id: 'D-child', title: '草稿子', status: 'draft', parent: 'A1', depth: 1 },
    ],
  }));
  const activeChild = texts.find((text) => text.includes('活跃子'));
  assert.ok(activeChild.startsWith('▶ 活跃子'), '跨组子任务按根行渲染（无缩进前缀）: ' + activeChild);
  assert.ok(activeChild.endsWith('[父在草稿]'), activeChild);
  const draftChild = texts.find((text) => text.includes('草稿子'));
  assert.ok(draftChild.startsWith('· 草稿子'), draftChild);
  assert.ok(draftChild.endsWith('[父在进行中]'), draftChild);
  // 同组根行不出现标记。
  assert.ok(!texts.find((text) => text.includes('活跃根')).includes('[父在'));
})

test('T-13 A4：行数上限只计渲染行（含子行），超出显示还有 N 条', () => {
  const active = [
    { id: 'R1', title: '根一', status: 'active', parent: null, depth: 0 },
    { id: 'C1', title: '子一', status: 'active', parent: 'R1', depth: 1 },
    { id: 'R2', title: '根二', status: 'active', parent: null, depth: 0 },
    { id: 'C2', title: '子二', status: 'active', parent: 'R2', depth: 1 },
    { id: 'R3', title: '根三', status: 'active', parent: null, depth: 0 },
  ];
  const texts = taskSectionRows(taskTreePayload({
    active,
    draft: [
      { id: 'D1', title: '草稿一', status: 'draft', parent: null, depth: 0 },
      { id: 'D2', title: '草稿二', status: 'draft', parent: null, depth: 0 },
      { id: 'D3', title: '草稿三', status: 'draft', parent: null, depth: 0 },
      { id: 'D4', title: '草稿四', status: 'draft', parent: null, depth: 0 },
    ],
  }));
  const taskLines = texts.filter((text) => text.startsWith('▶ ') || text.startsWith('· '));
  assert.equal(taskLines.length, 4 + 3, 'MAX_ACTIVE=4 + MAX_DRAFT=3，按渲染行计');
  assert.ok(texts.includes('…另有 1 条进行中'), texts.join(' | '));
  assert.ok(texts.includes('…另有 1 条草稿'), texts.join(' | '));
  // 子行被计入上限：第 4 行仍是子行（而不是第 4 个根）。
  assert.equal(taskLines[3], '▶ └─ 子二');
})

test('T-13 A4：旧 payload（无 parent/depth）平铺、无前缀不崩', () => {
  const texts = taskSectionRows(taskTreePayload({
    active: [
      { id: 'A', title: '旧活跃', status: 'active' },
      { id: 'B', title: '旧活跃二', status: 'active' },
    ],
    draft: [{ id: 'D', title: '旧草稿', status: 'draft' }],
  }));
  assert.deepEqual(texts.filter((text) => text.startsWith('▶ ') || text.startsWith('· ')), [
    '▶ 旧活跃',
    '▶ 旧活跃二',
    '· 旧草稿',
  ]);
  assert.ok(!texts.some((text) => text.includes('└─') || text.includes('[父在')));
})

test('worktree payload：meta 同时给出台账分支与当前分支，心跳行带分支徽标', () => {
  /* 2026-11-08：linked worktree 会话读主工作区台账。TUI 与 web 头部口径一致：
     只显示单一分支会让「数据来自哪条分支」看起来像错的。 */
  const payload = fixture()
  payload.worktree = true
  payload.ledgerRoot = '/proj/project-flow'
  payload.currentHead = { sha: 'abc1234', branch: 'panel-wt', dirty: 0 }
  payload.heartbeats[0].branch = 'panel-wt'
  payload.heartbeats[0].worktree = '.agents/worktrees/panel-wt'

  const model = panelModel(payload, { width: 80, height: 40, now: NOW })
  assert.match(model.meta, /main · 7bb0fe0 · 干净/)
  assert.match(model.meta, /当前 panel-wt/)

  const heartbeat = model.sections.find((section) => section.title === '心跳')
  assert.ok(heartbeat.rows.some((row) => row.text.includes('panel-wt')), '心跳行必须标出分支')

  /* 旧 payload（无 worktree/currentHead/分支字段）保持原来的单分支 meta。 */
  const legacy = panelModel(fixture(), { width: 80, height: 40, now: NOW })
  assert.equal(/当前/.test(legacy.meta), false)
  assert.equal(legacy.meta, 'main · 7bb0fe0 · 干净')
})
test(
  '降级模式：CLI 不可用（payload.degraded）时模型给出可见标记，正常 payload 不多一个键',
  () => {
    const degraded = fixture()
    degraded.degraded = true
    degraded.degradedReason = 'cli-unavailable: spawn ENOENT'
    const model = panelModel(degraded, { width: 80, height: 40, now: NOW })
    assert.match(model.degradedNote, /降级模式/)
    assert.match(model.degradedNote, /spawn ENOENT/)

    /* 健康 payload 的投影必须保持原样：多出来的键会让 TUI 快照断言集体漂移。 */
    const healthy = panelModel(fixture(), { width: 80, height: 40, now: NOW })
    assert.equal(Object.hasOwn(healthy, 'degradedNote'), false)
  },
)

// ------------------------------------------ aspect 锁段（T-20261112211817）

test('aspect 段：有锁时渲染占用方/租约/ttl-only/排队，无锁或缺键时整块不出现', () => {
  const payload = fixture()
  payload.aspects = {
    available: true,
    livenessEvidence: 'ttl-only',
    counts: { total: 2, held: 1, releasable: 1 },
    items: [
      {
        aspect: 'semantics',
        state: 'held',
        releasable: false,
        evidence: 'ttl-only',
        leaseExpiresAt: new Date(NOW + 5 * 60_000).toISOString(),
        owner: { session: 'session-abcdef123456' },
        waiters: [{ session: 'session-waiting', since: new Date(NOW - 90_000).toISOString() }],
      },
      {
        aspect: 'cli',
        state: 'expired',
        releasable: true,
        evidence: 'registry',
        leaseExpiresAt: new Date(NOW - 60_000).toISOString(),
        owner: { session: 'old-session' },
        waiters: [],
      },
    ],
  }
  const model = panelModel(payload, { width: 80, height: 40, now: NOW })
  const section = model.sections.find((entry) => entry.title === 'aspect')
  assert.ok(section, '有锁时必须有 aspect 段')
  assert.match(section.rows[0].text, /占用 1 · 可回收 1 \/ 共 2/)
  const held = section.rows.find((row) => row.text.includes('semantics'))
  assert.match(held.text, /sess…123456|session-ab/, '占用方短 id')
  assert.match(held.text, /到期 5m/, '租约剩余')
  assert.match(held.text, /ttl-only/, 'ttl-only 必须标出')
  assert.match(held.text, /排队 1（最早 1m 前）/, '排队人数与最早等待')
  const expired = section.rows.find((row) => row.text.includes('cli'))
  assert.match(expired.text, /expired/, '非 held 状态直接标出')
  assert.match(expired.text, /已过期/, '过期租约与「没有租约」区分')

  /* 缺键 / 空 items 都整块隐藏（不画空态错误行）。 */
  const noKey = panelModel(fixture(), { width: 80, height: 40, now: NOW })
  assert.equal(noKey.sections.some((entry) => entry.title === 'aspect'), false)
  const empty = fixture()
  empty.aspects = { available: true, counts: { total: 0, held: 0, releasable: 0 }, items: [] }
  const emptyModel = panelModel(empty, { width: 80, height: 40, now: NOW })
  assert.equal(emptyModel.sections.some((entry) => entry.title === 'aspect'), false)
})
