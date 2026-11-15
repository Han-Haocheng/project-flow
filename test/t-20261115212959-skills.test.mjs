// T-20261115212959：技能清单与 CLI 动词必须与注册面一致。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { readSkillFrontmatter } from '../lib/host/skills.mjs'

const EXPECTED = ['project-flow-init', 'project-flow-usage']
const VERBS = new Set(['new','done','list','mode','task','gate','decision','worktree','unit','check','trace','status','state','config','exp','desc','heartbeat','init','doctor'])

test('已注册技能集 = 磁盘技能集（无 ai-collaborative-*）', () => {
  const files = fs.readdirSync('skills').filter((name) => name.endsWith('.md') || fs.existsSync(path.join('skills', name, 'SKILL.md')))
  const names = files.map((name) => name.replace(/\.md$/, ''))
  assert.deepEqual(names.sort(), EXPECTED.slice().sort())
  assert.equal(names.some((name) => name.startsWith('ai-collaborative')), false)
})

test('每个技能 frontmatter 可解析；命令动词都在 CLI 注册表', () => {
  for (const name of EXPECTED) {
    const file = path.join('skills', name + '.md')
    const content = fs.readFileSync(file, 'utf8')
    const front = readSkillFrontmatter(content)
    assert.ok(front.description.length > 0, name + ' 缺 description')
    assert.ok(front.whenToUse.length > 0, name + ' 缺 when-to-use')
    for (const match of content.matchAll(/\bflow ([a-z-]+)/g)) {
      assert.ok(VERBS.has(match[1]), name + ' 引用未知命令 flow ' + match[1])
    }
  }
})
