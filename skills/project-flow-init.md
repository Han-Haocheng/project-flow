---
description: 给项目建立 project-flow 台账；也说明 simple 与 full 两种模式该怎么起步。
metadata:
  when-to-use: 当项目还没有 .agents/flow/flow.json、用户要搭建 project flow、或项目已带台账需要先确认时使用（先 flow status，别重复 init）。
---
# project-flow-init

## 起步先选模式

模式由项目台账决定，三模：**uninitialized（只读）/ simple / multi**（详见 `docs/modes.md`）。

- **uninitialized**：没有 `.agents/flow/flow.json`；先 `flow init`，或直接按 simple 起步。
- **simple（默认推荐）**：不做阶段机、不做 claim。日常只有三条命令：
  `flow new "标题" --goal ... --acceptance ...` → 在 `.agents/cards/<id>.md` 建卡并建 worktree/分支；干活并提交在 `.worktrees/<id>`；`flow done <id>` 自动 rebase→测试→merge --no-ff→写回 sha→删树；`flow list` 显示进行中/待合流/已完成。
- **multi（旧 full 流程）**：`flow init` 建立实验/任务/门禁台账，使用 `flow task`、`flow gate`、`flow decision`。已有 full 台账可继续；simple 下 full 命令会输出 `mode=simple 已跳过 X`（exit 0）。
- 查看/切换：`flow mode` / `flow mode set simple|multi`（旧 `simple|full` 是兼容别名）。台账不会删。

## 建台账（full）

```bash
flow init                 # 建 .agents/flow/flow.json 与目录
flow status --json        # 看是否已初始化、契约来源、计数
flow doctor               # 体检
```

## worktree 规则

一卡一树：`flow worktree new <name> --card <id>`；`flow worktree list`、`merge`、`remove`、`gc`。
台账始终留在主工作树，树内不写 `.agents/`；合流统一在主树 `flow worktree merge`。

## 不要做

- 已有 `.agents/flow/` 时不要重复 `flow init`（先 `flow status`）。
- 不要手改 JSON 台账；只走 CLI/工具。
- 不要在主会话直接改代码；派实现者在 worktree 内完成并提交。
