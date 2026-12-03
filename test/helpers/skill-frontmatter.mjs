// 与 packages/dsh-plugin/index.js 的 readSkillFrontmatter 逐字同形的副本。
//
// 刻意复制而不是 import：那个函数是 index.js 的内部实现（未导出），而被测对象就是
// 「文件内容能否被这套解析规则读出值」。形状敏感：只认顶层 description 与
// metadata 块里的 when-to-use（连字符，不是 whenToUse），且只支持单行 key: value 标量。
// 单源放在 helpers 是为了同一份副本被多个测试复用，避免再抄出第二份。
export function readSkillFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content)
  if (match === null) return { description: '', whenToUse: '' }
  const seen = {}
  let block = ''
  for (const line of match[1].split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    const pair = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line.trim())
    if (pair === null) continue
    if (/^[ \t]/.test(line)) {
      if (block === 'metadata') seen['metadata.' + pair[1]] = pair[2].trim()
    } else {
      block = pair[1]
      seen[block] = pair[2].trim()
    }
  }
  const unquote = (value) => (typeof value === 'string' ? value.replace(/^["']|["']$/g, '').trim() : '')
  return {
    description: unquote(seen.description),
    whenToUse: unquote(seen['metadata.when-to-use']),
  }
}
