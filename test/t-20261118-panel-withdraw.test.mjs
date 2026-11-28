// T-20261118225412-03：面板开放 decision withdraw / cancelable 出口。
//
// 三层验证：
//  1. payload.decisions.open 只在 cancelable 的开放 choice 上带 withdraw 退路标记；
//  2. POST decision/answer 的 choice=withdraw 走 withdraw 语义（状态 withdrawn，reason 留痕）；
//  3. 客户端只对 kind=choice && cancelable 渲染专用出口，文案取 payload（不硬编码）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { addDecision, initProject, loadContract } from '../packages/core/lib/core.mjs'
import { buildSnapshot } from '../packages/core/lib/state-snapshot.mjs'
import { handleDecisionAnswer } from '../packages/dsh-plugin/host/routes.mjs'

const CLIENT = fileURLToPath(new URL('../packages/dsh-plugin/client.js', import.meta.url))
const ROOTS = []
after(() => {
  for (const root of ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

function fresh(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-panel-withdraw-' + label + '-'))
  ROOTS.push(root)
  initProject(root, { name: 'withdraw-' + label, noGates: true })
  return { root, contract: loadContract(root).contract }
}

const BASE_OPTIONS = [
  { id: 'fixed', label: '固定投影', impact: '面板稳定' },
  { id: 'raw', label: '原样透传', impact: '面板自行兜底' },
]

function ask(root, contract, extra = {}) {
  return addDecision(root, contract, {
    kind: 'choice',
    question: '面板要显示哪个投影？',
    rationale: '两个投影键集不同',
    recommendation: 'fixed',
    options: BASE_OPTIONS,
    asked_session: 'session-main',
    asked_turn: 1,
    ...extra,
  }).decision
}

function makeCtx(roots) {
  return {
    get(name) {
      if (name === 'webServer') return { getOrigin: () => 'http://localhost' }
      if (name === 'workspaceRegistry') return { list: () => roots.map((root) => ({ path: root, title: path.basename(root) })) }
      if (name === 'workingDirectory') return { get: () => roots[0] }
      return undefined
    },
  }
}

function callAnswer(ctx, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = 'POST'
  request.url = '/api/project-flow/decision/answer'
  request.headers = { origin: 'http://localhost', host: 'localhost' }
  const response = {
    statusCode: 0,
    payload: '',
    setHeader() {},
    writeHead(code) {
      this.statusCode = code
    },
    end(chunk) {
      if (chunk !== undefined) this.payload += String(chunk)
    },
  }
  return handleDecisionAnswer(ctx, request, response).then(() => response)
}

test('payload.decisions.open：cancelable 决策带 withdraw 退路，显式选项不被追加', async () => {
  const { root, contract } = fresh('projection')
  const cancelable = ask(root, contract, { cancelable: true })
  const explicit = ask(root, contract, {
    question: '用哪个动作处理这张卡？',
    options: [
      { id: 'modify', label: '改写', impact: '回到分析' },
      { id: 'delete', label: '删除', impact: '归档任务' },
    ],
    recommendation: 'modify',
  })
  const payload = await buildSnapshot({ root, realRoot: root, ledgerRoot: root, entry: { path: root, name: 'fixture' }, hostWarnings: [], now: Date.now() })
  const open = payload.decisions.open

  const cRow = open.find((row) => row.id === cancelable.id)
  assert.equal(cRow.cancelable, true, 'cancelable choice 必须让面板看见退路标记')
  assert.deepEqual(cRow.options.map((option) => option.id), ['fixed', 'raw', 'withdraw'])
  assert.equal(cRow.options.at(-1).label, '作废此决策', '退路文案由 Host 物化，面板不硬编码')

  const eRow = open.find((row) => row.id === explicit.id)
  assert.equal(eRow.cancelable, false, '显式选项（含 veto 的 modify/delete）不得被追加 withdraw')
  assert.deepEqual(eRow.options.map((option) => option.id), ['modify', 'delete'])
})

test('decision/answer：choice=withdraw 走 withdraw 语义（withdrawn + reason 留痕）', async () => {
  const { root, contract } = fresh('route')
  const decision = ask(root, contract, { cancelable: true })
  const response = await callAnswer(makeCtx([root]), { root, id: decision.id, choice: 'withdraw', note: '面板选择作废' })
  assert.equal(response.statusCode, 200, response.payload)
  const body = JSON.parse(response.payload)
  assert.equal(body.data.id, decision.id)
  assert.equal(body.data.status, 'withdrawn', 'withdraw 出口不是 answered')

  const saved = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'decisions', decision.id + '.json'), 'utf8'))
  assert.equal(saved.status, 'withdrawn')
  assert.equal(saved.withdraw.reason, '面板选择作废')
  assert.equal(saved.withdraw.by, 'user')
})

// --------------------------------------------------------------- client render

const ANCHOR = "    return {\n      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],"
const PROBE_NAME =
  "    return {\n      __probe: { normalizeOpenDecision, DecisionOpenRow },\n      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],"

const NOW = Date.parse('2026-11-18T12:00:00+08:00')

function collect(node, out) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const entry of node) collect(entry, out)
    return out
  }
  if (typeof node === 'string' || typeof node === 'number') {
    out.push({ text: String(node) })
    return out
  }
  if (typeof node === 'object') {
    out.push({ element: node })
    if (Array.isArray(node.children)) {
      for (const child of node.children) collect(child, out)
    }
  }
  return out
}

const elementsByClass = (node, className) =>
  collect(node, [])
    .filter((entry) => entry.element !== undefined)
    .map((entry) => entry.element)
    .filter(
      (element) =>
        element.props !== undefined &&
        typeof element.props.className === 'string' &&
        element.props.className.split(' ').includes(className),
    )

const textOf = (node) =>
  collect(node, [])
    .filter((entry) => entry.text !== undefined)
    .map((entry) => entry.text)
    .join(' ')

const t = (key) => key

async function loadClientProbe() {
  const source = fs.readFileSync(CLIENT, 'utf8')
  assert.equal(source.split(ANCHOR).length - 1, 1, 'client.js 的 probe 锚点必须恰好出现一次')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-panel-withdraw-probe-'))
  ROOTS.push(dir)
  const probeFile = path.join(dir, 'client.probe.cjs')
  fs.writeFileSync(probeFile, source.replace(ANCHOR, PROBE_NAME))

  const createElement = (type, props, ...children) => ({ type, props: props || {}, children })
  const ReactStub = {
    createElement,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => undefined,
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
  }
  let captured = null
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        captured = definition
        return definition
      },
    },
  }
  await import(pathToFileURL(probeFile).href)
  assert.ok(captured !== null, 'client.js 没有调用 window.__ModuleLoader__.load')
  const plugin = captured.factory((id) => {
    if (id === 'react') return ReactStub
    throw new Error('unexpected require(' + id + ')')
  })
  assert.ok(plugin.__probe, 'probe 注入失败')
  return plugin.__probe
}

test('client：cancelable 决策渲染「作废此决策」出口；非 cancelable 不渲染', async () => {
  const probe = await loadClientProbe()
  const render = (raw) => probe.DecisionOpenRow({ item: probe.normalizeOpenDecision(raw), t, now: NOW, chosen: null, answered: false })

  const cancelable = render({
    id: 'D-1',
    kind: 'choice',
    question: '选哪个？',
    options: [...BASE_OPTIONS, { id: 'withdraw', label: '作废此决策', impact: '按 withdraw 记录' }],
    cancelable: true,
    recommendation: 'fixed',
  })
  assert.equal(elementsByClass(cancelable, 'project-flow-decisionWithdraw').length, 1, 'cancelable choice 必须有退路出口')
  const cancelableText = textOf(cancelable)
  assert.ok(cancelableText.includes('作废此决策'), '退路文案来自 payload：' + cancelableText)
  assert.equal((cancelableText.match(/作废此决策/g) || []).length, 1, '退路不得同时出现在普通选项里')
  assert.ok(cancelableText.includes('固定投影'), '普通选项仍要渲染')

  const explicit = render({
    id: 'D-2',
    kind: 'choice',
    question: '用哪个动作？',
    options: [
      { id: 'modify', label: '改写', impact: '回到分析' },
      { id: 'delete', label: '删除', impact: '归档任务' },
    ],
    cancelable: false,
    recommendation: 'modify',
  })
  assert.equal(elementsByClass(explicit, 'project-flow-decisionWithdraw').length, 0, 'veto/显式选项不得出现退路出口')
  assert.equal(textOf(explicit).includes('作废此决策'), false)
  assert.ok(textOf(explicit).includes('改写'), '普通选项不受影响')

  const hardened = render({
    id: 'D-3',
    kind: 'choice',
    question: '显式同名选项？',
    options: [{ id: 'withdraw', label: '用户自定义退路', impact: '仅作为普通选项' }],
    cancelable: false,
  })
  assert.equal(elementsByClass(hardened, 'project-flow-decisionWithdraw').length, 0, 'cancelable=false 时不得凭选项 id 推断出口')
  assert.ok(textOf(hardened).includes('用户自定义退路'), '显式选项按普通选项渲染')
})
