---
description: 记录一个技术决策
argument-hint: <决策文本>
allowed-tools: Bash
---
把用户提供的决策文本作为一条 `decision.add` 记录。使用 Bash 运行 `node "${CLAUDE_PLUGIN_ROOT}/dist/src/cli.js" log decision "$ARGUMENTS"`；如用户同时给出理由，加 `--rationale`。参数：$ARGUMENTS
