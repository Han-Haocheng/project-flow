// 文档↔插件一致性检查（T-20261116 docs-sync，warn 起步）。
// 真源：CLI commandKeys / 工具名 / MODES / precommit 步数由调用方注入；本模块只负责扫描文档与判定。
import fs from 'node:fs'
import path from 'node:path'

const SCAN_DIRS = ['docs', 'skills']
const SCAN_FILES = ['README.md']
const CMD_RE = /node\s+(?:packages\/cli\/)?bin\/flow\.mjs\s+([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?)/g
const TOOL_RE = /\bflow_[a-z][a-z0-9_]*\b/g
const NUMBER_RE = /(?:当前|共|合计)?\s*(\d+)\s*(条命令|个命令|条|步|用例)/g
// 校验项 C：文档里的模式名必须落在 lib/modes 导出的 MODES 内。
const MODE_CMD_RE = /\bflow\s+mode(?:\s+set)?\s+`?([a-z][a-z-]*)`?(?:\s*\|\s*`?([a-z][a-z-]*)`?)?/g
// 行内明确标注为旧写法/废弃别名的，不参与 C：那是在说明历史，不是声明可用模式。
const LEGACY_HINT_RE = /旧写法|旧值|旧口径|兼容|已废弃|废弃|legacy/i
// 校验项 D：precommit 步数声明必须与 .agents 台账里的种子一致。
const STEP_CLAIM_RE = /(?:当前|共|合计|总计)\s*(\d+)\s*步/

function walk(root) {
  const files = []
  for (const rel of SCAN_FILES) {
    const abs = path.join(root, rel)
    if (fs.existsSync(abs)) files.push(rel)
  }
  for (const dir of SCAN_DIRS) {
    const base = path.join(root, dir)
    if (!fs.existsSync(base)) continue
    const stack = [dir]
    while (stack.length > 0) {
      const rel = stack.pop()
      for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const child = rel + '/' + entry.name
        if (entry.isDirectory()) stack.push(child)
        else if (/\.(md|mdx|txt)$/i.test(entry.name)) files.push(child)
      }
    }
  }
  return files
}

function nearest(name, candidates) {
  let best = null
  let bestScore = Infinity
  for (const item of candidates) {
    const a = name.replace(/[-_.]/g, '')
    const b = String(item).replace(/[-_.]/g, '')
    let score = Math.abs(a.length - b.length)
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) score += 1
    if (score < bestScore) { bestScore = score; best = item }
  }
  return best
}

/**
 * @param {string} root
 * @param {{commandKeys:string[], toolNames:string[], modes?:string[], gateSteps?:number}} truth
 * @returns {{issues:object[], numericReport:object[], checked:{files:number,commands:number,tools:number}}}
 */
export function checkDocsSync(root, truth) {
  const commandKeys = new Set(truth.commandKeys ?? [])
  const topLevel = new Set([...commandKeys].map((key) => String(key).split('.')[0]))
  const toolNames = new Set(truth.toolNames ?? [])
  // C/D 是可选真源：调用方不给就跳过，保持旧调用零副作用。
  const modes = Array.isArray(truth.modes) && truth.modes.length > 0 ? new Set(truth.modes) : null
  const gateSteps = Number.isInteger(truth.gateSteps) && truth.gateSteps > 0 ? truth.gateSteps : null
  const issues = []
  const numericReport = []
  let files = 0
  let commands = 0
  let tools = 0
  for (const rel of walk(root)) {
    files += 1
    const text = fs.readFileSync(path.join(root, rel), 'utf8')
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      for (const match of line.matchAll(CMD_RE)) {
        commands += 1
        const words = match[1].trim().split(/\s+/)
        const top = words[0]
        if (topLevel.has(top) === false) {
          issues.push({ code: 'unknown-command', file: rel, line: index + 1, name: top, suggestion: nearest(top, topLevel), text: line.trim(), fix: 'node packages/cli/bin/flow.mjs gate docs-sync' })
        }
      }
      for (const match of line.matchAll(TOOL_RE)) {
        tools += 1
        if (toolNames.has(match[0]) === false) {
          issues.push({ code: 'unknown-tool', file: rel, line: index + 1, name: match[0], suggestion: nearest(match[0], toolNames), text: line.trim(), fix: 'node packages/cli/bin/flow.mjs gate docs-sync' })
        }
      }
      // C：模式名白名单（uninitialized / simple / multi）。
      if (modes !== null && LEGACY_HINT_RE.test(line) === false) {
        for (const regex of [MODE_CMD_RE]) {
          for (const match of line.matchAll(regex)) {
            for (const name of [match[1], match[2]]) {
              if (name === undefined || name === 'set') continue
              if (modes.has(name) === false) {
                issues.push({ code: 'unknown-mode', file: rel, line: index + 1, name, suggestion: nearest(name, modes), text: line.trim(), fix: '模式只有 ' + [...modes].join(' / ') + '（真源 lib/modes/index.mjs 的 MODES）；文档或真源二选一改' })
              }
            }
          }
        }
      }
      // D：precommit 步数声明必须与台账种子一致。
      if (gateSteps !== null && /precommit/i.test(line)) {
        const claim = STEP_CLAIM_RE.exec(line)
        if (claim !== null) {
          const value = Number(claim[1])
          if (value !== gateSteps) {
            issues.push({ code: 'gate-step-count-drift', file: rel, line: index + 1, name: String(value), suggestion: String(gateSteps), text: line.trim(), fix: 'precommit 当前 ' + gateSteps + ' 步（以 flow gate show precommit --json 为准）：改文档声明，或同步台账种子' })
          }
        }
      }
      for (const match of line.matchAll(NUMBER_RE)) {
        numericReport.push({ file: rel, line: index + 1, value: Number(match[1]), unit: match[2], text: line.trim() })
      }
    })
  }
  return { issues, numericReport, checked: { files, commands, tools } }
}

/** 从源码收集工具名真源（packages/dsh-plugin/tools 7 + host/tools 3）。 */
export function collectToolNames(root) {
  const names = new Set()
  const scan = (rel) => {
    const abs = path.join(root, rel)
    if (fs.existsSync(abs) === false) return
    const src = fs.readFileSync(abs, 'utf8')
    for (const m of src.matchAll(/name:\s*['"](flow_[a-zA-Z0-9_]+)['"]/g)) names.add(m[1])
  }
  const dir = path.join(root, 'packages', 'dsh-plugin', 'tools')
  if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) if (name.endsWith('.mjs')) scan('packages/dsh-plugin/tools/' + name)
  scan('packages/dsh-plugin/host/tools.mjs')
  return [...names].sort()
}
