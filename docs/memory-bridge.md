# 记忆桥接（flow_memory_recall / flow_memory_remember）

方案 B（2026-11-18 定）：mnemon/OV 的记忆工具是宿主 bundle 行，不能单独挂进 agent preset；
project-flow 提供两个极薄桥接工具转发宿主 `mnemon` 服务，不自建存储。

## 角色授面（按 session 的 agentPreset 判定）

| 角色 | flow_memory_recall | flow_memory_remember |
|---|---|---|
| lead（pf-lead） | ✅ | ✅ |
| analyzer（pf-analyzer） | ✅ | ✅（回执透传，分析完成的判据） |
| reviewer（pf-reviewer） | ✅ | ✅ |
| implementer（pf-implementer / pf-worker 别名） | ✅ | ❌ 结构化拒绝 |

## 契约

- 服务缺失（`ctx.get('mnemon')` 为空或接口不全）→ 明确报错「记忆服务不可用」，不返回空结果。
- remember 原样返回 mnemon 的 receipt；无 receipt 即未写成。
- 来源：project-flow 桥接，不是 mnemon 工具；mnemon 原生工具仍只在主会话可见。

## 长期项

方案 A：推动 dsh-mnemon 拆出 agent-plane `mnemon-tools` 子行，让预设可直接声明记忆工具（本文件保留待办）。
