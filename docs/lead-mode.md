# pf-lead：主会话受限模式（T-20261115212101）

> 主会话只做「分析用户意图 + 建卡/调度」，不负责诊断，也不直接改代码。

> **行为铁律（纪律第 10 条，见 `docs/agent-context.md` §4.7）**：即使本 preset 误留了 `bash` / `run_code` / `write`，
> 也**不得**用它们诊断或改代码——工具可用性不改变边界。只做理解意图、建卡/拆卡、派工、读回执验收、向用户汇报；
> 异常派对应领域代理并要求「贴原始输出」；连续两次派工无效 → 升级用户 + 建决策卡，不自行下场。
> 2026-11-15 违规清单（python 改 index.js、主树 git merge、`git add -A` 混入在途半成品、测试/实现不同步、grep/sed 追根因四轮）
> 已作为反例记在 §4.7；后续可选门禁是「Lead 会话写操作审计」，只告警不阻断。

## 能做什么

- 建卡与调度：全部 14 个 `flow_*` 工具——`flow_task` / `flow_gate` / `flow_exp` / `flow_decision` / `flow_heartbeat` / `flow_subtask` / `flow_veto` / `flow_status` / `flow_new` / `flow_done` / `flow_list` / `flow_memory_recall` / `flow_memory_remember`，以及透传 `flow_cli`（看状态、派工、收信封；各工具 action 集见 `CONTRACT.md` §9.3）。
- 逃生口用法：`flow_cli` 只透传已登记的长尾命令（worktree/unit/desc/check/config/trace/instruction/doctor/backup 等），判权到 **flag 级**（只读白名单是「命令键 → 允许的 flag 列表」，空列表 = 不允许任何 flag；`desc plan` 只放行 `--show`）；写类命令要求实现者角色且不得是主会话。`heartbeat start|end` 仍被拒（生命周期归插件）；`flow_gate rules` 只给主会话，子会话被拒时把需要的改动写进回执交给主会话。
- 代理协作：`send_message`、`subagent`、`list_agents`、`interrupt_agent`。
- 计划：`todo_write`。
- 只读查看：`read` / `read_image`（若宿主提供 ops 只读入口，也保留 `ops_inspect_local_file` / `glob` / `grep`）。

## 不能做什么

- 无 `bash` / `bash-persistent`：不能跑命令、跑测试、跑 git。
- 无 `dsh-tool-executor-ptc`：没有 `run_code`，不能以 SDK 绑定绕过限制。
- 无 `dsh-ops`：没有 ops 写入口。
- `flow_cli` 不是 `bash` / `run_code` 的替身：它只跑台账长尾命令，不得借它跑构建、测试或 git。
- `dsh-tool-fs` 只留 `read` / `readImage`；`write` / `edit` / `applyPatch` 全关。

## 失败时怎么派救援代理

1. 现象属于哪一层（宿主/runtime、CLI、台账/存储、渲染、门禁/测试、文档）？
2. 用 `subagent` 派该领域代理（自包含任务说明 + 复现命令 + 期望证据），或 `send_message` 续派已有领域代理。
3. 不在主会话自行诊断、不读大量源码、不跑命令；只收代理回执（≤40 行）并决定下一步。
4. 涉及合并/提交：`flow worktree merge`（带门禁）由实现者完成；主会话只验收与派下一张卡。

## 启用方式

主会话 preset 由用户在 profile 配置里切到 `pf-lead`（`agentPreset: 'pf-lead'`）；插件不自我切换。

## 组合来源

与 `pf-analyzer`/`pf-implementer`/`pf-reviewer` 同一程序化注册机制（`index.js` 的 `agentPresets.register`；`pf-worker` 为 `pf-implementer` 的旧别名），共用同一套排除规则：
排除 `dsh-tool-bash`、`dsh-tool-bash-persistent`、`dsh-tool-executor-ptc`、`dsh-ops`；`dsh-tool-fs` 以只读配置挂载。
