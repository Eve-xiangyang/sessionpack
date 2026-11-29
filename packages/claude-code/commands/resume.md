---
description: 应用网页模型返回的 spk-patch
argument-hint: <patch 文件路径>
allowed-tools: Bash
---
使用 Bash 运行 `node "${CLAUDE_PLUGIN_ROOT}/dist/src/cli.js" resume --patch "$ARGUMENTS" --actor manual`。解析失败时保留原错误，不要重写事件文件。参数：$ARGUMENTS
