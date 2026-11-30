# 文档 ↔ 插件实现 对照表

> 用途：把「文档声称」与「插件实际」逐条对齐，标出过时与实现缺失；本表是文档修复的依据，也是后续建卡的输入。
> 真源：CLI = `packages/cli/lib/cli/**` + `packages/cli/bin/flow.mjs`；工具 = `packages/core/lib/tools/**` + `packages/core/lib/host/tools.mjs` 的注册名；
> 门禁 = `packages/core/lib/gates/**` + `.agents/flow/gates/precommit.json` 种子（步骤数以 `node packages/cli/bin/flow.mjs gate show precommit --json` 为准、模块数以 `node scripts/module-domain.mjs verify` 输出为准）；模式 = **唯一真源** `packages/core/lib/modes/index.mjs`（已落地，a826709）。
> 复跑口径（不要抄数字）：命令条数 `node -e "import('./packages/cli/lib/cli/contract.mjs').then(m=>console.log(m.commandKeys().length))"`；
> 门禁步骤 `node packages/cli/bin/flow.mjs gate show precommit --json`；工具名 `grep -rho "name: 'flow_[a-z_]*'" packages/core/lib/tools/*.mjs packages/core/lib/host/tools.mjs | sort -u`；
> 阶段集 `node -e "import('./packages/core/lib/stage.mjs').then(m=>console.log(m.STAGE_IDS.join(',')))"`；计数 `node scripts/doc-counts.mjs`。

统计：一致 22 · 文档过时 18 · 实现缺失 6（另见文末待办清单）。

| # | 文档位置 | 文档声称 | 插件实际行为 | 判定 | 处理方式 |
|---|---|---|---|---|---|
| 1 | `docs/modes.md`（旧全文） | 三种运行模式 off/single/multi，读 `runtime.mode`，`resolveMode(contract)` | `packages/core/lib/modes/index.mjs` 已落地（a826709）：MODES/resolvePluginMode/setPluginMode/applyInitMode；旧值为只读别名 | 文档过时 | 已按实现重写（判定/capabilities/三模面/别名/回退） |
| 2 | `docs/agent-context.md:44-55` | 运行模式 off/single/multi，用 `flow config set runtime.mode` 切换 | 旧三态 = 只读别名（source=legacy）；新真源 `resolvePluginMode` | 文档过时 | 改为三模 + 别名映射，指向 §modes |
| 3 | `docs/agent-context.md:65` | precommit 固定步数并列出步骤（旧文写死数字） | `gate show precommit --json` = 12 步，含 `card-format (warn)` 与 `docs-sync (warn)` | 文档过时 | 已改为「以 gate show 为准（当前 12 步）」并补两步 |
| 4 | `docs/cli-contract.md:339` | 「当前 99 条」命令 | `commandKeys().length` = 99（会随三模/新命令变化） | 文档过时（硬编码） | 改为「以 commandKeys() 输出为准」+ 命令 |
| 5 | `README.md:291` | 用例数声明 | 由 `node scripts/doc-counts.mjs` 校验（勿手写，漂移用 `--fix`） | 一致（自动同步例外） | 保留声明行，只经脚本同步 |
| 6 | `README.md:293` | selftest「6 工具、3 技能」 | 工具/技能数量以注册面输出为准（复跑命令见开头） | 文档过时（硬编码） | 去掉数字，改为「工具/技能注册检查」 |
| 7 | `README.md:37-46` | `.agents/flow/` 只放 flow.json 与 logs | 实际还有 `gate-logs/`、`inbox/`、`rule-guard.json`、`tool-trace.jsonl`、`worktrees.json`、审计日志 | 文档过时 | 补全 flow/ 内容；布局以 `ls .agents/flow` 为准 |
| 8 | `README.md:50-73` 常用 CLI | 只列 full 命令，无 simple/new/done/list/mode/config/aspect/trace/unit/worktree/art | 命令面含这些（`commandKeys()`） | 文档过时（不全） | 补 simple 三命令与 `flow mode`；其余给「以 `flow --help`/cli-contract 为准」 |
| 9 | `docs/simple-mode.md:1-19` | 「mode=simple」；旧文档在 simple/full 间切换 | 三模为 uninitialized/simple/multi；`full` 只是旧 flowMode 命名（等价 multi），不是模式名 | 文档过时（部分） | 已改为三模口径 + 别名说明 |
| 10 | `skills/project-flow-init.md:8-12` | 「simple 与 full 两种模式」 | 目标三模 uninitialized/simple/multi；当前实现 simple/full | 文档过时 | 改为三模口径 + 旧别名说明 |
| 11 | `skills/project-flow-usage.md:8-12` | 「两种模式」；旧切换写法 | 三模 + 旧命名别名 | 文档过时 | 已改三模口径 |
| 12 | `docs/card-schema.md:11` | full 是「九阶段」 | `STAGE_IDS` 当前 10 个（含 `cancelled`） | 文档过时（硬编码） | 改为「阶段集以 `STAGE_IDS` 为准」+ 复跑命令 |
| 13 | `docs/card-schema.md`（模式段缺失） | 未说明卡在 uninitialized/simple/multi 下的行为 | simple 有 `flow_new/done/list`；uninitialized 不可写 | 文档过时（缺） | 新增「模式与卡」小节，指向 modes.md |
| 14 | `docs/module-boundaries.md:27,82` | 「九阶段状态机」 | `STAGE_IDS` 10 个 | 文档过时 | 改为「阶段机（`STAGE_IDS`）」 |
| 15 | `docs/GOALS.md:27-28` | 「九阶段边表」 | 同上 | 文档过时 | 改为「阶段边表（见 `packages/core/lib/stage.mjs`）」 |
| 16 | `docs/lead-mode.md:13-16` | 保留全部 `flow_*`、read/read_image；无 bash/run_code/ops 写 | `index.js` 的 preset 按排除法组合，与描述一致 | 一致 | 不改 |
| 17 | `docs/lead-mode.md:34` | 「profile 配置切到 pf-lead（agentPreset）」 | 持久默认在 `~/.dsh/profiles/web/cordis.patch.yml` 的 `agent-preset-registry.config.selectedDefault` | 一致（缺路径） | 补路径与字段（该文件在仓库外，仅文档说明） |
| 18 | `docs/agent-context.md` §3（artifact/信封） | artifacts 指针 + `.agents/reports/<task>/<role>-<ts>.md` + 七字段信封 | CLI 有 `task.art put/list/show`、`task.release --file`（`commandKeys()` 含） | 一致 | 不改 |
| 19 | `docs/simple-mode.md:21-31` | 工具 `flow_new/flow_done/flow_list`、返回形状、`confirm:true`、固定测试 | `packages/core/lib/tools/simple.mjs` 与描述一致（P0-1 后无 testCmd/forceUnlock） | 一致 | 不改 |
| 20 | `docs/worktree.md` 全文 | worktree new/list/merge/remove/gc/config 与「台账留主树」 | `commandKeys()` 含 worktree.*；实现一致 | 一致 | 未逐行改（抽查一致） |
| 21 | `docs/cli-contract.md` 信封/退出码 | 0/1/2/3/4 与 data 形状 | `packages/cli/lib/cli/contract.mjs` DATA_SHAPES 为真源 | 一致 | 不改（形状表由 contract 维护） |
| 22 | `docs/agent-context.md:65` 之外的门禁描述（verify 5 步） | `verify` 5 步 | `gate show verify --json` = 5 步 | 一致 | 不改 |
| 23 | `README.md:27-31` 初始化 | `flow init` 建 `.agents/` | 一致（`flow init` 可用） | 一致 | 不改 |
| 24 | `docs/decision-log.md` | decision ask/answer/update/gate/gc | `commandKeys()` 含 decision.*；契约形状在 cli-contract | 一致 | 未改动（抽查一致） |
| 25 | `docs/project-description.md:795/799/885` | 「九阶段」状态机 | `STAGE_IDS` 10 个 | 文档过时 | **不手改**：该文件是描述台账生成物，走 `flow desc` 流程更新（另卡） |
| 26 | `CONTRACT.md:830`（mode simple/full） | 只有 simple/full 两模 | 三模改造中；旧口径将过时 | 文档过时 | **不在本片写域**（仅 docs/README/skills），建议另卡 |
| 27 | `CONTRACT.md:1311` §3.5.2（off/single/multi） | 旧三态运行模式 | 将降级为废弃别名 | 文档过时 | 同上，另卡 |
| 28 | `packages/cli/lib/cli/misc.mjs` 的 USAGE | 帮助文本未列 simple `new/done/list`、`mode`、`config` 等 | `commandKeys()` 有这些命令 | 实现缺失（帮助面） | 代码域，未改；清单见下 |
| 29 | `packages/core/lib/tools/**` 工具 description | 工具描述按 simple 模式写 | 三模工具面未裁剪（`toolSurface` 未实现） | 实现缺失 | 代码域，未改 |
| 30 | `packages/core/lib/modes/index.mjs` | 三模判定 + capabilities | a826709 已落地全部导出（含 setPluginMode/applyInitMode）；旧值经 migrateLegacy 映射 | 一致 | 已按实现重写文档 |
| 31 | `docs/modes.md` 切换命令 | `flow mode` / `flow mode set simple|multi` | `packages/cli/lib/cli/mode.mjs` 已写但未跟踪；`packages/cli/bin/flow.mjs` 在途修改使 `flow mode` 当前报 `extra is not defined` | 实现缺失（在途） | 文档按实现写；cli 域提交后复核 |
| 32 | `docs/modes.md` 废弃告警 | 读旧值时提示已废弃 | `migrateLegacy` 返回 `source='legacy'`，reason 明确提示「旧值 … 已废弃，改用 flow mode set」 | 一致 | 不改 |
| 33 | 注册面工具清单 | 文档若列 flow_* 工具 | 以 `grep -rho "name: 'flow_[a-z_]*'" …` 输出为准（见开头） | 一致 | 数字只在命令输出里，不进正文 |
| 34 | `docs/doc-plugin-map.md`（本表） | — | — | — | 新增；后续文档修改以此为准 |
| 35 | `docs/card-schema.md:44-48` | card-format warn / commit-scope hard | `gate show precommit` 含 `card-format (warn)`；commit-scope 为 hard 步 | 一致 | 不改 |
| 36 | `docs/agent-context.md` §4.7 Lead 边界 | 门禁/测试派 gate-runner；Lead 只看结论 | 与用户口径一致（非代码可验） | 一致（纪律） | 不改 |
| 37 | `docs/reuse-audit.md` | 复用审计清单 | 纯记录，无实现承诺 | 一致（记录类） | 未改动 |
| 38 | `skills/*.md` 的 gate 段落 | `--fast/--scope/--step` 语法 | `packages/cli/bin/flow.mjs` gate.run flags 含 fast/scope/step | 一致 | 不改 |
| 39 | `skills/usage §4` decision | `flow decision update <id> --gate` | `commandKeys()` 含 `decision.update`；SPEC 含 gate | 一致 | 不改 |
| 40 | `skills/usage §5` unit | `flow unit list|show|verify|add <file> --anchor` | `commandKeys()` 含 unit.* | 一致 | 不改 |
| 41 | `docs/agent-context.md` §1.3 / `skills/role-*.md` | 四角色四预设（pf-lead/analyzer/implementer/reviewer），pf-worker 为别名 | `index.js:774-777` 已注册 `pf-analyzer`/`pf-implementer`/`pf-reviewer` 与别名 `pf-worker`（另有 `pf-lead`） | 一致 | 不改 |
| 42 | 角色技能挂载 | 四份 `skills/role-*.md` 由预设技能源提供 | `packages/core/lib/host/skills.mjs` 的 `SKILL_META` 仍是两个内嵌技能，新文件不会自动挂载 | 实现缺失 | 文件已建；host-runtime 补注册名 |
| 43 | `flow task dispatch --role …` | 按阶段自动选 preset（dispatch.presets.analyzer/implementer/reviewer） | `task dispatch` 已进 CLI 分发表（`packages/cli/bin/flow.mjs:744`），契约形状尚未登记（DATA_SHAPES 只有 dispatch-queue/ack/close/list） | 实现缺失（在途） | 文档按冻结接口写；契约登记后复核 |
| 44 | `pf-worker` 别名 | 别名保留一个版本周期，指向 pf-implementer | 代码仍以 `pf-worker` 注册；`dispatch.presets.implementer` 可继续指向它 | 一致（过渡期） | 不改；别名退役时再更新 |
| 45 | `docs/lead-mode.md:38` 组合来源 | 与 analyzer/implementer/reviewer 同一机制，pf-worker 为别名 | 注册机制一致（排除法组合），当前实际注册两个 | 一致 | 已改写措辞；数量随第 41 行落地 |
| 46 | `CONTRACT.md` §9.3 / `docs/lead-mode.md` / 本表 | 模型侧「另有 6 个工具」的旧口径 | 决策 D-20261130-01 = `hybrid`：13 个结构化工具 + 透传 `flow_cli` = 14 个；动作面 flow_task 14 / flow_gate 10（含 `rules`）/ flow_exp 9 / flow_decision 7 / flow_heartbeat 5 / flow_subtask 3 / flow_veto 2 + 5 个单用途工具；`flow_cli` 判权到 flag 级（只读白名单=命令键→允许的 flag 列表，空列表=不允许任何 flag）；全量 CLI 命令（`commandKeys()`，当前 104 条）的「命令 → 结构化 action / 透传白名单」映射由 `packages/dsh-plugin/host/parity.mjs` 机械守卫，用例 `test/t-20261130-tool-cli-parity.test.mjs` 双向断言 | 文档过时 | 已重写 §9.3（逐工具 action 集 + flag 级判权 + 渲染专用契约 + 反例清单）与 lead-mode；本行记对齐 |

## ⚠ 实现缺失清单（未改代码，待建卡派域）

1. **CLI 接线在途**：`packages/cli/lib/cli/mode.mjs` 未跟踪、`packages/cli/bin/flow.mjs` 在途修改导致 `flow mode` 报 `extra is not defined` → cli 域收口后复核（文档已按 `flow mode`/`flow mode set` 写）。
2. **工具面裁剪**：`resolvePluginMode` 已返回 `toolSurface`，但宿主工具注册面未按它裁剪（index.js 未消费）→ host-runtime。
3. **描述台账空模块**：`packages/core/lib/modes/index.mjs` 当前 `empty-module packages/core/lib/modes/index.mjs:modes`（description 门禁红）→ description/ledger 域补成员。
4. **CLI 帮助面**：`packages/cli/lib/cli/misc.mjs` USAGE 未覆盖 simple `new/done/list`、`mode`、`config`、`trace`、`unit`、`worktree` 等 → cli。
5. **CONTRACT 模式段**：§10（simple/full）与 §3.5.2（旧 runtime.mode）未随三模更新（不在本片写域）→ 文档/契约域另卡。
6. **描述台账生成物**：`docs/project-description.md` 的「九阶段」需走 `flow desc` 更新，不能手改 → description 域。
7. **README 用例数**：本片只同步一次（`doc-counts --fix`）；后续由测试提交者按脚本维护，勿手写 → 纪律项。
8. **角色预设注册**：`index.js` 仍只注册 `pf-worker`/`pf-lead`；`pf-analyzer`/`pf-implementer`/`pf-reviewer` 与新工具面未落地 → host-runtime。
9. **角色技能挂载**：`packages/core/lib/host/skills.mjs` 的 `SKILL_META` 需加入四个 `role-*` 名称，否则文件存在但模型看不到 → host-runtime。
10. **统一派工入口**：`flow task dispatch --role …` 未实现（现为 dispatch-queue/ack/close/list 四段）→ cli/host。
11. ~~parity 守卫未落地~~ **已落地**：`packages/dsh-plugin/host/parity.mjs`（`MAPPING` + `READ_ONLY_FLAGS` 命令键→flag 列表）与 `test/t-20261130-tool-cli-parity.test.mjs`（`commandKeys()` 与 MAPPING 双向相等、结构化 action 真实存在、absent 理由非空）；第 46 行与 §9.3 已按实现复核。
