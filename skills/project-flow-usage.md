---
description: 按当前 CLI 维护 project-flow：simple/full、worktree、gates、decisions、units、trace 速查。
metadata:
  when-to-use: 当用户询问 project flow 状态、要建卡/干活/收口、跑门禁、登记决策、查看单元或 trace 时使用。
---
# project-flow-usage

## 1 运行模式（uninitialized / simple / multi）

- uninitialized：无台账只读；先 `flow init` 或按 simple 起步。
- simple：有终端用 CLI `flow new <title>` → `flow done <id>` → `flow list`；无 bash/run_code 的会话用同构工具 `flow_new` / `flow_done`（需 `confirm:true`）/ `flow_list`。无 stage/claim/回执；状态由 git 推导（无 sha=进行中，分支未合=待合流，sha 已进 main=已完成）。
- full：`flow_task` 工具（add/show/list/claim/`dispatch` 动作）、`flow gate`、`flow decision`、`flow exp`、`flow desc`。
- 切换：`flow mode set simple|multi`（旧 `flow mode simple|full` 兼容，`full`≡`multi`）。simple 下 full 命令输出「mode=simple 已跳过 X」并 exit 0。

## 2 worktree

`flow worktree new <name> --card <id>` · `list` · `merge <name>`（带门禁，唯一合流点）· `remove` · `gc [--dry-run]` · `config --naming task|scope`。
默认一卡一树；`scope` 模式按 (role, scope) 共线。台账留主树。

## 3 gates

`flow gate run precommit --fast`：跑已挂载的提交前门禁；`--scope structure|behavior` 只跑一段，`--step <id>` 只跑一步。`flow gate run --phase commit|release|manual`。
区分：`node --test test/` 是测试用例；precommit 是「测试 + 描述/模块/规则/提交域」等组合门禁，二者不是一回事。

## 4 decisions

`flow decision ask --question ... --option ... --blocks ...` 建档；`flow decision answer <id> --choice ...` 关闭；`flow decision update <id> --gate ...` 设门禁。全局决策必须带门禁；推荐项只是提议，不能代填。

## 5 units 与 edit_unit

`flow unit list|show <id>|verify|add <file> --anchor ...` 维护单元锚点；改代码优先用 `edit_unit`（按 unit/路径/行范围原子改），不要整文件覆盖。

## 6 trace

`flow trace summary [--since 24h]`：按工具/agent 统计次数与失败率。`.agents/flow/tool-trace.jsonl` 默认开启；`FLOW_TOOL_TRACE=0` 关闭，`FLOW_TRACE_DEBUG=1` 写 `trace-debug.jsonl`。

## 7 常用只读

`flow status --json` · `flow state --json` · `flow list --json` · `flow task list` · `flow gate list` · `flow check list`。

列表默认精简（每项一行 + `共 N 条`，默认上限 40）；`--limit N` 调条数、`--verbose` 展开全量，`--json` 字段始终是全量契约。
