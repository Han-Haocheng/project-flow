# mode=simple（T-20261115211221）

> 状态机砍掉，git 是唯一真相，台账只做索引。
> simple 是三模之一（uninitialized 只读 / simple / multi），能力与切换以 `docs/modes.md` 为准。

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
- 切换：`flow mode set simple|multi`（旧写法 `flow mode simple|full` 是兼容别名，`full` 等价 `multi`）；已有 full 台账保留不删，切回仍可用。

## 工具面（无 bash 的会话）

pf-lead 等无终端 preset 用插件工具，不调 CLI：

| 工具 | 参数 | 返回 |
|---|---|---|
| `flow_new` | title(必填) / goal / acceptance / root | 卡对象（id/branch/worktree/…） |
| `flow_done` | id(必填) / confirm(必填 true) / keep / root | 卡对象 + before/sha/state |
| `flow_list` | root | `{cards:[...]}`（id/state/sha/merged_at/worktree） |

权限：三者都在 `pf-lead` 组合内。`flow_new`/`flow_list` 无副作用；`flow_done` 只做固定测试命令（`node --test test/`）的收口，不提供任意 shell；它会 rebase+跑固定测试+merge，保留给 pf-lead 但强制 `confirm: true`——无终端会话仍然要能收口，代价是多一次显式确认，误触成本高。返回与 CLI `--json` 同构。
