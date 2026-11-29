---
name: sessionpack
description: 在做出技术决策、方案失败、发现环境事实或需要跨 agent 交接时维护 SessionPack。
---

# SessionPack

核心编译由 hooks 维护；**不要仅为了刷新 packet 而主动 compile，除非用户要求。**

在以下情况使用 CLI（`${CLAUDE_PLUGIN_ROOT}/dist/src/cli.js`）：

- 做出架构或技术选型决定后：`log decision "..." --rationale "..."`
- 方案失败、准备换路时：`log attempt "..." --result failed --why "..."`，这是最重要的记录。
- 花较多搜索才确认的环境事实：`log finding "..." --source "..." --confidence high`
- 用户要求跨 agent 交接：`handoff`
- 用户提供 `spk-patch` 文件：`resume --patch <path>`

只记录可核实的事实和真实失败原因，不编造。`.spk/` 是 append-only 事件存储，不直接编辑 JSONL。
