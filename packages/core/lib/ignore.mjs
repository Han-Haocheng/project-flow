// project-flow — 仓库级「永远不进入代码台账/模块图」的目录清单（T-20261115195135）。
//
// 单点真源：lib/desc.mjs 的描述台账 walk、scripts/module-domain.mjs 的模块扫描都从这里取，
// 不再各自维护一份「跳过哪些目录」。新增运行时目录（如每线一 worktree 的 .worktrees/）只改这里。
//
// 注意：这是**目录名**集合，按路径任意层级精确匹配目录名；不做 glob，不读 .gitignore——
// 因为描述台账也要在临时仓库（没有本仓库 .gitignore）里可靠工作。

export const ALWAYS_IGNORED_DIRS = Object.freeze([
  '.git',
  'node_modules',
  '.agents',
  '.agents-backups',
  '.worktrees',
  '.dsh',
  '.dsh-ops',
  '.selftest',
  '.evidence',
  '.pf-repro',
  '.github',
])

const IGNORED = new Set(ALWAYS_IGNORED_DIRS)

export function isAlwaysIgnoredDir(name) {
  return IGNORED.has(String(name))
}

/** 相对路径（POSIX）的任一段命中忽略目录即视为忽略。 */
export function isAlwaysIgnoredPath(relative) {
  return String(relative).split('/').some((segment) => IGNORED.has(segment))
}
