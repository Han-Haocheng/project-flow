# 卡结构（simple 卡与 flow_task 共用字段）

> 卡：T-20261116-card-schema。目标是「卡里直接读到 目标 / 文件域 / 分析结果 / 审查结果」，派工不再靠长消息转述。
> 单一真相：字段名只有一套；simple 卡（`.agents/cards/<id>.md`）与 full 记录（`.agents/tasks/<id>.json`）按同名字段映射。

## 1. 字段表与长度上限

| 字段 | 类型 | 上限 | 说明 |
|---|---|---|---|
| `title` | string | 120 字 | 目标是也。一句话说清「做什么」；simple 卡 front matter 同名 |
| `status` / `stage` | enum | — | full：阶段集以 `node -e "import('./packages/core/lib/stage.mjs').then(m=>console.log(m.STAGE_IDS.join(',')))"` 为准（含 `cancelled`）；simple：`in_progress`/`pending-merge`/`done`（由 git 推导） |
| `scope.read` | string[] | 20 项 | **建议**范围：预期会读的文件/目录。advisory，事后审计，**不阻断** |
| `scope.write` | string[] | 20 项 | **强制**写域：提交前比对暂存文件，越界即红 |
| `scope.deny` | string[] | 20 项 | **强制**禁区：暂存命中即红 |
| `scope.reason` | string | 200 字 | `read`/`write`/`deny` 三组都为空时必填（写「为什么没有文件域」） |
| `acceptance` | string[] | 10 项 | 可执行验收（`cmd:`/`gate:`）；无验收走 `tasks.requireAcceptance` 策略 |
| `analysis` | entry[] | 20 条 | append-only；entry `{author, at, text}`，text ≤ 4000 字 |
| `review` | entry[] | 10 条 | append-only；entry `{author, role:'reviewer', verdict, at, text}`，text ≤ 2000 字 |

卡正文（simple）总行数 ≤ 40 行；`analysis`/`review` 是 append-only 追加区，超出条目上限时**截断最旧**，不覆盖历史。

## 2. simple ↔ full 映射（同一字段名）

| simple 卡 | flow_task | 备注 |
|---|---|---|
| front matter `title` | `title` | 目标 |
| front matter `goal` | 旧记录 `goal` | 仅兼容读，写侧不再新增 |
| front matter `scope`（JSON） | `scope` | 同结构 `{read,write,deny,reason}`；`write` 与旧 `allow` 互为镜像 |
| front matter `acceptance` | `acceptance` | 简单卡里是字符串，full 是数组 |
| front matter `analysis`（JSON） | `analysis` | append-only |
| front matter `review`（JSON） | `review` | append-only；author/role 规则同 full |
| `## 目标` / `## 验收` / `## 证据` | — | 人类视图，解析以 front matter 为准 |

## 3. 审查规则（不得由实现者填写）

- `review.role` 必须是 `reviewer`；`review.author` 必须非空且**不得等于 `task.owner`**（实现者）。
- `review.verdict` ∈ `accept | reject | request-rebase`。
- 写入走 `flow task review set <id> --author … --verdict … --text …`；append-only，不改历史条目。
- 实现者只能写 `analysis`（分析结果），不能写 `review`。

## 4. 两条门禁的语义与强度

| 门禁 | 强度 | 语义 |
|---|---|---|
| `card-format` | **warn**（建议） | 检查卡/任务是否带最小字段（目标、验收、scope）；缺字段提示，不阻断提交。 |
| `commit-scope` | **hard**（强制） | 比对 `git diff --cached` 与 `scope.write`/`scope.deny`；越界 exit 1，必须先改 scope 或撤回文件。 |

`scope.read` 不参与 `commit-scope`，只做事后审计（跨卡读范围报告）。

## 5. CLI 入口

```bash
flow task analysis set <id> --text … --author …
flow task review set <id> --text … --author … --verdict accept|reject|request-rebase [--role reviewer]
```

## 6. 迁移

`scripts/migrate-card-fields.mjs`：给在途卡补 `scope.read/write/deny/reason`（旧 `allow` 映射到 `write`）、`analysis: []`、`review: []`；
**不动 `notes`**，`--dry-run` 可预演。历史完成卡不迁移。

## 7 模式与卡

- `uninitialized`：不能建卡/写卡（先 `flow init`）。
- `simple`：用 `flow_new`（或 `flow new`）建卡；`flow_done`（或 `flow done`）收口。
- `multi`：卡字段映射到 `flow_task`，走阶段机与 claim/mount。
- 三模判定与切换见 [modes.md](modes.md)；旧 `runtime.mode` 是废弃别名。