---
description: 记录一次失败或部分成功的尝试
argument-hint: <尝试内容>
allowed-tools: Bash
---
记录失败尝试，避免其他 agent 重做。使用 Bash 运行 `node "${CLAUDE_PLUGIN_ROOT}/dist/src/cli.js" log attempt "$ARGUMENTS" --result failed --why "请根据当前上下文填写具体失败原因"`。不要编造原因；不确定时使用“原因待确认”。参数：$ARGUMENTS
