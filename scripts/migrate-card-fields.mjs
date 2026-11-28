// 迁移在途卡到卡结构 T-20261116-card-schema：只补缺失字段，不动 notes。
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from '../packages/core/lib/atomic.mjs'

const root = process.argv.includes('--root') ? process.argv[process.argv.indexOf('--root') + 1] : process.cwd()
const dryRun = process.argv.includes('--dry-run')
const contractFile = path.join(root, '.agents', 'flow', 'flow.json')
let tasksDir = path.join(root, '.agents', 'tasks')
try {
  const contract = JSON.parse(fs.readFileSync(contractFile, 'utf8'))
  if (contract.tasks && typeof contract.tasks.dir === 'string' && contract.tasks.dir !== '') tasksDir = path.resolve(root, contract.tasks.dir)
} catch {
  console.error('no flow.json under ' + root + '; run flow init first')
  process.exit(2)
}
const files = fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir).filter((name) => name.endsWith('.json')) : []
const summary = { scanned: files.length, migrated: 0, skipped: 0, changes: [] }
for (const name of files) {
  const file = path.join(tasksDir, name)
  const task = JSON.parse(fs.readFileSync(file, 'utf8'))
  const stage = typeof task.stage === 'string' ? task.stage : ''
  if (['done', 'archived', 'cancelled'].includes(stage) || ['done', 'archived', 'cancelled'].includes(task.status)) {
    summary.skipped += 1
    continue
  }
  const next = JSON.parse(JSON.stringify(task))
  let changed = false
  if (next.scope === undefined || next.scope === null || typeof next.scope !== 'object') {
    next.scope = { read: [], write: [], deny: [], reason: '迁移：旧卡无文件域，未声明范围' }
    changed = true
  } else {
    const scope = next.scope
    const write = Array.isArray(scope.write) ? scope.write : Array.isArray(scope.allow) ? scope.allow : []
    const read = Array.isArray(scope.read) ? scope.read : []
    const deny = Array.isArray(scope.deny) ? scope.deny : []
    const reason = typeof scope.reason === 'string' ? scope.reason : ''
    const empty = read.length === 0 && write.length === 0 && deny.length === 0
    const want = { read, write, deny, reason: empty && reason === '' ? '迁移：旧卡未声明文件域' : reason }
    if (JSON.stringify(want) !== JSON.stringify(scope)) { next.scope = want; changed = true }
  }
  if (Array.isArray(next.analysis) === false) { next.analysis = []; changed = true }
  if (Array.isArray(next.review) === false) { next.review = []; changed = true }
  if (changed) {
    summary.migrated += 1
    summary.changes.push({ id: next.id, scope: next.scope, analysis: next.analysis.length, review: next.review.length })
    if (dryRun === false) writeJsonAtomic(file, next)
  }
}
console.log(JSON.stringify({ dryRun, ...summary }, null, 2))
