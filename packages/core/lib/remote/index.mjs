/**
 * 远程 issue 层入口（M1 / T-20261129191458）。
 *
 * 只做两件事：把两个实现import 进来（它们自注册到 adapter 注册表），再把接口、
 * pending 存储与 sync 编排原样 re-export。core.mjs / backend/api.mjs 只从这里取，
 * 不直指子文件——这样「实现有几家」「注册表什么时候填好」只在一个地方回答。
 */

// 自注册：'github' 与 'local' 两个 provider（顺序无关，只填注册表）。
import './github.mjs'
import './local.mjs'

export * from './adapter.mjs'
export * from './pending.mjs'
export * from './sync.mjs'
