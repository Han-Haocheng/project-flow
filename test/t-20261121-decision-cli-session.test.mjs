// T-20261121181408：`flow decision list` / `flow status` 是**全局视图**，不得按当前
// `DSH_SESSION_ID` 过滤。
//
// 失败方向：CLI 把 `decisionSessionInfo` 的 session 传给 `listDecisions` /
// `summarizeDecisions`，于是新会话（名下 0 条）里 `--all` 恒返回 0 条、counts 全 0，
// 历史决策在人工 CLI 面上"消失"。会话过滤只属于 agent 侧读面（每轮提醒 /
// `flow_decision` 工具），那条规则由 t-20261108-decision-session-scope.test.mjs 守。
//
// 夹具全部在 `os.tmpdir()` 下，只读仓库、只写临时目录；断言不写死仓库里的决策条数。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { initProject, listDecisions, loadContract, summarizeDecisions } from '../packages/core/lib/core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pf-decision-cli-session-${label}-`))
  TEMP_ROOTS.push(root)
  initProject(root, { name: `t-decision-cli-session-${label}`, noGates: true })
  return root
}

/**
 * Run the real CLI with an explicit `DSH_SESSION_ID`: `null` deletes it (the
 * "no session" legacy case), a string sets it. DSH_HOME is redirected under the
 * temp root so heartbeat lookups never read the real home directory.
 */
function runCli(root, args, session = null) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  env.DSH_HOME = path.join(root, '.dsh-home')
  if (typeof session === 'string' && session !== '') env.DSH_SESSION_ID = session
  const result = spawnSync(process.execPath, [BIN, '--root', root, ...args], {
    cwd: root,
    encoding: 'utf8',
    env,
  })
  assert.equal(result.error, undefined, `CLI 启动失败：${result.error?.message ?? ''}`)
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function parseJson(root, args, session) {
  const run = runCli(root, args, session)
  assert.equal(run.code, 0, `flow ${args.join(' ')} 退出码应为 0，实际 ${run.code}\n${run.stderr}`)
  const text = run.stdout.trim()
  assert.notEqual(text, '', `flow ${args.join(' ')} 期望 JSON 输出，实际为空`)
  const parsed = JSON.parse(text)
  assert.equal(parsed.ok, true, `flow ${args.join(' ')} 必须 ok=true：${text.slice(0, 200)}`)
  return parsed.data
}

function ask(root, session, question) {
  return parseJson(root, ['decision', 'ask', '--question', question, '--kind', 'input', '--rationale', 'CLI 会话过滤用例', '--json'], session).decision
}

function answer(root, session, id) {
  return parseJson(root, ['decision', 'answer', '--id', id, '--choice', 'yes', '--json'], session).decision
}

const idsOf = (items) => items.map((item) => item.id).sort()

test('decision list --all：新会话看到全局决策，而不是只有自己名下的', () => {
  const root = freshProject('list')
  const { contract } = loadContract(root)

  const a1 = ask(root, 'session-alpha', 'A 的问题一')
  const a2 = ask(root, 'session-alpha', 'A 的问题二')
  const b1 = ask(root, 'session-beta', 'B 的问题')
  const legacy = ask(root, null, '没有会话的旧问题')
  assert.equal(a2.asked_session, 'session-alpha', '夹具：CLI 必须把 DSH_SESSION_ID 记进 asked_session')
  assert.equal(b1.asked_session, 'session-beta')
  assert.equal(legacy.asked_session ?? null, null, '夹具：无 DSH_SESSION_ID 不写 asked_session')
  answer(root, 'session-alpha', a2.id)

  // 真值来源是读模型的全局视图（不传 session），不是写死的数字。
  const expectedAll = listDecisions(root, contract, { all: true })
  const expectedOpen = listDecisions(root, contract)
  const expectedCounts = summarizeDecisions(root, contract).counts
  assert.deepEqual(idsOf(expectedAll), idsOf([a1, a2, b1, legacy]), '夹具：全局读模型应含这 4 条')
  assert.deepEqual(idsOf(expectedOpen), idsOf([a1, b1, legacy]), '夹具：默认视图只含 open 的 3 条')

  // 关键断言：一个名下 0 条的会话（session-gamma）也必须看到全局记录。
  const all = parseJson(root, ['decision', 'list', '--all', '--json'], 'session-gamma')
  assert.deepEqual(idsOf(all.items), idsOf(expectedAll), '新会话的 --all 必须返回全局记录（不是 0 条）')
  assert.deepEqual(all.counts, expectedCounts, 'counts 必须与全局读模型一致（不是七项全 0）')

  const open = parseJson(root, ['decision', 'list', '--json'], 'session-gamma')
  assert.deepEqual(idsOf(open.items), idsOf(expectedOpen), '不带 --all 仍只列 open，且不按会话过滤')

  const answered = parseJson(root, ['decision', 'list', '--all', '--status', 'answered', '--json'], 'session-gamma')
  assert.deepEqual(idsOf(answered.items), idsOf([a2]), '--status 过滤仍生效（--all 不绕过它）')
})

test('flow status：决策计数是全局计数，不受当前 DSH_SESSION_ID 影响', () => {
  const root = freshProject('status')
  const { contract } = loadContract(root)

  ask(root, 'session-alpha', 'A 的问题')
  const b1 = ask(root, 'session-beta', 'B 的问题')
  ask(root, null, '没有会话的旧问题')
  answer(root, 'session-beta', b1.id)

  const expectedCounts = summarizeDecisions(root, contract).counts
  assert.equal(expectedCounts.total, 3, '夹具：3 条决策')
  assert.equal(expectedCounts.open, 2, '夹具：1 条已答、2 条 open')

  const status = parseJson(root, ['status', '--json'], 'session-gamma')
  assert.deepEqual(status.decisions.counts, expectedCounts, 'status 的决策计数必须是全局计数')
  assert.equal(status.decisions.counts.total, 3, '新会话里 status 不得把真实决策数压成 0')
})
