// task-63：CLI 通道 `--stage`（D4 验收判据 3/4/6）。
//
// 这张卡只补**通道**：`stage` 早已在 core 的可更新白名单里并校验收值，缺的是
// packages/cli/bin/flow.mjs 的三处登记（`VALUE_FLAGS` 白名单、`SPEC.task.*.flags`、handler 字段循环）。
//
// 特别防的坑：`VALUE_FLAGS` 漏登记时的报错是「未知参数 --stage」——**看起来像功能没做，
// 实际是白名单没登记**，排查方向相反。所以第一条用例专门断言"它不是未知参数"。

import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { addTask, archiveTasks, drainWarnings, loadContract, updateTask } from '../packages/core/lib/core.mjs'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'packages', 'cli', 'bin', 'flow.mjs')
const ROOT = path.resolve(HERE, '..')
const BIN_SOURCE = fs.readFileSync(BIN, 'utf8')

/** CLI 实现源码：bin 入口 +（拆分后）lib/cli 命令模块；缺失目录时只扫 bin。 */
function cliImplementationSource() {
  const dir = path.join(ROOT, 'packages', 'cli', 'lib', 'cli')
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort() : []
  return [BIN_SOURCE, ...files.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))].join('\n')
}
const TEMP_ROOTS = []

after(() => {
  for (const dir of TEMP_ROOTS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function freshProject(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pf-stagecli-${label}-`))
  TEMP_ROOTS.push(root)
  const init = runCli(root, ['init', '--name', label, '--no-gates', '--json'])
  assert.equal(init.code, 0, init.stderr)
  return root
}

function runCli(cwd, args) {
  const env = { ...process.env }
  delete env.DSH_SESSION_ID
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

function taskFile(root, id) {
  return path.join(root, '.agents', 'tasks', `${id}.json`)
}

function readTask(root, id) {
  return JSON.parse(fs.readFileSync(taskFile(root, id), 'utf8'))
}

function backdateTask(root, id, when = '2026-11-13T16:00:00+08:00') {
  const record = readTask(root, id)
  record.created_at = when
  fs.writeFileSync(taskFile(root, id), JSON.stringify(record, null, 1))
}

function addTaskCli(root, title, extra = []) {
  const result = runCli(root, ['task', 'add', '--type', 'feat', '--title', title, ...extra, '--json'])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result.json.data
}

const NINE = [
  'created', 'queued-analysis', 'analyzing', 'queued-implementation', 'implementing',
  'queued-review', 'reviewing', 'done', 'archived',
]

// -------------------------------------------------- 判据 3：真能写入（且不是"未知参数"）

test('D4-3：--stage 真能写入（add 与 update），且**不是**「未知参数」', () => {
  const root = freshProject('write')

  // add 直接带 stage
  const created = addTaskCli(root, '带阶段新建', ['--stage', 'analyzing'])
  assert.equal(created.stage, 'analyzing')
  assert.equal(created.status, 'active', 'stage 派生 status')
  assert.equal(readTask(root, created.id).stage, 'analyzing', 'add 的 stage 必须落盘')

  // update 带 stage：**这条就是本卡最容易漏的白名单路径**
  // 目标取 analyzing 的合法后继（阶段边由 core 校验，T-20261112151328）。
  const updated = runCli(root, ['task', 'update', created.id, '--stage', 'queued-implementation', '--no-artifact', '阶段写入白名单测试', '--json'])
  assert.equal(updated.code, 0, updated.stdout + updated.stderr)
  // 白名单漏登记时这里是 usage/「未知参数 --stage」——专门钉住这个反向排查陷阱
  assert.equal(updated.json?.error, undefined, 'update --stage 不得报错')
  assert.doesNotMatch(updated.stderr ?? '', /未知参数/)
  assert.doesNotMatch(JSON.stringify(updated.json ?? {}), /未知参数/)
  assert.equal(updated.json?.data?.stage, 'queued-implementation')
  assert.equal(readTask(root, created.id).stage, 'queued-implementation', 'update 的 stage 必须落盘')
  assert.equal(readTask(root, created.id).status, 'active')

  // 同一道门：CLI 写非后继阶段必须被 core 拒（queued-implementation → reviewing 没有合约边）
  const illegal = runCli(root, ['task', 'update', created.id, '--stage', 'reviewing', '--json'])
  assert.equal(illegal.code, 2, illegal.stdout + illegal.stderr)
  assert.equal(illegal.json?.error?.code, 'invalid')
  assert.match(illegal.json?.error?.message ?? '', /cannot move to "reviewing"/)
  assert.equal(readTask(root, created.id).stage, 'queued-implementation', '被拒的写入不得落盘')

  // --help 必须列出它（SPEC → describeFlags 的同一张表）
  const help = runCli(root, ['task', 'update', '--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /--stage/)

})

// ------------------------------------------------------ 判据 4：非法值拒绝

test('D4-4：--stage 非法值 → exit 2 / invalid，文案按顺序列出九个值', () => {
  const root = freshProject('invalid')
  const task = addTaskCli(root, '非法阶段')

  for (const bad of ['nope', 'IN-PROGRESS', 'Analysing']) {
    const result = runCli(root, ['task', 'update', task.id, '--stage', bad, '--json'])
    assert.equal(result.code, 2, `${bad}: ${result.stdout}${result.stderr}`)
    assert.equal(result.json?.error?.code, 'invalid')
    const message = result.json?.error?.message ?? ''
    assert.match(message, /stage must be one of/)
    for (const id of NINE) assert.ok(message.includes(id), `文案必须列出 ${id}`)
    // 被拒的写入不得落盘
    assert.equal(Object.hasOwn(readTask(root, task.id), 'stage'), false)
  }
})

// ------------------------------- 判据 6：status 同批派生，且 done_at 也要写上

test('D4-6：--stage done → status=done **且** done_at 有值（stampTaskTimes 也要走到）', () => {
  const root = freshProject('derive')
  const task = addTaskCli(root, '走到完成')
  assert.equal(Object.hasOwn(readTask(root, task.id), 'stage'), false, '没给 stage 时不写该键')

  // 阶段边由 core 校验（T-20261112151328）：created 不能直接跳 done，按合法路径走完。
  for (const stage of ['queued-analysis', 'analyzing']) {
    const step = runCli(root, ['task', 'update', task.id, '--stage', stage, '--json'])
    assert.equal(step.code, 0, step.stdout + step.stderr)
  }
  const done = runCli(root, ['task', 'update', task.id, '--stage', 'done', '--json'])
  assert.equal(done.code, 0, done.stdout + done.stderr)
  const onDisk = readTask(root, task.id)
  assert.equal(onDisk.stage, 'done')
  assert.equal(onDisk.status, 'done', 'status 必须由 stage 派生并落盘')
  assert.match(String(onDisk.done_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/,
    'done_at 必须由 stampTaskTimes 写入——只有 status 没有完成时间会让面板排序错')

  // 归档阶段：status=archived 且 archived_at 有值（done_at 保留）
  const archived = runCli(root, ['task', 'update', task.id, '--stage', 'archived', '--json'])
  assert.equal(archived.code, 0, archived.stdout + archived.stderr)
  const afterArchive = readTask(root, task.id)
  assert.equal(afterArchive.status, 'archived')
  assert.match(String(afterArchive.archived_at), /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(afterArchive.done_at, onDisk.done_at, '归档保留原 done_at')

  // 阶段机没有反向边：archived 是终态，「回流水线」这条写入必须被拒（不静默改阶段）。
  // 会话面向的「恢复」需要自己的合约边，属于后续卡（本卡只接管写入口，不新造边）。
  const back = runCli(root, ['task', 'update', task.id, '--stage', 'implementing', '--json'])
  assert.equal(back.code, 2, back.stdout + back.stderr)
  assert.match(
    String(back.json?.error?.message ?? back.stderr),
    /terminal|cannot move to/,
    '终态必须给出「没有后继」的拒绝文案',
  )
  assert.equal(readTask(root, task.id).stage, 'archived', '被拒的写入不得落盘')

  // 只给 --status 仍然可用（既有调用方），stage 原样不动
  const statusOnly = runCli(root, ['task', 'update', task.id, '--status', 'done', '--json'])
  assert.equal(statusOnly.code, 0, statusOnly.stdout + statusOnly.stderr)
  assert.equal(readTask(root, task.id).stage, 'archived', '只写 status 不得改 stage')

  // 两者同给且矛盾 → invalid（派生冲突，不能写入）
  const conflict = runCli(root, ['task', 'update', task.id, '--stage', 'implementing', '--status', 'done', '--json'])
  assert.equal(conflict.code, 2, conflict.stdout + conflict.stderr)
  assert.equal(conflict.json?.error?.code, 'invalid')
  assert.match(conflict.json?.error?.message ?? '', /implies status active/)
})

// ------------------------------------- 回归：白名单三处登记必须同时存在

test('回归：VALUE_FLAGS / SPEC / handler 三处登记齐备（少一处就静默失效）', () => {
  // ① VALUE_FLAGS：值是 `'stage',` 出现在 VALUE_FLAGS 段内
  const valueFlagsBlock = BIN_SOURCE.slice(
    BIN_SOURCE.indexOf('const VALUE_FLAGS = new Set(['),
    BIN_SOURCE.indexOf('])', BIN_SOURCE.indexOf('const VALUE_FLAGS = new Set([')),
  )
  assert.match(valueFlagsBlock, /'stage'/, "VALUE_FLAGS 漏登记会让 --stage 以「未知参数」被拒")

  // ② SPEC：task add/update 都声明
  assert.match(BIN_SOURCE, /add: \{ flags: \[[^\]]*'stage'[^\]]*\] \}/)
  assert.match(BIN_SOURCE, /update: \{ flags: \[[^\]]*'stage'[^\]]*\] \}/)

  // ③ handler：声明了却读不到 = 静默丢弃（比报错更糟）。本文件的字段是**循环**读取，
  //    所以钉的是 add / update 两个循环的元素表，而不是 `readString(flags, 'stage')`。
  const wanted = ['title', 'type', 'status', 'stage', 'owner', 'notes']
  const loops = [...cliImplementationSource().matchAll(/for \(const key of \[([^\]]*)\]\)/g)]
    .map((match) => match[1].split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean))
    .filter((members) => wanted.every((field) => members.includes(field)))
  assert.equal(loops.length, 2, `handler 的 add/update 字段循环都必须含 stage（实际 ${loops.length} 处）`)
})

test('warn 模式：同一条边放行但带 task-dispatch-warn（hard 用例仍在上面）', () => {
  const root = freshProject('claim-warn')
  const task = addTaskCli(root, 'warn 模式', ['--stage', 'implementing', '--owner', 'someone'])
  process.env.PROJECT_FLOW_CLAIM_GATE = 'warn'
  try {
    const moved = runCli(root, ['task', 'update', task.id, '--stage', 'queued-review', '--json'])
    assert.equal(moved.code, 0, 'warn 模式必须放行：' + moved.stdout + moved.stderr)
    assert.ok(
      (moved.json.warnings || []).some((line) => line.startsWith('task-dispatch-warn:')),
      '放行必须带 task-dispatch-warn：' + JSON.stringify(moved.json.warnings),
    )
    assert.equal(moved.json.data.stage, 'queued-review')
    assert.ok(
      (moved.json.warnings || []).some((line) => line.startsWith('claim-gate-bypassed: mode=warn')),
      '非 hard 模式必须显式写 claim-gate-bypassed：' + JSON.stringify(moved.json.warnings),
    )
    assert.equal(
      (moved.json.data.checkpoints || []).some((item) => item.kind === 'legacy-bypass'),
      false,
      'warn 模式不得偷偷写 legacy-bypass 标记',
    )
  } finally {
    delete process.env.PROJECT_FLOW_CLAIM_GATE
  }
})


/** 写一份最小 docs/module-domain.json 夹具（mount 校验只读它）。 */
function writeModuleDomain(root) {
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'module-domain.json'), JSON.stringify({
    schema: 1,
    modules: {
      'mod-a': { title: 'A', owns: ['lib/a.mjs'] },
      'mod-b': { title: 'B', owns: ['lib/b.mjs'] },
    },
    aspects: { 'slice-x': { title: 'X', files: ['lib/a.mjs', 'lib/b.mjs'] } },
  }, null, 1))
}

// ------------------------------- T-20261113163323：claim/release 与派工回执阶段门

function claimCli(root, id, args) {
  return runCli(root, ['task', 'claim', id, ...args, '--json'])
}

function releaseCli(root, id, args) {
  return runCli(root, ['task', 'release', id, ...args, '--json'])
}

test('claim/release：回执形状（kind/role/agent/session/from/to/at）、owner 与两条互斥', () => {
  const root = freshProject('claim')
  const a = addTaskCli(root, '甲卡', ['--stage', 'queued-implementation'])
  const b = addTaskCli(root, '乙卡', ['--stage', 'queued-implementation'])

  const claimed = claimCli(root, a.id, ['--agent', 'agent-x', '--role', 'implementer', '--session', 'session-x', '--reason', '领取实现'])
  assert.equal(claimed.code, 0, claimed.stdout + claimed.stderr)
  const record = claimed.json.data
  assert.equal(record.owner, 'session-x', 'claim 有 session 时把 owner 设为该会话')
  const entry = record.checkpoints.at(-1)
  assert.deepEqual(Object.keys(entry).sort(), ['agent', 'at', 'from', 'kind', 'note', 'role', 'session', 'to'])
  assert.equal(entry.kind, 'claim')
  assert.equal(entry.role, 'implementer')
  assert.equal(entry.agent, 'agent-x')
  assert.equal(entry.session, 'session-x')
  assert.equal(entry.from, 'queued-implementation')
  assert.equal(entry.to, 'implementing')
  assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(Object.hasOwn(entry, 'closedAt'), false, 'open 回执没有 closedAt')
  assert.equal(entry.note, '领取实现', '--reason 必须落盘为 note（不再静默丢弃）')

  // 同一卡第二条 open claim：点名当前持有者
  const again = claimCli(root, a.id, ['--agent', 'agent-y', '--role', 'reviewer'])
  assert.equal(again.code, 2, again.stdout + again.stderr)
  assert.equal(again.json?.error?.code, 'invalid')
  assert.match(again.json.error.message, /already has an open claim/)
  assert.match(again.json.error.message, /agent-x/)

  // 同一 agent 跨卡：点名对方任务 id
  const other = claimCli(root, b.id, ['--agent', 'agent-x', '--role', 'analyzer'])
  assert.equal(other.code, 2, other.stdout + other.stderr)
  assert.match(other.json.error.message, new RegExp('open claim on task ' + a.id))

  // release 只关闭匹配 agent 的 claim，写 closedAt + outcome
  const released = releaseCli(root, a.id, ['--agent', 'agent-x', '--outcome', 'ok'])
  assert.equal(released.code, 0, released.stdout + released.stderr)
  const closed = released.json.data.checkpoints.at(-1)
  assert.equal(closed.outcome, 'ok')
  assert.match(closed.closedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(released.json.data.owner, 'session-x', 'release 不清 owner')

  const noClaim = releaseCli(root, a.id, ['--agent', 'agent-x', '--outcome', 'ok'])
  assert.equal(noClaim.code, 2, '已闭合后再 release 必须报没有 open claim')
  assert.match(noClaim.json.error.message, /no open claim/)
})

test('阶段门：→implementing 必须有 open claim；legacy 一次性放行并落标记', () => {
  const root = freshProject('gate-implementing')
  /* 新建卡不算 legacy（评审必修 1）：legacy 只看 created_at 是否早于协议切换点。 */
  const fresh = addTaskCli(root, '新卡', ['--stage', 'queued-implementation', '--owner', 'someone'])
  const freshBlocked = runCli(root, ['task', 'update', fresh.id, '--stage', 'implementing', '--json'])
  assert.equal(freshBlocked.code, 2, '切换点之后创建的卡不放行：' + freshBlocked.stdout + freshBlocked.stderr)
  assert.match(freshBlocked.json.error.message, /open claim/)

  /* 存量 owner 卡同样享受一次迁移放行（评审必修 4：owner 不参与 legacy 判定）。 */
  const legacy = addTaskCli(root, '老卡', ['--stage', 'queued-implementation', '--owner', 'old-owner'])
  backdateTask(root, legacy.id)
  const moved = runCli(root, ['task', 'update', legacy.id, '--stage', 'implementing', '--json'])
  assert.equal(moved.code, 0, moved.stdout + moved.stderr)
  assert.ok(
    (moved.json.warnings || []).some((line) => line.startsWith('task-dispatch-legacy:')),
    '切换点前的卡要写 legacy warning：' + JSON.stringify(moved.json.warnings),
  )
  assert.equal(moved.json.data.checkpoints.at(-1).kind, 'legacy-bypass', '放行必须落一次性标记')
  const second = runCli(root, ['task', 'update', legacy.id, '--stage', 'queued-review', '--json'])
  assert.equal(second.code, 2, '标记落盘后不再享受 legacy：' + second.stdout + second.stderr)
  assert.match(second.json.error.message, /本轮|缺少已关闭|尚未闭合/)

  const owned = addTaskCli(root, '有主卡', ['--stage', 'queued-implementation', '--owner', 'someone'])
  const blocked = runCli(root, ['task', 'update', owned.id, '--stage', 'implementing', '--json'])
  assert.equal(blocked.code, 2, blocked.stdout + blocked.stderr)
  assert.equal(blocked.json.error.code, 'invalid')
  assert.match(blocked.json.error.message, /open claim/)
  assert.match(blocked.json.error.message, new RegExp('flow task claim ' + owned.id))

  const claimed = claimCli(root, owned.id, ['--agent', 'impl', '--role', 'implementer'])
  assert.equal(claimed.code, 0, claimed.stdout + claimed.stderr)
  const ok = runCli(root, ['task', 'update', owned.id, '--stage', 'implementing', '--json'])
  assert.equal(ok.code, 0, ok.stdout + ok.stderr)
})

test('阶段门：→queued-review 必须有已关闭 outcome=ok 的 implementer claim', () => {
  const root = freshProject('gate-review')
  const task = addTaskCli(root, '实现卡', ['--stage', 'queued-implementation', '--owner', 'someone'])
  assert.equal(claimCli(root, task.id, ['--agent', 'impl', '--role', 'implementer']).code, 0)
  assert.equal(runCli(root, ['task', 'update', task.id, '--stage', 'implementing', '--json']).code, 0)

  const open = runCli(root, ['task', 'update', task.id, '--stage', 'queued-review', '--json'])
  assert.equal(open.code, 2, open.stdout + open.stderr)
  assert.match(open.json.error.message, /尚未闭合|不是 outcome=ok/)

  assert.equal(releaseCli(root, task.id, ['--agent', 'impl', '--outcome', 'aborted']).code, 0)
  const aborted = runCli(root, ['task', 'update', task.id, '--stage', 'queued-review', '--json'])
  assert.equal(aborted.code, 2, 'aborted 不算实现完成')
  assert.match(aborted.json.error.message, /尚未闭合|不是 outcome=ok/)

  assert.equal(claimCli(root, task.id, ['--agent', 'impl', '--role', 'implementer']).code, 0)
  assert.equal(releaseCli(root, task.id, ['--agent', 'impl', '--outcome', 'ok']).code, 0)
  const ok = runCli(root, ['task', 'update', task.id, '--stage', 'queued-review', '--json'])
  assert.equal(ok.code, 0, ok.stdout + ok.stderr)

  /* 轮次隔离（评审必修 2）：上一轮 closed ok 不能被本轮复用——新 claim 一开，
     最后一条回执就是 open，queued-review 必须再次要求 release。 */
  const reopened = addTaskCli(root, '轮次卡', ['--stage', 'queued-implementation', '--owner', 'someone'])
  assert.equal(claimCli(root, reopened.id, ['--agent', 'impl', '--role', 'implementer']).code, 0)
  assert.equal(releaseCli(root, reopened.id, ['--agent', 'impl', '--outcome', 'ok']).code, 0)
  assert.equal(claimCli(root, reopened.id, ['--agent', 'impl', '--role', 'implementer']).code, 0, '新一轮 claim')
  assert.equal(runCli(root, ['task', 'update', reopened.id, '--stage', 'implementing', '--json']).code, 0)
  const reused = runCli(root, ['task', 'update', reopened.id, '--stage', 'queued-review', '--json'])
  assert.equal(reused.code, 2, '本轮 open claim 未闭合，不得复用上一轮 closed ok')
  assert.match(reused.json.error.message, /尚未闭合|不是 outcome=ok/)
})

test('阶段门：reviewing→done 必须有已关闭 reviewer claim；--no-dispatch 覆盖写原因', () => {
  const root = freshProject('gate-done')
  const task = addTaskCli(root, '审查卡', ['--stage', 'reviewing', '--owner', 'someone'])
  // T-20261114161025：reviewing→done 的 reviewer 产物硬门先满足，本用例继续测 dispatch 门。
  const source = writeReportSource(root, 'reviewer-gate.md', REPORT_BODY)
  assert.equal(runCli(root, ['task', 'art', 'put', task.id, '--role', 'reviewer', '--summary', '审查通过', '--file', source, '--json']).code, 0)
  const blocked = runCli(root, ['task', 'update', task.id, '--stage', 'done', '--json'])
  assert.equal(blocked.code, 2, blocked.stdout + blocked.stderr)
  assert.match(blocked.json.error.message, /尚未闭合|不是 outcome=ok/)
  assert.match(blocked.json.error.message, /--no-dispatch/)

  const noReason = runCli(root, ['task', 'update', task.id, '--stage', 'done', '--no-dispatch', '--json'])
  assert.equal(noReason.code, 1, '--no-dispatch 缺 --reason 是用法错误')
  assert.equal(noReason.json?.error?.code, 'usage')
  assert.match(noReason.json.error.message, /--reason/)

  const overridden = runCli(root, ['task', 'update', task.id, '--stage', 'done', '--no-dispatch', '--reason', '紧急修复，由 lead 复核', '--json'])
  assert.equal(overridden.code, 0, overridden.stdout + overridden.stderr)
  const last = overridden.json.data.checkpoints.at(-1)
  assert.equal(last.kind, 'no-dispatch')
  assert.equal(last.reason, '紧急修复，由 lead 复核')
  assert.equal(last.stage, 'done')
  assert.ok((overridden.json.warnings || []).some((line) => line.startsWith('task-dispatch-override:')),
    '覆盖必须留 warning：' + JSON.stringify(overridden.json.warnings))

  const reviewed = addTaskCli(root, '正常审查', ['--stage', 'reviewing', '--owner', 'someone'])
  const reviewedSource = writeReportSource(root, 'reviewer-gate-2.md', REPORT_BODY)
  assert.equal(runCli(root, ['task', 'art', 'put', reviewed.id, '--role', 'reviewer', '--summary', '审查通过', '--file', reviewedSource, '--json']).code, 0)
  assert.equal(claimCli(root, reviewed.id, ['--agent', 'rev', '--role', 'reviewer']).code, 0)
  assert.equal(releaseCli(root, reviewed.id, ['--agent', 'rev', '--outcome', 'ok']).code, 0)
  const done = runCli(root, ['task', 'update', reviewed.id, '--stage', 'done', '--json'])
  assert.equal(done.code, 0, done.stdout + done.stderr)
})

test('孤儿检测：open claim 的 owner 会话判死不活 → list JSON orphan + 文本 [orphan]', () => {
  const root = freshProject('orphan')
  const task = addTaskCli(root, '孤儿卡', ['--stage', 'implementing'])
  const claimed = claimCli(root, task.id, ['--agent', 'impl', '--role', 'implementer', '--session', 'ghost-session'])
  assert.equal(claimed.code, 0, claimed.stdout + claimed.stderr)

  const listed = runCli(root, ['task', 'list', '--json'])
  assert.equal(listed.code, 0, listed.stdout + listed.stderr)
  const row = listed.json.data.find((item) => item.id === task.id)
  assert.ok(row !== undefined)
  assert.equal(row.claim.kind, 'claim')
  assert.equal(row.claim.agent, 'impl')
  assert.equal(row.claim.session, 'ghost-session')
  assert.equal(row.claim.orphan, true, '没有心跳的会话不能证明活，open claim 必须标 orphan')

  const text = runCli(root, ['task', 'list'])
  assert.equal(text.code, 0, text.stderr)
  assert.match(text.stdout, /\[orphan\]/)
})

// ------------------------------- T-20261113170144：任务内交接产物 artifacts

test('art put/list/show：拷贝正文、指针形状与 sha256、每角色保留最近 3 条', () => {
  const root = freshProject('art')
  const task = addTaskCli(root, '产物卡', ['--stage', 'implementing'])
  const taskFile = path.join(root, 'report.md')
  fs.writeFileSync(taskFile, '实现报告正文\n')
  const put = runCli(root, ['task', 'art', 'put', task.id, '--role', 'implementer', '--summary', '实现完成', '--file', 'report.md', '--json'])
  assert.equal(put.code, 0, put.stdout + put.stderr)
  const artifact = put.json.data.artifacts.at(-1)
  assert.equal(artifact.role, 'implementer')
  assert.equal(artifact.stage, 'implementing')
  assert.equal(artifact.summary, '实现完成')
  assert.match(artifact.path, new RegExp('^\\.agents/reports/' + task.id + '/implementer-'))
  assert.equal(artifact.sha256, createHash('sha256').update(fs.readFileSync(taskFile)).digest('hex'))
  assert.ok(fs.existsSync(path.join(root, artifact.path)), '正文必须拷贝进 .agents/reports')

  const listed = runCli(root, ['task', 'art', 'list', task.id, '--json'])
  assert.equal(listed.code, 0, listed.stdout + listed.stderr)
  assert.equal(listed.json.data.length, 1)
  assert.equal(listed.json.data[0].sha256, artifact.sha256)

  const shown = runCli(root, ['task', 'art', 'show', task.id, '--role', 'implementer', '--json'])
  assert.equal(shown.code, 0, shown.stdout + shown.stderr)
  assert.equal(shown.json.data.task, task.id)
  assert.equal(shown.json.data.artifact.sha256, artifact.sha256)
  assert.match(shown.json.data.content, /实现报告正文/)

  // 每角色只保留最近 3 条：第 4 条把最旧的挤掉，其它角色不受影响。
  for (const summary of ['第二版', '第三版', '第四版']) {
    const again = runCli(root, ['task', 'art', 'put', task.id, '--role', 'implementer', '--summary', summary, '--file', 'report.md', '--json'])
    assert.equal(again.code, 0, again.stdout + again.stderr)
  }
  const latest = runCli(root, ['task', 'art', 'list', task.id, '--role', 'implementer', '--json'])
  assert.equal(latest.json.data.length, 3, '每卡每角色最多保留 3 条')
  assert.deepEqual(latest.json.data.map((item) => item.summary), ['第二版', '第三版', '第四版'])
})

test('art：release 携带产物指针（不造第二套回执）', () => {
  const root = freshProject('art-release')
  const task = addTaskCli(root, '释放带产物', ['--stage', 'queued-implementation'])
  fs.writeFileSync(path.join(root, 'review.md'), '审查结论：accept\n')
  assert.equal(claimCli(root, task.id, ['--agent', 'impl', '--role', 'implementer']).code, 0)
  const released = runCli(root, [
    'task', 'release', task.id, '--agent', 'impl', '--outcome', 'ok',
    '--file', 'review.md', '--summary', '审查结论 accept', '--json',
  ])
  assert.equal(released.code, 0, released.stdout + released.stderr)
  const closed = released.json.data.checkpoints.at(-1)
  assert.equal(closed.outcome, 'ok')
  assert.equal(closed.artifact.role, 'implementer')
  assert.match(closed.artifact.path, new RegExp('^\\.agents/reports/' + task.id + '/'))
  assert.equal(released.json.data.artifacts.length, 1, '指针同时进 task.artifacts')
  assert.equal(released.json.data.artifacts[0].sha256, closed.artifact.sha256)
})

test('art：缺交接产物只警告 task-artifact-missing，不阻断阶段门', () => {
  const root = freshProject('art-warn')
  const missing = addTaskCli(root, '缺产物', ['--stage', 'implementing'])
  assert.equal(claimCli(root, missing.id, ['--agent', 'impl', '--role', 'implementer']).code, 0)
  assert.equal(releaseCli(root, missing.id, ['--agent', 'impl', '--outcome', 'ok']).code, 0)
  const warned = runCli(root, ['task', 'update', missing.id, '--stage', 'queued-review', '--json'])
  assert.equal(warned.code, 0, warned.stdout + warned.stderr)
  assert.ok(
    (warned.json.warnings || []).some((line) => line.startsWith('task-artifact-missing:')),
    '缺产物必须给 warning：' + JSON.stringify(warned.json.warnings),
  )

  const withArt = addTaskCli(root, '有产物', ['--stage', 'implementing'])
  fs.writeFileSync(path.join(root, 'impl.md'), '实现细节\n')
  assert.equal(runCli(root, ['task', 'art', 'put', withArt.id, '--role', 'implementer', '--summary', '实现完成', '--file', 'impl.md', '--json']).code, 0)
  assert.equal(claimCli(root, withArt.id, ['--agent', 'impl2', '--role', 'implementer']).code, 0)
  assert.equal(releaseCli(root, withArt.id, ['--agent', 'impl2', '--outcome', 'ok']).code, 0)
  const clean = runCli(root, ['task', 'update', withArt.id, '--stage', 'queued-review', '--json'])
  assert.equal(clean.code, 0, clean.stdout + clean.stderr)
  assert.equal(
    (clean.json.warnings || []).some((line) => line.startsWith('task-artifact-missing:')),
    false,
    '已有 implementer 产物时不应再警告：' + JSON.stringify(clean.json.warnings),
  )
})

test('art 负向：sha256/path 越界/task-id 段/绝对路径/软链全部拒绝', () => {
  const root = freshProject('art-negative')
  const contract = loadContract(root).contract
  const task = addTaskCli(root, '负向产物', ['--stage', 'implementing'])
  const base = {
    role: 'implementer',
    stage: 'implementing',
    summary: '摘要',
    path: '.agents/reports/' + task.id + '/ok.md',
    sha256: 'a'.repeat(64),
    agent: '',
    at: '2026-11-13T16:00:00+08:00',
  }
  const writeArtifacts = (artifacts) => updateTask(root, contract, task.id, { artifacts }, { source: 'internal' })
  // 合法基线先过，证明拒绝来自具体字段而不是整体坏掉。
  assert.equal(writeArtifacts([base]).artifacts.length, 1)
  assert.throws(() => writeArtifacts([{ ...base, sha256: 'xyz' }]), /sha256/)
  assert.throws(() => writeArtifacts([{ ...base, path: '.agents/reports/' + task.id + '/../other/a.md' }]), /path/)
  assert.throws(() => writeArtifacts([{ ...base, path: '.agents/reports/T-OTHER/x.md' }]), /path/)
  assert.throws(() => writeArtifacts([{ ...base, path: '/tmp/abs.md' }]), /path/)

  // 拷贝源：仓外绝对路径、软链（即使是根内路径）都必须拒绝。
  const outside = path.join(os.tmpdir(), 'pf-art-outside-' + Date.now() + '.md')
  fs.writeFileSync(outside, 'outside bytes\n')
  const abs = runCli(root, ['task', 'art', 'put', task.id, '--role', 'implementer', '--summary', '越界', '--file', outside, '--json'])
  assert.equal(abs.code, 2, abs.stdout + abs.stderr)
  assert.equal(abs.json?.error?.code, 'invalid')

  const link = path.join(root, 'link-report.md')
  let symlinked = true
  try {
    fs.symlinkSync(outside, link)
  } catch {
    symlinked = false
  }
  if (symlinked) {
    const sym = runCli(root, ['task', 'art', 'put', task.id, '--role', 'implementer', '--summary', '软链', '--file', 'link-report.md', '--json'])
    assert.equal(sym.code, 2, '软链必须被拒：' + sym.stdout + sym.stderr)
    assert.match(sym.json.error.message, /symlink|regular file/)
  }
  fs.rmSync(outside, { force: true })
})

// ------------------------------- T-20261113163505：终态 cancelled（撤销）

test('cancelled：任意非终态可撤销但必须带 reason；无出边；列表/统计单列', () => {
  const root = freshProject('cancelled')
  const task = addTaskCli(root, '要撤销的卡', ['--stage', 'analyzing'])

  const missing = runCli(root, ['task', 'update', task.id, '--stage', 'cancelled', '--json'])
  assert.equal(missing.code, 1, '缺 reason 是用法错误')
  assert.match(missing.json.error.message, /--reason/)

  const cancelled = runCli(root, ['task', 'update', task.id, '--stage', 'cancelled', '--reason', '需求取消', '--json'])
  assert.equal(cancelled.code, 0, cancelled.stdout + cancelled.stderr)
  assert.equal(cancelled.json.data.stage, 'cancelled')
  assert.equal(cancelled.json.data.status, 'cancelled')
  assert.equal(cancelled.json.data.cancelReason, '需求取消')
  assert.match(String(cancelled.json.data.cancelled_at), /^\d{4}-\d{2}-\d{2}T/)

  const out = runCli(root, ['task', 'update', task.id, '--stage', 'done', '--json'])
  assert.equal(out.code, 2, 'cancelled 是终态：' + out.stdout + out.stderr)
  assert.match(out.json.error.message, /terminal|cannot move/)

  const listed = runCli(root, ['task', 'list', '--json'])
  assert.equal(listed.code, 0, listed.stderr)
  assert.equal(listed.json.data.find((row) => row.id === task.id).status, 'cancelled')
  const status = runCli(root, ['status', '--json'])
  assert.equal(status.json.data.counts.tasks.cancelled, 1, '撤销必须单列计数，不混入 done')
})

test('cancelled：rm 默认撤销（台账保留），--purge 才物理删除并写审计', () => {
  const root = freshProject('cancel-rm')
  const task = addTaskCli(root, '移除即撤销', ['--stage', 'implementing'])

  const noReason = runCli(root, ['task', 'rm', task.id, '--yes', '--json'])
  assert.equal(noReason.code, 1, 'rm 缺 --reason 是用法错误')

  const removed = runCli(root, ['task', 'rm', task.id, '--yes', '--reason', '重复卡', '--json'])
  assert.equal(removed.code, 0, removed.stdout + removed.stderr)
  assert.equal(removed.json.data.removed, false)
  assert.equal(removed.json.data.cancelled, true)
  assert.ok(fs.existsSync(taskFile(root, task.id)), '默认 rm 禁止物理删除')
  const after = runCli(root, ['task', 'show', task.id, '--json'])
  assert.equal(after.json.data.stage, 'cancelled')
  assert.equal(after.json.data.cancelReason, '重复卡')

  const purged = runCli(root, ['task', 'rm', task.id, '--yes', '--reason', '彻底清理', '--purge', '--json'])
  assert.equal(purged.code, 0, purged.stdout + purged.stderr)
  assert.equal(purged.json.data.purged, true)
  assert.equal(fs.existsSync(taskFile(root, task.id)), false)
  const auditDir = path.join(root, '.agents', 'flow', 'logs', 'task-purge')
  assert.ok(fs.existsSync(auditDir), '--purge 必须写审计目录')
  const audits = fs.readdirSync(auditDir).filter((name) => name.startsWith(task.id))
  assert.equal(audits.length, 1, '每次 purge 一条审计')
})

test('cancelled：mergedInto 预留字段（目标须存在、禁自指）；归档只从 done', () => {
  const root = freshProject('cancel-merge')
  const target = addTaskCli(root, '并入目标', ['--stage', 'analyzing'])
  const source = addTaskCli(root, '并入源', ['--stage', 'analyzing'])

  const unknown = runCli(root, ['task', 'update', source.id, '--stage', 'cancelled', '--reason', '并入', '--merged-into', 'T-NOPE', '--json'])
  assert.equal(unknown.code, 2, 'mergedInto 目标必须存在')
  assert.match(unknown.json.error.message, /mergedInto target not found/)

  const self = runCli(root, ['task', 'update', source.id, '--stage', 'cancelled', '--reason', '并入', '--merged-into', source.id, '--json'])
  assert.equal(self.code, 2, '禁止并入自己')

  const merged = runCli(root, ['task', 'update', source.id, '--stage', 'cancelled', '--reason', '并入目标卡', '--merged-into', target.id, '--json'])
  assert.equal(merged.code, 0, merged.stdout + merged.stderr)
  assert.equal(merged.json.data.mergedInto, target.id)

  const contract = loadContract(root).contract
  const file = taskFile(root, source.id)
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  record.updated_at = '2026-01-01T00:00:00+08:00'
  fs.writeFileSync(file, JSON.stringify(record, null, 1))
  const archived = archiveTasks(root, contract, { now: Date.parse('2026-06-01T00:00:00+08:00'), days: 7 })
  assert.equal(archived.archived.includes(source.id), false, 'cancelled 不得被归档清扫')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).stage, 'cancelled')
})

function claimedMountOf(record) {
  return record?.mount ?? null
}

// ------------------------------- T-20261113165239：挂载 mount 语义

test('mount：无 mount 主卡不能 claim implementer / →implementing；有 mount 放行', () => {
  const root = freshProject('mount-gate')
  writeModuleDomain(root)
  const bare = addTaskCli(root, '无挂载主卡', ['--stage', 'queued-implementation'])

  const claimBare = claimCli(root, bare.id, ['--agent', 'impl', '--role', 'implementer'])
  assert.equal(claimBare.code, 2, claimBare.stdout + claimBare.stderr)
  assert.match(claimBare.json.error.message, /没有 mount/)

  const moveBare = runCli(root, ['task', 'update', bare.id, '--stage', 'implementing', '--json'])
  assert.equal(moveBare.code, 2, moveBare.stdout + moveBare.stderr)
  assert.match(moveBare.json.error.message, /没有 mount/)

  const mounted = addTaskCli(root, '有挂载主卡', [
    '--stage', 'queued-implementation', '--mount-kind', 'module', '--mount', 'mod-a',
  ])
  assert.deepEqual(claimedMountOf(mounted), { kind: 'module', id: 'mod-a' })
  assert.equal(claimCli(root, mounted.id, ['--agent', 'impl', '--role', 'implementer']).code, 0)
  const moved = runCli(root, ['task', 'update', mounted.id, '--stage', 'implementing', '--json'])
  assert.equal(moved.code, 0, moved.stdout + moved.stderr)
})

test('mount：id 不存在/多值/双挂拒绝；缺一对参数是 usage；aspect 跨模块放行', () => {
  const root = freshProject('mount-shape')
  writeModuleDomain(root)
  const contract = loadContract(root).contract
  const task = addTaskCli(root, '形状卡', ['--stage', 'queued-implementation'])

  const missing = runCli(root, [
    'task', 'add', '--type', 'feat', '--title', 'x', '--stage', 'queued-implementation',
    '--mount-kind', 'module', '--mount', 'nope', '--json',
  ])
  assert.equal(missing.code, 2, missing.stdout + missing.stderr)
  assert.match(missing.json.error.message, /挂载校验失败|重新挂载/)

  const halfPair = runCli(root, ['task', 'update', task.id, '--mount', 'mod-a', '--json'])
  assert.equal(halfPair.code, 1, '缺 --mount-kind 是用法错误')

  assert.throws(
    () => updateTask(root, contract, task.id, { mount: { kind: 'module', id: 'mod-a', aspect: 'slice-x' } }, { source: 'internal' }),
    /only supports kind\/id/,
  )
  assert.throws(
    () => updateTask(root, contract, task.id, { mount: [{ kind: 'module', id: 'mod-a' }, { kind: 'aspect', id: 'slice-x' }] }, { source: 'internal' }),
    /mount must be an object/,
  )

  // aspect 天生横向：挂 aspect 的子卡跨模块也不校验 files。
  const parent = addTaskCli(root, '父卡', ['--stage', 'analyzing'])
  const child = addTaskCli(root, 'aspect 子卡', [
    '--stage', 'queued-implementation', '--parent', parent.id,
    '--mount-kind', 'aspect', '--mount', 'slice-x',
  ])
  assert.deepEqual(claimedMountOf(child), { kind: 'aspect', id: 'slice-x' })
  assert.equal(claimCli(root, child.id, ['--agent', 'impl', '--role', 'implementer']).code, 0)
  assert.equal(runCli(root, ['task', 'update', child.id, '--stage', 'implementing', '--json']).code, 0)
})

test('mount：kind=module 时 files 不在 owns 内只 warning（观察期）', () => {
  const root = freshProject('mount-owns')
  writeModuleDomain(root)
  const contract = loadContract(root).contract
  drainWarnings()
  const task = addTask(root, contract, {
    type: 'feat',
    title: '越界写域',
    stage: 'queued-implementation',
    scope: { allow: ['lib/b.mjs'], deny: [] },
    mount: { kind: 'module', id: 'mod-a' },
  })
  const warnings = drainWarnings().join('\n')
  assert.match(warnings, /task-mount-files-outside: .*lib\/b\.mjs/)
  assert.equal(task.mount.id, 'mod-a')
})

test('mount-only：单独设置与单独清空都合法（空 patch 检查在 mount 之后）', () => {
  const root = freshProject('mount-only')
  writeModuleDomain(root)
  const task = addTaskCli(root, '只改挂载', ['--stage', 'queued-implementation'])
  const set = runCli(root, ['task', 'update', task.id, '--mount-kind', 'module', '--mount', 'mod-a', '--json'])
  assert.equal(set.code, 0, set.stdout + set.stderr)
  assert.deepEqual(set.json.data.mount, { kind: 'module', id: 'mod-a' })
  const clear = runCli(root, ['task', 'update', task.id, '--mount', 'none', '--json'])
  assert.equal(clear.code, 0, clear.stdout + clear.stderr)
  assert.equal(clear.json.data.mount, null)
})

test('mount legacy：切换点前的主卡第一次 claim/implementing 放行并落标记，第二次硬拦', () => {
  const root = freshProject('mount-legacy')
  writeModuleDomain(root)
  const contract = loadContract(root).contract
  const old = addTask(root, contract, {
    type: 'feat', title: '存量主卡', stage: 'queued-implementation',
    created_at: '2026-11-13T16:00:00+08:00',
  })
  // 先 claim（同样走 mount legacy），再推 implementing（两个门各有自己的 legacy 标记）。
  const claimOld = claimCli(root, old.id, ['--agent', 'impl', '--role', 'implementer'])
  assert.equal(claimOld.code, 0, claimOld.stdout + claimOld.stderr)
  const first = runCli(root, ['task', 'update', old.id, '--stage', 'implementing', '--json'])
  assert.equal(first.code, 0, first.stdout + first.stderr)
  assert.ok((first.json.warnings || []).some((line) => line.startsWith('task-mount-legacy:')), 'legacy 放行必须留 warning')
  assert.equal(first.json.data.checkpoints.at(-1).kind, 'mount-legacy-implementing')
  updateTask(root, contract, old.id, { stage: 'queued-implementation' }, { source: 'internal' })
  const second = runCli(root, ['task', 'update', old.id, '--stage', 'implementing', '--json'])
  assert.equal(second.code, 2, '标记落盘后不再享受 legacy')

  const oldClaim = addTask(root, contract, {
    type: 'feat', title: '存量 claim 主卡', stage: 'queued-implementation',
    created_at: '2026-11-13T16:00:00+08:00',
  })
  const claim = claimCli(root, oldClaim.id, ['--agent', 'impl2', '--role', 'implementer'])
  assert.equal(claim.code, 0, claim.stdout + claim.stderr)
  assert.ok((claim.json.warnings || []).some((line) => line.startsWith('task-mount-legacy:')))
  assert.equal(releaseCli(root, oldClaim.id, ['--agent', 'impl2', '--outcome', 'ok']).code, 0)
  const again = claimCli(root, oldClaim.id, ['--agent', 'impl2', '--role', 'implementer'])
  assert.equal(again.code, 2, 'legacy 标记后再次 claim 必须硬拦')
})

test('mount：坏 JSON 不再 fail-open（invalid）；add --stage implementing 也过门', () => {
  const root = freshProject('mount-corrupt')
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'module-domain.json'), '{ not json')
  const task = addTaskCli(root, '坏图卡', ['--stage', 'queued-implementation'])
  const moved = runCli(root, ['task', 'update', task.id, '--stage', 'implementing', '--json'])
  assert.equal(moved.code, 2, moved.stdout + moved.stderr)
  assert.match(moved.json.error.message, /无法解析/)

  const badAdd = runCli(root, ['task', 'add', '--type', 'feat', '--title', 'add 绕过', '--stage', 'implementing', '--json'])
  assert.equal(badAdd.code, 2, badAdd.stdout + badAdd.stderr)
  assert.match(badAdd.json.error.message, /无法解析|没有 mount/)
})

test('mount：模块图改名/删条目后重校错误带迁移命令', () => {
  const root = freshProject('mount-migrate')
  writeModuleDomain(root)
  const task = addTaskCli(root, '挂载卡', ['--stage', 'queued-implementation', '--mount-kind', 'module', '--mount', 'mod-a'])
  fs.writeFileSync(path.join(root, 'docs', 'module-domain.json'), JSON.stringify({ schema: 1, modules: {}, aspects: {} }, null, 1))
  const moved = runCli(root, ['task', 'update', task.id, '--notes', 'x', '--json'])
  assert.equal(moved.code, 2, moved.stdout + moved.stderr)
  assert.match(moved.json.error.message, /--mount none/)
  assert.match(moved.json.error.message, /--mount-kind/)
})

test('mount legacy：warn 只警告不写标记；切 hard 后仍算首次，第二次被拦', () => {
  const root = freshProject('mount-legacy-warn')
  writeModuleDomain(root)
  const contract = loadContract(root).contract
  const old = addTask(root, contract, {
    type: 'feat', title: 'warn 存量主卡', stage: 'queued-implementation',
    created_at: '2026-11-13T16:00:00+08:00',
  })

  process.env.PROJECT_FLOW_CLAIM_GATE = 'warn'
  try {
    const warned = claimCli(root, old.id, ['--agent', 'w1', '--role', 'implementer'])
    assert.equal(warned.code, 0, warned.stdout + warned.stderr)
    assert.ok((warned.json.warnings || []).some((line) => line.startsWith('task-mount-legacy:')), 'warn 下也要警告')
    assert.equal(
      (warned.json.data.checkpoints || []).some((item) => item.kind === 'mount-legacy-claim'),
      false,
      'warn 模式不得写 mount-legacy-claim 标记',
    )
    assert.equal(releaseCli(root, old.id, ['--agent', 'w1', '--outcome', 'ok']).code, 0)
  } finally {
    delete process.env.PROJECT_FLOW_CLAIM_GATE
  }

  // 切回 hard：因为没有 warn 标记，仍然算首次放行；这次写标记，第二次被拦。
  const first = claimCli(root, old.id, ['--agent', 'w1', '--role', 'implementer'])
  assert.equal(first.code, 0, first.stdout + first.stderr)
  assert.equal(first.json.data.checkpoints.some((item) => item.kind === 'mount-legacy-claim'), true)
  assert.equal(releaseCli(root, old.id, ['--agent', 'w1', '--outcome', 'ok']).code, 0)
  assert.equal(claimCli(root, old.id, ['--agent', 'w1', '--role', 'implementer']).code, 2, 'hard 第二次必须拦')

  // implementing 门同样：warn 不写标记，hard 首次放行写标记，第二次拦。
  const old2 = addTask(root, contract, {
    type: 'feat', title: 'warn 存量 implementing', stage: 'queued-implementation',
    created_at: '2026-11-13T16:00:00+08:00',
  })
  process.env.PROJECT_FLOW_CLAIM_GATE = 'warn'
  try {
    const moved = runCli(root, ['task', 'update', old2.id, '--stage', 'implementing', '--json'])
    assert.equal(moved.code, 0, moved.stdout + moved.stderr)
    assert.equal(
      (moved.json.data.checkpoints || []).some((item) => item.kind === 'mount-legacy-implementing'),
      false,
      'warn 模式不得写 mount-legacy-implementing 标记',
    )
  } finally {
    delete process.env.PROJECT_FLOW_CLAIM_GATE
  }
  updateTask(root, contract, old2.id, { stage: 'queued-implementation' }, { source: 'internal' })
  assert.equal(claimCli(root, old2.id, ['--agent', 'h2', '--role', 'implementer']).code, 0)
  const hardFirst = runCli(root, ['task', 'update', old2.id, '--stage', 'implementing', '--json'])
  assert.equal(hardFirst.code, 0, hardFirst.stdout + hardFirst.stderr)
  assert.equal(hardFirst.json.data.checkpoints.at(-1).kind, 'mount-legacy-implementing')
  updateTask(root, contract, old2.id, { stage: 'queued-implementation' }, { source: 'internal' })
  const hardSecond = runCli(root, ['task', 'update', old2.id, '--stage', 'implementing', '--json'])
  assert.equal(hardSecond.code, 2, 'hard 第二次必须拦')
})

// ------------------------------- T-20261113155234：派工工单队列（阶段 1）

test('dispatch：下单/重复入队/ack 复用 claim（只一份回执）/close/attempt 上限', () => {
  const root = freshProject('dispatch-order')
  const task = addTaskCli(root, '工单卡', ['--stage', 'queued-implementation'])

  const queued = runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'd1', '--role', 'implementer', '--ttl', '600', '--json'])
  assert.equal(queued.code, 0, queued.stdout + queued.stderr)
  const order = queued.json.data.dispatch
  assert.equal(order.agent, 'd1')
  assert.equal(order.role, 'implementer')
  assert.equal(order.attempt, 1)
  assert.equal(Date.parse(order.expiresAt) - Date.parse(order.createdAt), 600_000, '--ttl 秒生效')

  const dup = runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'd2', '--role', 'implementer', '--json'])
  assert.equal(dup.code, 2, dup.stdout + dup.stderr)
  assert.match(dup.json.error.message, /已有未关闭工单/)
  assert.match(dup.json.error.message, /agent=d1/)

  const wrongAgent = runCli(root, ['task', 'dispatch-ack', task.id, '--agent', 'd2', '--json'])
  assert.equal(wrongAgent.code, 2, 'ack 必须匹配 agent')
  assert.match(wrongAgent.json.error.message, /不匹配/)

  const acked = runCli(root, ['task', 'dispatch-ack', task.id, '--agent', 'd1', '--json'])
  assert.equal(acked.code, 0, acked.stdout + acked.stderr)
  assert.match(String(acked.json.data.dispatch.ackedAt), /^\d{4}-/)
  const claims = acked.json.data.checkpoints.filter((item) => item.kind === 'claim')
  assert.equal(claims.length, 1, 'ack 必须复用 claimTask 的同一次写入：只一条 claim 回执')
  assert.equal(acked.json.data.checkpoints.filter((item) => item.kind === 'dispatch').length, 0, '不另造第二套回执')

  assert.equal(runCli(root, ['task', 'dispatch-close', task.id, '--outcome', 'ok', '--json']).code, 0)
  const closed = runCli(root, ['task', 'dispatch-list', '--json'])
  assert.equal(closed.code, 0, closed.stderr)
  assert.equal(closed.json.data.find((row) => row.task === task.id).status, 'ok')

  // 上一单 ok → 新一轮（round 2, attempt 1）；之后同轮 failed 重试到 attempt 3，第 4 次拒绝。
  const roundTwo = runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'd1', '--role', 'implementer', '--json'])
  assert.equal(roundTwo.code, 0, roundTwo.stdout + roundTwo.stderr)
  assert.equal(roundTwo.json.data.dispatch.round, 2)
  assert.equal(roundTwo.json.data.dispatch.attempt, 1)
  assert.equal(runCli(root, ['task', 'dispatch-close', task.id, '--outcome', 'failed', '--reason', 'retry', '--json']).code, 0)
  for (const attempt of [2, 3]) {
    const next = runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'd1', '--role', 'implementer', '--json'])
    assert.equal(next.code, 0, next.stdout + next.stderr)
    assert.equal(next.json.data.dispatch.round, 2)
    assert.equal(next.json.data.dispatch.attempt, attempt)
    assert.equal(runCli(root, ['task', 'dispatch-close', task.id, '--outcome', 'failed', '--reason', 'retry', '--json']).code, 0)
  }
  const tooMany = runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'd1', '--role', 'implementer', '--json'])
  assert.equal(tooMany.code, 2, '同一轮 attempt 上限 3')
  assert.match(tooMany.json.error.message, /attempt 已达上限/)
})

test('dispatch：过期 ack 拒绝；孤儿 = ack 无 claim 或 claim 心跳不活；--stale 只列异常', () => {
  const root = freshProject('dispatch-stale')
  const contract = loadContract(root).contract
  const expiredTask = addTaskCli(root, '过期卡', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', expiredTask.id, '--agent', 'e1', '--role', 'implementer', '--json']).code, 0)
  const file = taskFile(root, expiredTask.id)
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  record.dispatch.expiresAt = '2026-01-01T00:00:00+08:00'
  fs.writeFileSync(file, JSON.stringify(record, null, 1))
  const late = runCli(root, ['task', 'dispatch-ack', expiredTask.id, '--agent', 'e1', '--json'])
  assert.equal(late.code, 2, late.stdout + late.stderr)
  assert.match(late.json.error.message, /已过期/)

  // 孤儿 A：acked 但没有 open claim（内部写入构造）。
  const orphanA = addTaskCli(root, '孤儿A', ['--stage', 'queued-implementation'])
  const now = '2026-11-13T18:00:00+08:00'
  updateTask(root, contract, orphanA.id, {
    dispatch: { id: 'D-' + orphanA.id + '-1', createdAt: now, expiresAt: '2026-11-13T18:10:00+08:00', requester: '', agent: 'o1', role: 'implementer', attempt: 1, ackedAt: now },
  }, { source: 'internal' })

  // 孤儿 B：claim 在，但 session 心跳不活。
  const orphanB = addTaskCli(root, '孤儿B', ['--stage', 'implementing'])
  updateTask(root, contract, orphanB.id, {
    checkpoints: [{ kind: 'claim', role: 'implementer', agent: 'o2', session: 'ghost-session', from: 'queued-implementation', to: 'implementing', at: now }],
    dispatch: { id: 'D-' + orphanB.id + '-1', createdAt: now, expiresAt: '2099-01-01T00:00:00+08:00', requester: '', agent: 'o2', role: 'implementer', attempt: 1, ackedAt: now },
  }, { source: 'internal' })

  const listed = runCli(root, ['task', 'dispatch-list', '--json'])
  const rows = listed.json.data
  assert.equal(rows.find((row) => row.task === orphanA.id).orphan, true, 'acked 无 claim 是孤儿')
  assert.equal(rows.find((row) => row.task === orphanB.id).orphan, true, 'claim 心跳不活是孤儿')

  // 一条正常 pending 工单不应出现在 --stale。
  const healthy = addTaskCli(root, '正常工单', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', healthy.id, '--agent', 'ok1', '--role', 'implementer', '--json']).code, 0)
  const staleRows = runCli(root, ['task', 'dispatch-list', '--stale', '--json']).json.data
  assert.equal(staleRows.some((row) => row.task === healthy.id), false, '--stale 只保留过期/孤儿')
  assert.equal(staleRows.find((row) => row.task === orphanA.id).orphan, true)
})

test('dispatch 1.5：retry 端到端（ack→failed 释放 claim→attempt2 ack 成功）', () => {
  const root = freshProject('dispatch-retry')
  const task = addTaskCli(root, '重试工单', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'r1', '--role', 'implementer', '--json']).code, 0)

  const acked = runCli(root, ['task', 'dispatch-ack', task.id, '--agent', 'r1', '--session', 'sess-r1', '--requester', 'req-1', '--json'])
  assert.equal(acked.code, 0, acked.stdout + acked.stderr)
  assert.equal(acked.json.data.dispatch.requester, 'req-1', 'ack --requester 覆盖工单 requester')
  const claim = acked.json.data.checkpoints.filter((item) => item.kind === 'claim').at(-1)
  assert.equal(claim.session, 'sess-r1', 'ack --session 写进 claim')

  const failed = runCli(root, ['task', 'dispatch-close', task.id, '--outcome', 'failed', '--reason', '崩了', '--json'])
  assert.equal(failed.code, 0, failed.stdout + failed.stderr)
  const released = failed.json.data.checkpoints.filter((item) => item.kind === 'claim').at(-1)
  assert.equal(released.outcome, 'aborted', 'failed 必须同批释放 claim')
  assert.match(String(released.closedAt), /^\d{4}-/)
  assert.match(String(released.note), /dispatch-close:failed/)

  const retry = runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'r1', '--role', 'implementer', '--json'])
  assert.equal(retry.code, 0, retry.stdout + retry.stderr)
  assert.equal(retry.json.data.dispatch.attempt, 2)
  const again = runCli(root, ['task', 'dispatch-ack', task.id, '--agent', 'r1', '--session', 'sess-r1', '--json'])
  assert.equal(again.code, 0, 'claim 已释放，attempt2 的 ack 必须成功：' + again.stdout + again.stderr)
})

test('dispatch 1.5：pending 不许 ok、stage 白名单、ttl 上限、非法 expiresAt 视为 stale、--force', () => {
  const root = freshProject('dispatch-guards')
  const pending = addTaskCli(root, 'pending 工单', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', pending.id, '--agent', 'g1', '--role', 'implementer', '--json']).code, 0)
  const badOk = runCli(root, ['task', 'dispatch-close', pending.id, '--outcome', 'ok', '--json'])
  assert.equal(badOk.code, 2, 'pending 不能 ok 关闭')
  assert.match(badOk.json.error.message, /还未 ack/)

  const done = addTaskCli(root, '完成卡', ['--stage', 'done'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', done.id, '--agent', 'g1', '--role', 'implementer', '--json']).code, 2, '终态禁止下单')
  const tooLong = runCli(root, ['task', 'dispatch-queue', pending.id, '--agent', 'g1', '--role', 'implementer', '--ttl', '3601', '--json'])
  assert.equal(tooLong.code, 2, 'ttl 上限 3600 秒')

  const broken = addTaskCli(root, '坏时间戳', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', broken.id, '--agent', 'g2', '--role', 'implementer', '--json']).code, 0)
  const file = taskFile(root, broken.id)
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  record.dispatch.expiresAt = 'not-a-time'
  fs.writeFileSync(file, JSON.stringify(record, null, 1))
  const stale = runCli(root, ['task', 'dispatch-list', '--stale', '--json'])
  assert.equal(stale.json.data.find((row) => row.task === broken.id).stale, true, '非法 expiresAt 视为 stale')
  assert.equal(runCli(root, ['task', 'dispatch-ack', broken.id, '--agent', 'g2', '--json']).code, 2, '非法 expiresAt 不能 ack')

  // 非本工单 agent 的 claim：默认拒绝，--force 才释放。
  const forceTask = addTaskCli(root, '强制释放', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', forceTask.id, '--agent', 'x1', '--role', 'implementer', '--json']).code, 0)
  assert.equal(runCli(root, ['task', 'dispatch-ack', forceTask.id, '--agent', 'x1', '--json']).code, 0)
  const forceFile = taskFile(root, forceTask.id)
  const forceRecord = JSON.parse(fs.readFileSync(forceFile, 'utf8'))
  forceRecord.dispatch.agent = 'y1'
  fs.writeFileSync(forceFile, JSON.stringify(forceRecord, null, 1))
  const denied = runCli(root, ['task', 'dispatch-close', forceTask.id, '--outcome', 'failed', '--json'])
  assert.equal(denied.code, 2, 'agent 不匹配必须拒绝')
  assert.match(denied.json.error.message, /--force/)
  const forceNoReason = runCli(root, ['task', 'dispatch-close', forceTask.id, '--outcome', 'failed', '--force', '--json'])
  assert.equal(forceNoReason.code, 1, '--force 缺 --reason 是 usage 错')
  assert.match(forceNoReason.json.error.message, /--reason/)
  const forced = runCli(root, ['task', 'dispatch-close', forceTask.id, '--outcome', 'failed', '--force', '--reason', '跨代理接管', '--json'])
  assert.equal(forced.code, 0, forced.stdout + forced.stderr)
  assert.match(String(forced.json.data.checkpoints.filter((item) => item.kind === 'claim').at(-1).note), /force/)
  assert.match(String(forced.json.data.checkpoints.filter((item) => item.kind === 'claim').at(-1).note), /跨代理接管/)
})

test('dispatch API/投影：taskId+claim、--session/--orphan、close ok 释放 claim、过期 expired 兜底', () => {
  const root = freshProject('dispatch-api')
  const contract = loadContract(root).contract
  const task = addTaskCli(root, 'API 工单', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'c1', '--role', 'implementer', '--json']).code, 0)
  assert.equal(runCli(root, ['task', 'dispatch-ack', task.id, '--agent', 'c1', '--session', 's-1', '--json']).code, 0)

  const listed = runCli(root, ['task', 'dispatch-list', '--json']).json.data
  const row = listed.find((item) => item.task === task.id)
  assert.equal(row.taskId, task.id, '投影必须带 taskId')
  assert.equal(row.claim.agent, 'c1')
  assert.equal(row.claim.session, 's-1')
  assert.equal(row.claim.outcome, null, 'open claim 还没有 outcome')

  const bySession = runCli(root, ['task', 'dispatch-list', '--session', 's-1', '--json']).json.data
  assert.equal(bySession.some((item) => item.task === task.id), true, '--session 按 claim.session 找回')
  const otherSession = runCli(root, ['task', 'dispatch-list', '--session', 'nope', '--json']).json.data
  assert.equal(otherSession.some((item) => item.task === task.id), false)

  const closed = runCli(root, ['task', 'dispatch-close', task.id, '--outcome', 'ok', '--json'])
  assert.equal(closed.code, 0, closed.stdout + closed.stderr)
  assert.equal(closed.json.data.checkpoints.filter((item) => item.kind === 'claim').at(-1).outcome, 'ok', 'ok 关闭也必须同批释放 claim')
  const after = runCli(root, ['task', 'dispatch-list', '--json']).json.data.find((item) => item.task === task.id)
  assert.equal(after.claim.outcome, 'ok')
  assert.match(String(after.claim.closedAt), /^\d{4}-/)

  // --orphan：acked 无 claim。
  const orphan = addTaskCli(root, '孤儿过滤', ['--stage', 'queued-implementation'])
  const now = '2026-11-13T18:00:00+08:00'
  updateTask(root, contract, orphan.id, {
    dispatch: { id: 'D-' + orphan.id + '-1', createdAt: now, expiresAt: '2099-01-01T00:00:00+08:00', requester: '', agent: 'o9', role: 'implementer', attempt: 1, ackedAt: now },
  }, { source: 'internal' })
  const orphans = runCli(root, ['task', 'dispatch-list', '--orphan', '--json']).json.data
  assert.equal(orphans.every((item) => item.orphan === true), true, '--orphan 只留孤儿')
  assert.equal(orphans.some((item) => item.task === orphan.id), true)

  // 过期兜底：open 工单 expiresAt 已过 → close --outcome expired 成功，--stale 标 restartExpired。
  const expiredTask = addTaskCli(root, '过期兜底', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', expiredTask.id, '--agent', 'e9', '--role', 'implementer', '--json']).code, 0)
  const file = taskFile(root, expiredTask.id)
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  record.dispatch.expiresAt = '2026-01-01T00:00:00+08:00'
  fs.writeFileSync(file, JSON.stringify(record, null, 1))
  const staleRows = runCli(root, ['task', 'dispatch-list', '--stale', '--json']).json.data
  const staleRow = staleRows.find((item) => item.task === expiredTask.id)
  assert.equal(staleRow.restartExpired, true, '重启后仍 open 且已过期必须标 restartExpired')
  const expiredClose = runCli(root, ['task', 'dispatch-close', expiredTask.id, '--outcome', 'expired', '--json'])
  assert.equal(expiredClose.code, 0, expiredClose.stdout + expiredClose.stderr)
  assert.equal(expiredClose.json.data.dispatch.outcome, 'expired')
})

test('dispatch round/attempt：ok 回到入口可无限开新轮；failed 同轮 attempt 上限 3；旧卡缺 round 投影为 1', () => {
  const root = freshProject('dispatch-round')
  const contract = loadContract(root).contract
  const task = addTaskCli(root, '多轮工单', ['--stage', 'queued-implementation'])
  for (let round = 1; round <= 5; round += 1) {
    const queued = runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 'm1', '--role', 'implementer', '--json'])
    assert.equal(queued.code, 0, '第 ' + round + ' 轮入队：' + queued.stdout + queued.stderr)
    assert.equal(queued.json.data.dispatch.round, round)
    assert.equal(queued.json.data.dispatch.attempt, 1, '每轮从 attempt 1 开始')
    assert.equal(runCli(root, ['task', 'dispatch-ack', task.id, '--agent', 'm1', '--json']).code, 0)
    assert.equal(runCli(root, ['task', 'dispatch-close', task.id, '--outcome', 'ok', '--json']).code, 0)
  }

  const failing = addTaskCli(root, '连续失败', ['--stage', 'queued-implementation'])
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const queued = runCli(root, ['task', 'dispatch-queue', failing.id, '--agent', 'm2', '--role', 'implementer', '--json'])
    assert.equal(queued.code, 0)
    assert.equal(queued.json.data.dispatch.round, 1, '失败重试不推进 round')
    assert.equal(queued.json.data.dispatch.attempt, attempt)
    assert.equal(runCli(root, ['task', 'dispatch-close', failing.id, '--outcome', 'failed', '--json']).code, 0)
  }
  const rejected = runCli(root, ['task', 'dispatch-queue', failing.id, '--agent', 'm2', '--role', 'implementer', '--json'])
  assert.equal(rejected.code, 2, '连续 failed 三次后第 4 次入队必须被拒')
  assert.match(rejected.json.error.message, /attempt 已达上限/)

  // 旧卡（无 round 字段）读投影按 1。
  const legacy = addTaskCli(root, '旧卡工单', ['--stage', 'queued-implementation'])
  const now = '2026-11-13T18:00:00+08:00'
  updateTask(root, contract, legacy.id, {
    dispatch: { id: 'D-' + legacy.id + '-1', createdAt: now, expiresAt: '2099-01-01T00:00:00+08:00', requester: '', agent: 'm3', role: 'implementer', attempt: 1 },
  }, { source: 'internal' })
  const rows = runCli(root, ['task', 'dispatch-list', '--json']).json.data
  assert.equal(rows.find((row) => row.task === legacy.id).round, 1, '缺 round 的旧卡按 1 投影')
})

test('dispatch-close：pending failed 不改变原记录形状（不凭空注入 checkpoints）', () => {
  const root = freshProject('dispatch-close-shape')
  const task = addTaskCli(root, '形状不变', ['--stage', 'queued-implementation'])
  assert.equal(runCli(root, ['task', 'dispatch-queue', task.id, '--agent', 's1', '--role', 'implementer', '--json']).code, 0)
  const file = taskFile(root, task.id)
  const before = JSON.parse(fs.readFileSync(file, 'utf8'))
  const closed = runCli(root, ['task', 'dispatch-close', task.id, '--outcome', 'failed', '--json'])
  assert.equal(closed.code, 0, closed.stdout + closed.stderr)
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(after.checkpoints, before.checkpoints, '没有 open claim 时不得改写 checkpoints')
  assert.equal('checkpoints' in after, 'checkpoints' in before, '不得凭空注入 checkpoints 字段')
  assert.equal(after.dispatch.outcome, 'failed')
})

// ------------------------------- T-20261114161025：交接产物硬门

function writeReportSource(root, name, body) {
  const rel = path.join('reports', name)
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true })
  fs.writeFileSync(path.join(root, rel), body)
  return rel
}

const REPORT_BODY =
  '## 结论\n接受实现，进入下一阶段。\n\n' +
  '## 证据（文件:行）\n- lib/tasks/records.mjs:1683 阶段门实现，命令 node --test test/ 通过。\n' +
  '- CONTRACT.md:484 artifact 段落约定。\n\n' +
  '## 风险\n剩余风险低；观察期兼容路径仍需回归测试覆盖。\n\n' +
  '## 建议动作\n保持当前写法，合流前复跑 stage-cli 与全量测试。\n' +
  '补充说明：以上判断基于本轮实际运行输出与 diff，不引用未验证的结论。\n'

test('artifact 硬门：缺 analyzer 产物拒绝并给路径/豁免提示；有效产物放行', () => {
  const root = freshProject('artifact-analyzer')
  const missing = addTaskCli(root, '缺产物分析卡', ['--stage', 'analyzing'])
  const rejected = runCli(root, ['task', 'update', missing.id, '--stage', 'queued-implementation', '--json'])
  assert.equal(rejected.code, 2, rejected.stdout + rejected.stderr)
  assert.match(rejected.json.error.message, /analyzer/)
  assert.match(rejected.json.error.message, /\.agents\/reports\//)
  assert.match(rejected.json.error.message, /--no-artifact/)

  const withArtifact = addTaskCli(root, '有产物分析卡', ['--stage', 'analyzing'])
  const source = writeReportSource(root, 'analyzer.md', REPORT_BODY)
  const put = runCli(root, ['task', 'art', 'put', withArtifact.id, '--role', 'analyzer', '--summary', '分析结论', '--file', source, '--json'])
  assert.equal(put.code, 0, put.stdout + put.stderr)
  const moved = runCli(root, ['task', 'update', withArtifact.id, '--stage', 'queued-implementation', '--json'])
  assert.equal(moved.code, 0, moved.stdout + moved.stderr)
})

test('artifact 硬门：四段缺失被拒；resume 豁免写 checkpoint 与 notes', () => {
  const root = freshProject('artifact-skeleton')
  const broken = addTaskCli(root, '缺段卡', ['--stage', 'analyzing'])
  const source = writeReportSource(root, 'broken.md', '## 结论\n只有结论。\n' + '填充'.repeat(120) + '\n')
  assert.equal(runCli(root, ['task', 'art', 'put', broken.id, '--role', 'analyzer', '--summary', '缺段', '--file', source, '--json']).code, 0)
  const rejected = runCli(root, ['task', 'update', broken.id, '--stage', 'queued-implementation', '--json'])
  assert.equal(rejected.code, 2, '四段缺失必须拒绝')
  assert.match(rejected.json.error.message, /缺骨架段/)
  assert.match(rejected.json.error.message, /证据/)

  const waived = addTaskCli(root, '豁免卡', ['--stage', 'analyzing'])
  const ok = runCli(root, ['task', 'update', waived.id, '--stage', 'queued-implementation', '--no-artifact', '外部评审替代', '--json'])
  assert.equal(ok.code, 0, ok.stdout + ok.stderr)
  const checkpoints = ok.json.data.checkpoints.filter((item) => item.kind === 'no-artifact')
  assert.equal(checkpoints.length, 1, '豁免必须写 no-artifact checkpoint')
  assert.equal(checkpoints[0].role, 'analyzer')
  assert.equal(checkpoints[0].from, 'analyzing')
  assert.equal(checkpoints[0].to, 'queued-implementation')
  assert.equal(checkpoints[0].reason, '外部评审替代')
  assert.match(String(ok.json.data.notes), /\[no-artifact\].*外部评审替代/)
  assert.ok((ok.json.warnings || []).some((line) => line.startsWith('task-artifact-waived:')), '豁免必须留 warning')
})

test('artifact 硬门：reviewing→done 缺 reviewer 产物拒绝，补产物后放行', () => {
  const root = freshProject('artifact-reviewer')
  const task = addTaskCli(root, '审查卡', ['--stage', 'reviewing'])
  const rejected = runCli(root, ['task', 'update', task.id, '--stage', 'done', '--json'])
  assert.equal(rejected.code, 2, rejected.stdout + rejected.stderr)
  assert.match(rejected.json.error.message, /reviewer/)

  const source = writeReportSource(root, 'reviewer.md', REPORT_BODY.replace('接受实现', 'accept'))
  assert.equal(runCli(root, ['task', 'art', 'put', task.id, '--role', 'reviewer', '--summary', '审查通过', '--file', source, '--json']).code, 0)
  const done = runCli(root, ['task', 'update', task.id, '--stage', 'done', '--no-dispatch', '--reason', '测试审查产物门', '--json'])
  assert.equal(done.code, 0, done.stdout + done.stderr)
})


// ------------------------------- T-20261114105732：flow config（dispatch.auto）

function configAuditLines(root) {
  const file = path.join(root, '.agents', 'flow', 'config-audit.jsonl')
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

test('config get/explain：未设置时 value=null，default 来源', () => {
  const root = freshProject('config-unset')
  const got = runCli(root, ['config', 'get', 'dispatch.auto', '--json'])
  assert.equal(got.code, 0, got.stdout + got.stderr)
  assert.equal(got.json.data.key, 'dispatch.auto')
  assert.equal(got.json.data.value, null)
  assert.match(got.json.data.revision, /^[0-9a-f]{16}$/)

  const explained = runCli(root, ['config', 'explain', 'dispatch.auto', '--json'])
  assert.equal(explained.code, 0)
  assert.equal(explained.json.data.value, false)
  assert.equal(explained.json.data.source, 'default')
})

test('config set：diff 回显 + revision 变化 + 审计行（actor/reason）', () => {
  const root = freshProject('config-set')
  const before = runCli(root, ['config', 'get', 'dispatch.auto', '--json']).json.data
  const set = runCli(root, ['config', 'set', 'dispatch.auto', 'true', '--actor', 'u1', '--reason', '用户开开关', '--json'])
  assert.equal(set.code, 0, set.stdout + set.stderr)
  assert.equal(set.json.data.before, null)
  assert.equal(set.json.data.after, true)
  assert.notEqual(set.json.data.revision, before.revision)

  const after = runCli(root, ['config', 'get', 'dispatch.auto', '--json']).json.data
  assert.equal(after.value, true)
  const explain = runCli(root, ['config', 'explain', 'dispatch.auto', '--json']).json.data
  assert.equal(explain.source, 'project')
  assert.equal(explain.value, true)

  const lines = configAuditLines(root)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].actor, 'u1')
  assert.equal(lines[0].key, 'dispatch.auto')
  assert.equal(lines[0].from, null)
  assert.equal(lines[0].to, true)
  assert.equal(lines[0].reason, '用户开开关')
  assert.match(lines[0].at, /^\d{4}-/)
})

test('config set：dispatch.mergeAnalysisImplementation/scoped 布尔键可写、审计、revision 变化', () => {
  const root = freshProject('config-boolean-keys')
  const before = runCli(root, ['config', 'get', 'dispatch.mergeAnalysisImplementation', '--json']).json.data
  const set = runCli(root, ['config', 'set', 'dispatch.mergeAnalysisImplementation', 'true', '--actor', 'u2', '--reason', '合并分析实现', '--json'])
  assert.equal(set.code, 0, set.stdout + set.stderr)
  assert.equal(set.json.data.after, true)
  assert.notEqual(set.json.data.revision, before.revision)
  const after = runCli(root, ['config', 'get', 'dispatch.mergeAnalysisImplementation', '--json']).json.data
  assert.equal(after.value, true)
  const explain = runCli(root, ['config', 'explain', 'dispatch.mergeAnalysisImplementation', '--json']).json.data
  assert.equal(explain.source, 'project')
  assert.equal(explain.value, true)
  const lines = configAuditLines(root)
  assert.equal(lines.at(-1).key, 'dispatch.mergeAnalysisImplementation')
  assert.equal(lines.at(-1).to, true)
  assert.equal(runCli(root, ['config', 'set', 'dispatch.scoped', 'true', '--json']).code, 0)
  assert.equal(runCli(root, ['config', 'get', 'dispatch.scoped', '--json']).json.data.value, true)
})

test('config set：非法键/非法值 usage；--unset 清除并审计', () => {
  const root = freshProject('config-invalid')
  assert.equal(runCli(root, ['config', 'get', 'dispatch.enabled', '--json']).code, 1, '未知 key 是 usage')
  assert.match(runCli(root, ['config', 'get', 'dispatch.enabled', '--json']).json.error.message, /支持 dispatch.auto/) 
  assert.equal(runCli(root, ['config', 'set', 'dispatch.auto', 'yes', '--json']).code, 1, '非法值必须拒绝')
  assert.equal(runCli(root, ['config', 'set', 'dispatch.enabled', 'true', '--json']).code, 1)

  assert.equal(runCli(root, ['config', 'set', 'dispatch.auto', 'false', '--json']).code, 0)
  const cleared = runCli(root, ['config', 'set', 'dispatch.auto', '--unset', '--json'])
  assert.equal(cleared.code, 0, cleared.stdout + cleared.stderr)
  assert.equal(cleared.json.data.after, null)
  const explain = runCli(root, ['config', 'explain', 'dispatch.auto', '--json']).json.data
  assert.equal(explain.source, 'default')
  const lines = configAuditLines(root)
  assert.equal(lines.at(-1).from, false)
  assert.equal(lines.at(-1).to, null)
})

test('config set：CAS 冲突 conflict，不覆盖并发写入', () => {
  const root = freshProject('config-cas')
  const rev = runCli(root, ['config', 'get', 'dispatch.auto', '--json']).json.data.revision
  assert.equal(runCli(root, ['config', 'set', 'dispatch.auto', 'true', '--expected-revision', rev, '--json']).code, 0)
  const stale = runCli(root, ['config', 'set', 'dispatch.auto', 'false', '--expected-revision', rev, '--json'])
  assert.equal(stale.code, 2, 'stale revision 必须 conflict')
  assert.equal(stale.json.error.code, 'conflict')
  assert.equal(runCli(root, ['config', 'get', 'dispatch.auto', '--json']).json.data.value, true, '冲突时不得写入')
})

test('config set dispatch.presets：单角色/整体写入、get/explain、审计', () => {
  const root = freshProject('config-presets')
  const setRole = runCli(root, ['config', 'set', 'dispatch.presets.implementer', 'pf-worker', '--json'])
  assert.equal(setRole.code, 0, setRole.stdout + setRole.stderr)
  assert.equal(setRole.json.data.after, 'pf-worker')

  const getRole = runCli(root, ['config', 'get', 'dispatch.presets.implementer', '--json']).json.data
  assert.equal(getRole.value, 'pf-worker')
  const getMap = runCli(root, ['config', 'get', 'dispatch.presets', '--json']).json.data
  assert.deepEqual(getMap.value, { implementer: 'pf-worker' })
  assert.equal(runCli(root, ['config', 'explain', 'dispatch.presets', '--json']).json.data.source, 'project')

  const setAll = runCli(root, ['config', 'set', 'dispatch.presets', '{"analyzer":"pf-reader","implementer":"pf-worker"}', '--json'])
  assert.equal(setAll.code, 0, setAll.stdout + setAll.stderr)
  assert.deepEqual(runCli(root, ['config', 'get', 'dispatch.presets', '--json']).json.data.value, { analyzer: 'pf-reader', implementer: 'pf-worker' })

  const cleared = runCli(root, ['config', 'set', 'dispatch.presets.implementer', '--unset', '--json'])
  assert.equal(cleared.code, 0, cleared.stdout + cleared.stderr)
  assert.deepEqual(runCli(root, ['config', 'get', 'dispatch.presets', '--json']).json.data.value, { analyzer: 'pf-reader' })
  const audit = configAuditLines(root)
  assert.equal(audit.at(-1).key, 'dispatch.presets.implementer')
  assert.equal(audit.at(-1).from, 'pf-worker')
  assert.equal(audit.at(-1).to, null)
})

test('config set dispatch.presets：非法 role / preset id / JSON / CAS 冲突', () => {
  const root = freshProject('config-presets-invalid')
  assert.equal(runCli(root, ['config', 'set', 'dispatch.presets.owner', 'pf-worker', '--json']).code, 1, '未知 role 拒绝')
  assert.equal(runCli(root, ['config', 'set', 'dispatch.presets.implementer', 'bad id!', '--json']).code, 1, '非法 preset id 拒绝')
  assert.equal(runCli(root, ['config', 'set', 'dispatch.presets', 'not-json', '--json']).code, 1, '非法 JSON 拒绝')
  assert.equal(runCli(root, ['config', 'set', 'dispatch.presets', '{"owner":"x"}', '--json']).code, 1, '整体对象里的未知 role 拒绝')

  const rev = runCli(root, ['config', 'get', 'dispatch.presets', '--json']).json.data.revision
  assert.equal(runCli(root, ['config', 'set', 'dispatch.presets.analyzer', 'pf-reader', '--expected-revision', rev, '--json']).code, 0)
  const stale = runCli(root, ['config', 'set', 'dispatch.presets.analyzer', 'other', '--expected-revision', rev, '--json'])
  assert.equal(stale.code, 2, 'stale revision 必须 conflict')
  assert.equal(stale.json.error.code, 'conflict')
  assert.equal(runCli(root, ['config', 'get', 'dispatch.presets.analyzer', '--json']).json.data.value, 'pf-reader')
})

test('config explain：legacy-config 与 settings 来源，优先级不另写', () => {
  const root = freshProject('config-sources')
  const contractFile = path.join(root, '.agents', 'flow', 'flow.json')
  const raw = JSON.parse(fs.readFileSync(contractFile, 'utf8'))
  raw.autoDispatch = true
  fs.writeFileSync(contractFile, JSON.stringify(raw, null, 1))
  const legacy = runCli(root, ['config', 'explain', 'dispatch.auto', '--json'])
  assert.equal(legacy.code, 0, legacy.stdout + legacy.stderr)
  assert.equal(legacy.json.data.value, true)
  assert.equal(legacy.json.data.source, 'legacy-config')

  const settings = runCli(root, ['config', 'explain', 'dispatch.auto', '--settings-json', '{"autoDispatch":true}', '--json'])
  assert.equal(settings.json.data.source, 'legacy-config', 'legacy-config 优先于 settings')
  assert.equal(settings.json.data.value, true)

  const fresh = freshProject('config-settings-only')
  const bySettings = runCli(fresh, ['config', 'explain', 'dispatch.auto', '--settings-json', '{"autoDispatch":true}', '--json'])
  assert.equal(bySettings.json.data.source, 'settings')
  assert.equal(bySettings.json.data.value, true)
})










