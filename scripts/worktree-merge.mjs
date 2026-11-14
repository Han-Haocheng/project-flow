#!/usr/bin/env node
// 每线一 worktree（A1）合流：只从主工作区执行，--no-ff 合回 line/<name>。
// 合前跑 flow check description 与 precommit gate（--skip-gates 跳过）；冲突中止并打印冲突文件。
//
// 用法：node scripts/worktree-merge.mjs <name> [--skip-gates] [--flow <cli>] [--message <msg>] [--json]
// 退出码：0 成功；1 门禁/合流失败；2 用法/环境错误。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

function fail(message, code = 2) {
  console.error('worktree-merge: ' + message)
  process.exit(code)
}

function git(args, cwd, allowFailure = false) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0 && allowFailure === false) {
    fail('git ' + args.join(' ') + ' 失败：' + String(result.stderr || result.stdout).trim())
  }
  return result
}

function parseArgs(argv) {
  const out = { name: '', skipGates: false, flow: '', message: '', json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--skip-gates') out.skipGates = true
    else if (token === '--json') out.json = true
    else if (token === '--flow') out.flow = argv[++i] ?? ''
    else if (token === '--message') out.message = argv[++i] ?? ''
    else if (token.startsWith('-')) fail('未知参数 ' + token)
    else if (out.name === '') out.name = token
    else fail('多余的参数：' + token)
  }
  if (out.name === '') {
    fail('用法: node scripts/worktree-merge.mjs <name> [--skip-gates] [--flow <cli>] [--message <msg>] [--json]')
  }
  if (/^[a-z0-9][a-z0-9-]*$/.test(out.name) === false) fail('name 非法：' + JSON.stringify(out.name))
  return out
}

const opts = parseArgs(process.argv.slice(2))
const rootProbe = git(['rev-parse', '--show-toplevel'], process.cwd(), true)
if (rootProbe.status !== 0) fail('当前目录不是 git 仓库')
const mainRoot = rootProbe.stdout.trim()
const listProbe = git(['worktree', 'list', '--porcelain'], mainRoot, true)
if (listProbe.status !== 0) fail('git worktree list 失败')
const firstPath = listProbe.stdout.split('\n').find((line) => line.startsWith('worktree '))
const mainWorktree = firstPath === undefined ? mainRoot : firstPath.slice('worktree '.length)
if (path.resolve(mainWorktree) !== path.resolve(mainRoot)) {
  fail('合流只能在主工作区执行（当前 ' + mainRoot + '，主工作区 ' + mainWorktree + '）')
}

const branch = 'line/' + opts.name
const branchProbe = git(['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], mainRoot, true)
if (branchProbe.status !== 0) fail('分支不存在：' + branch)
const ahead = git(['rev-list', '--count', 'HEAD..' + branch], mainRoot, true)
if (ahead.status === 0 && Number(ahead.stdout.trim()) === 0) fail('分支没有新提交，无需合流：' + branch)

const cli = opts.flow !== '' ? path.resolve(opts.flow) : path.join(mainRoot, 'bin', 'flow.mjs')
if (opts.skipGates === false && fs.existsSync(cli) === false) {
  fail('找不到 flow CLI：' + cli + '（用 --flow 指定，或 --skip-gates）')
}

function runGate(label, args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: mainRoot, encoding: 'utf8' })
  return { label, code: result.status, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') }
}

const gateResults = []
if (opts.skipGates) {
  console.error('worktree-merge: 警告：--skip-gates 已跳过 check description 与 precommit（只用于临时仓库/紧急情况）')
} else {
  for (const step of [['check', 'description'], ['gate', 'run', 'precommit']]) {
    const result = runGate('flow ' + step.join(' '), step)
    gateResults.push(result)
    if (result.code !== 0) {
      console.error('worktree-merge: 合前门禁失败：' + result.label + '（exit ' + result.code + '）')
      const detail = (result.stdout + result.stderr).trim().split('\n').slice(-15).join('\n')
      if (detail !== '') console.error(detail)
      process.exit(1)
    }
  }
}

const message = opts.message === '' ? 'merge ' + branch + '（worktree 合流）' : opts.message
const merged = git(['merge', '--no-ff', branch, '-m', message], mainRoot, true)
if (merged.status !== 0) {
  const unmerged = git(['diff', '--name-only', '--diff-filter=U'], mainRoot, true)
  const conflicts = unmerged.stdout.trim() === '' ? [] : unmerged.stdout.trim().split('\n')
  const mergeHead = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], mainRoot, true)
  if (mergeHead.status === 0) git(['merge', '--abort'], mainRoot, true)
  console.error('worktree-merge: 合流中止' + (conflicts.length === 0 ? '' : '（冲突文件 ' + conflicts.length + ' 个）'))
  for (const file of conflicts) console.error('  ' + file)
  const detail = String(merged.stderr || merged.stdout).trim()
  if (conflicts.length === 0 && detail !== '') console.error(detail)
  process.exit(1)
}

const head = git(['rev-parse', 'HEAD'], mainRoot, true).stdout.trim()
let postCheck = null
if (opts.skipGates === false) {
  postCheck = runGate('flow check description', ['check', 'description'])
  if (postCheck.code !== 0) {
    console.error('worktree-merge: 已合入，但后置 check description 红（exit ' + postCheck.code + '）')
    console.error((postCheck.stdout + postCheck.stderr).trim().split('\n').slice(-15).join('\n'))
    process.exit(1)
  }
}

const result = {
  name: opts.name,
  branch,
  root: mainRoot,
  head,
  skippedGates: opts.skipGates,
  gates: gateResults.map((item) => ({ label: item.label, code: item.code })),
  postCheck: postCheck === null ? null : { label: postCheck.label, code: postCheck.code },
}
if (opts.json) console.log(JSON.stringify(result, null, 2))
else {
  console.log('已合流 ' + branch + ' → ' + mainRoot)
  console.log('  合并提交：' + head.slice(0, 12))
  console.log('  合前门禁：' + (opts.skipGates ? '已跳过（--skip-gates）' : 'check description + precommit 绿'))
  if (postCheck !== null) console.log('  合后检查：check description 绿')
}
