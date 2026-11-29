# M0 Golden Fixture — 编译语义的权威定义

这个目录是**规范**，不是示例。实现必须让下面的规则逐条成立；有冲突时以本文件为准，而不是以 `SESSIONPACK_PLAN.md` 的散文描述为准。

```
input/
  workspace.json                 编译时传入的 workspace 对象
  HEAD.json                      packet id 的来源(不参与编译计算)
  events/claude-code-7f3a.jsonl  分片 1
  events/manual.jsonl            分片 2
expected/
  packet.json                    期望的编译产物(JSON 深比较)
  packet.t0.md                   --budget 300 的渲染结果(逐字节比较)
  packet.t1.md                   --budget 1000
  packet.t2.md                   --budget 2000
```

---

## 1. 编译函数契约

```ts
compile(input: {
  events: Event[];        // 两个分片的并集
  packetId: string;       // 来自 HEAD.json
  workspace: Workspace;   // 来自 workspace.json
  budget?: number;        // 默认 1000
  tier?: "T0" | "T1" | "T2";  // 指定后忽略 budget 推导
  by?: string;            // 默认 "spk/0.1.0"
}): { packet: Packet; markdown: string }
```

**编译必须是纯函数**：不读 `Date.now()`、不读文件系统、不依赖随机数。`packet.md` 里的 `budget=` 回填传入的 budget 原值。

- `packet.id` ← `packetId`（**永不**从事件推导）
- `packet.created_at` ← 所有事件 `ts` 的最小值
- `packet.updated_at` ← 所有事件 `ts` 的最大值
- `workspace` 原样回填

---

## 2. 事件归并与编号

1. 合并所有分片，按 `(ts, id)` 升序排序（`ts` 相同时按 ULID 字符串比较）。
2. **编号按事件时间顺序分配**，不是按渲染顺序。
   - `decision` → `D1, D2, …`；`attempt` → `A1, A2, …`；`finding` → `F1, F2, …`；`todo` → `T1, T2, …`
   - 事件自带 `id` 时沿用（本 fixture 中 `F-env` 就是这样）。若自带编号已被占用，自动编号跳到下一个空位。
3. **同 statement 去重**：新 decision 与已有 decision（不论 status）比较，归一化后相似度 `≥ 0.9` 则丢弃，不分配编号，不计入 packet。
   - 归一化：NFKC → 去所有空白 → 小写
   - 相似度：`1 - levenshtein(a,b) / max(len(a), len(b))`
   - 本 fixture：`09:01:00` 那条「核心编译不调用 LLM」与 D2 相同，被丢弃，**所以后面的决策是 D4 而不是 D5**。
4. **supersede**：`data.supersedes = "D1"` 使 D1 的 `status` 变为 `superseded`；D1 自身 `supersedes` 保持 `null`，D3 的 `supersedes` 记为 `"D1"`。目标不存在时保留事件、stderr 警告、渲染时忽略。
5. **todo.done**：把对应 todo 的 `status` 改成 `done`。
6. **标量**（goal/phase/focus）：后写覆盖。
7. `provenance.sources`：每个 actor（`actor.kind` + `actor.name`）一条，`captured_at` 取该 actor 最后一条事件的 `ts`，`capture_method` 由 actor 名映射（`claude-code` → `hook`，`manual` → `manual`，`doubao`/`chatgpt` → `extension`，未知 → `import`），按 actor 首次出现的顺序排列。缺少 `model`/`session_id` 时省略该字段。

---

## 3. 渲染顺序（与编号无关）

| section | 排序 |
|---|---|
| decisions | active 在前（ts 升序），superseded 在后（ts 升序） |
| attempts | **failed 最先**（ts 升序）→ partial → succeeded |
| findings | high 在前，low 在后（各自 ts 升序） |
| next_actions | 未完成在前（创建序），done 在后（创建序） |
| artifacts | `ref` 字典序 |

---

## 4. 档位组成

| section | T0 | T1 | T2 |
|---|:--:|:--:|:--:|
| `## 目标` — goal | ✓ | ✓ | ✓ |
| `## 目标` — 验收 | | ✓ | ✓ |
| `## 目标` — 约束 | | | ✓ |
| `## 当前状态` | ✓ | ✓ | ✓ |
| `## 已定的决策` | | ✓ | ✓ |
| `## 试过但不要重复` | | ✓ | ✓ |
| `## 环境事实(别再去查)` | | 仅 high | 全部 |
| `## 产出物` | | | ✓ |
| `## 下一步` | ✓ | ✓ | ✓ |
| `## 未决` | | | ✓ |

budget → tier 映射：`< 500 → T0`，`500..1499 → T1`，`≥ 1500 → T2`。
**attempts 在任何档位都不裁剪**，successful 也保留（"不要重做"同样重要）。

---

## 5. 逐行渲染格式（必须逐字节匹配）

```markdown
# Session Packet · {intent.goal}
<!-- spk:packet id={id} v=0.1 budget={budget} -->
```

然后每个 section：一个空行 + `## 标题` + 行列表，section 之间用空行分隔。

```
## 目标
- {goal}
- 验收: {criterion1}; {criterion2}
- 约束: {c1}; {c2}

## 当前状态
- 阶段: {phase} · 焦点: {current_focus}

## 已定的决策
- {id} {statement} —— {rationale}
- ~~{id} {statement}~~ —— 已被 {supersederId} 取代

## 试过但不要重复
- {id} ✗ {what} —— 失败原因: {why}
- {id} ◐ {what} —— 部分有效({why})
- {id} ✓ {what} —— 已完成({why}),不要重做

## 环境事实(别再去查)
- {id} {statement}
- {id} {statement}(低置信)

## 产出物
- {ref} — {note}

## 下一步
- [ ] {id} {text}
- [x] {id} {text}

## 未决
- {question}
```

细则：
- `rationale` / `why` / `note` / `current_focus` 为空 → **连同它前面的 ` —— ` / `(...)` / `— ` 一起省略**
- 空 section **整段不输出**（含标题）
- `## 目标` 和 `## 当前状态` 永远输出；goal 为空时写 `- (未设定目标)`
- superseded 的 `{supersederId}` 取引用它的那条 decision 的 id，多条时取 ts 最早
- 文末：空行 + `<!-- spk:end -->` + 一个换行符

---

## 6. Token 估算与降档

```
tokens = ceil(cjkChars × 0.6 + latinWords × 1.3 + symbols × 0.5)
```

- `cjkChars`：`[一-鿿　-〿＀-￯]`
- `latinWords`：`/[A-Za-z0-9_./-]+/g` 的匹配数
- `symbols`：其余非空白字符数

若渲染结果 `tokens > budget × 1.2`，降一档重渲染（T2→T1→T0），T0 仍超则原样输出并在 stderr 警告。验收标准「budget 400 不超 480」即来自这个 1.2 的容差。

---

## 7. 哈希链

```js
const canonical = JCS({ ...packet, provenance: { ...packet.provenance, chain: [] } });
const self = "sha256:" + hex(sha256(utf8(canonical)));
```

- 规范化序列化使用 **RFC 8785 (JCS)**：键按 UTF-16 码元排序、无多余空白、数字最短表示
- 每次编译追加一条：`{ op:"compile", by, at: updated_at, prev: 上一条 self ?? null, self }`
- **已知局限**（写进代码注释）：这是内容摘要 + 追加日志，不是 Merkle 证明；能发现内容被改，不能阻止有意的链伪造。v1 才上 Ed25519。

---

## 8. 黄金测试的比较规则

1. `packet.json`：`JSON.parse` 后**深比较**，比较前**删除 `provenance.chain` 整个字段**
2. 除 chain 外所有字段必须完全相等，**包括** id、时间戳、数组顺序
3. `packet.tN.md`：**逐字节**比较；仅允许 `\r\n → \n` 归一化和忽略文件末尾多余空行
4. **幂等测试**：连编两次，第二次的 packet.json（除 chain）与 md 必须与第一次完全一致
5. **排序无关性测试**：把两个 jsonl 里的行随机打乱后重新编译，结果必须相同

```bash
spk compile -C fixtures/m0-basic/input --budget 300  --out /tmp/got.t0.md
spk compile -C fixtures/m0-basic/input --budget 1000 --out /tmp/got.t1.md
spk compile -C fixtures/m0-basic/input --budget 2000 --out /tmp/got.t2.md
diff -u fixtures/m0-basic/expected/packet.t0.md /tmp/got.t0.md
diff -u fixtures/m0-basic/expected/packet.t1.md /tmp/got.t1.md
diff -u fixtures/m0-basic/expected/packet.t2.md /tmp/got.t2.md
spk validate -C fixtures/m0-basic/input      # schema + 哈希链 + 幂等
```

---

## 9. 这个 fixture 覆盖了什么

- ✅ 跨分片合并且按时间排序
- ✅ 自动编号 / 显式 id 保留（`F-env`）
- ✅ 决策去重（D4 而不是 D5）
- ✅ supersede 状态与渲染（`~~D1~~`）
- ✅ 渲染顺序 ≠ 编号顺序（A3 编号第三，渲染最后）
- ✅ todo 完成态
- ✅ 三档渲染的差异
- ✅ 显式 id 不参与自动编号序列
- ❌ 未覆盖：section 上限淘汰、失败尝试免淘汰、stale patch、脱敏 —— 这些写成单元测试，不要改这个 fixture
