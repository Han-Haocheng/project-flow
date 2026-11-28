# 每线一 worktree（A1）

并行开发时，多个会话同时改同一个工作区会互相踩：未提交改动混在一起、门禁看不清基线、合并顺序无法追溯。默认解法是**每一条工作线一个 worktree**，但台账只有一份——留在主工作区（D-20261114-02）。

## 什么时候用

- 两条线（或更多）写域有重叠，需要并行推进；
- 某条线要做破坏性试验（大改、批量重命名），不想污染主工作区；
- 需要在干净基线上跑门禁。

单线串行、只读排查、只改文档：直接在主工作区做。

## 三条铁律

1. **台账在主工作区**：`.agents/` 被 gitignore，linked worktree 里没有台账副本；树内只做代码编辑、git 提交、本地构建/测试，所有 `flow task/decision/heartbeat` 读写回主树。
2. **合流只走主工作区**：只在主树运行 `flow worktree merge <name>`；它先跑 `check description` 与 `gate run --phase commit`（读 JSON 的 `data.ok`），再 `git merge --no-ff`；冲突自动 abort 并列出文件。
3. **一树一职责**：树 = 一条线 = 一个分支 `line/<name>`；不要把两条线的改动塞进同一棵树，也不要直接在主树提交线内改动。

## 用法（CLI）

```bash
# 主工作区（要求 clean）
flow worktree new feat-x --card T-20261113153750
# → 分支 line/feat-x，目录 .worktrees/feat-x

cd .worktrees/feat-x
# …改代码、git add -p、git commit -m "feat: ..."（只 pathspec 提交自己的文件）
# 本地构建/测试可以跑；flow task/decision 写操作回主树

cd <repo>
flow worktree adopt feat-y --card T-20261128085512   # 登记手工开出的既有分支（幂等：已登记只更新 base）
flow worktree list                    # 线名/分支/状态/present/ahead/dirty
flow worktree list --stale            # 只列「卡已 done 但线仍 active」的未合流线
flow worktree merge feat-x            # 合前门禁 + git merge --no-ff
flow worktree gc --dry-run            # 列出可回收线（done+无新提交 / 已合流；跳过 dirty/ahead）
flow worktree gc                      # 真正回收
flow worktree remove feat-x --delete-branch   # 清理（失败线独立回滚）
flow worktree config --naming scope   # 线命名开关：task（默认，一卡一树）| scope（role-scope 共线）
```

- `merge --skip-gates` 只用于临时仓库/紧急情况；
- `remove` 不会自动合流；已合流线删除目录时分支默认保留为证据；
- 旧入口 `node scripts/worktree-new.mjs` / `worktree-merge.mjs`（`../wt-<name>` 布局）仍可用，但新流程以 `flow worktree` 为准。

## 与任务 mount / 写域的关系

- 任务写域（`scope.allow/deny`）与 `task --mount module|aspect` 决定**允许改哪个模块**；worktree 决定**在哪里改**，两者正交：线内提交仍需遵守写域，越界照旧在 review 被打回。
- 并行派工时按任务 id 分配线（`ensureLineWorktree`），子代理 cwd 指到树内；主树台账只记录结果与提交 sha。
- 写域有重叠的两条线可以并行（文件隔离），但合流顺序由 Lead 决定；先合的那条改变基线，后合的那条先 rebase。

## 冲突时的处理顺序

1. 合流脚本报冲突并已 `merge --abort`，主线 HEAD 不变；
2. 到该线工作树里 `git rebase main`（或 `git merge main`），逐个文件解决；
3. 重跑该线的本地检查/测试并 `git commit`（rebase 完成后）；
4. 回主工作区重新 `flow worktree merge <name>`；
5. 反复冲突或线已废弃：`flow worktree remove <name> --force --delete-branch`，主线不受影响。
   共享主树仍**禁止** `reset --hard` / `checkout -- .` / `stash` 恢复。

## 故障排查

| 症状 | 原因 | 处理 |
|---|---|---|
| `只能在主工作区执行` | cwd 在 linked worktree | `cd` 回主树 |
| `主工作区有未提交改动，建线前先收口` | 建树要求 clean | 先提交/合并（不要 stash 共享树） |
| `worktree 目录已存在 / 分支已存在` | 同名线未清 | 换 name，或先 `flow worktree remove` |
| 合前门禁红 | description/precommit 有红 | 按输出修；只在临时仓库用 `--skip-gates` |
| `合流中止（冲突文件 N 个）` | 分支与主线冲突 | 按上面「冲突处理顺序」 |
| `worktree 有未提交改动` | 树内 WIP | 先提交；确认丢弃再加 `--force` |
| 树内 `flow task` 报未初始化 | 台账不在树里（预期） | 回主树执行台账命令 |
