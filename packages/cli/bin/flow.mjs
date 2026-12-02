#!/usr/bin/env node
// project-flow CLI（schema 2）
//
// 唯一写入口：本文件不自己读写台账、不做校验，所有存储/校验/门禁执行都委托给
// lib/core.mjs。core 只依赖 node:fs/path/child_process，CLI 只做参数解析与输出。
// `flow check` 另委托 lib/checks.mjs（只读，不写 store）。
//
// 退出码：0 成功 · 1 用法 · 2 校验 · 3 未找到 · 4 IO
// `flow check` 复用同一组数字但含义按检查归一：0 通过 · 1 检查失败 ·
// 2 用法/配置错误 · 3 脚本或解释器缺失 · 4 启动/IO 失败/超时。

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  CliError,
  drainCoreWarnings,
  emitJson,
  errOut,
  jsonMode,
  out,
  pendingWarnings,
  printWarnings,
  setJsonMode,
} from '../lib/cli/shared.mjs'
import { cmdExp } from '../lib/cli/exp.mjs'
import { cmdTask } from '../lib/cli/tasks.mjs'
import { cmdGate } from '../lib/cli/gates.mjs'
import { cmdHeartbeat } from '../lib/cli/heartbeat.mjs'
import { cmdDecision } from '../lib/cli/decisions.mjs'
import { cmdInstruction } from '../lib/cli/instructions.mjs'
import { cmdDesc } from '../lib/cli/desc.mjs'
import { cmdCheck } from '../lib/cli/check.mjs'
import { cmdAspect } from '../lib/cli/aspect.mjs'
import { cmdBackup, cmdDoctor, cmdInit, cmdStatus, USAGE } from '../lib/cli/misc.mjs'
import { cmdConfig } from '../lib/cli/config.mjs'
import { cmdContract } from '../lib/cli/contract-cmd.mjs'
import { cmdRemote } from '../lib/cli/remote.mjs'
import { cmdMode } from '../lib/cli/mode.mjs'
import { cmdTrace } from '../lib/cli/trace.mjs'
import { cmdDone, cmdList, cmdNew } from '../lib/cli/simple.mjs'
import { modeOf, writeMode } from '../../core/entry/dispatch.mjs'
import { parseArgs } from 'node:util'
import { cmdUnit } from '../lib/cli/units.mjs'
import { cmdWorktree } from '../lib/cli/worktree.mjs'

// B3（T-20261128144212）：core 不再内置 CLI 路径（core→cli 耦合已解除），由 cli 自己提供。
// `flow init` 种入门禁步骤、`flow gate run` 的子进程、mcp-serve 的 CLI 子进程都读这条变量；
// 调用方显式设置过的值优先，本文件只补默认值、不覆盖。
if (typeof process.env.PROJECT_FLOW_CLI_BIN !== 'string' || process.env.PROJECT_FLOW_CLI_BIN.trim() === '') {
  process.env.PROJECT_FLOW_CLI_BIN = fileURLToPath(import.meta.url)
}

// A closed downstream pipe (`flow status | head`) must end quietly, not throw.
process.stdout.on('error', (error) => {
  if (error && error.code === 'EPIPE') process.exit(0)
})

const EXIT = { usage: 1, invalid: 2, notFound: 3, io: 4 }
// `check-failed` 只由检查族抛出：`flow check` 走下面的 `CHECK_EXIT_BY_CODE`，
// `flow desc render --check` 走这张表（同样按「检查失败 → 1」归一）。
const EXIT_BY_CODE = {
  usage: 1, invalid: 2, 'not-found': 3, conflict: 2, io: 4, 'check-failed': 1,
  // `flow task next` 的「没有下一步」：终态（done/archived）不是错误，但按约定必须
  // 退非 0（0 表示确实还有下一步可走），所以单列一个码，消息里写清原因。
  terminal: 3,
}

// `flow check` 的退出码词汇（数字与插件一致，语义按检查归一，见 CONTRACT §6）。
const CHECK_EXIT_BY_CODE = {
  usage: 2,
  'check-failed': 1,
  'check-missing': 3,
  'check-io': 4,
  'not-found': 3,
  io: 4,
}

const BOOL_FLAGS = new Set([
  'json', 'force', 'uninstall', 'yes', 'help', 'no-gates', 'require-active', 'dry-run', 'open', 'all', 'no-health',
  // T-20261108 D4：`desc plan/show/rebase`、`desc render --check`、`check description --strict`
  'strict', 'show', 'rebase', 'rebuild', 'amend', 'no-semantic-change', 'accept-current', 'check',
  // T-20261128131947：`desc build --reset-semantics`（显式重置语义；要求先留备份，与 --force 互斥）。
  'reset-semantics',
  // T-20261111155622：门禁步骤 expect 手误默认拒绝，只有显式开这个开关才容错
  'allow-unknown-expect',
  // 2026-11-12 裁定 3：门禁分结构/行为；门禁运行默认跑完全部步骤，--fail-fast 才首败即停。
  'fail-fast', 'init', 'record', 'purge', 'stale', 'force', 'orphan', 'unset', 'fast', 'multi', 'no-cancel', 'cancelable',
  // T-20261113153750：worktree 合流/清理开关
  'skip-gates', 'delete-branch',
  // T-20261113163323：done 无 reviewer 回执时的显式覆盖（必须配 --reason）。
  'no-dispatch', 'force-unlock', 'verbose', 'warn-only',
  // T-20261115110334：`flow instruction list --unread`（inbox 里未归档即未读）。
  'unread',
  // T-20261128085512：`flow task add --branch` 是开关（分支名由卡号推导，不接受值）。
  'branch',
  // M1（T-20261129202339）：远程真源开关（`task add/list/show --remote`）。
  'remote',
  // T-20261201233926：`task prune --apply` 是「真删」开关（默认 dry-run，不是取值参数）。
  'apply',
  // M3（T-20261201233719）：`task add --local` 显式降级为纯本地厚卡；
  // `remote bind --no-verify` 强制绑定（打警告）。
  'local', 'no-verify',
  // M4（T-20261202131547）：人工验证是开关对（--manual-pass / --manual-fail 互斥），不带值。
  'manual-pass', 'manual-fail',
])
const VALUE_FLAGS = new Set([
  // M1：远程 adapter 选择与仓库覆盖（task add/list/show 用）。
  'adapter', 'repo',
  // M2-lite（T-20261129212045）：`task done --pr <n>` 校验该 PR 已 merged。
  'pr',
  // M3（T-20261201233719）：`task link <id> --issue <n>` 手动把本地卡挂到已有 issue；
  // `remote bind --labels` 是 repeat 取值（重复 flag 需同时登记在 VALUE_FLAGS）。
  'issue', 'labels',
  'root', 'name', 'keep', 'stale-hours', 'limit',
  'title', 'hypothesis', 'factor', 'parent', 'expected', 'scale', 'notes',
  'status', 'measured', 'metrics', 'commits',
  'owner', 'goal', 'role', 'outcome',
  'id', 'phase', 'step', 'enabled', 'timeout', 'limit',
  'allow', 'marker', 'threshold', 'file', 'type', 'type-map', 'stage', 'team', 'summary', 'merged-into', 'mount', 'mount-kind', 'requester',
  'session', 'agent', 'claim', 'note', 'task', 'text', 'author', 'verdict',
  'question', 'kind', 'option', 'default', 'recommendation', 'rationale',
  'blocks', 'affects', 'supersedes', 'choice', 'reason', 'by', 'days',
  'older-than', 'older-than-hours',
  // T-12 B2（schema2 七字段 / 分流 / 关联）
  'direction', 'primary-metric', 'guardrail', 'falsify', 'window-days', 'stop-loss',
  'learned', 'experiment', 'gate', 'flag', 'code', 'data',
  // T-20261108 D4：描述台账的取值参数
  'path', 'graph', 'input', 'template', 'out', 'project-semantics', 'files',
  // 2026-11-12 裁定 3：门禁挂载点（layer/module/feature/aspect + module/aspect 的 target）。
  'mount-level', 'mount-target',
  // 2026-11-12 裁定 6：aspect 锁的租约参数（--ttl 秒 / --wait 毫秒）与占用对象。
  'ttl', 'wait', 'aspect',
  // T-20261114105732：配置读写（CAS revision / 审计 / 生效来源）。
  'key', 'value', 'expected-revision', 'settings-json', 'actor', 'no-artifact', 'scope', 'module', 'anchor', 'semantics', 'from', 'to', 'since',
  // T-20261113153750：每线一 worktree（线名走位置参数，这里只登记附属取值）
  'card', 'base', 'message', 'goal', 'acceptance', 'test-cmd', 'naming', 'paths',
  // M4（T-20261202131547）：薄卡同步/评论/人工验证（--evidence 必填；--review 声明审查方式）。
  'evidence', 'review',
  // T-20261116：seed-migrate 按步骤 id 定向刷新（必须配 --force）。
  'refresh-step',
  // G2/G3/G4/G5/G7（T-20261202171525）：捕获来源 JSON、否决面、工具留痕与指令投递的取值参数。
  //   --source-json：与 core 的 task.source 同形（不再让插件自己拼 source）；
  //   --target/--action：task veto 的两条正交维度（task|subtask / veto|answer）；
  //   --tool/--status/--duration-ms/--error-code/--args-json：trace record 的行字段；
  //   --card-id：instruction add 的卡片关联。
  'source-json', 'target', 'action', 'tool', 'duration-ms', 'error-code', 'args-json', 'card-id',
])
const REPEAT_FLAGS = new Set([
  'step', 'allow', 'claim', 'option', 'blocks', 'affects',
  // M3：`remote bind --labels a --labels b`（也接受逗号分隔）。
  'labels',
  // T-12 B2：可重复的七字段/清理清单
  'guardrail', 'flag', 'code', 'data',
])

/**
 * Per-command accepted flags (T-20261030-15): `--help`/`--root`/`--json` are
 * global, everything else must be declared here. A command with subcommands is
 * keyed by action; single-command entries use `{ flags }` directly. `repeat`
 * lists flags the parser collects into arrays (`--step`, `--claim`, ...).
 *
 * Keep this table in sync with the handlers: `test/t-20261030-15-flag-spec.test.mjs`
 * cross-checks it against the literal flag reads in `packages/cli/bin/flow.mjs` + `packages/cli/lib/cli/*.mjs`.
 */
export const SPEC = Object.freeze({
  init: Object.freeze({ flags: ['name', 'force', 'no-gates'] }),
  status: Object.freeze({ flags: ['no-health'] }),
  // 面板状态快照（T-20261112154725）：前端（web/TUI）唯一允许读的台账面。
  state: Object.freeze({ flags: [] }),
  // G6（T-20261202161503）：契约表 + 阶段表 + 角色表的只读导出（插件只经 CLI 读）。
  contract: Object.freeze({ flags: [] }),
  backup: Object.freeze({ flags: ['keep'] }),
  doctor: Object.freeze({ flags: ['stale-hours'] }),
  exp: Object.freeze({
    list: { flags: [] },
    show: { flags: ['id'] },
    tree: { flags: [] },
    add: {
      flags: ['id', 'title', 'hypothesis', 'factor', 'parent', 'scale', 'notes',
        'direction', 'expected', 'primary-metric', 'falsify', 'window-days', 'stop-loss'],
      repeat: ['guardrail'],
    },
    update: {
      flags: ['id', 'title', 'hypothesis', 'factor', 'parent', 'scale', 'notes', 'status',
        'measured', 'metrics', 'commits', 'direction', 'expected', 'primary-metric',
        'falsify', 'window-days', 'stop-loss', 'learned'],
      repeat: ['guardrail'],
    },
    review: { flags: ['id'] },
    productize: { flags: ['id', 'gate'] },
    cleanup: { flags: ['id'], repeat: ['flag', 'code', 'data'] },
    rm: { flags: ['id', 'yes'] },
  }),
  task: Object.freeze({
    list: { flags: ['verbose', 'limit', 'remote', 'adapter', 'repo'] },
    show: { flags: ['id', 'remote', 'adapter', 'repo'] },
    // M4：sync <id> | sync --all（--pr 关联/更新 PR；离线保持 lastKnown 不变）。
    sync: { flags: ['id', 'all', 'pr', 'adapter', 'repo'] },
    // M4：note <id> --text（分析/审查记录落 issue 评论区）。
    note: { flags: ['id', 'text', 'adapter', 'repo'] },
    // T-20261128085512：`--branch` 建卡即开线（默认关）；`--base` 分支起点（默认 main）。
    // G2（T-20261202171525）：--source-json 把捕获来源原样交给 core（形状校验见 tasks.mjs），
    // 插件不再自己拼 source；与 --branch 互斥（那条路径自己写 source.line）。
    add: { flags: ['id', 'title', 'type', 'status', 'owner', 'notes', 'experiment', 'parent', 'stage', 'reason', 'merged-into', 'mount', 'mount-kind', 'branch', 'base', 'remote', 'adapter', 'repo', 'local', 'review', 'source-json'] },
    // `--commits` 与 `flow exp update` 对齐（T-20261113110938 ①）：逗号分隔的短 sha 列表。
    // G1（T-20261202161503）：--expected-revision 透传 core 的 CAS（先 show 取 revision）。
    update: { flags: ['id', 'title', 'type', 'status', 'owner', 'notes', 'experiment', 'parent', 'stage', 'commits', 'no-dispatch', 'no-artifact', 'reason', 'merged-into', 'mount', 'mount-kind', 'role', 'expected-revision'] },
    // M2-lite（T-20261129212045）：收口 + 远端校验（issue 关闭 / --pr 已合并）。
    done: { flags: ['id', 'pr', 'adapter', 'repo', 'reason', 'no-dispatch', 'no-artifact', 'role'] },
    // T-20261116-card-schema：分析/审查结果 append-only。
    analysis: { flags: ['id', 'text', 'author'] },
    // M4：--manual-pass/--manual-fail + --evidence 走「人工验证落 PR 评论」那条路。
    review: { flags: ['id', 'text', 'author', 'role', 'verdict', 'manual-pass', 'manual-fail', 'evidence', 'adapter', 'repo'] },
    // G4（T-20261202171525）：分析期否决（对齐 core/lib/veto.mjs 的 flow_veto 语义）。
    //   --target task    ：主任务否决 → 停在 analyzing，另建 modify/delete 决策（decision 指向它）；
    //   --target subtask ：子任务否决 → 会话自决，stage=done + notes [removed]，不建决策；
    //   --action answer  ：执行用户答案（--choice modify|delete），幂等、不重复推进阶段。
    veto: { flags: ['id', 'target', 'action', 'reason', 'choice', 'session'] },
    // T-20261113163323：派工回执原语（claim 开放 → release 闭合）。
    claim: { flags: ['id', 'agent', 'role', 'session', 'reason'] },
    release: { flags: ['id', 'agent', 'outcome', 'reason', 'role', 'summary', 'file'] },
    // T-20261113170144：任务内交接产物（put/list/show；正文拷贝进 .agents/reports）。
    art: { flags: ['id', 'role', 'summary', 'file', 'agent'] },
    archive: { flags: ['older-than', 'dry-run'] },
    // T-20261201233926：物理清理（破坏性）——默认 dry-run，--apply 才删，--force 才动被引用的卡。
    prune: { flags: ['status', 'older-than', 'dry-run', 'apply', 'force'] },
    sweep: { flags: ['older-than-hours', 'dry-run'] },
    normalize: { flags: ['type-map', 'dry-run'] },
    link: { flags: ['id', 'team', 'issue', 'adapter', 'repo'] },
    unlink: { flags: ['id'] },
    // 下一步查表（只读）与可执行验收（写 verification 回执）。
    next: { flags: ['id'] },
    verify: { flags: ['id', 'timeout'] },
    // T-20261113163505：rm 默认撤销（需 --reason）；--purge 才物理删除并写审计。
    rm: { flags: ['id', 'yes', 'reason', 'purge'] },
    // T-20261113155234：派工工单队列（阶段 1：CLI + 台账字段，不接插件）。
    'dispatch-queue': { flags: ['id', 'agent', 'role', 'ttl'] },
    'dispatch-ack': { flags: ['id', 'agent', 'session', 'requester'] },
    'dispatch-close': { flags: ['id', 'outcome', 'reason', 'force'] },
    'dispatch-list': { flags: ['stale', 'orphan', 'session', 'agent'] },
    dispatch: { flags: ['id', 'role', 'owner', 'session', 'summary', 'file'] },
  }),
  gate: Object.freeze({
    list: { flags: [] },
    show: { flags: ['id'] },
    // 2026-11-12 裁定 3：结构门禁可挂四层（layer/module/feature/aspect），行为门禁
    // 只准挂 feature；`--fail-fast` 传进 runGate 决定首败即停还是跑完再汇总。
    add: {
      flags: ['id', 'title', 'phase', 'kind', 'mount-level', 'mount-target', 'fail-fast', 'allow-unknown-expect'],
      repeat: ['step'],
    },
    update: {
      // T-20261128152344：--force 放行「删步/换 id」的整体替换（仍打印差异）。
      flags: ['id', 'title', 'phase', 'enabled', 'kind', 'mount-level', 'mount-target', 'fail-fast', 'allow-unknown-expect', 'force'],
      repeat: ['step'],
    },
    enable: { flags: ['id'] },
    disable: { flags: ['id'] },
    rm: { flags: ['id', 'yes'] },
    run: { flags: ['id', 'phase', 'timeout', 'force', 'fail-fast', 'fast', 'scope', 'step', 'verbose', 'limit'], repeat: ['step'] },
    logs: { flags: ['id', 'limit'] },
    // T-20261113163505：把 commit 阶段门禁绑到 git pre-commit（默认不自动安装）。
    'install-hook': { flags: ['force', 'uninstall', 'phase'] },
    'card-format': { flags: ['warn-only'] },
    'docs-sync': { flags: ['warn-only'] },
    'seed-migrate': { flags: ['refresh-step', 'force'] },
  }),
  worktree: Object.freeze({
    new: { flags: ['name', 'card', 'base'] },
    // T-20261128085512：把已存在但未登记的线登记进 worktrees.json（幂等）。
    adopt: { flags: ['name', 'card', 'base'] },
    // T-20261115195135-02：--stale 只列「卡已 done 但树还活」的线。
    list: { flags: ['stale', 'verbose', 'limit'] },
    merge: { flags: ['name', 'skip-gates', 'message'] },
    remove: { flags: ['name', 'force', 'delete-branch'] },
    // T-20261115195135-02：回收已合流/卡全 done 的树（--dry-run 只列清单）。
    gc: { flags: ['dry-run'] },
    config: { flags: ['naming'] },
  }),
  /* M3（T-20261201233719）：项目 ↔ 远程仓绑定（写 .agents/flow/remote.json，gitignore 内）。 */
  remote: Object.freeze({
    bind: { flags: ['repo', 'adapter', 'no-verify'], repeat: ['labels'] },
    unbind: { flags: [] },
    status: { flags: [] },
  }),
  config: Object.freeze({
    get: { flags: ['key'] },
    set: { flags: ['key', 'value', 'unset', 'expected-revision', 'reason', 'actor'] },
    explain: { flags: ['key', 'settings-json'] },
  }),
  trace: Object.freeze({
    summary: { flags: ['since'] },
    // G3（T-20261202171525）：工具留痕的写入面（现有只有汇总读面）。行形状与宿主
    // 埋点同一份（core/lib/tool-trace.mjs 的 appendToolTrace），不另造第二套。
    record: { flags: ['tool', 'status', 'agent', 'session', 'duration-ms', 'error-code', 'args-json'] },
  }),
  // mode=simple：三个命令（T-simple），不引入 stage/claim。
  mode: { flags: [], set: { flags: [] } },
  init: { flags: ['name', 'force', 'no-gates', 'multi'] },
  new: { flags: ['goal', 'acceptance'] },
  done: { flags: ['test-cmd', 'keep'] },
  list: { flags: [] },
  unit: Object.freeze({
    add: { flags: ['file', 'anchor', 'module', 'aspect', 'semantics', 'from', 'to'] },
    list: { flags: ['file', 'module', 'verbose', 'limit'] },
    show: { flags: ['id'] },
    verify: { flags: ['check'] },
  }),
  heartbeat: Object.freeze({
    start: { flags: ['goal', 'task', 'agent', 'session', 'note'], repeat: ['claim'] },
    update: { flags: ['status', 'note', 'goal', 'task', 'session'], repeat: ['claim'] },
    end: { flags: ['status', 'note', 'session'] },
    list: { flags: ['all'] },
    status: { flags: ['require-active', 'session'] },
    rm: { flags: ['id', 'session', 'yes'] },
    gc: { flags: ['dry-run', 'older-than-hours'] },
  }),
  decision: Object.freeze({
    // T-20261114161527：决策作用域/全局门禁/列表过滤。
    ask: {
      flags: ['question', 'kind', 'default', 'recommendation', 'rationale', 'supersedes', 'scope', 'gate', 'no-cancel', 'cancelable'],
      repeat: ['option', 'blocks', 'affects'],
    },
    list: { flags: ['open', 'all', 'scope', 'status', 'verbose', 'limit', 'task'] },
    show: { flags: ['id'] },
    update: { flags: ['id', 'gate', 'by'] },
    answer: { flags: ['id', 'choice', 'note', 'by', 'gate'] },
    withdraw: { flags: ['id', 'reason', 'by', 'gate'] },
    gc: { flags: ['days', 'dry-run'] },
  }),
  // T-20261115110334：面板指令收件箱的消费面（与 HTTP ack 路由共用归档实现）。
  instruction: Object.freeze({
    list: { flags: ['unread'] },
    ack: { flags: ['id', 'all'] },
    // G5（T-20261202171525）：投递面（面板不再直写 inbox/审计）。投递只入收件箱，
    // 不做「注入活会话」——那是宿主能力，CLI 侧只保证队列与审计的单一写法。
    add: { flags: ['text', 'card-id', 'actor'] },
  }),
  // T-20261108 D4：描述台账命令面（spec §9）。每个 handler 真正读的 flag 都在这张
  // 表里；`id` 声明在 plan/apply 上，是因为位置参数 `<T-id>` 由 main 归一到 flags.id。
  desc: Object.freeze({
    status: { flags: [] },
    build: { flags: ['dry-run', 'force', 'reset-semantics'] },
    show: { flags: ['path', 'graph'] },
    set: { flags: ['input', 'project-semantics'] },
    plan: { flags: ['id', 'input', 'template', 'show', 'no-semantic-change', 'reason', 'rebase', 'rebuild', 'amend', 'accept-current', 'files'] },
    apply: { flags: ['id', 'dry-run'] },
    render: { flags: ['out', 'check'] },
  }),
  // 2026-11-12 裁定 6：aspect 锁（登记即串行，不阻断）。--file 是单值（补文件域），
  // 不重复；--aspect 只支持 flag 形式，位置参数暂不归一化。
  aspect: Object.freeze({
    flags: ['session', 'ttl', 'wait', 'aspect', 'file', 'force', 'dry-run', 'reason', 'by'],
  }),
  check: Object.freeze({
    list: { flags: [] },
    staged: { flags: ['timeout'], repeat: ['allow'] },
    'release-baseline': { flags: ['marker', 'threshold', 'timeout'] },
    state: { flags: ['file', 'timeout'] },
    doc: { flags: ['file', 'type', 'timeout'] },
    decisions: { flags: [] },
    experiments: { flags: [] },
    tasks: { flags: ['type-map'] },
    description: { flags: ['task', 'strict'] },
    // M2-lite（T-20261129212045）：issue 漂移检查（只读；无参数）。
    'issue-drift': { flags: [] },
  }),
})

/** Flags every command accepts. `-h` is normalized to `help` in `parseArgv`. */
const GLOBAL_FLAGS = Object.freeze(['root', 'json', 'help'])

/** Resolve the accepted-flag spec; unknown command/action returns null. */
function specOfSpec(command, action) {
  if (typeof command !== 'string' || Object.hasOwn(SPEC, command) === false) return null
  const entry = SPEC[command]
  if (Object.hasOwn(entry, 'flags')) return action === undefined ? entry : null
  if (typeof action !== 'string' || Object.hasOwn(entry, action) === false) return null
  return entry[action]
}

/** Human-readable flag list for an error message. */
function describeFlags(spec) {
  const soft = Array.isArray(spec.flags) ? spec.flags : []
  const repeat = Array.isArray(spec.repeat) ? spec.repeat : []
  return [...soft.map((name) => `--${name}`), ...repeat.map((name) => `--${name}`)]
    .concat(GLOBAL_FLAGS.map((name) => `--${name}`))
    .join(' ')
}

/**
 * Reject flags a command did not declare (T-20261030-15). Runs before dispatch,
 * so an unsupported flag can never reach a core write. `--help` is handled
 * earlier by `main` and wins over this check.
 */
function assertFlagsAllowed(parsed) {
  const [command, action] = parsed.positional
  const spec = specOfSpec(command, action)
  if (spec === null) return
  const allowed = new Set([...GLOBAL_FLAGS, ...(Array.isArray(spec.flags) ? spec.flags : [])])
  const repeatAllowed = new Set(Array.isArray(spec.repeat) ? spec.repeat : [])
  const label = action === undefined ? `flow ${command}` : `flow ${command} ${action}`
  for (const name of Object.keys(parsed.flags)) {
    if (name === 'help') continue
    if (allowed.has(name)) continue
    throw new CliError('usage', `${label} 不支持 --${name}（可用：${describeFlags(spec)}）`)
  }
  for (const name of Object.keys(parsed.repeated)) {
    if (repeatAllowed.has(name)) continue
    throw new CliError('usage', `${label} 不支持 --${name}（可用：${describeFlags(spec)}）`)
  }
}

// ---------------------------------------------------------------- 参数解析

function parseArgv(argv) {
  const flags = {}
  const repeated = {}
  const positional = []
  const errors = []

  /* T-20261115112256：令牌化交给 node:util.parseArgs（tokens:true），未知参数/缺值
     仍按 BOOL/VALUE/REPEAT 白名单逐 token 校验；strict:false 只用于拿到未知 token，
     绝不直接采信 values（那会把 --nope value 的 value 吞成位置参数）。 */
  const options = {}
  for (const name of BOOL_FLAGS) options[name] = { type: 'boolean' }
  for (const name of VALUE_FLAGS) options[name] = { type: 'string', ...(REPEAT_FLAGS.has(name) ? { multiple: true } : {}) }
  let parsed
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: false, tokens: true })
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
    return { flags, steps: [], allows: [], claims: [], decisionOptions: [], blocks: [], affects: [], guardrails: [], cleanupFlags: [], cleanupCodes: [], cleanupData: [], repeated, positional, errors }
  }

  for (const token of parsed.tokens ?? []) {
    if (token.kind === 'positional') {
      positional.push(token.value)
      continue
    }
    const name = token.name
    if (token.rawName === '-h') {
      flags.help = true
      continue
    }
    if (token.rawName === '--') {
      errors.push('无效参数 "--"')
      continue
    }
    const isBool = BOOL_FLAGS.has(name)
    const isValue = VALUE_FLAGS.has(name)
    if (isBool === false && isValue === false) {
      errors.push(`未知参数 ${token.rawName}`)
      continue
    }
    let value
    if (isBool) {
      if (token.value === undefined || token.value === true) value = true
      else if (token.value === 'true' && token.inlineValue === true) value = true
      else {
        errors.push(`--${name} 不接受值`)
        continue
      }
    } else {
      if (token.value === undefined || (token.inlineValue !== true && String(token.value).startsWith('--'))) {
        errors.push(`--${name} 需要一个值`)
        /* parseArgs 把后面的 --json 当成了值；旧解析器会继续把它当 flag 解析，这里补一遍。 */
        if (token.value !== undefined && String(token.value).startsWith('--')) {
          const nested = parseArgv([String(token.value)])
          for (const [key, item] of Object.entries(nested.flags)) flags[key] = item
          for (const [key, list] of Object.entries(nested.repeated)) repeated[key] = [...(repeated[key] ?? []), ...list]
          errors.push(...nested.errors)
        }
        continue
      }
      value = token.value
    }
    if (REPEAT_FLAGS.has(name)) {
      ;(repeated[name] ||= []).push(String(value))
    } else {
      flags[name] = value
    }
  }

  return {
    flags,
    steps: repeated.step || [],
    allows: repeated.allow || [],
    claims: repeated.claim || [],
    decisionOptions: repeated.option || [],
    blocks: repeated.blocks || [],
    affects: repeated.affects || [],
    guardrails: repeated.guardrail || [],
    cleanupFlags: repeated.flag || [],
    cleanupCodes: repeated.code || [],
    cleanupData: repeated.data || [],
    repeated,
    positional,
    errors,
  }
}
// ---------------------------------------------------------------- 输出工具
// 输出/JSON 信封/warnings/读取助手已搬至 lib/cli/shared.mjs；本段锚点保留给 module-domain。

// --------------------------------------------- 心跳：主会话判定与心跳根
// 主会话判定/心跳根/status 块在 lib/cli/heartbeat.mjs（misc 的 status 复用）。

// ---------------------------------------------------------------- 命令实现
// 各域命令实现在 lib/cli/*.mjs；本段只保留内置检查目录与命令→handler 派发表。
// 内置检查：由 bin 特判路由到 core，不进 scripts/ 目录（lib/checks.mjs 保持 core-free）。
// 形状与 `checks.listChecks()` 的元素同构（五键），让 `check list` 的目录与脚本检查一致。
const BUILTIN_CHECKS = Object.freeze([
  Object.freeze({
    name: 'decisions',
    interpreter: 'core',
    script: 'packages/core/lib/core.mjs#checkDecisions',
    description: '阻塞决策的 affects 命中暂存文件时失败（内置检查：bin 特判路由 core，只读）',
    args: '（无额外参数）',
  }),
  Object.freeze({
    name: 'experiments',
    interpreter: 'core',
    script: 'packages/core/lib/core.mjs#checkExperiments',
    description: '实验分流未闭环（schema2 缺字段/confirmed 未产品化/refuted·pivoted 缺 learned·cleanup）时失败（内置检查，只读）',
    args: '（无额外参数；experiments.enabled=false 时跳过）',
  }),
  Object.freeze({
    name: 'tasks',
    interpreter: 'core',
    script: 'packages/core/lib/core.mjs#normalizeTaskFormat',
    description: '旧任务记录未归一（残留 goal 键 / 缺 type）时失败（内置检查：bin 特判路由 core，只读）',
    args: '[--type-map <file.json>]',
  }),
  Object.freeze({
    name: 'description',
    interpreter: 'core',
    script: 'packages/core/lib/core.mjs#checkDescription',
    description: '描述台账漂移（缺记录/陈旧 hash/未归属声明/模块图不一致/缺语义）时失败（内置检查：bin 特判路由 core，只读）',
    args: '[--task <T-id>] [--strict]',
  }),
  Object.freeze({
    name: 'git-sync',
    interpreter: 'core',
    script: 'packages/core/lib/core.mjs#checkGitSync',
    description: '任务卡与 git 分支/工作树记录不一致时逐条报告（内置检查：只读，恒 exit 0，只报不红）',
    args: '[--strict]',
  }),
  Object.freeze({
    name: 'issue-drift',
    interpreter: 'core',
    script: 'packages/core/lib/core.mjs#checkIssueDrift',
    description: '未完成卡的远程 issue 与本地卡漂移（远程 CLOSED 而本地未 done / 标题不同）时失败（内置检查：只读，只报告不改卡）',
    args: '（无额外参数）',
  }),
])

/* T-20261118-modes：三模模型里 simple 仍有写权限（canWrite=true）；旧 simple 的整命令跳过
   与能力表冲突，已停用。门禁/派工能力由 capabilities 在各自入口裁剪。 */
const SIMPLE_SKIPS = new Set()

async function dispatch(ctx, parsed) {
  const [command, action] = parsed.positional
  const sub = action
  /* T-20261115211221：simple 下 full 命令不报错，明确告知已跳过并 exit 0。 */
  if (command !== 'mode' && SIMPLE_SKIPS.has(command) && modeOf(ctx.root) === 'simple') {
    const message = 'mode=simple 已跳过 ' + command
    if (!ctx.json) console.log(message)
    ctx.skipped = command
    return { skipped: command, mode: 'simple', message }
  }
  /* T-20261118-modes：simple 的 canGate=false —— gate 命令必须被拒，而不是照常执行。 */
  if (command === 'gate' && modeOf(ctx.root) === 'simple') {
    throw new CliError('mode-denied', 'mode=simple 下 canGate=false：gate 命令不可用；flow mode set multi 后重试')
  }
  switch (command) {
    case 'init':
      return cmdInit(ctx)
    case 'status':
      return cmdStatus(ctx)
    case 'state':
      return runState(ctx)
    case 'contract':
      return cmdContract(ctx, sub)
    case 'backup':
      return cmdBackup(ctx)
    case 'doctor':
      return cmdDoctor(ctx)
    case 'exp':
      return cmdExp(ctx, sub)
    case 'task':
      return cmdTask(ctx, sub)
    case 'gate':
      return cmdGate(ctx, sub)
    case 'heartbeat':
      return cmdHeartbeat(ctx, sub)
    case 'decision':
      return cmdDecision(ctx, sub)
    case 'instruction':
      return cmdInstruction(ctx, sub)
    case 'desc':
      return cmdDesc(ctx, sub)
    case 'check':
      return cmdCheck(ctx, sub, BUILTIN_CHECKS)
    case 'aspect':
      return cmdAspect(ctx, sub)
    case 'config':
      return cmdConfig(ctx, sub)
    case 'remote':
      return cmdRemote(ctx, sub)
    case 'trace':
      return cmdTrace(ctx, sub)
    case 'mode':
      return cmdMode(ctx, sub, parsed.positional.slice(2))
    case 'new':
      return cmdNew(ctx, sub)
    case 'done':
      return cmdDone(ctx, sub)
    case 'list':
      return cmdList(ctx, sub)
    case 'unit':
      return cmdUnit(ctx, sub)
    case 'worktree':
      return cmdWorktree(ctx, sub)
    default:
      throw new CliError('usage', `未知命令 "${command}"（可用 init|status|state|contract|backup|doctor|exp|task|gate|heartbeat|decision|instruction|desc|check|config|remote|unit|worktree；-h 查看帮助）`)
  }
}

// ------------------------------------------------- T-12 B2：实验字段与自查
// 实验字段/自查实现已搬至 lib/cli/exp.mjs；锚点保留给 module-domain。

// ---------------------------------------------------------------- 入口
// 顶层命令名：catch 里据此选择退出码词汇（`flow check` 用检查语义）。
let topCommand = ''

// ------------------------------------------- 单可执行：MCP 是 CLI 的子命令
//
// T-20261112154655：后端只有一个可执行 `flow`。MCP adapter 从「第二个 bin」
// 降为 `flow mcp-serve` 子命令，与 `flow <command>` 平级、共用同一份 core
// （协议与工具面全在 lib/cli/mcp-server.mjs，本文件只转发，不复制实现）。
//
// 这一支在参数解析与核心加载之前分流：stdio 协议期间 stdout 只属于 JSON-RPC，
// 不能混入 usage / JSON 信封 / 警告；`--root`/`--timeout`/`--help` 等参数由
// MCP 服务端自己的解析器消费（形状见 lib/cli/mcp-server.mjs 的 parseServerArgs）。
async function runMcpServe(argv) {
  let server
  try {
    server = await import(new URL('../lib/cli/mcp-server.mjs', import.meta.url).href)
  } catch (error) {
    throw new CliError('io', `无法加载 MCP 服务端（lib/cli/mcp-server.mjs）：${error?.message || String(error)}`)
  }
  // 帮助文案单源在 lib/cli/mcp-server.mjs（cli 写域）；那一行还写着 `node packages/cli/bin/mcp.mjs`。
  // 从 `flow mcp-serve` 进来时必须把入口名改成用户实际敲的命令，否则帮助在教旧用法。
  // 只替换入口名，正文（协议/能力/参数）仍来自同一份 USAGE。
  const wantsHelp = argv.includes('--help') || argv.includes('-h')
  if (wantsHelp) {
    out(server.USAGE.replace('node packages/cli/bin/mcp.mjs', 'flow mcp-serve'))
    return 0
  }
  return await server.main(argv)
}

/**
 * `flow [--root <dir>] mcp-serve [options]`：全局参数可以前置，命令名必须出现在
 * 第一个非全局 token 位置（`--help` 前置时仍按 CLI 帮助处理，不吞掉用户要看的总览）。
 * 返回交给 MCP 服务端解析的 argv；不是 mcp-serve 形式时返回 null。
 */
function mcpServeInvocation(argv) {
  const globals = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === 'mcp-serve') return { args: [...globals, ...argv.slice(index + 1)] }
    if (token === '--help' || token === '-h') return null
    if (token === '--root') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) return null
      globals.push(token, value)
      index += 1
      continue
    }
    if (token.startsWith('--root=')) {
      globals.push(token)
      continue
    }
    return null
  }
  return null
}

// 面板状态快照（T-20261112154725）：前端唯一允许读的台账面。实现放
// lib/cli/state.mjs；这里动态 import，保持其它命令「先解析参数、后加载 core」的
// 惰性（state 会连带加载 state-snapshot 的投影层）。
async function runState(ctx) {
  let mod
  try {
    mod = await import(new URL('../lib/cli/state.mjs', import.meta.url).href)
  } catch (error) {
    throw new CliError('io', `无法加载面板快照模块（lib/cli/state.mjs）：${error?.message || String(error)}`)
  }
  return await mod.cmdState(ctx)
}

function exitCodeOf(code) {
  return EXIT_BY_CODE[code] ?? EXIT.io
}

async function main() {
  // `flow [--root <dir>] mcp-serve` 先于一切 cli 输出装置分流：这条通道的 stdout 是
  // JSON-RPC，不能出现 usage / 信封 / 警告。前置的全局参数原样转给 MCP 服务端解析。
  const mcpServe = mcpServeInvocation(process.argv.slice(2))
  if (mcpServe !== null) return await runMcpServe(mcpServe.args)

  const parsed = parseArgv(process.argv.slice(2))
  setJsonMode(parsed.flags.json === true)
  topCommand = parsed.positional[0] ?? ''

  if (parsed.flags.help === true) {
    out(USAGE)
    // USAGE 由 lib/cli/misc.mjs 维护（CLI 域）；单可执行新增的 MCP 子命令在这里
    // 补一行，避免为了一个入口去改另一个模块的文件。
    out('  state                      面板状态快照（--json；前端经此读台账，不直连 store）')
    out('  mcp-serve                  以 stdio 启动 MCP adapter（与 flow <command> 同一份 core）')
    return 0
  }
  if (parsed.errors.length > 0) throw new CliError('usage', parsed.errors.join('；'))
  if (parsed.positional.length === 0) {
    out(USAGE)
    return 0
  }
  // T-20261030-15：未声明的 flag 在这里失败（exit 1），早于任何 core 读写。
  assertFlagsAllowed(parsed)

  const root = parsed.flags.root === undefined ? process.cwd() : path.resolve(String(parsed.flags.root))
  const ctx = {
    root,
    positionals: parsed.positional,
    flags: parsed.flags,
    steps: parsed.steps,
    allows: parsed.allows,
    claims: parsed.claims,
    decisionOptions: parsed.decisionOptions,
    blocks: parsed.blocks,
    affects: parsed.affects,
    guardrails: parsed.guardrails,
    cleanupFlags: parsed.cleanupFlags,
    cleanupCodes: parsed.cleanupCodes,
    cleanupData: parsed.cleanupData,
    // M3（T-20261201233719）：`remote bind --labels` 是 repeat 取值（逗号再拆）。
    labels: parsed.repeated?.labels ?? [],
    json: jsonMode,
    contract: null,
    contractRoot: null,
  }

  // show/update/rm/run/logs 允许把 id 作为位置参数：flow exp show E-xxx
  const [command, action, ...extra] = parsed.positional
  /* flow config get|explain <key> / set <key> <value>：key/value 是位置参数（也可用 --key/--value）。 */
  /* flow task analysis|review set <id>：第二段是 set，第三段才是 id。 */
  if (command === 'task' && (action === 'analysis' || action === 'review')) {
    /* 两种形态：`flow task review set <id> --text …`（追加本地记录）与
       `flow task review <id> --manual-pass|--manual-fail --evidence …`（M4：人工验证落 PR 评论）。 */
    const manual = parsed.flags['manual-pass'] === true || parsed.flags['manual-fail'] === true
    const verb = extra[0] === 'set' ? extra.shift() : manual ? undefined : extra[0]
    if (manual === false && verb !== 'set') {
      throw new Error('用法: flow task ' + action + ' set <id> …（人工验证：flow task review <id> --manual-pass|--manual-fail --evidence "…"）')
    }
    if (verb === 'set') extra.shift()
    const idArg = extra.shift()
    if (idArg !== undefined && parsed.flags.id === undefined) parsed.flags.id = idArg
    extra.length = 0
  }
  /* flow unit add <file>：第三段是文件路径，不是 id。 */
  if (command === 'unit' && action === 'add') {
    const fileArg = extra.shift()
    if (fileArg !== undefined && parsed.flags.file === undefined) parsed.flags.file = fileArg
    extra.length = 0
  }
  if (command === 'config') {
    const [keyArg, valueArg, ...rest] = extra
    if (rest.length > 0) throw new CliError('usage', '多余的参数：' + rest.join(' '))
    if (keyArg !== undefined) {
      if (parsed.flags.key !== undefined && parsed.flags.key !== keyArg) {
        throw new CliError('usage', 'key 冲突：位置参数 ' + keyArg + ' 与 --key ' + parsed.flags.key)
      }
      parsed.flags.key = keyArg
    }
    if (action === 'set' && valueArg !== undefined) {
      if (parsed.flags.value !== undefined && parsed.flags.value !== valueArg) {
        throw new CliError('usage', 'value 冲突：位置参数 ' + valueArg + ' 与 --value ' + parsed.flags.value)
      }
      parsed.flags.value = valueArg
    }
    extra.length = 0
  }
  /* flow worktree <new|merge|remove> <name>：第三段是线名位置参数。 */
  if (command === 'worktree') {
    const [nameArg, ...rest] = extra
    if (rest.length > 0) throw new CliError('usage', '多余的参数：' + rest.join(' '))
    if (nameArg !== undefined) {
      if (parsed.flags.name !== undefined && parsed.flags.name !== nameArg) {
        throw new CliError('usage', 'name 冲突：位置参数 ' + nameArg + ' 与 --name ' + parsed.flags.name)
      }
      parsed.flags.name = nameArg
    }
    extra.length = 0
  }
  /* flow task art <put|list|show> <id>：第三段是动词，不是多余的参数。 */
  if (command === 'task' && action === 'art') {
    const verb = extra.shift()
    if (verb === undefined || ['put', 'list', 'show'].includes(verb) === false) {
      throw new CliError('usage', '用法: flow task art <put|list|show> <id> [options]')
    }
    ctx.artAction = verb
  }
  /* flow mode [set] simple|multi：action=set 时第三段是模式值，其余是旧式别名。 */
  if (command === 'mode') {
    const [value, ...rest] = extra
    if (rest.length > 0) throw new CliError('usage', '多余的参数：' + rest.join(' '))
    if (action === 'set' && (value === undefined || ['simple', 'multi', 'single', 'simple', 'full'].includes(value) === false)) {
      throw new CliError('usage', '用法: flow mode set simple|multi')
    }
    if (action !== undefined && action !== 'set' && action !== 'simple' && action !== 'full') {
      throw new CliError('usage', '用法: flow mode | flow mode set simple|multi')
    }
    extra.length = 0
  }
  if (extra.length > 1) {
    throw new CliError('usage', `多余的参数：${extra.slice(1).join(' ')}`)
  }
  if (
    (['exp', 'task', 'gate', 'decision', 'instruction', 'desc', 'unit'].includes(command) &&
      [
        'show', 'update', 'rm', 'run', 'logs', 'enable', 'disable', 'answer', 'withdraw',
        // task-83 P3b：`flow task link T-xxx --team B-yyy` / `flow task unlink T-xxx`
        'link', 'unlink',
        // T-12 B2：exp 的三个新子命令同样允许 `flow exp review E-xxx`
        'review', 'productize', 'cleanup',
        // T-20261108 D4：`flow desc plan T-xxx …` / `flow desc apply T-xxx`
        'plan', 'apply',
        // 2026-11-11：`flow task next T-xxx` / `flow task verify T-xxx`
        'next', 'verify',
        // M2-lite（T-20261129212045）：`flow task done T-xxx`（拓扑与 update 同形）。
        'done',
        // T-20261113163323：`flow task claim T-xxx` / `flow task release T-xxx`
        'claim', 'release',
        // T-20261113170144：`flow task art put|list|show <id>`
        'art',
        // T-20261113155234：`flow task dispatch-queue|ack|close <id>`
        'dispatch-queue', 'dispatch-ack', 'dispatch-close', 'dispatch',
        // M4（T-20261202131547）：`flow task sync <id>` / `flow task note <id> --text …`
        'sync', 'note',
        // G4（T-20261202171525）：`flow task veto <T-id> --reason …`（id 可作位置参数）。
        'veto',
        // T-20261115110334：`flow instruction ack <I-id>`（--id 仍可用）。
        'ack',
      ].includes(action) &&
      // `gate run --phase X` takes no id；`desc show` 是展示命令，不带 id。
      !(command === 'gate' && action === 'run' && parsed.flags.phase !== undefined) &&
      !(command === 'unit' && action === 'verify') &&
      !(command === 'unit' && action === 'add') &&
      !(command === 'instruction' && action === 'ack' && parsed.flags.all === true) &&
      // M4：`flow task sync --all` 没有 id（批量刷新薄卡）。
      !(command === 'task' && action === 'sync' && parsed.flags.all === true) &&
      !(command === 'desc' && action === 'show')) ||
    // 心跳只有 `rm <session>` 把会话 id 作为位置参数（start/update/end 的
    // `--session` 是 flag，不走这条路径）。
    (command === 'heartbeat' && action === 'rm')
  ) {
    if (extra.length === 0 && parsed.flags.id === undefined) {
      throw new CliError('usage', `用法: flow ${command} ${action} <id> [options]`)
    }
    if (extra[0] !== undefined && parsed.flags.id === undefined) parsed.flags.id = extra[0]
    if (extra[0] !== undefined && parsed.flags.id !== undefined && extra[0] !== parsed.flags.id) {
      throw new CliError('usage', `id 冲突：位置参数 ${extra[0]} 与 --id ${parsed.flags.id}`)
    }
  } else if (extra.length > 0) {
    throw new CliError('usage', `多余的参数：${extra.join(' ')}`)
  }

  const data = await dispatch(ctx, parsed)
  // Collect late diagnostics (lock takeover, unreadable records, expect typos)
  // after the command ran, so they never interleave with its own output.
  drainCoreWarnings()
  if (jsonMode) emitJson({ ok: true, data, warnings: pendingWarnings })
  else printWarnings()
  // gate run 失败必须体现在进程退出码：CI/脚本只看 exit code 时不能“假绿”。
  // JSON 信封仍带 data.ok=false；--step/--scope/--phase 都走同一返回。
  if (command === 'gate' && action === 'run' && data !== null && typeof data === 'object' && data.ok === false) return 1
  return 0
}

main()
  .then((code) => {
    process.exitCode = code ?? 0
  })
  .catch((error) => {
    // A failure path still drains: core may have warned before throwing.
    drainCoreWarnings()
    const code = typeof error?.code === 'string' ? error.code : 'io'
    const detail = { code, message: error?.message || String(error) }
    // CheckError 自带检查上下文（check/exitCode/stdout/stderr），直接并入 error 对象。
    const payload =
      error?.payload && typeof error.payload === 'object' ? { ...error.payload, ...detail } : detail
    const mapped =
      (topCommand === 'check' ? CHECK_EXIT_BY_CODE[code] : undefined) ?? exitCodeOf(code)
    if (jsonMode) emitJson({ ok: false, error: payload, warnings: pendingWarnings })
    else {
      printWarnings()
      if (error?.silent !== true) errOut(`错误（${payload.code}）：${payload.message}`)
    }
    process.exitCode = mapped
  })
