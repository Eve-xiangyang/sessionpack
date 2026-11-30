# SessionPack 验收记录

> 没跑过的写“未验证”，不要留空。L2 由 `pnpm test:acceptance` 自动回放真实结构的 stdin 夹具；L3 必须真实客户端人工确认。

## Claude Code

| 层 | 操作 | 预期 | 实际 | 日期 |
|---|---|---|---|---|
| L2 | `pnpm test:acceptance` 回放 SessionStart / PostToolUse(Bash, Edit) / PreCompact | 注入 goal；失败 attempt；artifact；无重复安装 | 通过（自动夹具） | 2026-11-30 |
| L3 | 新会话首条消息前，`Stop`、`PreCompact`、`SessionEnd` | T0 注入；失败命令沉淀；packet 刷新 | 未验证 | — |

## Codex CLI

| 层 | 操作 | 预期 | 实际 | 日期 |
|---|---|---|---|---|
| L2 | 回放 SessionStart / PostToolUse(shell, apply_patch) | 注入 goal；失败 attempt；artifact | 通过（自动夹具） | 2026-11-30 |
| L3 | 真实 Codex 新会话，跑失败命令 | attempt 落盘，真实验证配置兼容 | 未验证；本机没有 Codex CLI，官方 hook schema 也未能在线核对 | — |

## DeepSeek Harness

| 层 | 操作 | 预期 | 实际 | 日期 |
|---|---|---|---|---|
| L2 | `spk sync --agent deepseek-harness` + `doctor --rules` | AGENTS 标记块幂等，digest fresh | 通过（自动夹具） | 2026-11-30 |
| L3 | 零工具读取 AGENTS；执行失败命令 | 正确读出 T1；observer 捕获 attempts；新 agent 避开失败路径 | 通过；见 `docs/adapters-plan.md` §11。真实观测器热更新曾出现一次捕获缺口，重启后需再验证一次 `capture_method=hook` | 2026-11-30 |

## 豆包电脑版

| 层 | 操作 | 预期 | 实际 | 日期 |
|---|---|---|---|---|
| L2 | `spk adapters install doubao` | 输出绝对路径 STDIO 配置 | 通过（配置生成） | 2026-11-30 |
| L3 | 豆包电脑版添加连接器并调用 `spk_get_packet` | 返回当前 packet | 未验证；需要真实豆包客户端 | — |

## 约束

- 网页版豆包/ChatGPT 没有本机 MCP/hook，只能使用浏览器扩展或手工交接。
- 任何自动化都不应读取浏览器 Cookie 或逆向私有 API。
