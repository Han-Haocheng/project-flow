# 每线一 worktree（A1 rollout）

并行开发时，多个会话同时改同一个工作区会互相踩：未提交改动混在一起、门禁看不清基线、合并顺序无法追溯。A1 的解法是**每一条工作线一个 worktree**，但台账只有一份——留在主工作区。

## 什么时候用

- 两条线（或更多）**写域有重叠**，需要并行推进；
- 某条线要做**破坏性试验**（大改、rebase、批量重命名），不想污染主工作区；
- 需要在一个**干净基线**上跑门禁（主工作区有未提交改动时）。

不必要的情况：单线串行、只读排查、只改文档——直接在主工作区做。

## 三条铁律

1. **台账在主工作区，不在树里**：`.agents/flow` 被 gitignore，linked worktree 里没有台账副本。
   建树脚本只负责建树；`flow task/decision/heartbeat` 等台账操作一律回主工作区执行。
   树内改代码前先在主树 `flow task claim`，改完把证据（提交 sha）带回主树记录。
2. **合流只走主工作区**：只在主工作区运行 `scripts/worktree-merge.mjs`。它拒绝在 linked
   worktree 里合流（否则会把分支合进自己），并要求合前 `check description` 与
   `precommit` 门禁绿；冲突会中止并打印冲突文件，不会留下半合并状态。
3. **树内不跑跨树 flow task 操作**：worktree 里跑 `flow task update` 等写操作会解析到
   worktree 根并报「未初始化」或生成第二份副本。树内只做代码编辑、git 提交、本地构建/测试；
   所有台账读写回主树。

## 用法

```bash
# 主工作区，干净树
node scripts/worktree-new.mjs feat-x --card T-20261114142114
cd ../wt-feat-x
# …改代码、git commit（分支 line/feat-x）…

# 回主工作区合流（--no-ff；合前 check description + precommit）
cd -
node scripts/worktree-merge.mjs feat-x
```

- 合前门禁可用 `--skip-gates` 跳过，**只用于临时仓库/紧急情况**，输出会显式警告。
- 合流后脚本会再跑一次 `check description`，红了说明主线被破坏，先修再继续。
- 删除树：`git worktree remove ../wt-feat-x`（脚本不自动删，保留证据）。

## 故障排查

| 症状 | 原因 | 处理 |
|---|---|---|
| `请从主工作区运行` | 当前 cwd 在 linked worktree | `cd` 回主工作区再执行 |
| `主工作区有未提交改动` | 建树前主树不干净 | 先提交或 `git stash`，再建树 |
| `分支已存在 / 目录已存在` | 同名线还没清 | 换 name，或先 `git worktree remove` + `git branch -D line/<name>` |
| 合前门禁红 | `check description` 缺语义或 `precommit` 有红 | 按输出修；只在临时仓库才用 `--skip-gates` |
| 合流中止并列出文件 | 分支与主树冲突 | 到 worktree 里 merge/rebase 主树后提交，再重新合流 |
| 树内 `flow task` 报未初始化 | 台账不在树里（预期） | 回主工作区执行台账命令 |
| 树内看到旧代码 | 分支基线与主树分叉 | 合流前先 `git rebase main`（在树内），再合流 |
