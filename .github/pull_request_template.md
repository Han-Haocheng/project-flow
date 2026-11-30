Closes #N

<!-- 首行必须是 Closes #N：flow task done --pr <n> 依赖它校验 PR 的合并状态。没有对应 issue 时写 Closes #0 并在下方说明。 -->

## 文件域回填（与 issue 的 yaml 块同格式）

```yaml
write: []
deny: []
```

## 验收命令

```text
cmd: <shell 命令>
gate: <gateId>
```

## 检查清单

- [ ] `precommit 13/13`：`flow gate run precommit` 全绿
- [ ] `check description`：`node packages/cli/bin/flow.mjs check description` 通过
- [ ] `package-boundaries`：`node scripts/package-boundaries.mjs` 通过
- [ ] 是否有 `D` 条目（决策台账新增/删除）：有 / 无；非预期删除已在本 PR 说明
