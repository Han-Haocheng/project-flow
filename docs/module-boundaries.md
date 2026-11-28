# 模块职责与并行写域

> 面向：并行改这个仓库的多个会话（任务 / 决策 / 心跳 / 门禁 / 实验 / 描述 / 面板 / CLI / 文档）。
> 一句话：**每个文件都有唯一归属；共享文件只准改登记过的区段；aspect 告诉你改它要通知谁；越界先改边界再动手。**
>
> 数据真源是 [`module-domain.json`](module-domain.json)；本文是人的读法，**不抄全量数据**——精确清单以
> `node scripts/module-domain.mjs matrix` / `owners` / `verify` 的输出为准。

## 1 判定标准

一个改动「属于本模块」当且仅当满足其一：

1. 文件在该模块的 `owns`（精确路径，或 `dir/` 前缀）里；
2. 文件在该模块的 `shared` 里，且改动落在 `sections` 给该模块登记的区段内；
3. 测试文件在该模块的 `tests` 里。

否则就是越界：`check` 会把它标成 `FOREIGN` 并 exit 1。**测试跟着被测模块走**，不跟着目录走。
`aspect` 不参与这条判定（见 §4）。

## 2 模块表（职责；精确写域以命令输出为准）

| 模块 | 职责 |
|---|---|
| `framework` | Host 装配：`apply`、路由、工具/技能/提示注册、权限面、子插件入口、清单；`packages/core/lib/host/*`、`scripts/*`、`docs/` |
| `store` | 存储基础：契约骨架、记录原语、锁、原子写、路径 containment、进程树 |
| `backend` | 后端单一 API 层（`packages/core/lib/backend/`）：adapter 唯一入口，按命名空间薄转发 core（锁/校验仍在 core） |
| `tasks` | 任务 CRUD、阶段机（阶段集见 `packages/core/lib/stage.mjs` 的 `STAGE_IDS`）、捕获流水线、子任务、P3b 派工、团队板对账 |
| `decisions` | 决策台账、否决、命令解析、会话隔离 |
| `heartbeats` | 心跳存活判定、自动开关、面板行 |
| `gates` | 门禁定义/运行、`flow check` 检查器、规则文件监视 |
| `experiments` | 实验树、七字段、分流 |
| `description` | 文件图/模块图/语义/漂移（AST 派生字段已停用，只保留语义与 issue 形状） |
| `panel` | 只读快照投影、Web 面板、TUI 面板、`client.js`、`locale/*` |
| `backup` | 台账本地快照、`flow doctor` 完整性报告、过期快照提醒 |
| `cli` | 参数面、命令分发、输出、`--json` 契约、完整 MCP 工作流与自动编排 |
| `docs` | 契约正文、README、内嵌技能与写域文档 |

> 每个模块的 owns / shared / tests 条目数：`node scripts/module-domain.mjs matrix`；
> 「这批文件属于谁」：`node scripts/module-domain.mjs owners --files a,b`。

## 3 区段协议（`sections`）

区段是文件内**一字不差的一行锚点**（`from`/`to`，`to: null` 表示到文件末尾）：

- `verify` 检查锚点**存在、唯一、顺序正确**；
- 锚点不匹配时打印**期望行、最接近的实际行与逐码点差异**（全角 `（` 与半角 `(` 当场可辨）；
- **不再手抄区段表**：清单以 `docs/module-domain.json` 的 `sections` 为唯一真源，用
  `matrix` / `verify` 输出核对。旧的固定行号表已删除（它漂移过）。
- 共享文件必须登记 **至少一个区段**（`verify` 的「共享未登记区段」检查）：没有区段的 shared
  等于整文件可改，会直接判红；
- 每个顶层区段都必须被至少一个模块引用（否则是「孤儿区段」，同样判红）；
- 模块可以给自己 `owns` 的文件登记**自用区段**（用于标记内部边界），这类区段不要求出现在 `shared` 里；
- 规则：只改登记给本模块的区段；**追加**时把新代码放段尾、不要移动锚点行；
  新增区段先改 JSON（`sections` + 模块引用），跑 `verify`，再动代码。

`client.js` 按 `#region` 登记了 12 个逻辑区段（`panel + polling` 是包裹型 region，不单独登记）：

| 区段 | 归属 |
|---|---|
| `locale-dictionaries` / `defensive-helpers` / `state-normalization` / `icon` / `presentational-pieces` / `fold-header` / `top-bar` / `display-preferences` / `right-bar-seats` / `styles` | panel |
| `right-column-cards` | panel 拥有；tasks / decisions / heartbeats / experiments 各自只改自己的卡片组件 |
| `experiment-tree` | panel 拥有；experiments 可改 |

### 3.1 数据为什么留在 `docs/module-domain.json`

不迁到 `.agents/flow/`（那里是运行期台账），理由：

1. **可追溯性**：`.agents/` 被 `.gitignore` 整目录忽略；写域图必须随代码 review、可 diff、可留痕；
2. **随包分发**：`package.json` 的 `files` 明确发布 `docs/module-domain.json` 与本文；
3. **构建期 vs 运行期**：本脚本是纯 FS、零依赖、不加锁、不要求 `flow init` 的**构建期门禁**，放进 store 会变成运行期台账，干净克隆上 precommit 就跑不了；
4. **归属自洽**：`docs/` 是 framework 的 `owns`，放在这里不需要额外豁免。

## 4 `aspect`：改它要谁知道 / 谁复核

`aspect` 是**横切关注面**：一句话不变量 + 指定复核角色（`ownerRole`）+ 显式文件清单 + 增删理由。
它**不给写权**，只回答「改这些文件时，哪个角色必须知道」。

当前四条（数据见 `docs/module-domain.json` 的 `aspects`）：

| aspect | 一句话语义 | 复核角色 | 代表文件 |
|---|---|---|---|
| `state-machine` | 任务只能沿阶段表（`STAGE_IDS`）的合法边迁移；任何写 stage 的路径都必须过同一处校验。 | `tasks-owner` | `packages/core/lib/stage.mjs`、`packages/core/lib/tasks/records.mjs`、`CONTRACT.md`、`client.js` |
| `liveness` | 心跳存活判定决定面板、任务与 claims 的「活」与「死」，只有一套口径。 | `heartbeats-owner` | `packages/core/lib/heartbeats/records.mjs`、`packages/core/lib/host/session.mjs`、`packages/core/lib/state-snapshot.mjs` |
| `contract-text` | 契约正文、README、技能文档与写域文档是同一套口径，改一处必须同步另一处。 | `docs-owner` | `CONTRACT.md`、`README.md`、`docs/`、`skills/` |
| `concurrency` | 所有写盘走同一把锁与原子写；CAS / 补偿不得绕过这一层。 | `store-owner` | `packages/core/lib/lock.mjs`、`packages/core/lib/atomic.mjs`、`packages/core/lib/store/*`、`packages/core/lib/backup.mjs` |

### 4.1 `aspect` 与 `owns` 的区别（三句话）

1. `owns` 回答「**谁能改**」，`aspect` 回答「**改它要谁知道 / 谁复核**」；
2. `owns` 排他（一个文件恰好一个 owner），`aspect` **天然多归属**（一个文件可属多个关注面）；
3. `owns` 参与 `check` 的越界判定（会 exit 1），`aspect` **不参与越界判定、不产生审批闸**
   （裁定 6：审批换成锁；aspect 单点归属不能变成新瓶颈）。

### 4.2 新增 aspect 的判据（三条缺一不可）

1. 该不变量**已有独立守卫测试**；
2. **跨 ≥2 个模块**；
3. 漏了会出**正确性事故**（不是风格问题）。

`verify` 用「数量 ≤ 6」做刹车：超过上限必须先在数据里补理由。**不建议**加 style / formatting /
perf / test-coverage 类 aspect——它们没有事故面，只会稀释复核责任。

### 4.3 数据形状与只读消费契约（供 aspect 锁等程序）

`aspects⟫ / `roles⟫ 不只是人读文本：每条都要能被确定性校验、被程序稳定解析。下面是**字段契约**；
消费方（例如阶段 2 的 aspect 锁）**只读**，不得写、不得推导没声明的字段。

~~~text
aspects: {                                // 键 = aspectId，^[a-z][a-z0-9-]{2,40}$
  <aspectId>: {
    title:      string,                   // 人读短名（不参与匹配）
    semantics:  string,                   // ≥10 字符：这条横切面保证什么不变量（唯一权威语义）
    ownerRole:  <roleId>,                 // 必须能在 roles 里解析；是「复核角色」，不是人、不是 session
    files:      string[],                 // 非空、去重；精确文件或 dir/ 前缀；每项必须存在且已归属某模块
    rationale:  string                    // ≥20 字符：为什么存在（证据：已有守卫测试 / 跨模块 / 事故面）
  }
}
roles: {                                  // 键 = roleId，同一 id 规则
  <roleId>: {
    title:     string,
    semantics: string,                    // ≥10 字符
    modules:   string[]                   // 非空；每个名字必须是 modules{} 的键
  }
}
~~~

校验对照（`verify⟫ 的保证；逐条列出是为了让消费方知道「合法数据长什么样」）：

| 检查 | 结果 |
|---|---|
| aspect / role 的 id 形态 | 非法即红 |
| `semantics⟫ < 10 字符 / `rationale⟫ < 20 字符 | 红 |
| `ownerRole⟫ 不在 `roles⟫ 里 | 红 |
| aspect 的 `files⟫ 为空 / 有重复 / 路径不存在 | 红 |
| aspect 的 `files⟫ 条目未被任何模块 owns/shared/tests 覆盖 | 红 |
| aspect 数量 > 6 | 红 |
| `role.modules⟫ 为空或指向未知模块 | 红 |
| role 未被任何 aspect 使用 | 仅 warn |

**匹配语义（与 `owns⟫ 完全同一套，不要另写一份）**：

- 条目以 `/⟫ 结尾 → 目录前缀：`file === entry.slice(0, -1) || file.startsWith(entry)⟫；
- 否则 → 精确相等：`file === entry⟫；
- 文件路径一律是**仓库相对 POSIX 路径**（`/⟫ 分隔、无 `./⟫ 前缀、按 FS 大小写）；
- 一个文件可同时命中多个 aspect（多归属是特性，不是冲突）。

**aspect 与 owns 的机器边界（消费方必读）**：

1. aspect **不是写权**：判断「这次改动越不越界」只用 owns / shared + sections，绝不能用 aspect；
2. aspect **不是审批闸**：不得把 `ownerRole⟫ 当批准条件（裁定 6：审批换成锁）；
3. `ownerRole⟫ 只有两个用途：解析「复核通知发给谁」（`roles[ownerRole].modules⟫），以及
   在 aspect 锁上记录「持锁角色关注的面」——**都不产生放行/拒绝语义**；
4. 数据里**没有「人」**：角色到会话的映射由心跳与 claims 管，不要在 aspects/roles 里塞 session id。

**只读消费契约（aspect 锁必须遵守）**：

1. **只读**：任何程序不得写回 `docs/module-domain.json⟫；写入口只有「编辑该文件 + 跑 verify」；
2. **每次从磁盘读**，不跨会话缓存；数据变更（git diff 命中该文件）后已持有的 aspect 锁一律失效重建，
   不得自动迁移到新的 `files⟫；
3. **先校验再消费**：读之前跑 `node scripts/module-domain.mjs verify --json⟫，`ok:false⟫ 时拒绝加锁
   （宁可不锁，也不要基于坏数据锁错文件）；
4. **反查用 `owners⟫**：单文件 → aspect 列表以 `owners --json⟫ 的 `files[].aspects⟫ 为准（它做路径匹配），
   不要自己重新实现前缀匹配；
5. **锁键用 `aspectId⟫**：不要用 `ownerRole⟫ 当锁键（同角色多 aspect 会串行，等于退回单点瓶颈）；
6. **缺键降级**：`aspects⟫ / `roles⟫ 缺失时按「无 aspect」处理，不崩；未知字段忽略（schema 恒为 1）。

**机器接口**：

~~~bash
node scripts/module-domain.mjs verify --json   # {ok, problems:[{kind,path,module,detail,hint,extra,level}], warnings}
node scripts/module-domain.mjs owners --files a.mjs,b.mjs --json
#   {schema:1, range, files:[{path,status,owners,sharedBy,sections,aspects,attribution}],
#    summary:{modules,aspects,exempt,unknown}, ok}
~~~

`problem.kind⟫ 是**稳定标识**（如 `aspect 文件不存在⟫、`aspect ownerRole 未定义⟫），消费方可按 kind 分类；
`detail⟫ 是人读文案，**不得**被程序做字符串匹配（会随措辞改进而变）。

## 5 `roles`：职责角色

`roles` 声明「哪些模块由同一个职责角色负责」，供 `aspects[].ownerRole` 解析。
角色是**职责**，不是人、不是 session id：**人的归属由心跳与 claims 管**，两者不混。
每个 `role.modules[]` 必须指向已知模块；未被任何 aspect 使用的 role 只告警、不判红。

## 6 `unmanaged`：归属宇宙之外

归属宇宙 = `packages/core/lib/`、`bin/`、`test/`、`scripts/`、`locale/`、`skills/`、`docs/`，加上根目录白名单
（`*.js`、`CONTRACT.md`、`README.md`、`dsh-plugin.json`、`cordis.patch.yml`、`package.json`）。

宇宙之外的 git 跟踪文件必须在 `unmanaged` 登记（当前 17 条：`.selftest/` 的 13 个探针 +
`.github/workflows/ci.yml` + `.gitignore` + `LICENSE` + `icon.svg`）。`verify` 检查：

- 条目必须存在；
- 条目**不得**与任何模块的 owns 冲突（防止拿 `unmanaged` 当偷渡逃生舱）；
- 仓库根出现新的、未被扫描的目录时**告警**（提醒补扫描范围，而不是静默漏掉）。

## 7 并行工作协议

1. **动手前先自检**：`node scripts/module-domain.mjs check --module <你的模块>`。
   `FOREIGN` 一律停手——那是别人的 `owns`；`shared` 会打印你只能改的区段。
2. **提交只带自己模块的文件**。与 `scripts/commit-scope.mjs` 配合：台账与源码不同提，
   跨模块改动拆成多笔，每笔只属于一个模块。
3. **合并顺序**：`framework` → `store` → `tasks` → `decisions` → `heartbeats` → `gates` →
   `experiments` → `description` → `panel` → `backup` → `cli` → `docs`。后合并者对自己的共享文件改动做 rebase；
   冲突处理只允许「保留双方各在自己的区段」，**不允许**把另一模块的改动挪位置。
4. **边界变更走框架会话**：改 `docs/module-domain.json`、改分段锚点、新增模块、拆文件，
   都由框架会话统一做（先数据、后代码、最后跑 `verify` + 全量测试）。
5. **合流前反查写域**：`node scripts/module-domain.mjs owners --base <main>` 打印这批改动命中的
   模块 / 区段 / aspect；出现 `UNKNOWN` 就该先补归属，而不是先合并。

## 8 检查与门禁（命令行契约）

```bash
node scripts/module-domain.mjs verify                 # 数据完整性（12 项检查；CI / precommit）
node scripts/module-domain.mjs verify --json          # 结构化 issues（kind/path/module/detail/hint）
node scripts/module-domain.mjs verify --suggest       # 未登记 test/** 给出「建议登记到 <module>（依据：关键词）」；只建议不写回
node scripts/module-domain.mjs matrix                 # 模块矩阵（owns/shared/tests 计数）
node scripts/module-domain.mjs check --module tasks   # 按当前 git 改动判越界
node scripts/module-domain.mjs check --module tasks --files packages/core/lib/desc.mjs
node scripts/module-domain.mjs owners --files a.mjs,b.mjs   # 反查：文件 → 模块 / 区段 / aspect
node scripts/module-domain.mjs owners --stdin
node scripts/module-domain.mjs owners --cached              # 反查暂存区（提交前）
node scripts/module-domain.mjs owners --base main           # 反查 main...HEAD（合流前）
```

退出码：`0` 通过；`1` 数据问题 / 越界 / 反查出现未归属；`2` 用法或环境错误。
`verify` 有 12 项检查：未归属/重复归属、幽灵条目、自相矛盾、锚点（存在/唯一/顺序）、
未定义区段、越域区段、孤儿区段、共享未登记区段、role、aspect、unmanaged、扫描根漂移（告警）。

> 门禁接线：`precommit` 与本仓库 CI 都跑 `verify`。**门禁定义本身在 gitignored 的 `.agents/` 里**，
> 别人克隆后看不到接线——所以 `verify` 是**命令行契约**，不依赖门禁定义存在。

## 9 与现有守卫的关系

| 守卫 | 守什么 | 不守什么 |
|---|---|---|
| `t-20261107-module-boundaries` | 依赖方向：无环、`checks` 不 import `core`、`util` 是叶子、`taskkill` 一处 | 谁该改哪个文件 |
| `t-20261107-module-map-drift` | `CONTRACT §1.1` 覆盖 `packages/core/lib/*.mjs`，无幽灵行 | 区段归属、并行冲突 |
| `scripts/commit-scope.mjs` | 台账与源码不同提交 | 源码内部的模块归属 |
| `t-20261112-module-aspects` / `t-20261112-module-owners` | aspect/role/unmanaged 的形状、严格归属检查、锚点诊断、`owners` 反查 | 代码正确性 |
| **本文档 + `module-domain.mjs`** | **谁该改哪个文件、共享文件只能改哪段、改它要通知谁** | 代码正确性、依赖方向（交给上面几条） |

## 10 物理拆分路线（消除共享文件本身）

写域协议只是「并行时不打架」的第一层；共享文件本身越大，区段重叠的概率越高。

| 期 | 动作 | 状态 |
|---|---|---|
| 1 | `packages/core/lib/core.mjs` 按 `sections` 拆成 `packages/core/lib/store/*`，`core.mjs` 只做 re-export 聚合层 | ✅ 2026-11-11 完成（`core.mjs` 仅剩聚合与 6 个区段） |
| 2 | `index.js` 拆成 `packages/core/lib/host/*.mjs`，`index.js` 只剩 `apply` 装配 | ✅ 2026-11-08 完成 |
| 3 | `client.js` 按面板区块拆 | **2026-11-11 判定：暂不物理拆分**（见 §10.1）；2026-11-12 起先登记区段 |
| 4 | `packages/cli/bin/flow.mjs` 拆成薄入口 + `packages/cli/lib/cli/*` 命令模块 | ✅ 2026-11-11 完成 |

### 10.1 `client.js` 为什么保持单文件

评估结论：**物理拆分的两条路都不划算，保持单文件 + `#region` 逻辑分区。**

1. **ESM 拆分不可行（P0）**：宿主把 `exports["./client"]` 当经典脚本原样下发（无 `type=module`、
   不打包），静态 import 在浏览器就是 SyntaxError；三个 selftest 探针与 10 处直接读源码的断言会全红。
2. **源分片 + 生成单文件**技术可行但代价过高：要引入构建步骤与漂移守卫，与本插件「零 import、无构建」
   的定位冲突，收益（共享文件写域冲突）不足以换这一层管线。
3. **宿主 chunk** 不满足约束：异步化后 `__probe` 无法同步导出，HMR 也看不到 chunk 变更。

**当前并行编辑约定**：`client.js` 是 panel 的 `owns`，同时 shared 给 tasks / decisions / heartbeats /
experiments——四个模块只能改各自在 §3 表里引用的 `#region` 区段。真正发生并行冲突时，优先方案是在
`right column cards` 段内加更细的 `#region` 锚点并登记 `sections`，而不是引入构建。

**2026-11-12 决策（D-20261112-01，用户裁定「A 可测性拆分」）**：

- **采用**：把前四段纯逻辑按 `#region` 锚点抽到 `os.tmpdir()` 的临时 `.mjs`（补 export 与最小 stub）后 import，
  由 `test/t-20261112-client-pure.test.mjs` 覆盖 locale / defensive helpers / state normalization / icon 的**行为**；
  运行时零改动、无构建、无源码复制。
- **不做**：不新建 `packages/core/lib/panel/`、不写 `scripts/build-client.mjs`、不让 `client.js` 变生成物。
- **局限（必须知道）**：`client.js` 仍是 4510 行，物理体量**没有**变小；A 只是让前四段第一次可被 Node 单测。
  真正减行数只能走上面第 2 条的构建管线（已被否决），或等宿主支持多 client 文件。
- **顺带修复**：原第 3038 行的畸形 `#region`+`#endregion` 同一行是合并残留，已**整行删除**。
  任务书建议的「只删行尾 endregion」会让两行 `#region` 完全相同、锚点唯一性破坏，verify 直接红——
  **代码事实优先于任务书**。

<!-- 以下四层章节为 2026-11-22 用户架构规范的落文档；逐条论证与未决问题留档在
     `.agents/reports/T-20261122134009/spec-draft.md`（本地台账，不入库）。 -->

## 四层定义

> 本章是**依赖方向**的技术分层。`docs/module-domain.json` 的 `layers`（foundation / ledger /
> services / domain / surface / support）是**模块分组**的组织分层。两者正交：前者决定「谁能 import 谁」，
> 后者决定「改动归谁审、跟谁合」。读文档时不要混用「层」这个字。
>
> 逐条论证、完整规则表与未决问题留档在 `.agents/reports/T-20261122134009/spec-draft.md`
> （本地台账，不入库）。本章只给判据与结论——**判据在这里，理由在报告里**。

| 层 | 职责（一句话） | 判据 | 类比 |
|---|---|---|---|
| 存储层 S | 怎么安全地把字节放到位：原子写、锁、路径 containment、契约骨架 | 不理解任务 / 门禁 / 决策 | DAO 之下的 driver |
| 数据访问层 A | 某领域记录怎么读、怎么写、怎么列 | 除存储层外唯一可 import `node:fs` 的层 | DAO |
| 逻辑层 L | 这个请求在业务上意味着什么 | 禁止 import `node:fs` / `node:child_process` | server |
| 控制层 C | 唯一对外入口（CLI）+ 它的消费者（插件） | 插件只经 CLI，不碰台账文件 | 接口层 + 客户端 |

三条硬约束（用户 2026-11-22 口径）：

1. **插件必须通过 CLI 调用**功能，不得直连逻辑层、数据访问层、存储层。
2. **插件不能直接控制逻辑层**，也不能直接修改台账文件。
3. **逻辑层禁止直接 `node:fs`**；`node:child_process` 同禁（否则最容易被绕过的就是 `execSync('cat …')` 这类假 IO）。

**`backend` 的归属**：归**逻辑层入口**，不再承担「adapter 唯一入口」的纪律。
旧纪律写在 `packages/core/lib/backend/api.mjs:4-5` 与本文 §2 模块表的 `backend` 行（`:26`）——
**该纪律已由用户于 2026-11-22 裁决废除**（原话：「1的纪律造成了太多的麻烦了已经」）。
它要求 `packages/core/lib/tools/**`、`packages/core/lib/host/**` 认识一个不存在的抽象，并造成了 Host 与 CLI 各写一份同一规则
（`packages/core/lib/host/session.mjs:576-578` 自述 two copies, because the Host and the CLI share no code）。

> **实现未同步前以本章为准。** `packages/core/lib/backend/api.mjs` 头注释、`test/t-20261113-backend-api.test.mjs`
> 的 `MIGRATED` 与 `CORE_IMPORT_ALLOWLIST` 仍是旧口径，由实现卡反转；在此之前新规与测试互斥，
> 跑测试会红是预期的，不是本卡的回退理由。

## 层级与目录映射

| 层 | 目录 / 文件 | 现状 |
|---|---|---|
| S | `packages/core/lib/store/**`、`packages/core/lib/atomic.mjs`、`packages/core/lib/lock.mjs`、`packages/core/lib/paths.mjs`、`packages/core/lib/proc.mjs` | 现有 |
| A | `packages/core/lib/dao/**`（每领域一个文件） | **新增** |
| L | `packages/core/lib/{tasks,decisions,gates,experiments,description,heartbeats,units}/`、`packages/core/lib/stage.mjs`、`packages/core/lib/dispatch.mjs`、`packages/core/lib/veto.mjs`、`packages/core/lib/team-sync.mjs`、`packages/core/lib/capture.mjs`、`packages/core/lib/commands.mjs`、`packages/core/lib/checks.mjs`、`packages/core/lib/source-scan.mjs`、`packages/core/lib/ignore.mjs`、`packages/core/lib/core.mjs`、`packages/core/lib/backend/**` | 现有，IO 待下沉 |
| C-base | `packages/cli/bin/flow.mjs`、`packages/cli/bin/mcp.mjs`、`packages/cli/lib/cli/**`、`packages/core/lib/simple/**`、`packages/core/lib/mcp/**`、`packages/core/lib/instructions.mjs`、`packages/core/lib/worktree.mjs`、`packages/core/lib/hook/**` | 现有 + 新增 `packages/core/lib/hook/` |
| C-plugin | `index.js`、`tasks.js`、`gates.js`、`experiments.js`、`tui-host.js`、`packages/core/lib/host/**`、`packages/core/lib/tools/**`、`packages/core/lib/plugin/**`、`packages/core/lib/modes/**` | 现有 |

灰区（逐条裁决，不默认）：

- `packages/core/lib/core.mjs` → **L**，但要求只剩再导出聚合。它现在同时是「单一写者」（`CONTRACT.md:14`）与聚合面
  （`:102` 起成片 re-export）；一个横跨四层的文件会把本章所有规则豁免掉。
- `packages/core/lib/state-snapshot.mjs` → **C-base**（只读投影，服务 `flow state`）。`index.js:63` 直接 import 它是存量违反，
  `packages/core/lib/state-snapshot.mjs:31` 还自建 core URL 绕开 CLI。
- `packages/core/lib/runner.mjs` → **S+L 双标签**，只豁免 `node:child_process`，不豁免 `node:fs`
  （门禁步骤是 shell 子进程，见 `:100`）。
- `packages/core/lib/backup.mjs` → **A**：它是数据维护，不是原子写原语。
- `packages/core/lib/tools/**` → 写域上归领域模块（`module-domain.json` 里 `tasks` owns 等），层归属上是 **C-plugin**。
  两个维度并存、**不合并**：合并要么让写域失去并行语义，要么让分层失去约束力。

## 依赖方向

行 = import 方，列 = 被 import 方。`V` = 登记的纯工具 / 词表（`packages/core/lib/util.mjs`、`packages/core/lib/stage.mjs` 常量面）。

| 行 \ 列 | Cp 插件 | Cb CLI | L 逻辑 | A 访问 | S 存储 | V 纯工具 |
|---|---|---|---|---|---|---|
| **Cp** 插件 | ✗ | ✓ 唯一出口 | ✗ | ✗ | ✗ | ✓ 仅登记项 |
| **Cb** CLI | ✗ | ✓ | ✓ | ✗ | ✗ | ✓ |
| **L** 逻辑 | ✗ | ✗ | ✓（无环） | ✓ 唯一数据入口 | ✗ | ✓ |
| **A** 访问 | ✗ | ✗ | ✗ 防环 | ✓ | ✓ | ✓ |
| **S** 存储 | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ |

| 规则 | 判定档 |
|---|---|
| G1 只能自上而下：`Cp → Cb → L → A → S`，不得逆向 | 静态可查 |
| G2 同层允许，但不得成环（SCC 检测） | 静态可查 |
| G3 `Cp → Cb` 是插件唯一出口；`Cb → Cp` 不存在——钩子机制只读注册表 JSON，不 import 插件代码 | 静态可查 |
| G4 `Cb → A` 禁止：CLI 绕过逻辑层直读 DAO，会让校验 / 锁序 / 聚合分裂成两份 | 静态可查 |
| G5 `L → S` 禁止：JSON 写原语（`packages/core/lib/atomic.mjs`）与路径拼接（`packages/core/lib/paths.mjs`）只由 DAO 使用，锁由 DAO 内部持有 | 静态可查 |

> **G5 的代价必须写明**：逻辑层因此拿不到「在一次锁内做多件事」的组合能力。
> 缓解是让 DAO 提供**跨领域复合方法**（一个方法内一次锁做完），而不是把锁漏回逻辑层——
> `withLock` 不可重入（`packages/core/lib/backend/api.mjs:9-10`），漏回逻辑层就是把纪律变成死锁源。

## 钩子挂载点

**「每一步」= 插件的钩子，时机是每轮任务前后。钩子不是一层**，它是控制层内部的注册与触发能力
（实现落 `packages/core/lib/hook/**`），插件只调一条 CLI 命令。

| 钩子点 | 触发事件 | 引用 |
|---|---|---|
| `turn-pre` | 一轮开始前：`agent/pre-step` 且首步 | `packages/core/lib/host/session.mjs:813`、`:822-823` |
| `turn-post` | 一轮完成后：`agent/turn-stopping` | `packages/core/lib/host/session.mjs:959` |
| `turn-abort` | 一轮异常 / 中断：`agent/disposed` 兜底 | `packages/core/lib/host/session.mjs:2306` |

**「一轮任务」= 一次 agent turn**（`agent/pre-step` 首步 → `agent/turn-stopping`）。依据：
用户举的三类钩子（心跳、自动处理模块、决策提醒）全是 turn 级行为；仓库已有精确的 turn 边界；
一轮内会跑多条 CLI 命令，把每条命令当一轮会让钩子跑几十次；阶段转移太粗（一轮可能根本不推进阶段）。
非宿主环境（纯 CLI 用户）退化为一次显式的 `flow hook run --point <pre|post|abort>`。

**硬约束（实现会撞墙，必须先读）**：宿主对每个插件**只**接受一个 `agent/pre-step` 和一个
`agent/turn-stopping` 监听器——`packages/core/lib/host/session.mjs:803-804` 与 `:949-950` 分别自述 host2-tools
会断言「恰好一个」。所以钩子**不能新注册监听器**，只能串接进既有两个监听器的尾部。
这也是「钩子单独成层」被否决、改选「新增数据访问层」的直接原因。

**注册表**：内置 `docs/hooks.json`（入库，架构契约）+ 项目 `.agents/flow/hooks.json`
（入台账，只可覆盖 `enabled` / `timeoutMs` / `order`）。`command` 只接受 **argv 数组**、不经 shell，
且 `argv[0]` 必须是 `packages/cli/bin/flow.mjs` 的 `export const SPEC`（`:127`）登记过的命令——
台账侧文件若能写任意命令串，等于给插件开任意执行。

| 现有能力 | 处理 |
|---|---|
| 心跳开场 / 存活 / 续期（`packages/core/lib/host/session.mjs:275`、`:302`、`:907`） | 暴露为内置钩子，逻辑不变 |
| 决策提醒（`packages/core/lib/host/session.mjs:456`、`:543`、`:591`、`:655`、`:731`） | 同上 |
| 捕获收口（`packages/core/lib/host/session.mjs:967`） | 现有；保留为 `turn-post` 内置钩子 |
| 自动处理（archive / sweep / desc build） | 已是 CLI 命令，无自动触发 → 注册为**默认关**的 `turn-post` 钩子 |
| resume 扫描（`packages/core/lib/host/resume.mjs:551-567`） | 现有定时器保留，暴露为**默认关**钩子 |
| `packages/core/lib/hook/**`、`flow hook` 子命令、两份 hooks.json | **全部新增** |

失败与超时：默认 **warn**（用户举的三类都是「应该做」而非「必须成功」）；`block` 只能显式声明并写理由。
每个钩子给 `timeoutMs`，超时判失败并继续下一个。**同进程的已知弱点**：超时只能「放弃等待」，
杀不掉同步死循环；彻底解只有子进程，代价是每轮多付一次进程启动。

## 违规判定口径

| 档位 | 含义 |
|---|---|
| **静态可查** | 只读源码即可判定，可写成门禁一步，机器给 exit code |
| **运行期可查** | 要真跑一轮或一条命令才能判定（对拍、断言、观测点） |
| **无法判定** | 现有手段无法判定，只能靠评审——必须承认，不许删掉了当不存在 |

- **R-FS**：只有 `packages/core/lib/store/**` 与 `packages/core/lib/dao/**` 可 import `node:fs` / `node:fs/promises` /
  `node:child_process`。允许区（不算违规）：`scripts/**`、`test/**`、`packages/core/lib/runner.mjs`（仅
  `child_process`）、`packages/core/lib/worktree.mjs`（仅 `child_process`）。**静态可查**，误报极低。
- **R-RECORDS**：`packages/core/lib/*/records.mjs` 默认 **L**，不是 A。要改成 A 必须同时满足：只做读 / 写 / 列、
  不含业务谓词、被逻辑层当作唯一 IO 出口、不依赖 CLI 与宿主。默认设 L 是刻意的——现状里它们都承载
  阶段机与门禁裁决，默认成 A 等于一次性给全部违规发豁免。
- **写原语口径**：JSON 记录写只有 `packages/core/lib/atomic.mjs:98` 的 `writeJsonAtomic`；
  `packages/core/lib/store/records.mjs` 是**只读**原语集。裸写残两处——`packages/core/lib/gates/records.mjs:430`（门禁步骤日志）、
  `packages/core/lib/tasks/records.mjs:1641`（产物拷贝）——入基线。**静态可查**。
- **插件直改文件**：静态只能挡一半（查插件文件里的台账路径字面量、是否 import L / A / S）；
  运行期闭环——在写原语处追加写日志，断言「台账的每一次变更都能在写日志里找到对应条目」，
  找不到即旁路写。**运行期可查**。
- **无法判定**的两条，必须写出来：① 「插件有没有实质控制逻辑层」——插件完全可以拿
  `flow task show --json` 的输出自己算完再写回，表面全程经 CLI，判定其实发生在插件里；
  ② 「纯词表是不是真纯」——静态能查无 IO，查不出模块级可变状态。
- **所有计数由脚本生成**：各层文件数、违规数、陈旧基线条目数一律跑 `scripts/*`（由实现卡落地），
  本文不写数字。

## 迁移策略

**冻结基线 + 新增零容忍**。不做一次性重构：那要同时动阶段机、门禁、决策、描述四条写路径，
而 precommit 的测试步是重步，大面积改动会让「红」失去定位能力。

- **载体**：`docs/layers.json`（层归属 registry）+ `docs/layer-baseline.json`（违规基线），**都入库**——
  不进库的基线等于每个克隆各有一份，也就没有基线。
- **生成与自查**：`scripts/*` 扫 import 图产出基线；条目只记 `{file, rule, detail}`，**不记行号**——
  行号必然漂移，这是本文 §3 删掉固定行号表的同一教训。
- **判定四条**：① 新增违规 = 红（硬）；② 基线里有、现已修好 = 陈旧条目，warn 一轮后转硬；
  ③ 违规数单调不增；④ 基线只能 `--shrink`，`--grow` 必须带决策 id，不提供无参覆盖。
- **豁免条目过期**（三种情形分别处理）：文件已修好 → 陈旧条目必须删；文件已删除 / 改名 → 立即红
  （有人在没登记的情况下动了边界）；长期未动 → 进债务报告，每次迭代由 Lead 核一次。

批次顺序按叶子优先（写路径窄、被谁调用、跨域影响）：

| 批 | 领域 | 选这个顺序的理由 |
|---|---|---|
| 1 | `experiments` | 写路径窄，第一个 DAO 样板 |
| 2 | `heartbeats` | 写路径窄，但在每轮 `turn-stopping` 热路径上——最早量出 DAO 的间接开销 |
| 3 | `description` | 读多写少 |
| 4 | `decisions` | 语义重要，只搬 IO 不动判定 |
| 5 | `units` | 一个领域对多个 DAO 方法组 |
| 6 | `gates` | 顺带处理 `packages/core/lib/runner.mjs` 的 `child_process` 与规则文件读 |
| 7 | `tasks` | 最后：唯一阶段写入口（`packages/core/lib/tasks/records.mjs:2607-2615`）、最大单文件、被最多方依赖 |

每批验收：违规数净减 → precommit 全绿 → 相关测试全绿 → 基线 `--shrink` 与代码**同一笔**提交。
**不做顺手清理隔壁**：基线无法单调下降，就无法证明迁移在推进。

## 与既有设计的冲突与裁决

| # | 冲突 | 状态 |
|---|---|---|
| 1 | `backend` 旧纪律（adapter 只 import api）与新规相反 | **已裁决**（用户 2026-11-22 废除）；头注释与 `test/t-20261113-backend-api.test.mjs` 的反转 = 待实现卡 |
| 2 | 逻辑层自有 IO | **已知债务**（入基线，按批次偿还） |
| 3 | `CONTRACT.md` 的「单一写者 / 两个入口」 | **待实现卡**（改为「唯一写入口是 CLI，`core.mjs` 是逻辑层内部写者」） |
| 4 | `packages/core/lib/core.mjs` 既聚合又实现 | **待实现卡**（前置卡：不拆则 R-FS 无法判定） |
| 5 | 插件直写台账（诊断文件） | **待实现卡**（首批、低成本：迁出 `.agents/flow/`） |
| 6 | 面板读有两条路径 | **待实现卡**（`index.js` 改经 `flow state`；worker 冷启动预算未实测） |
| 7 | `packages/core/lib/tools/**` 写域与层归属不一致 | **已裁决**：两维度并存，层 registry 独立于 `module-domain.json` |
| 8 | 宿主「每插件一个监听器」vs 钩子机制 | **已裁决**：串接进既有监听器，不新注册 |
| 9 | 「九阶段」说法与 `STAGE_IDS` 实际项数不符 | **已裁决**：一律引 `packages/core/lib/stage.mjs:31`，不写死数量 |
| 10 | `module-domain.json` 已有 `layers`（模块分组层） | **已裁决**：命名区分——既有叫「模块分组层」，本章叫「依赖分层」；不改 JSON 结构 |

## 失效条件

出现下列任一条，本章需重新评估：

1. 出现与 CLI 平级的第二个业务入口（HTTP / RPC / 第二个二进制）——`packages/cli/bin/mcp.mjs` 是 CLI 前端，不触发本条。
2. 插件宿主与 CLI 不再同进程——同进程分发失去前提，代价表整章重算。
3. 宿主的 `agent/pre-step` / `agent/turn-stopping` / `agent/disposed` 被移除或改名，或「每插件一个监听器」
   的约束被放开（放开则「钩子单独成层」重新可行）。
4. 「一轮任务」的定义变成一次工具调用或一次会话——钩子点与每轮钩子清单全部重算。
5. 台账迁到数据库或远程 store——`node:fs` 不再是主判据，A 变成 ORM 层，R-FS 作废。
6. 阶段机或门禁模型结构性变化（`STAGE_IDS` 移除、门禁步骤不再是 shell 命令）——影响 `packages/core/lib/runner.mjs`
   的归属与冲突 9 的判据。
7. 按层拆成多个 npm 包——层边界改由包边界强制，import 图检查降级为跨包检查。
8. 基线长期不缩（一个迭代周期内违规数无净减少）——冻结策略事实上变成永久豁免，须换硬手段。
