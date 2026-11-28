# 复用审计（T-20261115112256）

> 目标：先复用平台/语言内置能力，只有确实无内置且值得 vendor 时才引依赖。本文是四栏清单 + ajv 评估，改依赖前先改这里。

## 四栏清单

| 已复用（现状 OK） | 可换内置（该换） | 需引依赖（先评估） | 必须自研 |
|---|---|---|---|
| git worktree add/list | CLI 参数解析：`node:util.parseArgs` | 契约形状校验：`ajv`（见下） | 图表渲染：client.js 无构建、无 npm 安装，第三方库暂不可用 |
| node:test | 时间格式化：`Intl.DateTimeFormat`（本卡已把 `formatIso` 切到 Intl） |  | 流程语义：阶段机/门禁/派工/台账投影（领域规则，无通用库） |
| node:crypto（hash/随机 id） |  |  | 工具调用 trace 的字段裁剪与轮转（隐私边界是项目特定） |
| node:fs / node:path |  |  | 单元/层模型（`docs/units.json` / layers） |
|  |  |  | 面板 payload 投影（`.agents` 读模型与降级口径） |

## ajv 评估（未引入）

- 体积（估算，v8 + ajv-formats 解包）：约 **450–550 KB**，压缩后约 **140–180 KB**；若再加 standalone 预编译产物，每个 shape 约 2–8 KB。
- 分发约束：插件以 **tgz / 单包分发，无 npm install**；引入 = 把这些文件 vendor 进仓库并承担升级、license（MIT）、CJS/ESM 适配与 sourcemap 噪音。
- 现状：自研 DSL 约 200 行，已覆盖本项目所需子集（string/int/bool/array/object/ref/union/enum/nullable/open），并有 19 条契约测试守护。
- 结论：**暂不引入**。若未来要支持标准 JSON Schema（外部前端复用），再单独开卡：优先 vendor `ajv` 单文件 ESM 构建，并把自研 DSL 降级为生成 JSON Schema 的薄层；不引入 ajv-formats（本契约无 format 需求）。

## 落地顺序

1. Intl：本轮完成（`packages/core/lib/util.mjs#formatIso`）。
2. parseArgs：需要专门卡——现有手写解析支持重复 flag、未知参数报错、`--k=v` 与 `--k v` 两种形态；`parseArgs(strict:false)` 会把未知 `--foo bar` 误收为 boolean+positional，需先补齐不变量测试再切。
3. ajv：按上面结论暂缓，不新增依赖。
