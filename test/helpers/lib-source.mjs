// 测试共用：拼接 packages/core/lib 下全部 .mjs 的源码文本（core.mjs 最后）。
//
// 源码级断言该对「整个实现」成立，而不是对某个文件成立：函数搬去哪个文件是
// 实现细节，不是契约。递归读整棵树，否则实现拆进 lib/<domain>/ 后会假绿。
import fs from 'node:fs'
import path from 'node:path'

function collect(dir) {
  const files = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...collect(full))
    else if (entry.name.endsWith('.mjs')) files.push(full)
  }
  return files.sort()
}

/** 按固定顺序拼接源码：排序后的 .mjs，core.mjs 永远最后。 */
export function readLibSource(libDir, options = {}) {
  const recursive = options.recursive !== false
  const files = recursive
    ? collect(libDir)
    : fs.readdirSync(libDir).filter((name) => name.endsWith('.mjs')).sort().map((name) => path.join(libDir, name))
  const coreFile = path.join(libDir, 'core.mjs')
  const ordered = [...files.filter((file) => file !== coreFile), ...files.filter((file) => file === coreFile)]
  return ordered.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
}
