# M0 Patch Fixture — 回流补丁的应用语义

被测命令：

```bash
spk resume -C fixtures/m0-basic/input \
  --patch fixtures/m0-patch/input/patch.doubao.json \
  --actor doubao \
  --now 2026-11-29T10:00:00.000Z \
  --json
```

`--now` 必须支持，否则测试不可复现；生产环境默认取系统时间。

## 1. 应用规则（顺序敏感）

按以下顺序向 `events/doubao-<hash>.jsonl` 追加事件，**全部使用同一个 `ts = --now`**，`actor = { kind:"agent", name: --actor }`：

1. `patch.apply` —— `data.patch` = **原始 patch 对象原样**（不裁剪、不补键），`data.stale` = `patch.base !== HEAD.current`
2. `add.decisions[]` —— 逐条 `decision.add`
3. `add.attempts[]` —— 逐条 `attempt.add`
4. `add.findings[]` —— 逐条 `finding.add`
5. `add.next_actions[]` —— 逐条 `todo.add`，`owner` 默认 `"agent"`
6. `set.intent.goal` —— `goal.set`（只带 goal，不带 success_criteria / constraints）
7. `set.state.phase` —— `phase.set`
8. `set.state.current_focus` —— `focus.set`

`add` 或 `set` 缺省时跳过对应步骤。期望事件序列见 `expected/expanded.json`。

## 2. 默认值

| 字段 | 默认 |
|---|---|
| `findings[].confidence` | `"high"` |
| `next_actions[].owner` | `"agent"` |
| `attempts[].why` | `""` |
| `decisions[].rationale` | `""` |

## 3. 失败与边界

| 情况 | 行为 |
|---|---|
| JSON 解析失败 | **不写任何事件**，退出码 1，stderr 打印行号/列号 + 原文片段 |
| schema 校验失败 | 不写任何事件，退出码 1，打印 JSON Pointer 路径（如 `/add/attempts/0/what`）与期望类型 |
| `base` 与 HEAD 不符 | 仍应用全部事件，`stale: true`，`spk show` 用 `⚠ 基于过期 packet` 提示 |
| patch 内同 statement 的重复 decision | 走 §2 的去重规则，被丢弃；`patch.apply` 事件仍保留（审计完整） |
| 补丁同时含 `add` 与 `set` | 都应用，不互斥 |

## 4. 应用后的断言

在 `fixtures/m0-basic/input` 的一份副本上执行上述命令后：

- [ ] `events/doubao-*.jsonl` 恰好有 8 行，顺序与 `expected/expanded.json` 一致
- [ ] 重新编译后 `decisions` = 6 条（D1..D4 + 新增 2 条，编号 D5、D6）
- [ ] `attempts` 新增 1 条，`result = "failed"`，渲染时排在 `## 试过但不要重复` 的最前面
- [ ] `findings` 新增 1 条，`confidence = "high"`
- [ ] `state.phase = "debugging"`，`state.current_focus = "修 patch 解析"`
- [ ] `state.next_actions` 新增 1 条，`status = "todo"`
- [ ] `intent.goal` **未被修改**（patch 的 `set` 里没有 goal）
- [ ] `provenance.sources` 新增一个 actor `doubao`，`capture_method = "extension"`
- [ ] 退出码 0，`--json` 输出 `{ applied: 8, stale: false, packet_id: "…" }`
