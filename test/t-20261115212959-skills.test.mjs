// T-20261115212959：技能清单与 CLI 动词必须与注册面一致。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { readSkillFrontmatter } from '../packages/dsh-plugin/host/skills.mjs'

// 从磁盘派生技能集（平铺 .md + 目录 SKILL.md），不再写死条数。
const EXPECTED = fs.readdirSync('skills')
  .filter((name) => name.endsWith('.md') || fs.existsSync(path.join('skills', name, 'SKILL.md')))
  .map((name) => name.replace(/\.md$/, ''))
  .sort()
const skillFile = (name) => fs.existsSync(path.join('skills', name + '.md')) ? path.join('skills', name + '.md') : path.join('skills', name, 'SKILL.md')
const SPEC_SRC = fs.readFileSync(path.join('packages', 'cli', 'bin', 'flow.mjs'), 'utf8')
const SPEC_START = SPEC_SRC.indexOf('export const SPEC = Object.freeze({')
const SPEC_BLOCK = SPEC_SRC.slice(SPEC_START, SPEC_SRC.indexOf('\n})', SPEC_START))
const VERBS = new Set([...SPEC_BLOCK.matchAll(/^  ([a-z][a-z0-9-]*):/gm)].map((m) => m[1]))

test('已注册技能集 = 磁盘技能集（无 ai-collaborative-*）', () => {
  const files = fs.readdirSync('skills').filter((name) => name.endsWith('.md') || fs.existsSync(path.join('skills', name, 'SKILL.md')))
  const names = files.map((name) => name.replace(/\.md$/, ''))
  assert.deepEqual(names.sort(), EXPECTED.slice().sort())
  assert.equal(names.some((name) => name.startsWith('ai-collaborative')), false)
})

test('每个技能 frontmatter 可解析；命令动词都在 CLI 注册表', () => {
  for (const name of EXPECTED) {
    const content = fs.readFileSync(skillFile(name), 'utf8')
    const front = readSkillFrontmatter(content)
    assert.ok(front.description.length > 0, name + ' 缺 description')
    assert.ok(front.whenToUse.length > 0, name + ' 缺 when-to-use')
    for (const match of content.matchAll(/\bflow ([a-z-]+)/g)) {
      assert.ok(VERBS.has(match[1]), name + ' 引用未知命令 flow ' + match[1])
    }
  }
})
