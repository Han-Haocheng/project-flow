#!/usr/bin/env node
// 每线一 worktree（A1）：建 ../wt-<name> + 分支 line/<name>，台账仍留在主工作区。
//
// 用法：node scripts/worktree-new.mjs <name> [--card T-xxx] [--base <rev>] [--json]
// 退出码：0 成功；2 用法/环境错误（非 git、已存在、主树脏等）。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { porcelainDirty } from '../packages/core/lib/worktree.mjs'

function fail(message, code = 2) {
  console.error('worktree-new: ' + message)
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
  const out = { name: '', card: '', base: '', json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--json') out.json = true
    else if (token === '--card') out.card = argv[++i] ?? ''
    else if (token === '--base') out.base = argv[++i] ?? ''
    else if (token.startsWith('-')) fail('未知参数 ' + token)
    else if (out.name === '') out.name = token
    else fail('多余的参数：' + token)
  }
  if (out.name === '') fail('用法: node scripts/worktree-new.mjs <name> [--card T-xxx] [--base <rev>] [--json]')
  if (/^[a-z0-9][a-z0-9-]*$/.test(out.name) === false) {
    fail('name 只允许小写字母/数字/连字符，且以字母或数字开头（收到 ' + JSON.stringify(out.name) + '）')
  }
  return out
}

const opts = parseArgs(process.argv.slice(2))
const rootProbe = git(['rev-parse', '--show-toplevel'], process.cwd(), true)
if (rootProbe.status !== 0) fail('当前目录不是 git 仓库（先 cd 到项目主工作区）')
const mainRoot = rootProbe.stdout.trim()
const listProbe = git(['worktree', 'list', '--porcelain'], mainRoot, true)
if (listProbe.status !== 0) fail('git worktree list 失败：' + String(listProbe.stderr || '').trim())
const firstPath = listProbe.stdout.split('\n').find((line) => line.startsWith('worktree '))
const mainWorktree = firstPath === undefined ? mainRoot : firstPath.slice('worktree '.length)
if (path.resolve(mainWorktree) !== path.resolve(mainRoot)) {
  fail('请从主工作区运行（当前是 ' + mainRoot + '，主工作区是 ' + mainWorktree + '）')
}

const dirtyLines = porcelainDirty(mainRoot)
if (dirtyLines.length > 0) {
  const lines = dirtyLines
  fail('主工作区有未提交改动（建树前先收口）：\n  ' + lines.slice(0, 10).join('\n  ') + (lines.length > 10 ? '\n  …' : ''))
}

const branch = 'line/' + opts.name
const target = path.resolve(path.dirname(mainRoot), 'wt-' + opts.name)
if (fs.existsSync(target)) fail('目录已存在：' + target)
const branchProbe = git(['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], mainRoot, true)
if (branchProbe.status === 0) fail('分支已存在：' + branch + '（先删除或用别的 name）')
const base = opts.base === '' ? 'HEAD' : opts.base
const baseProbe = git(['rev-parse', '--verify', base], mainRoot, true)
if (baseProbe.status !== 0) fail('base 不存在：' + base)
const baseCommit = baseProbe.stdout.trim()

const created = git(['worktree', 'add', '-b', branch, target, baseCommit], mainRoot, true)
if (created.status !== 0) fail('git worktree add 失败：' + String(created.stderr || created.stdout).trim())

const result = {
  name: opts.name,
  card: opts.card,
  root: mainRoot,
  worktree: target,
  branch,
  base: baseCommit,
  ledger: path.join(mainRoot, '.agents', 'flow'),
}
if (opts.json) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log('已建 worktree：' + target)
  console.log('  分支：' + branch + '（base ' + baseCommit.slice(0, 12) + '）')
  if (opts.card !== '') console.log('  关联卡：' + opts.card)
  console.log('  台账仍在主工作区：' + result.ledger)
  console.log('  铁律：台账只在主树读写；合流只走 scripts/worktree-merge.mjs；树内不要跑跨树 flow task 操作。')
}
