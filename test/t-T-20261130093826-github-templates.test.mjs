// T-20261130093826 · GitHub 侧入口模板的结构守卫。
//
// 零依赖、零网络：不引 YAML 解析器，按 Issue Forms 的 body 条目缩进（两空格 + "- "）切分后
// 做逐条正则断言；类型枚举从源码抽取（core records.mjs 与 CLI contract.mjs），模板里绝不复制
// 第二份清单——复制就会漂。
//
// 断言面：
//   1. 表单壳：name / description / title 前缀 / labels: [] / body 存在；
//   2. 四个必填字段真的有 validations.required: true，非目标不强制；
//   3. dropdown 的 options 与两份源码枚举逐项一致（顺序也算）；
//   4. config.yml 关掉 blank issues；PR 模板首行是 Closes #N、检查清单四项齐全。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

/** 按 Issue Forms 的 body 条目切分：每个条目都以两空格 + "- " 开头。 */
function bodyEntries(form) {
  const marker = form.indexOf('\nbody:')
  assert.ok(marker > 0, 'task.yml 必须有顶层 body:')
  return form.slice(marker).split(/\n(?=  - )/).slice(1)
}

function entryOf(form, id) {
  const entry = bodyEntries(form).find((item) => new RegExp('^\\s*id: ' + id + '$', 'm').test(item))
  assert.ok(entry !== undefined, '找不到 body 条目 id: ' + id)
  return entry
}

/** 从源码抽取 TASK_TYPES 的字符串列表（只读源码，不复制清单）。 */
function taskTypesFrom(file, pattern) {
  const source = read(file)
  const match = pattern.exec(source)
  assert.notEqual(match, null, '从 ' + file + ' 抽不到 TASK_TYPES')
  const types = []
  for (const hit of match[1].matchAll(/'([^']+)'/g)) types.push(hit[1])
  assert.ok(types.length > 0, file + ' 的 TASK_TYPES 是空列表')
  return types
}

const CORE = 'packages/core/lib/tasks/records.mjs'
const CLI = 'packages/cli/lib/cli/contract.mjs'

test('task.yml：表单壳齐备，labels 留空不自打标签', () => {
  const form = read('.github/ISSUE_TEMPLATE/task.yml')
  assert.match(form, /^name: 任务$/m)
  assert.match(form, /^description: \S/m)
  assert.match(form, /^title: '\[任务\] '$/m)
  assert.match(form, /^labels: \[\]$/m)
  assert.match(form, /^body:$/m)
  assert.ok(bodyEntries(form).length >= 5, 'body 至少有说明 + 四个必填 + 非目标')
})

test('task.yml：四个必填字段都有 required: true，非目标不强制', () => {
  const form = read('.github/ISSUE_TEMPLATE/task.yml')
  for (const id of ['goal', 'type', 'scope', 'acceptance']) {
    assert.match(entryOf(form, id), /validations:\s*\n\s*required: true/, id + ' 必须 required: true')
  }
  assert.doesNotMatch(entryOf(form, 'non-goals'), /required: true/, '非目标不应强制')
  assert.match(entryOf(form, 'scope'), /write: \[/, '文件域提示必须给出 write 示例')
  assert.match(entryOf(form, 'scope'), /deny: \[/, '文件域提示必须给出 deny 示例')
})

test('task.yml：dropdown 的 type 与源码枚举逐项一致', () => {
  const form = read('.github/ISSUE_TEMPLATE/task.yml')
  const options = entryOf(form, 'type')
  const optionsMatch = /options:\s*\n((?:\s+- \S+\n?)+)/.exec(options)
  assert.notEqual(optionsMatch, null, 'type 条目必须有 options 列表')
  const declared = []
  for (const hit of optionsMatch[1].matchAll(/^\s+- (\S+)$/gm)) declared.push(hit[1])
  const core = taskTypesFrom(CORE, /export const TASK_TYPES = Object\.freeze\(\[([\s\S]*?)\]\)/)
  const cli = taskTypesFrom(CLI, /const TASK_TYPES = \[([\s\S]*?)\]/)
  assert.deepEqual(declared, core, 'dropdown 必须与 core TASK_TYPES 一致（含顺序）')
  assert.deepEqual(cli, core, 'CLI 与 core 的 TASK_TYPES 必须一致')
})

test('config.yml：强制走 Issue Forms', () => {
  const config = read('.github/ISSUE_TEMPLATE/config.yml')
  assert.match(config, /^blank_issues_enabled: false$/m)
  assert.match(config, /^contact_links:/m)
  assert.match(config, /README\.md/)
})

test('PR 模板：首行 Closes #N，文件域/验收/检查清单可回填', () => {
  const pr = read('.github/pull_request_template.md')
  const lines = pr.split(/\r?\n/)
  assert.match(lines[0], /^Closes #(?:N|\d+)$/, '首行必须是 Closes #N')
  assert.match(pr, /```yaml\s*\nwrite:/, '文件域块与 issue 同格式（write:）')
  assert.match(pr, /\ndeny:/, '文件域块含 deny:')
  assert.match(pr, /^cmd: \S/m)
  assert.match(pr, /^gate: \S/m)
  assert.match(pr, /precommit 13\/13/)
  assert.match(pr, /check description/)
  assert.match(pr, /package-boundaries/)
  assert.match(pr, /D.*条目/)
})
