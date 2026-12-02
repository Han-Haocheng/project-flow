// 门禁命令实现（自 packages/cli/bin/flow.mjs 原样搬出）
//
// `flow gate *` 与门禁展示助手。

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { CliError, clip, confirmDelete, fmtDuration, fmtTime, loadContractFor, out, pad, parseStep, readInteger, readString, requireString, table, textWidth } from './shared.mjs'
import { checkRules, initRules, recordRuleChange } from '../../../core/entry/records.mjs'
import { readScopeSuggestions, validateCard } from '../../../core/entry/records.mjs'
import { checkDocsSync, collectToolNames } from '../../../core/entry/records.mjs'
import { DATA_SHAPES } from './contract.mjs'
import { MODES } from '../../../core/entry/dispatch.mjs'
import { evaluateDecisionTrailer } from '../../../core/entry/records.mjs'
import { decisions as decisionApi, gates as gateApi } from '../../../core/entry/backend.mjs'

/** add/update 的分类字段（只有显式给出才进 patch，缺省不覆盖已有值）。 */
function gateClassFromFlags(flags) {
  const fields = {}
  const kind = readString(flags, 'kind')
  if (kind !== undefined) fields.kind = kind
  const level = readString(flags, 'mount-level')
  const target = readString(flags, 'mount-target')
  if (level !== undefined || target !== undefined) {
    fields.mount = {}
    if (level !== undefined) fields.mount.level = level
    if (target !== undefined) fields.mount.target = target
  }
  if (flags['fail-fast'] === true) fields.failFast = true
  return fields
}

/** 读取 --paths（重复旗标）；兼容逗号分隔。 */
function rulePathArgs(flags) {
  const raw = flags.paths === undefined ? [] : Array.isArray(flags.paths) ? flags.paths : [flags.paths]
  const items = []
  for (const value of raw) {
    for (const part of String(value).split(',')) if (part.trim() !== '') items.push(part.trim())
  }
  return [...new Set(items)]
}

// ------------------------------------------- precommit 性能档（T-20261115211300）

/** 打印慢步骤 Top3、跳过项与失败后的单步重跑命令。 */
function printRunPerf(runs, skippedSteps) {
  const all = []
  for (const run of runs) for (const step of run.steps ?? []) if (step.skipped !== true) all.push({ id: step.id, durationMs: step.durationMs ?? 0 })
  const slowest = [...all].sort((a, b) => b.durationMs - a.durationMs).slice(0, 3)
  if (slowest.length > 0) out('慢步骤 Top3：' + slowest.map((item) => item.id + ' ' + fmtDuration(item.durationMs)).join(' · '))
  if (Array.isArray(skippedSteps) && skippedSteps.length > 0) out('跳过：' + skippedSteps.map((item) => item.id + '(' + item.reason + ')').join(', '))
  const failed = runs.flatMap((run) => (run.steps ?? []).filter((step) => step.ok !== true).map((step) => ({ gate: run.gate, id: step.id })))
  for (const item of failed) {
    out('重跑单步：flow gate run ' + item.gate + ' --step ' + item.id + (item.id === 'tests' ? ' --scope full' : ''))
  }
}

// --------------------------------------------------- 门 B：决策 trailer（T-20261114211710-02）

/** commit message 来源：env 优先，其次 git 消息文件；pre-commit 看不到 -m 文本是 git 的既定顺序。 */
function readCommitMessage(root) {
  const envText = process.env.FLOW_COMMIT_MESSAGE
  if (typeof envText === 'string') return { text: envText, source: 'env:FLOW_COMMIT_MESSAGE' }
  const envFile = process.env.FLOW_COMMIT_MESSAGE_FILE
  const candidates = []
  if (typeof envFile === 'string' && envFile !== '') {
    candidates.push({ file: path.isAbsolute(envFile) ? envFile : path.resolve(root, envFile), source: 'env:FLOW_COMMIT_MESSAGE_FILE' })
  }
  for (const name of ['COMMIT_EDITMSG', 'MERGE_MSG']) {
    const rel = gitProbe(root, ['rev-parse', '--git-path', name])
    if (rel !== null) candidates.push({ file: path.resolve(root, rel), source: rel })
  }
  for (const candidate of candidates) {
    try {
      return { text: fs.readFileSync(candidate.file, 'utf8'), source: candidate.source }
    } catch {
      // 文件不存在就继续找下一个
    }
  }
  return { text: '', source: 'unavailable' }
}

function stagedFiles(root) {
  const text = gitProbe(root, ['diff', '--cached', '--name-only'])
  if (text === null) return null
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && line !== '.')
}

/** 暂存区为空时（本仓库流程先 precommit 再 add）用工作树改动兜底判定策略文件。 */
function worktreeFiles(root) {
  // 只认 **已跟踪** 的工作树改动（git diff --name-only）；未跟踪文件不进这里——
  // 否则 `.agents/**`（整目录 gitignore 的项目、或新 checkout）会把每次提交都误判成策略改动。
  const text = gitProbe(root, ['diff', '--name-only'])
  if (text === null) return []
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && line !== '.')
}

/** 是否装了本工具的 commit-msg hook（装了就把消息检查交给它，pre-commit 只做 defer）。 */
function hasCommitMsgHook(root) {
  try {
    const { commitMsgPath } = resolveHookTarget(root)
    const text = readHookIfExists(commitMsgPath)
    return text !== null && text.includes(COMMIT_MSG_MARKER)
  } catch {
    return false
  }
}

async function runDecisionTrailer(ctx) {
  const contract = loadContractFor(ctx, ctx.root)
  const staged = stagedFiles(ctx.root)
  if (staged === null) {
    const skipped = { ok: true, skipped: true, code: 'not-a-git-worktree', message: '当前目录不是 git 工作树，跳过决策 trailer 检查' }
    if (!ctx.json) out('✓ decision-trailer：' + skipped.message)
    return skipped
  }
  const filesSource = staged.length > 0 ? 'staged' : 'worktree'
  const files = staged.length > 0 ? staged : worktreeFiles(ctx.root)
  const message = readCommitMessage(ctx.root)
  const decisions = await decisionApi.listDecisions(ctx.root, contract, { all: true })
  // 暂存区有策略文件且装了 commit-msg hook：pre-commit 的消息不可靠（-m 正文未落盘），
  // 整段交给 commit-msg 用权威消息文件判定，避免 pre-commit 误拦。
  // commit-msg hook 传入的权威消息（env:FLOW_COMMIT_MESSAGE_FILE）不再推迟，必须当场判定；
  // 其它来源（pre-commit 的 -m 不可见/COMMIT_EDITMSG 可能过期）才让路给 commit-msg。
  const defer = filesSource === 'staged' && message.source !== 'env:FLOW_COMMIT_MESSAGE_FILE' && hasCommitMsgHook(ctx.root)
  const result = evaluateDecisionTrailer({
    stagedPaths: files,
    message: message.text,
    decisions,
    deferMessageCheck: defer,
  })
  result.messageSource = message.source
  result.filesSource = filesSource
  if (!ctx.json) {
    if (result.ok === true) out('✓ decision-trailer：' + result.message)
    else {
      out('✗ decision-trailer：策略文件改动缺少已拍板的 Decision trailer')
      for (const line of result.message.split('\n')) out('  ' + line)
    }
  }
  if (result.ok !== true) {
    const error = new CliError('check-failed', result.message)
    error.silent = ctx.json !== true
    error.payload = { check: 'decision-trailer', ok: false, ...result }
    throw error
  }
  return result
}

// ---------------------------------------------------------------- pre-commit hook
// 卡 T-20261113163505：把 commit 阶段门禁绑到 git 事件上。安装是显式动作
// (flow init 不自动装)；卸载/幂等只认 HOOK_MARKER 标记行，非本工具生成的 hook 绝不覆盖。
const HOOK_MARKER = '# project-flow-managed-hook: pre-commit'
const COMMIT_MSG_MARKER = '# project-flow-managed-hook: commit-msg'
const PREPARE_MSG_MARKER = '# project-flow-managed-hook: prepare-commit-msg'
const HOOK_PHASE = 'commit'

/** 只读 git 查询：hook 安装不写台账，也不执行门禁。 */
function gitProbe(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: process.env })
  if (result.error || result.status !== 0) return null
  return String(result.stdout ?? '').trim()
}

/**
 * hook 落点按 git 根解析（不是 cwd，也不是 --root 的字面值）。
 * 先认 core.hooksPath（husky/自定义 hooks 目录），否则取 .git/hooks——
 * linked worktree 的 .git 是文件，所以用 rev-parse --git-path 而不是直接拼。
 */
function resolveHookTarget(root) {
  const top = gitProbe(root, ['rev-parse', '--show-toplevel'])
  if (!top) {
    throw new CliError(
      'usage',
      'flow gate install-hook：' + root + ' 不在 git 工作区内（git rev-parse --show-toplevel 失败）；hook 只能装进 git 仓库。',
    )
  }
  const gitRoot = path.resolve(top)
  // --path 让 git 自己展开 ~（否则 ~/hooks 会被当成 <repo>/~/hooks）。
  const configured = gitProbe(gitRoot, ['config', '--path', '--get', 'core.hooksPath'])
  let hooksDir
  if (configured) {
    hooksDir = path.isAbsolute(configured) ? configured : path.resolve(gitRoot, configured)
  } else {
    const relative = gitProbe(gitRoot, ['rev-parse', '--git-path', 'hooks/pre-commit'])
    hooksDir = relative
      ? path.dirname(path.resolve(gitRoot, relative))
      : path.join(gitRoot, '.git', 'hooks')
  }
  return {
    gitRoot,
    hookPath: path.join(hooksDir, 'pre-commit'),
    commitMsgPath: path.join(hooksDir, 'commit-msg'),
    prepareMsgPath: path.join(hooksDir, 'prepare-commit-msg'),
    hooksPath: configured || null,
  }
}

/** hook 文本模板：不写死安装机的绝对路径；安装路径只出现在命令输出里。 */
export function renderPreCommitHook() {
  return [
    '#!/bin/sh',
    HOOK_MARKER,
    '# 由 flow gate install-hook 生成，请勿手改（下次安装会覆盖）。',
    '# 卸载：flow gate install-hook --uninstall',
    '# 覆盖：flow gate install-hook --force',
    'set -u',
    '',
    '# hook 的 cwd 不保证是仓库根：先按 git 根定位，命令里的相对路径都从根解析。',
    'ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || {',
    '  echo "project-flow pre-commit: 无法定位 git 根（git rev-parse --show-toplevel 失败）" >&2',
    '  exit 1',
    '}',
    'cd "$ROOT" || {',
    '  echo "project-flow pre-commit: 无法进入 git 根：$ROOT" >&2',
    '  exit 1',
    '}',
    '',
    'if command -v flow >/dev/null 2>&1; then',
    '  FLOW_KIND=flow',
    'elif command -v node >/dev/null 2>&1 && [ -f packages/cli/bin/flow.mjs ]; then',
    '  FLOW_KIND=node',
    'else',
    '  echo "project-flow pre-commit: 找不到 flow（PATH 里没有 flow，仓库根也没有 packages/cli/bin/flow.mjs 或 node）" >&2',
    '  exit 1',
    'fi',
    '',
    '# gate run 对门禁失败仍 exit 0（CONTRACT §5.2）：解析 --json 的顶层 ok 与 runs[].ok。',
    'if [ "$FLOW_KIND" = flow ]; then',
    '  OUT=$(flow gate run --phase commit --json 2>&1)',
    'else',
    '  OUT=$(node packages/cli/bin/flow.mjs gate run --phase commit --json 2>&1)',
    'fi',
    'STATUS=$?',
    'if [ "$STATUS" -ne 0 ]; then',
    '  echo "$OUT" >&2',
    '  echo "project-flow pre-commit: commit 阶段门禁执行失败（exit $STATUS），提交被拦下。" >&2',
    '  exit "$STATUS"',
    'fi',
    'if command -v node >/dev/null 2>&1; then',
    "  printf '%s' \"$OUT\" | node -e 'const e=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));const runs=e&&e.data?e.data.runs:null;process.exit(e&&e.ok===true&&Array.isArray(runs)&&runs.every(r=>r.ok===true)?0:1)'",
    '  STATUS=$?',
    'else',
    '  echo "project-flow pre-commit: 找不到 node，无法解析 gate run --json 结果；提交被拦下。" >&2',
    '  echo "$OUT" >&2',
    '  exit 1',
    'fi',
    'if [ "$STATUS" -ne 0 ]; then',
    '  echo "$OUT" >&2',
    '  echo "project-flow pre-commit: commit 阶段门禁未通过，提交被拦下（可用 git commit --no-verify 显式跳过）。" >&2',
    '  exit 1',
    'fi',
    'exit 0',
    '',
  ].join('\n')
}

/** commit-msg hook：git 在此阶段把消息文件路径作为 $1 传入，门 B 才拿得到正文。 */
export function renderCommitMsgHook() {
  return [
    '#!/bin/sh',
    COMMIT_MSG_MARKER,
    '# 由 flow gate install-hook 生成，请勿手改（下次安装会覆盖）。',
    '# 卸载：flow gate install-hook --uninstall',
    'set -u',
    '',
    'ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || {',
    '  echo "project-flow commit-msg: 无法定位 git 根（git rev-parse --show-toplevel 失败）" >&2',
    '  exit 1',
    '}',
    'cd "$ROOT" || {',
    '  echo "project-flow commit-msg: 无法进入 git 根：$ROOT" >&2',
    '  exit 1',
    '}',
    'if [ "$#" -lt 1 ] || [ ! -f "$1" ]; then',
    '  echo "project-flow commit-msg: 没有收到 commit message 文件（hook 参数异常）" >&2',
    '  exit 1',
    'fi',
    'export FLOW_COMMIT_MESSAGE_FILE="$1"',
    '',
    'if command -v flow >/dev/null 2>&1; then',
    '  flow gate decision-trailer',
    '  exit $?',
    'elif command -v node >/dev/null 2>&1 && [ -f packages/cli/bin/flow.mjs ]; then',
    '  node packages/cli/bin/flow.mjs gate decision-trailer',
    '  exit $?',
    'else',
    '  echo "project-flow commit-msg: 找不到 flow（PATH 里没有 flow，仓库根也没有 packages/cli/bin/flow.mjs 或 node）" >&2',
    '  exit 1',
    'fi',
    '',
  ].join('\n')
}

/**
 * prepare-commit-msg hook：只拦 git commit --amend（hook 第二参数为 commit）。
 * amend 自己的提交放行；HEAD 作者邮箱与 git config user.email 不一致时拒绝。
 */
export function renderPrepareCommitMsgHook() {
  return [
    '#!/bin/sh',
    PREPARE_MSG_MARKER,
    '# 由 flow gate install-hook 生成，请勿手改（下次安装会覆盖）。',
    '# 卸载：flow gate install-hook --uninstall',
    'set -u',
    '',
    '# 普通 commit 的第二参数为空；只有 amend 传入 commit。',
    'if [ "${2:-}" != "commit" ]; then',
    '  exit 0',
    'fi',
    'HEAD_AUTHOR=$(git log -1 --format=%ae 2>/dev/null) || exit 0',
    'ME=$(git config user.email 2>/dev/null) || exit 0',
    'if [ -z "$HEAD_AUTHOR" ] || [ -z "$ME" ]; then',
    '  exit 0',
    'fi',
    'if [ "$HEAD_AUTHOR" != "$ME" ]; then',
    '  echo "HEAD 是 $HEAD_AUTHOR 的提交，禁止 amend 他人的提交；请用新提交修正（git commit 不带 --amend）" >&2',
    '  exit 1',
    'fi',
    'exit 0',
    '',
  ].join('\n')
}

function readHookIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw new CliError('io', '无法读取 ' + file + '：' + (error?.message || String(error)))
  }
}

function installPreCommitHook(ctx) {
  const { gitRoot, hookPath, commitMsgPath, prepareMsgPath, hooksPath } = resolveHookTarget(ctx.root)
  const flags = ctx.flags
  const uninstall = flags.uninstall === true
  const force = flags.force === true
  if (uninstall && force) {
    throw new CliError('usage', 'gate install-hook：--uninstall 与 --force 不能同时使用')
  }
  const existing = readHookIfExists(hookPath)
  const ours = existing !== null && existing.includes(HOOK_MARKER)
  const existingMsg = readHookIfExists(commitMsgPath)
  const oursMsg = existingMsg !== null && existingMsg.includes(COMMIT_MSG_MARKER)
  const existingPrepare = readHookIfExists(prepareMsgPath)
  const oursPrepare = existingPrepare !== null && existingPrepare.includes(PREPARE_MSG_MARKER)

  if (uninstall) {
    const removedPaths = []
    if (existing !== null && ours) {
      fs.rmSync(hookPath, { force: true })
      removedPaths.push(hookPath)
    } else if (existing !== null) {
      throw new CliError(
        'usage',
        '拒绝卸载 ' + hookPath + '：它不是本工具生成的（缺少标记行 ' + HOOK_MARKER + '）。确认要删除请手动处理。',
      )
    }
    if (existingMsg !== null && oursMsg) {
      fs.rmSync(commitMsgPath, { force: true })
      removedPaths.push(commitMsgPath)
    } else if (existingMsg !== null && !ctx.json) {
      out('保留非本工具生成的 commit-msg hook：' + commitMsgPath)
    }
    if (existingPrepare !== null && oursPrepare) {
      fs.rmSync(prepareMsgPath, { force: true })
      removedPaths.push(prepareMsgPath)
    } else if (existingPrepare !== null && !ctx.json) {
      out('保留非本工具生成的 prepare-commit-msg hook：' + prepareMsgPath)
    }
    const removed = removedPaths.length > 0
    if (!ctx.json) {
      if (removed) {
        for (const file of removedPaths) out('已卸载 hook：' + file)
        out('  其它 hook 与 hooks 目录未动；需要时运行 flow gate install-hook 重新安装。')
      } else {
        out('未安装本工具的 hook（pre-commit / commit-msg 都不存在或不属于本工具），无需卸载。')
      }
    }
    return { hook: hookPath, gitRoot, hooksPath, phase: HOOK_PHASE, installed: false, removed, changed: removed }
  }

  const phase = readString(flags, 'phase') ?? HOOK_PHASE
  if (phase !== HOOK_PHASE) {
    throw new CliError(
      'usage',
      'gate install-hook 目前只绑定 --phase ' + HOOK_PHASE + '（pre-commit 只对应 commit 阶段；release/manual 交给 CI 或手工运行）。',
    )
  }
  if (existing !== null && !ours && !force) {
    throw new CliError(
      'usage',
      hookPath + ' 已存在且不是本工具生成的（缺少标记行 ' + HOOK_MARKER + '）；未覆盖。确认要覆盖请加 --force。',
    )
  }
  if (existingMsg !== null && !oursMsg && !force) {
    throw new CliError(
      'usage',
      commitMsgPath + ' 已存在且不是本工具生成的（缺少标记行 ' + COMMIT_MSG_MARKER + '）；未覆盖。确认要覆盖请加 --force。',
    )
  }
  if (existingPrepare !== null && !oursPrepare && !force) {
    throw new CliError(
      'usage',
      prepareMsgPath + ' 已存在且不是本工具生成的（缺少标记行 ' + PREPARE_MSG_MARKER + '）；未覆盖。确认要覆盖请加 --force。',
    )
  }
  const content = renderPreCommitHook()
  const msgContent = renderCommitMsgHook()
  const prepareContent = renderPrepareCommitMsgHook()
  const preChanged = existing !== content
  const msgChanged = existingMsg !== msgContent
  const prepareChanged = existingPrepare !== prepareContent
  const changed = preChanged || msgChanged || prepareChanged
  const writeHook = (file, text) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text, { mode: 0o755 })
      try {
        fs.chmodSync(file, 0o755)
      } catch {
        // Windows 的可执行位语义有限，交给 git 侧判定。
      }
    } catch (error) {
      throw new CliError('io', '无法写入 ' + file + '：' + (error?.message || String(error)))
    }
  }
  if (preChanged) writeHook(hookPath, content)
  if (msgChanged) writeHook(commitMsgPath, msgContent)
  if (prepareChanged) writeHook(prepareMsgPath, prepareContent)
  if (!ctx.json) {
    out((changed ? '已安装' : '已安装（内容一致，幂等未改动）') + '：pre-commit hook → ' + hookPath)
    out('  commit-msg hook → ' + commitMsgPath + '（门 B：策略文件提交必须带 Decision trailer）')
    out('  prepare-commit-msg hook → ' + prepareMsgPath + '（禁止 amend 他人的提交；amend 自己放行）')
    out('  触发：git commit（pre-commit 跑 commit 阶段门禁；commit-msg 校验决策 trailer；相对路径按 git 根解析）')
    out('  执行：pre-commit → flow gate run --phase commit；commit-msg → flow gate decision-trailer（消息文件经 $1 传入）；prepare-commit-msg → 校验 HEAD 作者与 user.email')
    out('  范围：pre-commit 跑所有 phase=commit 且 enabled 的门禁；以后新增的 commit 阶段门禁自动纳入，无需重装')
    if (hooksPath) {
      out('  hooksPath：core.hooksPath=' + hooksPath + '，hook 写在该目录（不是 .git/hooks）；husky 等生成器可能覆盖，请用本命令重装/卸载；linked worktree 共享该目录，影响主工作区提交')
    } else {
      out('  落点：.git/hooks（linked worktree 下是共享 hooks 目录，影响主工作区提交）')
    }
    out('  卸载：flow gate install-hook --uninstall（只删带标记行的本工具 hook）')
    out('  覆盖：flow gate install-hook --force（仅用于覆盖已有非本工具 hook）')
    out('  说明：安装是显式动作，flow init 不会自动写 hook')
  }
  return { hook: hookPath, gitRoot, hooksPath, phase: HOOK_PHASE, installed: true, removed: false, changed }
}

// ------------------------------------------- 门禁步骤整体替换守卫（T-20261128152344）
//
// `gate update --step` 是**整体替换**步骤列表：只改一步命令却漏写其余步骤时，旧的会静默
// 消失（事故：13 步被改成 7 步、verify 从 5 步变 1 步，直到终验 5/7 才暴露）。守卫在写盘前
// 比较前后步骤 id：删步必须显式 --force；数量不变的重命名只提示 id 变更，不拦。

/**
 * 比较「整体替换 steps」的前后差异。
 * blocked 语义：数量减少，或数量增加但仍有旧 id 消失（替换+新增混写）→ 拦；
 * 数量不变的重命名/替换按约定只报告 id 变更（不拦）。
 */
export function diffGateSteps(current, next) {
  const before = Array.isArray(current) ? current : []
  const after = Array.isArray(next) ? next : []
  const beforeIds = before.map((step) => step?.id)
  const afterIds = after.map((step) => step?.id)
  const afterSet = new Set(afterIds)
  const beforeSet = new Set(beforeIds)
  const missing = beforeIds.filter((stepId) => !afterSet.has(stepId))
  const added = afterIds.filter((stepId) => !beforeSet.has(stepId))
  const changed = []
  // 只有数量相同且集合真的变了才逐位配对（纯重排不算重命名，不报 id 变更）。
  if (beforeIds.length === afterIds.length && (missing.length > 0 || added.length > 0)) {
    for (let index = 0; index < beforeIds.length; index += 1) {
      if (beforeIds[index] !== afterIds[index]) changed.push({ from: beforeIds[index], to: afterIds[index] })
    }
  }
  const blocked = afterIds.length < beforeIds.length || (missing.length > 0 && afterIds.length > beforeIds.length)
  return { from: beforeIds.length, to: afterIds.length, missing, added, changed, blocked }
}

/** 差异摘要行：`步骤 N → M；缺失: …` 与逐条 `id 变更: a → b`。 */
export function describeStepDiff(diff) {
  const missing = diff.missing.length === 0 ? '' : `；缺失: ${diff.missing.join(', ')}`
  const lines = [`步骤 ${diff.from} → ${diff.to}${missing}`]
  for (const item of diff.changed) lines.push(`id 变更: ${item.from} → ${item.to}`)
  return lines
}

export async function cmdGate(ctx, sub) {
  const { flags } = ctx
  if (!sub) throw new CliError('usage', '用法: flow gate <list|show|add|update|rm|run|logs|rules>')
  const contract = loadContractFor(ctx, ctx.root)

  // T-20261113163505：gate 事件绑定（git pre-commit）。默认不自动安装。
  if (sub === 'install-hook') return installPreCommitHook(ctx)

  if (sub === 'seed-migrate') {
    // T-20261116：card-format 结构门禁的增量迁移。run 指向仓库内 CLI
    // （`node packages/cli/bin/flow.mjs`），与本仓其他步骤同写法：PATH 里没有 `flow` 也能跑。
    // 每个可刷新步骤一个独立目标；refresh 必须按 id 精确命中，绝不套用别的步骤内容。
    const SEED_TARGETS = [
      { id: 'description', run: 'node packages/cli/bin/flow.mjs desc build >/dev/null && node packages/cli/bin/flow.mjs check description', expect: 'exit 0', timeoutSeconds: 600 },
      { id: 'card-format (warn)', run: 'node packages/cli/bin/flow.mjs gate card-format --warn-only', expect: 'exit 0', timeoutSeconds: 600 },
      { id: 'docs-sync (warn)', run: 'node packages/cli/bin/flow.mjs gate docs-sync --warn-only', expect: 'exit 0', timeoutSeconds: 600 },
    ]
    const targetStep = SEED_TARGETS[1]
    // 步骤 id 归一：剥掉尾部 `(warn)` 这类修饰，`--refresh-step card-format` 也能命中。
    const baseId = (value) => String(value).replace(/\s*\([^)]*\)\s*$/, '').trim()
    const gate = await gateApi.getGate(ctx.root, contract, 'precommit')
    const steps = Array.isArray(gate.steps) ? [...gate.steps] : []
    const refreshId = readString(flags, 'refresh-step')
    const force = flags.force === true
    // --refresh-step 会改写用户既有步骤，必须显式 --force，避免误伤自定义写法。
    if (refreshId !== undefined && force !== true) {
      throw new CliError('usage', '--refresh-step 会改写既有步骤，必须同时给 --force')
    }
    // 只按 id 命中替换 run/expect：位置、id、kind、timeoutSeconds 等全部保留。
    // 与目标一致时不写盘，保证幂等（changed=false）。
    let refreshed = false
    if (refreshId !== undefined) {
      const wanted = SEED_TARGETS.find((item) => baseId(item.id) === baseId(refreshId))
      if (wanted === undefined) {
        throw new CliError('usage', '未知可刷新步骤 ' + refreshId + '，可用步骤：' + SEED_TARGETS.map((item) => baseId(item.id)).join('、'))
      }
      let index = steps.findIndex((step) => step.id === refreshId)
      if (index < 0) index = steps.findIndex((step) => baseId(step.id) === baseId(refreshId))
      if (index < 0) {
        throw new CliError('usage', '未找到步骤 ' + refreshId + '，可用步骤：' + steps.map((step) => step.id).join('、'))
      }
      const current = steps[index]
      if (current.run !== wanted.run || current.expect !== wanted.expect) {
        steps[index] = { ...current, run: wanted.run, expect: wanted.expect }
        refreshed = true
      }
    }
    // 缺步才补；已有任何 card-format 步骤（含用户自定义）默认一律不动。
    // 先补 card-format，再把 docs-sync 插到它后面：两步必须相邻，顺序稳定可断言。
    let inserted = false
    let insertedSync = false
    if (steps.some((step) => String(step.id).includes('card-format')) === false) {
      const at = steps.findIndex((step) => step.id === 'description')
      steps.splice(at >= 0 ? at + 1 : steps.length, 0, { ...targetStep })
      inserted = true
    }
    if (steps.some((step) => String(step.id).includes('docs-sync')) === false) {
      const anchorSync = steps.findIndex((step) => String(step.id).includes('card-format'))
      steps.splice(anchorSync >= 0 ? anchorSync + 1 : steps.length, 0, { id: 'docs-sync (warn)', run: 'node packages/cli/bin/flow.mjs gate docs-sync --warn-only', expect: 'exit 0', timeoutSeconds: 600 })
      insertedSync = true
    }
    const changed = inserted || refreshed || insertedSync
    const updated = changed ? await gateApi.updateGate(ctx.root, contract, 'precommit', { steps }) : gate
    const finalSteps = Array.isArray(updated.steps) ? updated.steps : steps
    if (!ctx.json) {
      if (changed === false) out('seed-migrate：precommit 已是目标形状，未改动')
      else {
        if (refreshed) out('seed-migrate：已刷新步骤 ' + refreshId + ' 的 run/expect（位置不变）')
        if (inserted) out('seed-migrate：已插入步骤 ' + targetStep.id)
        if (insertedSync) out('seed-migrate：已插入步骤 docs-sync (warn)')
      }
    }
    return { changed, refreshed, inserted, gate: 'precommit', steps: finalSteps.map((x) => x.id) }
  }

  // 文档↔插件一致性（warn 起步）：CLI 命令名/工具名必须真实存在；数字只报告。
  // C：模式名必须落在 MODES；D：precommit 步数声明必须与台账种子一致。
  if (sub === 'docs-sync') {
    let gateSteps
    try {
      const precommit = await gateApi.getGate(ctx.root, contract, 'precommit')
      if (Array.isArray(precommit.steps)) gateSteps = precommit.steps.length
    } catch { /* 没有 precommit 台账时 D 自动跳过 */ }
    const result = checkDocsSync(ctx.root, { commandKeys: Object.keys(DATA_SHAPES), toolNames: collectToolNames(ctx.root), modes: MODES, gateSteps })
    const warnOnly = flags['warn-only'] === true
    if (!ctx.json) {
      if (result.issues.length === 0) out('✓ docs-sync：命令/工具名一致（文件 ' + result.checked.files + ' · 命令 ' + result.checked.commands + ' · 工具 ' + result.checked.tools + '）')
      else {
        for (const issue of result.issues) out('  ✗ ' + issue.file + ':' + issue.line + '  ' + issue.code + ' ' + issue.name + (issue.suggestion ? '（最近似：' + issue.suggestion + '）' : '') + '\n    修复：' + issue.fix)
        out((warnOnly ? '⚠ ' : '✗ ') + 'docs-sync：' + result.issues.length + ' 处不一致' + (warnOnly ? '（warn-only，不阻断）' : ''))
      }
      out('数字报告（仅报告，不判错）：' + result.numericReport.length + ' 处')
    }
    if (result.issues.length > 0 && warnOnly === false) throw new CliError('check-failed', 'docs-sync：' + result.issues.length + ' 处不一致')
    return { ok: true, warnOnly, issues: result.issues, numericReport: result.numericReport, checked: result.checked }
  }

  // 提交作用域：暂存区必须落在 --card 的 scope.write 内（同树多域禁并发提交，T-20261118225412-02）。
  if (sub === 'staged-scope') {
    const staged = stagedFiles(ctx.root) ?? []
    const cardId = typeof flags.card === 'string' ? flags.card : ''
    const dir = path.join(ctx.root, '.agents', 'tasks')
    const cards = []
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        if (name.endsWith('.json') === false) continue
        try { cards.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))) } catch { /* 坏记录跳过 */ }
      }
    }
    const selected = cards.filter((card) => (cardId === '' ? card.status === 'active' : card.id === cardId))
    if (cardId !== '' && selected.length === 0) throw new CliError('not-found', '卡片不存在：' + cardId)
    const allow = []
    const deny = []
    for (const card of selected) {
      const scope = card.scope ?? {}
      for (const item of Array.isArray(scope.write) ? scope.write : (Array.isArray(scope.allow) ? scope.allow : [])) allow.push(String(item))
      for (const item of Array.isArray(scope.deny) ? scope.deny : []) deny.push(String(item))
    }
    const inScope = (file) => {
      const hit = (prefix) => file === prefix || (prefix.endsWith('/') ? file.startsWith(prefix) : file.startsWith(prefix + '/'))
      return allow.some(hit) && deny.some(hit) === false
    }
    const violations = staged.filter((file) => inScope(file) === false)
    if (!ctx.json) {
      if (selected.length === 0) out('⚠ staged-scope：没有 active 卡或未指定 --card，跳过校验')
      else if (violations.length === 0) out('✓ staged-scope：' + staged.length + ' 个暂存文件都在 ' + selected.map((card) => card.id).join(',') + ' 的 scope.write 内')
      else {
        out('✗ staged-scope：' + violations.length + ' 个暂存文件越界（' + selected.map((card) => card.id).join(',') + '）')
        for (const file of violations) out('  ✗ ' + file)
        out('  修复：只 add 本卡 scope.write 内路径；跨域改动另开卡/另起 worktree')
      }
    }
    if (violations.length > 0 && flags['warn-only'] === true) return { ok: true, warnOnly: true, card: cardId, staged, allow, deny, violations }
    if (violations.length > 0) throw new CliError('check-failed', 'staged-scope：' + violations.length + ' 个暂存文件越界：' + violations.join(', '))
    return { ok: true, card: cardId, staged, allow, deny, violations }
  }

  // 卡结构门禁：逐张卡校验目标/scope/review/长度；scope.read 只提示不阻断。
  if (sub === 'card-format') {
    const dir = path.join(ctx.root, '.agents', 'tasks')
    const cards = []
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        if (name.endsWith('.json') === false) continue
        try { cards.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))) } catch { /* 坏记录交给 task 格式检查 */ }
      }
    }
    const issues = []
    /* 远程卡（remote 存在）的内容在 issue：跳过 analysis/review 内容检查，但**显式标注**
       skipped(node=remote)，不让「跳过」混进「通过」（M3 / T-20261201233719）。 */
    const skipped = []
    for (const card of cards) for (const issue of validateCard(card, { skips: skipped })) issues.push(issue)
    if (!ctx.json) {
      if (issues.length === 0) out('✓ card-format：' + cards.length + ' 张卡结构通过')
      else {
        out('✗ card-format：' + issues.length + ' 处卡结构问题')
        for (const issue of issues) out('  ✗ ' + issue.id + ' ' + issue.message + '\n    修复：' + issue.fix)
      }
      if (skipped.length > 0) {
        const remoteCards = new Set(skipped.map((item) => item.card)).size
        out('  skipped(node=remote)：' + skipped.length + ' 项内容检查（' + remoteCards + ' 张远程卡的分析/审查在 issue，本地不存副本）')
      }
    }
    if (issues.length > 0) {
      if (flags['warn-only'] === true) return { ok: true, warnOnly: true, cards: cards.length, issues, skipped }
      throw new CliError('check-failed', 'card-format：' + issues.length + ' 处卡结构问题（见上方修复命令）')
    }
    return { ok: true, cards: cards.length, issues, skipped }
  }

  // 规则文件防篡改（裁定 1）：默认 check；--init 建基线，--record 留痕并推进基线。
  if (sub === 'rules') {
    if (flags.init === true && flags.record === true) {
      throw new CliError('usage', '--init 与 --record 不能同时使用')
    }
    if (flags.init === true) {
      const result = initRules(ctx.root, contract, {
        reason: readString(flags, 'reason'),
        by: readString(flags, 'by'),
      })
      if (!ctx.json) {
        out(`已建立规则文件校验和基线：${result.files.length} 个监视对象（${result.files.join('、')}）`)
        out(`基线时间 ${result.baselineAt}`)
      }
      return result
    }
    if (flags.record === true) {
      const paths = rulePathArgs(flags)
      const reason = readString(flags, 'reason') ?? (paths.length > 0 ? `按文件留痕：${paths.join('、')}` : undefined)
      const result = recordRuleChange(ctx.root, contract, {
        reason,
        by: readString(flags, 'by'),
        paths,
      })
      if (!ctx.json) {
        if (result.changed !== true) out('规则文件没有变化，未写入留痕记录')
        else {
          out(`已留痕并推进规则基线：${result.entry.changes.length} 处改动`)
          for (const change of result.entry.changes) {
            out(`  ${change.section === undefined ? change.path : `${change.path}#${change.section}`}  ${String(change.from ?? '无').slice(0, 12)} → ${String(change.to ?? '无').slice(0, 12)}`)
          }
          out(`理由 ${result.entry.reason}  记录 ${result.guardPath}`)
        }
      }
      return result
    }
    const result = checkRules(ctx.root, contract)
    if (!ctx.json) {
      if (result.ok === true) {
        out(`✓ rules：规则文件校验和与基线一致（基线 ${result.baselineAt}）`)
        for (const entry of result.watched ?? []) out(`  · ${entry.label}  ${entry.path}`)
      } else if (result.code === 'unrecorded-change') {
        for (const diff of result.changed ?? []) {
          const label = diff.section ?? diff.key
          out(`✗ ${label === undefined ? diff.path : `${diff.path}#${label}`}  ${String(diff.from ?? '无').slice(0, 12)} → ${String(diff.to ?? '无').slice(0, 12)}`)
        }
        const changedPaths = [...new Set((result.changed ?? []).map((diff) => diff.path))]
        out(`✗ ${changedPaths.length} 处受控文件改动未留痕：${changedPaths.join('、')}`)
        out(`  留痕：node packages/cli/bin/flow.mjs gate rules --record --paths ${changedPaths.join(',')}`)
        out('  （说明：留痕=记录本次受控文件的哈希基线，便于评审追溯，不是跳过检查）')
      } else {
        out(`✗ rules（${result.code}）：${result.hint}`)
        for (const issue of result.issues ?? []) out(`  · ${issue.kind} ${issue.path} — ${issue.detail}`)
      }
    }
    if (result.ok !== true) {
      const error = new CliError('check-failed', `规则文件防篡改检查未通过：${result.code}`)
      error.silent = ctx.json !== true
      // 入口会把 error.code 统一成 check-failed；规则检查的具体原因放在 guardCode。
      error.payload = { check: 'rules', exitCode: 1, guardCode: result.code, ...result }
      throw error
    }
    return result
  }

  if (sub === 'list') {
    const gates = await gateApi.listGates(ctx.root, contract, { includeGlobal: true })
    const items = []
    for (const gate of gates) {
      let lastRun = null
      try {
        const runs = await gateApi.listGateRuns(ctx.root, contract, gate.id, 1)
        lastRun = Array.isArray(runs) && runs[0] ? runs[0] : null
      } catch {
        lastRun = null
      }
      items.push({ ...gate, lastRun })
    }
    if (!ctx.json) {
      if (items.length === 0) out('（没有门禁定义）')
      else {
        out(
          table(
            ['ID', 'phase', '范围', '分类', '启用', '步骤', '最近运行', '标题'],
            items.map((gate) => [
              gate.id,
              gate.phase || '-',
              gate.scope === 'global' ? 'global' : 'project',
              describeGateKind(gate),
              gate.enabled === false ? '否' : '是',
              String(Array.isArray(gate.steps) ? gate.steps.length : 0),
              gate.lastRun
                ? `${gate.lastRun.ok ? '通过' : '失败'} ${fmtTime(gate.lastRun.started_at)}`
                : '-',
              clip(gate.title, 40),
            ]),
          ),
        )
      }
    }
    return items
  }

  if (sub === 'show') {
    const id = requireString(flags, 'id', '用法: flow gate show <id>')
    const gate = await gateApi.getGate(ctx.root, contract, id)
    if (!ctx.json) printGate(gate)
    return gate
  }

  if (sub === 'add') {
    const id = requireString(flags, 'id', '用法: flow gate add --id SLUG --title T --phase commit|release|manual')
    const title = requireString(flags, 'title', 'gate add 需要 --title')
    const phase = requireString(flags, 'phase', 'gate add 需要 --phase commit|release|manual')
    const input = { id, title, phase, ...gateClassFromFlags(flags) }
    if (ctx.steps.length > 0) input.steps = ctx.steps.map(parseStep)
    const gate = await gateApi.addGate(ctx.root, contract, input, {
      allowUnknownExpect: flags['allow-unknown-expect'] === true,
    })
    if (!ctx.json) out(`已创建门禁 ${gate.id}  ${gate.phase}  ${describeGateKind(gate)}  ${gate.title}`)
    return gate
  }

  if (sub === 'update') {
    const id = requireString(flags, 'id', '用法: flow gate update <id> [...]')
    const patch = {}
    const title = readString(flags, 'title')
    if (title !== undefined) patch.title = title
    const phase = readString(flags, 'phase')
    if (phase !== undefined) patch.phase = phase
    const enabled = readString(flags, 'enabled')
    if (enabled !== undefined) {
      if (enabled !== 'true' && enabled !== 'false') {
        throw new CliError('usage', '--enabled 只接受 true | false')
      }
      patch.enabled = enabled === 'true'
    }
    let stepDiff = null
    if (ctx.steps.length > 0) {
      const nextSteps = ctx.steps.map(parseStep)
      // 全局门禁不可改：保留 updateGate 自己的拒绝文案，守卫不抢先。
      const current = await gateApi.getGate(ctx.root, contract, id)
      if (current.scope !== 'global') stepDiff = diffGateSteps(current.steps, nextSteps)
      if (stepDiff !== null && stepDiff.blocked && flags.force !== true) {
        throw new CliError(
          'usage',
          'gate update ' + id + '：--step 是整体替换，本次会丢掉已有步骤（' + describeStepDiff(stepDiff).join('；') +
            '）。确认要整体替换请加 --force。',
        )
      }
      patch.steps = nextSteps
    }
    Object.assign(patch, gateClassFromFlags(flags))
    if (Object.keys(patch).length === 0) {
      throw new CliError('usage', 'gate update 至少需要一个字段参数（如 --enabled false）')
    }
    const gate = await gateApi.updateGate(ctx.root, contract, id, patch, {
      allowUnknownExpect: flags['allow-unknown-expect'] === true,
    })
    if (!ctx.json) {
      out(`已更新门禁 ${gate.id}  ${gate.enabled === false ? '已禁用' : '启用'}  ${describeGateKind(gate)}  ${gate.title}`)
      if (stepDiff !== null) {
        for (const line of describeStepDiff(stepDiff)) out(line)
        if (stepDiff.blocked) out('（--force 强制替换：已按给定列表覆盖）')
      }
    }
    return gate
  }

  if (sub === 'enable' || sub === 'disable') {
    const id = requireString(flags, 'id', `用法: flow gate ${sub} <id>`)
    const gate = await gateApi.updateGate(ctx.root, contract, id, { enabled: sub === 'enable' })
    if (!ctx.json) out(`已${sub === 'enable' ? '启用' : '禁用'}门禁 ${gate.id}  ${gate.title}`)
    return gate
  }

  if (sub === 'rm') {
    const id = requireString(flags, 'id', '用法: flow gate rm <id> [--yes]')
    await confirmDelete(ctx, `门禁 ${id}`)
    const result = await gateApi.removeGate(ctx.root, contract, id)
    if (!ctx.json) out(`已删除门禁 ${id}`)
    return result
  }

  if (sub === 'decision-trailer') return runDecisionTrailer(ctx)

  if (sub === 'run') {
    const phase = readString(flags, 'phase')
    const timeoutSeconds = readInteger(flags, 'timeout')
    const scope = readString(flags, 'scope')
    if (scope !== undefined && scope !== 'changed' && scope !== 'full') {
      throw new CliError('usage', '--scope 只接受 changed | full')
    }
    const onlySteps = Array.isArray(ctx.steps) ? ctx.steps.filter((item) => typeof item === 'string') : []
    const options = { force: flags.force === true, fast: flags.fast === true }
    if (scope !== undefined) options.scope = scope
    if (onlySteps.length > 0) options.onlySteps = onlySteps
    if (timeoutSeconds !== undefined) options.timeoutMs = timeoutSeconds * 1000
    // 运行期覆盖：默认跟随门禁定义的 failFast（默认 false = 分段执行）。
    if (flags['fail-fast'] === true) options.failFast = true
    if (phase !== undefined) {
      if (flags.id !== undefined) throw new CliError('usage', 'gate run 的 --phase 与 <id> 不能同时使用')
      const summary = await gateApi.runGatesByPhase(ctx.root, contract, phase, options)
      if (!ctx.json) {
        printGatePhaseRun(summary)
        printRunPerf(summary.runs, summary.skippedSteps)
      }
      return summary
    }
    const id = requireString(
      flags,
      'id',
      '用法: flow gate run <id>|--phase commit|release|manual [--timeout SECONDS] [--force]',
    )
    const run = await gateApi.runGate(ctx.root, contract, id, options)
    if (!ctx.json) {
      printRun(run)
      printRunPerf([run], run.skippedSteps)
    }
    return run
  }

  if (sub === 'logs') {
    const id = requireString(flags, 'id', '用法: flow gate logs <id> [--limit N]')
    const limit = readInteger(flags, 'limit')
    const runs = await gateApi.listGateRuns(ctx.root, contract, id, limit === undefined ? 5 : limit)
    if (!ctx.json) {
      if (!Array.isArray(runs) || runs.length === 0) out('（没有运行记录）')
      else {
        for (const run of runs) {
          const steps = Array.isArray(run.steps) ? run.steps : []
          const passed = steps.filter((step) => step.ok).length
          out(
            `${run.ok ? '通过' : '失败'}  ${fmtTime(run.started_at)}  ${passed}/${steps.length} 步  ${fmtDuration(run.durationMs)}`,
          )
          for (const step of steps) {
            out(`  ${step.ok ? '✓' : '✗'} ${step.id}  ${step.expect || ''} → exit ${step.exit ?? '?'}  ${fmtDuration(step.durationMs)}`)
            if (!step.ok && step.tail) {
              for (const line of String(step.tail).split('\n').slice(-10)) out(`      ${line}`)
            }
          }
          out('')
        }
      }
    }
    return runs
  }

  throw new CliError('usage', `未知子命令 gate ${sub}（可用 list|show|add|update|enable|disable|rm|run|logs|install-hook|rules）`)
}

/** 门禁分类的一行人读标签：结构（挂哪层）/ 行为（功能层）。 */
export function describeGateKind(gate) {
  const kind = gate?.kind === 'structure' ? 'structure' : 'behavior'
  const level = gate?.mount?.level ?? 'feature'
  const target = gate?.mount?.target === undefined ? '' : `:${gate.mount.target}`
  return `${kind === 'structure' ? '结构' : '行为'}(${level}${target})`
}

export function printGate(gate) {
  const keys = ['id', 'title', 'phase', 'scope', 'enabled', 'kind', 'mount', 'failFast', 'created_at', 'updated_at']
  const labelWidth = Math.max(...keys.map((key) => textWidth(key)))
  for (const key of keys) {
    let value = gate[key]
    if (value === undefined || value === null) continue
    if (key === 'scope') value = value === 'global' ? 'global（插件内置模板）' : 'project（项目记录）'
    if (key === 'enabled') value = value === false ? 'false（已禁用）' : 'true'
    if (key === 'kind') value = `${value}（${value === 'structure' ? '结构门禁' : '行为门禁'}）`
    if (key === 'mount') value = `${value.level}${value.target === undefined ? '' : ` → ${value.target}`}`
    if (key === 'failFast') value = value === true ? 'true（首败即停）' : 'false（分段执行：失败后继续跑）'
    out(`${pad(`${key}:`, labelWidth + 1)}  ${value}`)
  }
  const steps = Array.isArray(gate.steps) ? gate.steps : []
  out('')
  out(`steps（${steps.length}）`)
  for (const step of steps) {
    const kind = step.kind === 'structure' ? '结构' : '行为'
    out(`  ${step.id}  [${kind}]  ${step.expect || 'exit 0'}`)
    out(`    run: ${step.run}`)
    if (step.timeoutSeconds !== undefined) out(`    timeout: ${step.timeoutSeconds}s`)
  }
}

export function printRun(run) {
  out(`运行门禁 ${run.gate}${run.title ? `（${run.title}）` : ''}  ${run.kind === 'structure' ? '结构门禁' : '行为门禁'}`)
  const steps = Array.isArray(run.steps) ? run.steps : []
  for (const step of steps) {
    const kind = step.kind === 'structure' ? '结构' : '行为'
    out(`  ${step.ok ? '✓' : '✗'} [${kind}] ${step.id}  ${step.expect || ''} → exit ${step.exit ?? '?'}  ${fmtDuration(step.durationMs)}`)
    if (step.logPath) out(`      日志：${step.logPath}`)
    if (!step.ok && step.tail) {
      for (const line of String(step.tail).split('\n').slice(-20)) out(`      ${line}`)
    }
  }
  const passed = steps.filter((step) => step.ok).length
  out(`结果  ${run.ok ? '通过' : '失败'}  ${passed}/${steps.length} 步  ${fmtDuration(run.durationMs)}`)
  for (const kind of ['structure', 'behavior']) {
    const segment = run.segments?.[kind]
    if (segment === undefined || segment.total === 0) continue
    out(
      `  ${kind === 'structure' ? '结构' : '行为'}：${segment.passed}/${segment.total} 步` +
        (segment.ok === true ? '' : `  （${kind === 'structure' ? '结构问题' : '行为问题'}）`),
    )
  }
  const failFast = run.failFast === true ? 'true（首败即停）' : 'false（分段执行）'
  out(`failFast  ${failFast}`)
  if (run.log) out(`日志  ${run.log}`)
}

/** Batch result of `gate run --phase`: runs, skips and failures in one summary. */
export function printGatePhaseRun(summary) {
  const runs = Array.isArray(summary?.runs) ? summary.runs : []
  const skipped = Array.isArray(summary?.skipped) ? summary.skipped : []
  const failed = runs.filter((run) => run.ok !== true)
  out(
    `phase ${summary?.phase ?? '-'}：运行 ${runs.length} 条 · 通过 ${runs.length - failed.length} · 失败 ${failed.length} · 跳过 ${skipped.length}`,
  )
  // 分类呈现：结构问题先报（定义/归属/契约），行为问题后报（功能没做出来）。
  for (const kind of ['structure', 'behavior']) {
    const group = runs.filter((run) => (run.kind === 'structure' ? 'structure' : 'behavior') === kind)
    if (group.length === 0) continue
    const groupFailed = group.filter((run) => run.ok !== true).length
    const label = kind === 'structure' ? '结构门禁' : '行为门禁'
    const failLabel = kind === 'structure' ? '结构问题' : '行为问题'
    out(`${label}：${group.length} 条 · 通过 ${group.length - groupFailed} · 失败 ${groupFailed}${groupFailed === 0 ? '' : `（${failLabel}）`}`)
    for (const run of group) {
      const steps = Array.isArray(run.steps) ? run.steps : []
      const passed = steps.filter((step) => step.ok).length
      const error = run.error ? `  ${run.error.code}: ${run.error.message}` : ''
      out(`  ${run.ok === true ? '✓' : '✗'} ${run.gate}${run.title ? `（${run.title}）` : ''}  ${passed}/${steps.length} 步  ${fmtDuration(run.durationMs)}${error}`)
      if (run.ok !== true) {
        for (const step of steps) {
          if (step.ok === true || !step.tail) continue
          out(`      ${step.id} → exit ${step.exit ?? '?'}`)
          for (const line of String(step.tail).split('\n').slice(-10)) out(`        ${line}`)
        }
      }
    }
  }
  for (const item of skipped) out(`  ↷ ${item.id} 跳过（${item.reason}）`)
  if (failed.length > 0) {
    // 兼容既有输出的汇总行（测试与人类脚本都按它读），分类行紧随其后。
    out(`失败 ${failed.length} 条：${failed.map((run) => run.gate).join(', ')}`)
    const structure = failed.filter((run) => run.kind === 'structure').map((run) => run.gate)
    const behavior = failed.filter((run) => run.kind !== 'structure').map((run) => run.gate)
    if (structure.length > 0) out(`结构问题 ${structure.length} 条：${structure.join(', ')}`)
    if (behavior.length > 0) out(`行为问题 ${behavior.length} 条：${behavior.join(', ')}`)
  }
  if (failed.length === 0 && skipped.length === 0) out('全部通过')
}
