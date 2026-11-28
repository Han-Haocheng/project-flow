/**
 * 文件与进程公开面入口：零依赖工具、时间格式、原子写、写锁、台账备份与体检、进程树杀灭。
 * 对应 lib/{util,util/time,atomic,lock,backup,proc}.mjs 的被跨包使用符号。
 *
 * 纪律：跨包（packages/cli/ 与 packages/dsh-plugin/）只许从 packages/core/entry/ 进 core，
 * 直指 lib/ 内部文件由 scripts/package-boundaries.mjs 拦下。本文件只做 re-export，不写逻辑。
 */

export {
  ensureDir,
  writeJsonAtomic,
} from '../lib/atomic.mjs'
export {
  backupHealthWarning,
  createBackup,
  doctorReport,
} from '../lib/backup.mjs'
export {
  FlowError,
  formatIso,
  isPlainObject,
} from '../lib/util.mjs'
export {
  nowIso,
} from '../lib/util/time.mjs'
