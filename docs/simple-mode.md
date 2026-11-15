# mode=simple（T-20261115211221）

> 状态机砍掉，git 是唯一真相，台账只做索引。

## 三条命令

```bash
flow new "标题" --goal "目标" --acceptance "验收"   # 建 .agents/cards/<id>.md + worktree + 分支
flow list                                          # 进行中 / 待合流 / 已完成
flow done <id>                                     # rebase -> 测试 -> merge --no-ff -> 写回 sha -> 删树
```

## 规则

- 卡文件：id/title/created/goal/acceptance/evidence/sha/merged_at/branch/worktree。
- 状态完全推导：无 sha=进行中；sha 已被 main 包含=已完成；分支存在未合=待合流。
- `flow done` 顺序：rebase main → `node --test test/`（`--test-cmd` 可覆盖）→ `git diff --check` → `git merge --no-ff` → 写回卡 → 删 worktree（`--keep` 保留）。任一步失败即中止，主线不变；合并阶段持 `.agents/flow/merge.lock`，拿不到提示排队。
- simple 下 full 命令（task/gate/decision/desc/aspect/heartbeat/unit/exp/dispatch）输出 `mode=simple 已跳过 X` 并 exit 0，不报错。
- 切换：`flow mode simple|full`；已有 full 台账保留不删，切回 full 仍可用。
