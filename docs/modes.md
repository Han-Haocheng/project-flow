# 运行模式（三模）：uninitialized / simple / multi

> 唯一真源：`packages/core/lib/modes/index.mjs`。
> `MODES = ['uninitialized','simple','multi']`；
> `resolvePluginMode({ root }) -> { mode, source, reason, capabilities }`；
> `setPluginMode(root, mode, { init })` 写模式，`applyInitMode(root, { multi })` 在 init 后落默认模式。
> 模式是**项目级流程强度**，与会话权限（agentPreset：`pf-lead`/`pf-analyzer`/`pf-implementer`/`pf-reviewer`，`pf-worker` 为 implementer 别名）正交。

## 1 判定条件（按优先级，实现见 `resolvePluginMode`）

| 优先级 | 条件（`source`） | mode | `reason` |
|---|---|---|---|
| 1 | 无 `.agents/`（`no-store`） | `uninitialized` | 先运行 `flow init`（或 `flow init --multi`） |
| 1 | 有 `.agents/` 但无 `flow/flow.json`（`no-flow-json`） | `uninitialized` | 运行 `flow init` |
| 1 | `flow.json` 解析失败（`corrupt`） | `uninitialized` | 修 JSON 或备份后 `flow init --force` |
| 1 | 旧值别名（`legacy`） | 见 §5 映射 | 提示「旧值 … 已废弃，改用 `flow mode set simple|multi`」 |
| 2 | `flowMode=simple` | `simple` | 已初始化且 flowMode=simple |
| 3 | `flowMode=full`（旧命名）或未设置（`default`） | `multi` | 等价 multi |

## 2 capabilities（随 mode 固定返回）

| capability | uninitialized | simple | multi |
|---|---|---|---|
| `canWrite` | false | true | true |
| `canGate` | false | false | true |
| `canDispatch` | false | false | true |
| `toolSurface` | `minimal` | `simple` | `full` |

`capabilities` 是工具/CLI 面裁剪的契约；插件注册面当前仍是全量 `flow_*`（见 §4 与 `docs/doc-plugin-map.md`）。

## 3 三模各自的可用面

### uninitialized（未初始化）

- **能力**：`canWrite=false`、`canGate=false`、`canDispatch=false`，`toolSurface=minimal`。
- **工具**：只读面（状态/检查类）；写台账、门禁、派工不可用。
- **CLI**：只读命令（`flow status`/`flow state`/`flow doctor`/`flow check list`）；写命令报 `usage` 并提示先 `flow init`。
- **门禁**：不跑；要门禁先 `flow init` 进入 multi。

### simple（单会话简单）

- **能力**：可写，不可门禁、不可派工，`toolSurface=simple`。
- **工具**：`flow_new` / `flow_done` / `flow_list`；`flow_done` 必须 `confirm:true`，只跑固定测试命令，不接受任意 shell。
- **CLI**：`flow new` / `flow done` / `flow list`（`flow done` 支持 `--test-cmd` / `--keep`）；状态由 git 推导（无 sha=进行中；已合=done；未合=pending-merge）。
- **门禁**：`canGate=false`——不要求 `flow gate`；`flow done` 内部的 rebase→测试→`git diff --check`→`merge --no-ff` 是收口步骤，不是门禁。
- **不提供**：stage 机、claim/回执、mount 门、派工、worktree 编排。

### multi（多会话复杂）

- **能力**：可写、可门禁、可派工，`toolSurface=full`。
- **工具**：全量 `flow_*`。当前注册面（复跑：`grep -rho "name: 'flow_[a-z_]*'" packages/core/lib/tools/*.mjs packages/core/lib/host/tools.mjs | sort -u`）：
  `flow_decision / flow_done / flow_exp / flow_gate / flow_heartbeat / flow_list / flow_new / flow_status / flow_subtask / flow_task / flow_veto`。
- **CLI**：全量命令。条数以 `node -e "import('./packages/core/lib/cli/contract.mjs').then(m=>console.log(m.commandKeys().length))"` 为准（不手写数字）。
- **门禁**：`canGate=true`；`precommit`/`verify` 全量可跑；步骤以 `flow gate show precommit --json` 为准。

## 4 查看与切换

```bash
flow mode                      # 状态 + source + reason + capabilities
flow mode set simple|multi    # 写模式（等价旧写法 flow mode simple|multi）
flow init                      # 新项目：默认 simple
flow init --multi              # 新项目：直接 multi
```

- `uninitialized` **不可 set**：必须先 `flow init`（`setPluginMode` 会报错）。
- `setPluginMode` 写 `flow.json` 的 `flowMode`，并清掉旧键 `mode` 与 `runtime.mode`（原子写）。
- 写成功返回 `{ mode, changed, previous }` 并附新状态；模式是项目级设置，**不需要新开会话**。
- 当前为 `full` 命名兼容：读 `flowMode=full` 等价 `multi`，切换后写成 `multi`。

## 5 旧值别名映射（只读兼容）

| 旧值 | 新 mode | 说明 |
|---|---|---|
| `runtime.mode = off` | `uninitialized` | 只读语义 |
| `runtime.mode = single` | `simple` | 单会话 |
| `runtime.mode = multi` | `multi` | 多会话 |
| 顶层 `mode = simple` | `simple` | simple/full 旧口径 |
| 顶层 `mode = full` | `multi` | 等价 multi |

- 命中旧值时 `source='legacy'`，`reason` 明确提示「已废弃，改用 `flow mode set simple|multi`」。
- 新写入只写 `flowMode`，不再写旧键；旧值保留可读，不需要迁移脚本。

## 6 如何回退

1. **multi → simple**：`flow mode set simple`；full 台账与门禁定义保留，只是不再强制。
2. **simple → multi**：`flow mode set multi`；立即恢复 claim/mount/派工/门禁。
3. **回到 uninitialized**：放弃台账——先 `flow backup`，再移走 `.agents/flow/flow.json`（或整个 `.agents/`）；不要手删 `.agents/` 里的卡/报告/心跳。
4. 回退后复核：`flow mode`（看 mode/source/reason）+ `flow status`。
