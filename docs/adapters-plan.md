# SessionPack 全 Agent 接入方案(v0.2)

> **读者**:执行实现的编程 Agent。
> **前置**:`SESSIONPACK_PLAN.md`(M0/M1 已完成)、`sessionpack-spec/`(编译语义权威定义)。
> **目标**:把当前只支持 Claude Code 的接入层,扩展成一套**新增 agent 只需加一个声明式 manifest**的架构。

---

## 0. 先说结论

**"支持所有 agent"正确的做法不是写 N 个适配器,而是收敛到 5 个接入面 + 1 套能力探测。**

现有代码的状态:

| 层 | 现状 | 是否 agent 相关 |
|---|---|---|
| `packages/core` | 编译/渲染/存储/patch/脱敏 | ✅ 完全无关,不改 |
| `packages/cli` | `spk` 全部命令 | ✅ 基本无关,补 3 个命令 |
| `packages/claude-code` | hook 入口 + 配置 + 斜杠命令 | ❌ 绑死,拆解 |

**核心结论**:`packages/claude-code/src/hook.ts` 里 90% 是通用的(读 stdin、找 store、写事件、280ms 超时、永远 exit 0),真正 Claude Code 特有的只有三样:**配置文件路径、事件名、stdout 信封格式**。把这三样抽成数据,一个 `spk hook` 二进制就能服务所有 agent。

---

## 1. 五类接入面(这是方案的骨架)

任何 agent 的接入能力,无非落在下面五格里。先归类,再写代码。

| # | 接入面 | 能力 | 覆盖谁 | 可靠性 |
|---|---|---|---|---|
| **A** | **Hooks** | 全自动:注入上下文 + 捕获工具/失败 | Claude Code、Codex CLI、Gemini CLI、Cursor、OpenCode、Qwen Code | ★★★★★ |
| **B** | **MCP** | 半自动:agent 主动调用 `spk_get_packet` / `spk_log` | Cline、Roo、Continue、Copilot、Windsurf、Zed、Trae、Kiro、任何 MCP 客户端 | ★★★☆ |
| **C** | **Rules 注入** | 只入不出:每轮开始时读到 T0 packet | 所有有指令文件的 agent(含 A/B 重叠) | ★★★★(入)/ ★☆(出) |
| **D** | **Transcript 摄取** | 事后回溯:读 agent 自己写的日志 | Claude Code、Codex、Gemini、Cline、Qwen | ★★★ |
| **E** | **浏览器/剪贴板** | 实时拉取 + 无 MCP 产品的兜底 | 豆包网页版、ChatGPT、Kimi、元宝、Gemini Web、Claude Web | ★★☆ |

一个 agent 可以同时命中多格,取**能力最高的那一格作为主通道**,其余作为冗余。

**永远存在的兜底**:CLI 手动 `spk log`。任何方案都不能假设 hook 一定在跑。

---

## 2. 能力矩阵(实现前逐行用官方文档核对)

| Agent | A hooks | B MCP | C rules 文件 | D transcript | 主通道 |
|---|:--:|:--:|---|---|---|
| Claude Code | ✅ 已实现 | ✅ | `CLAUDE.md` | `~/.claude/projects/*/*.jsonl` | A |
| **Codex CLI** | ✅ GA(约 v0.171.0) | ✅ | `AGENTS.md` | `~/.codex/sessions/**/*.jsonl` | A |
| **Gemini CLI** | ✅ `.gemini/settings.json` | ✅ | `GEMINI.md` | `~/.gemini/tmp/<proj>/chats/*.json` | A |
| **Cursor** | ✅ `.cursor/hooks.json` | ✅ | `.cursor/rules/*.mdc` | `state.vscdb`(重,不做) | A |
| **OpenCode** | ✅ JS 插件 | ✅ | `AGENTS.md` | 本地存储 | A |
| Qwen Code | ✅(Gemini 系) | ✅ | `QWEN.md` | 同 Gemini | A |
| Cline / Roo | ❌ | ✅ | `.clinerules` | globalStorage 任务文件 | B |
| Continue | ❌ | ✅ | `.continue/rules` | — | B |
| Copilot CLI | ❌ | ✅ | `.github/copilot-instructions.md` | — | B |
| Windsurf | ❌ | ✅ | `.windsurfrules` | — | B/C |
| Zed / Trae / Kiro | ❌ | ✅ | 各自 rules | — | B |
| Aider | ❌ | ❌ | `CONVENTIONS.md` | — | C + CLI |
| Amp / Droid / 自建 harness | ❌(不定) | 部分 | `AGENTS.md` | 各自格式 | C + CLI |
| **豆包(电脑版)** | ❌ | ✅ 自定义连接器(HTTP / STDIO) | ✅ 技能包 / 工作伙伴 | ❌ | **B + E** |
| ChatGPT / Kimi / 元宝 | ❌ | 部分(远程 MCP) | ❌ | ❌ | **E** |

> ⚠️ 表里的 hook 细节来自 2026-11 的公开文档,实现每个 adapter 前必须回读该 agent 官方文档并跑 `spk adapters test <id>` 验证。**不要把这张表当成实现依据,只当成排期依据。**

参考实现:[rulesync](https://www.npmjs.com/package/rulesync) 已经把 Claude Code / Cursor / OpenCode / Gemini CLI / Codex 的 hook 配置做了统一抽象,可以作为交叉校验的参照物,**但不要直接依赖它**(文件布局和生命周期都由它控制,会绑架我们的设计)。

---

## 3. 架构改造

### 3.1 包结构

```
packages/core          ← 不改(只加一个 capture_method 的来源)
packages/adapters      ← 新增:manifest 注册表 + 安装器 + 注入器 + 探测器
packages/cli           ← 新增 adapters/sync/ingest/mcp 命令组
packages/hook          ← 新增:统一的 spk hook 入口(原 claude-code/hook.ts 迁入)
packages/mcp           ← 新增:MCP server
packages/claude-code   ← 退化为 manifest + 斜杠命令 + skill(不再有 hook 逻辑)
packages/extension     ← 新增:浏览器扩展(M5)
```

### 3.2 统一 hook 入口

```bash
spk hook --agent <id> --event <canonical-event>
```

**规范化事件集**(所有 agent 都映射到这一套):

| canonical | 含义 | 必需字段 |
|---|---|---|
| `session-start` | 会话开始 | `cwd`, `session_id?` |
| `post-tool` | 工具调用之后 | `tool_name`, `tool_input`, `tool_response` |
| `pre-compact` | 上下文压缩前 | `cwd` |
| `stop` | 一轮结束 | `cwd` |
| `session-end` | 会话结束 | `cwd` |

处理器只写一次(就是现有 `handleHook`),每个 adapter 提供三样数据:

```ts
interface HookAdapter {
  id: string;
  // 1. 输入映射:各家 stdin JSON → 规范化结构
  readInput(raw: unknown): { cwd: string; sessionId?: string; toolName?: string; toolInput?: any; toolResponse?: any };
  // 2. 事件名映射:canonical → 该 agent 的原始事件名(用于生成配置)
  eventNames: Partial<Record<CanonicalEvent, string>>;
  // 3. 输出信封:additionalContext 怎么回给 agent
  writeContext(text: string): void;
}
```

**已知差异(实现时必须处理)**:

| Agent | 差异点 |
|---|---|
| Claude Code | `hookSpecificOutput.additionalContext` 信封 |
| Codex CLI | stdin 字段名一致;配置在 `~/.codex/hooks.json` 或 `.codex/hooks.json`,`[features].hooks` 默认开 |
| Gemini CLI | 事件是 `SessionStart` / `AfterTool` / `PreCompress` / `SessionEnd`;matcher 是**正则**;配置必须嵌套 `[{matcher, hooks:[...]}]` 且 `hooksConfig.enabled=true`;stdout 必须是**纯 JSON,任何杂字符都算失败**;session id 从 `GEMINI_SESSION_ID` 环境变量取 |
| Cursor | 事件是 camelCase(`sessionStart`/`afterFileEdit`/`afterShellExecution`/`preCompact`/`sessionEnd`);默认 fail-open |
| OpenCode | 没有 JSON 配置,要生成一个 JS 插件文件,里面 `child_process` 调用 `spk hook` |

### 3.3 Adapter Manifest(声明式,新增 agent 不改代码)

`packages/adapters/manifests/<id>.json`:

```json
{
  "id": "codex",
  "name": "Codex CLI",
  "homepage": "https://github.com/openai/codex",
  "detect": { "bin": ["codex"], "config_dirs": ["~/.codex"], "rules_files": ["AGENTS.md"] },
  "hooks": {
    "config": ["~/.codex/hooks.json", ".codex/hooks.json"],
    "format": "claude-compatible",
    "events": {
      "SessionStart": "session-start",
      "PostToolUse": "post-tool",
      "PreCompact": "pre-compact",
      "Stop": "stop",
      "SessionEnd": "session-end"
    },
    "input": "claude-json",
    "output": "claude-json"
  },
  "rules": { "files": ["AGENTS.md"], "format": "html-comment" },
  "transcript": { "glob": "~/.codex/sessions/**/*.jsonl", "parser": "codex-jsonl" },
  "reliability": { "inbound": "auto", "outbound": "auto" }
}
```

`format` / `input` / `output` / `parser` 全部是**枚举指向已知实现**,不是自由代码。新增一个同构 agent(比如 Qwen Code)只要拷一份 json 改路径。

CLI:

```bash
spk adapters list                    # 扫描并列出检测到的 agent + 主通道 + 安装状态
spk adapters install <id> [--scope project|user] [--dry-run]
spk adapters uninstall <id>
spk adapters doctor [<id>]           # 配置可读 / 命令可执行 / PATH 正确 / 最新事件时间
spk adapters test <id>               # 用假 stdin 跑一次 hook,断言事件真的落盘
spk adapters add --custom <path>     # 读第三方 manifest(支持未来 agent)
spk sync                             # 刷新所有 rules 注入块
spk ingest <id> [--since <date>]     # 摄取 transcript(D)
```

---

## 4. 三个必须先修的基础问题

这三条不解决,后面每加一个 agent 都会再踩一次。

### 4.1 分发方式:必须是全局命令,不能是相对路径

现在 hooks 里写的是 `node "${CLAUDE_PLUGIN_ROOT}/dist/src/hook.js"` —— 只在插件安装方式下成立。要在 6 个工具里各注册一遍 hook,路径会变成噩梦。

**改成**:发布为全局 npm 包,`spk` 在 PATH 上,hook 命令统一写 `spk hook --agent codex --event post-tool`。

```bash
npm i -g sessionpack     # 或 pnpm add -g
spk doctor               # 验证 PATH
```

构建用一个 `esbuild --bundle` 打单文件的步骤,去掉 workspace 解析依赖。`spk adapters install` 写入配置前先执行 `which spk` 校验,失败则报错终止。

### 4.2 `SessionStore.resolve` 必须向上查找

```ts
// 现状:只看 base 目录
// 需要:从 cwd 逐级向上找 .spk/HEAD.json,止于 git 根 / home / 文件系统根
```

各 agent 传的 `cwd` 不一致(有的传项目根,有的传子目录,有的干脆没有)。没有 `cwd` 时依次尝试 `SPK_ROOT` 环境变量 → `process.cwd()`。

### 4.3 `capture_method` 不能靠 actor 名硬编码

`packages/core/src/compile.ts:48` 现在写死 `claude-code → hook`、`doubao → extension`。加了 10 个 agent 之后这里会变成 if-else 地狱。

**改成**:`SessionStore.appendMany` 增加 `captureMethod` 参数并写进事件(`session_ref.capture_method`),编译时直接读事件;没写则回退到 adapter 注册表查询,再回退到 `"import"`。

---

## 5. 各接入面的实现要点

### 5.1 A — Hooks(主通道)

**安装器三条铁律**(写用户配置文件,必须保守):

1. **只改自己的标记块**,绝不覆盖无关内容:
   ```json
   { "_spk": { "managed": true, "version": "0.2.0" } }
   ```
   JSON 配置里用一个保留键;Markdown 配置里用 `<!-- spk:begin --> ... <!-- spk:end -->`。
2. **写入前**:读原文件 → 解析失败则中止(不要试图修复用户写坏的 JSON)→ 生成 `.spk-bak-<ts>` → 打印 diff → `--dry-run` 可跳过写入。
3. **卸载必须能还原**:只删除带 `_spk` 标记的条目,其余原样保留;删除后若是空对象且原本不存在该文件,删掉文件。

**注入的内容**(`session-start`):
- Claude Code / Codex:`{ hookSpecificOutput: { additionalContext } }`
- Gemini:裸 stdout 输出上下文文本(不要包 JSON 之外的东西)
- Cursor:按官方 hooks 文档返回
- 任何 adapter:注入前先 `redactText()`,和 `handoff` 走同一条脱敏路径

**捕获的规则**(沿用现有 `handleHook`):
- `post-tool` + 编辑类工具 → `artifact.add`
- `post-tool` + shell 类工具且退出码非 0 → `attempt.add{failed}`
- `pre-compact` / `stop` → `compileAndWrite`

**必须保留**:280ms 内部超时、异常只写 stderr、永远 `exit 0`、不阻塞宿主。

### 5.2 B — MCP Server

一个 stdio MCP server 覆盖所有 MCP 客户端。

工具面(与 PLAN 一致):`spk_get_packet` / `spk_log` / `spk_decide` / `spk_attempt` / `spk_list_packets` / `spk_apply_patch`。
资源:`spk://current`。Prompt:`resume-session`。

配套 **instructions 注入**:MCP 客户端大多支持在配置里写一段说明,把「什么时候调用 spk_decide / spk_attempt」写进去。这是 B 通道可靠性的关键 —— MCP 工具不会被自动调用,必须由提示词驱动。

各客户端的 MCP 配置文件不同,统一由 manifest 的 `mcp` 段描述:

```json
"mcp": {
  "config": [".cursor/mcp.json", "~/.cursor/mcp.json"],
  "format": "mcpServers-json",
  "server": { "command": "spk", "args": ["mcp"] }
}
```

### 5.3 C — Rules 注入(覆盖面最广的一招)

把当前 T0 packet 写进 agent 一定会读的指令文件:

```markdown
<!-- spk:begin -->
## SessionPack 当前状态(自动生成,勿手改)

<TO 档 packet 正文>

### 协作约定
- 做出技术/架构决定后,执行:`spk log decision "<内容>" --rationale "<理由>" --actor <agent>`
- 某方案失败、准备换路前,执行:`spk log attempt "<内容>" --result failed --why "<原因>" --actor <agent>`
- 发现需要大量搜索才确认的环境事实,执行:`spk log finding "<内容>" --actor <agent>`
<!-- spk:end -->
```

- 文件清单来自 manifest 的 `rules.files`
- `spk sync` 幂等刷新;**只替换标记块**
- 默认**项目级**,不写用户家目录
- 可以通过 `.spk/config.json` 的 `rules.enabled` / `rules.budget` 控制
- 触发时机:手动 `spk sync`,或 hook 里的 `stop`/`pre-compact`(可配置,默认关,避免频繁改文件触发编辑器 diff 噪音)

**这是唯一能让「没有 hook 的 agent」也获得完整入站上下文的办法**,务必优先做。

### 5.4 D — Transcript 摄取

```
spk ingest <id> [--since 2026-11-01] [--dry-run]
```

对每个 adapter 写一个 parser:`读该 agent 自己写的 session 文件 → 抽取 turns → 用规则提炼 attempts/decisions → 生成事件(actor = <agent>-ingest, capture_method = "import")`。

- 只做**追加**,按 (session_id, message_index) 去重,可重复运行
- 不追求语义完整,只抓:用户目标(首条 user message)、失败迹象(含 error/failed/失败 的 assistant 段落)、文件改动
- 这是「装之前的历史也能带过来」的能力,也是 hook 没触发时的补偿

### 5.5 豆包(电脑版)—— MCP 连接器 + 技能包(主通道)

> **勘误**:v0.2 初稿把豆包归入"只能扩展 + 粘贴",这个判断已过期。豆包电脑版(非网页版/手机版)已支持自定义 MCP 连接器,并有官方插件 SDK。豆包应作为一等公民接入。

**事实依据(实现前仍需回读官方文档确认)**:
- 入口:电脑客户端左侧栏「技能 · 连接器 · 伙伴」→「新建自定义连接器」
- 传输:**Streamable HTTP**(填本机 URL,如 `http://127.0.0.1:37421/mcp`,可加 `Authorization` 头)**和 STDIO**(server 名 + 命令 + 参数 + 环境变量)都支持
- 官方插件 SDK:`@doubao-dev/plugin-cli`(Node ≥ 22.13),`dbx init` / `dbx dev`,可打包 Skill + MCP 并发布到市场
- 豆包工作伙伴支持上传团队技能包、接入企业自建 MCP、连接本地设备使用本地文件

**关键认知:MCP 提供的是「工具」,不是「自动上下文」。** 模型不会主动去拿 packet,必须有人告诉它什么时候拿、什么时候写回。所以豆包这条链是**三条腿**:

```
① spk mcp  ←── 连接器 ──→  豆包电脑版
      ↑                          │
      │                          │ 模型调用 spk_get_packet / spk_log
      │                          ▼
② 技能包/指令:告诉模型「每轮结束前调用 spk_log 写回决策与失败」
      ↑
③ 浏览器扩展:DOM 监听兜底(网页版也能用,且防止模型偷懒不调用)
```

**连接器配置建议**:
- 传输优先 **STDIO**(无端口、无鉴权问题、进程随豆包生命周期):`command = /绝对路径/spk`, `args = ["mcp", "--stdio"]`
- GUI 子进程**不继承 shell PATH**,必须写绝对路径 —— 安装器要做 `which spk` 并把绝对路径写进配置
- 若用 HTTP:只绑 `127.0.0.1`,校验 `Origin`/`Host`,要求 Bearer token(与 §10 安全约束一致)
- 豆包云端任务访问不到本机 127.0.0.1,**只在本机会话里可用**

**技能包内容**(用 `@doubao-dev/plugin-cli` 打包,或直接在豆包"工作伙伴"里写指令):
- 开场:`调用 spk_get_packet 获取上一次会话状态,基于它继续`
- 收尾:输出 `spk-patch` **并**调用 `spk_apply_patch` 写回(两条路都留,防模型只做一半)
- 约束:`不要把「试过但不要重复」里的方案再试一遍`

**不要做的事**:不要暴露任意文件读写工具(`spk_read_file` / `spk_write_file`)。网页模型拿到本地文件写权限是明确的安全事故,packet 本身就是那个"memory 文件",足够了。

### 5.6 E — 浏览器扩展(实时拉取 + 网页版兜底)

覆盖:豆包网页版、ChatGPT、Kimi、元宝、Gemini Web、Claude Web。对豆包电脑版来说,扩展是**冗余通道**,不是主通道。

**实时导出怎么做到"实时"**:
- 豆包页面没有公开 API(fetch 会因 `X-Device-ID`/`X-Session-ID`/Cookie 校验返回 403/401),唯一可行路径是 Content Script
- `MutationObserver` 监听消息容器,`data-message-id` 去重,**等 `data-status="complete"` 再提取**(渐进式渲染,提前取会拿到半截)
- **虚拟滚动是大坑**:视口外的节点会被回收,历史消息需要模拟滚动(lazy load)才能补齐;实时新增的部分不受影响
- iframe 场景需要 `all_frames: true`;CSP 禁止 `eval`,不要走内联注入
- 提取后走 WebSocket 推到 `spk serve`(比每轮 HTTP 更省),写入 `turn.capture` / `attempt.add`

**双通道去重(必须实现)**:同一轮对话可能既被模型经 MCP 写回,又被扩展抓到。规则:
- `turn.capture` 事件带 `dedupe_key = sha256(role + text.slice(0,200) + session_id)`
- 写入前查同 key,存在则跳过;不同来源只记 `provenance.sources`,不重复建事件

**扩展只做两件事**:捕获 + 「一键复制交接提示词」(已有 `spk handoff --clip`)。**不做自动发送消息**(违反 ToS 且极脆弱),不做自动点"新对话"。

**已有先例可参考**:[ai-bridge](https://github.com/SoulChildTc/ai-bridge)(MCP + Chrome 扩展 + WebSocket)、`豆包多轮对话收藏`(MV3 + IndexedDB)。不要直接依赖,但可以借它们的 DOM 选择器和容错策略。

---

## 6. 里程碑与验收

### M2 — 通用 hook 层(2–3 天)
- 新增 `packages/hook`、`packages/adapters`;迁移 `claude-code/src/hook.ts`
- 修 §4 的三个基础问题(全局命令、resolve 向上查找、capture_method)
- **验收**:
  - [ ] `spk hook --agent claude-code --event session-start` 行为与迁移前完全一致(回归测试)
  - [ ] `npm i -g .` 后,在任意目录 `spk doctor` 通过
  - [ ] 在子目录运行 hook 也能找到 `.spk`(向上查找)
  - [ ] `spk adapters list` 能识别本机装了哪些 agent

### M3 — Codex CLI(0.5–1 天,ROI 最高)
- hooks 已 GA 且与 Claude Code 同构
- **验收**:
  - [ ] `spk adapters install codex` 写入 `~/.codex/hooks.json`(或 `.codex/hooks.json`),幂等,`--dry-run` 显示 diff
  - [ ] 新开 codex 会话首条消息前已注入 T0 packet
  - [ ] codex 里跑一条失败命令 → 出现 `attempt.add{failed}`
  - [ ] `spk adapters uninstall codex` 后配置文件还原(与安装前二进制一致)

### M4 — Gemini CLI + Cursor(2–3 天)
- **验收**(每个):
  - [ ] 配置文件结构符合官方 schema(`hooksConfig.enabled=true`、嵌套 matcher 数组)
  - [ ] Gemini stdout 是纯 JSON,不含任何日志
  - [ ] `spk adapters test gemini` 用假 stdin 走通三种事件
  - [ ] 在真实客户端里触发一次 `session-start` 注入 + 一次失败捕获

### M5 — MCP + Rules 注入(2–3 天)
- **验收**:
  - [ ] `spk mcp` 在 Claude Code / Cursor / Cline 中均可调用 `spk_get_packet`
  - [ ] `spk adapters install cline --scope project` 写入 `.clinerules` 的标记块
  - [ ] `spk sync` 连跑两次,第二次文件无变化(幂等)
  - [ ] 标记块外的手写内容在 sync 后原样保留
  - [ ] `spk adapters install --dry-run` 不产生任何写入

### M5.5 — 豆包连接器 + 技能包(1–2 天)
复用 M5 的 `spk mcp`,只多一个目标端。
- **验收**:
  - [ ] `spk adapters install doubao` 生成连接器配置(绝对路径,STDIO 优先)并打印粘贴指引
  - [ ] 在豆包电脑版「新建自定义连接器」中接上后,模型可调用 `spk_get_packet` 拿到当前 packet
  - [ ] 模型调用 `spk_log` / `spk_apply_patch` 后,本地事件文件立即新增(延迟 < 1s)
  - [ ] 技能包指令能让模型在**第一轮**就拉 packet(而不是等用户提醒)
  - [ ] `spk adapters doctor doubao` 能报告「连接器最近一次调用时间」
  - [ ] 切到豆包**网页版**时,`doctor` 明确提示"网页版不支持连接器,请用扩展通道"

### M6 — Transcript 摄取 + 浏览器(3–5 天)
- **验收**:
  - [ ] `spk ingest claude-code` 能导入安装前的历史会话,重复运行不重复计数
  - [ ] 扩展能从 ChatGPT / 豆包 页面提取 turns 并落到事件流
  - [ ] 交接往返仍然只依赖复制粘贴,不自动发送

### 总验收
在一台干净机器上,只用 `npm i -g sessionpack` + `spk adapters install <a> <b> <c>`,完成一次 **Claude Code → Codex → 豆包** 的三段接力,且第二个 agent 没有重复第一个的失败方案。

---

## 7. 排期建议(按 ROI)

| 顺序 | 内容 | 理由 |
|---|---|---|
| 1 | M2 通用 hook 层 | 不先修三个基础问题,后面全是补丁 |
| 2 | M3 Codex | 同构,半天见效,验证抽象是否正确 |
| 3 | M5-C Rules 注入 | 一次性解锁 Cline/Copilot/Windsurf/Aider 等一大票 |
| 4 | M5-B MCP | 解锁剩余 MCP 客户端 |
| 5 | **M5.5 豆包连接器** | 复用 MCP,1–2 天,直接覆盖中文用户最主要的网页/客户端入口 |
| 6 | M4 Gemini/Cursor | 用户量大但差异最多,放抽象稳定之后 |
| 7 | M6 摄取 + 浏览器 | 增益明显但不是主干;扩展同时是豆包的兜底通道 |

---

## 8. 风险与对策

| 风险 | 对策 |
|---|---|
| 各 agent 的 hook schema 变化快 | manifest 纯数据,改 json 不改代码;`spk adapters doctor` 检测 schema 漂移 |
| 写坏用户的全局配置 | 标记块 + 备份 + diff + `--dry-run`,四道闸 |
| hook 静默失效(不会报错) | `spk adapters doctor` 显示「最后一次事件写入时间」,超过 N 天告警 |
| MCP 工具不被主动调用 | 必须靠 instructions 注入,不能指望模型自觉 |
| 豆包连接器只在本机、且服务需常驻 | `spk adapters doctor` 提示「连接器离线」;提供 STDIO 模式避免端口/鉴权问题 |
| 豆包 DOM 虚拟滚动导致历史抓不全 | 实时新增不受影响;历史靠 `spk ingest` 或模拟滚动补齐,失败时明确提示 |
| 网页产品无法自动化 | 明确写进产品文档:**电脑版可自动,网页版是半自动**,不要许诺全自动 |
| 全局安装与项目版本冲突 | `spk doctor` 校验版本,并给出 `npx sessionpack@<ver>` 的兜底写法 |

---

## 9. 非目标

- ❌ 为每个 agent 写一套独立的 RFC/格式 —— 统一事件模型不变
- ❌ 自动操控网页发消息
- ❌ Windows 支持(v0.2 只做 macOS/Linux,路径处理再单独一轮)
- ❌ 云同步 / 账号
- ❌ 试图让既没有 MCP、也没有 shell 的纯对话产品自动回写 —— 做不到,只做 rules 注入
- ❌ 违背豆包等产品的 ToS 做自动化操作(自动发消息、自动点按钮、逆向私有接口)

---

## 10. 分发与打包(决定安装体验)

### 10.1 认知前提

豆包/客户端里能"安装"的只有**配置**,不是程序:
- 自定义连接器 = 指向一个 URL 或命令的配置,被指向的进程必须已经存在
- 市场插件 = Skill 指令 +(通常)托管好的远端 MCP 端点

所以 GitHub 下载发生在**用户电脑**,豆包里只是填路径或 URL。不要按"上传一个插件包就完事"设计。

### 10.2 三层分发

| 层 | 形式 | 适用 | 代价 |
|---|---|---|---|
| **A** | GitHub Release 单文件二进制(`bun build --compile` / Node SEA)+ `install.sh` + Homebrew tap | hook、MCP STDIO、CLI | 无运行时依赖,最佳 |
| **B** | npm 全局包 + Claude Code plugin marketplace | CLI 用户;Claude Code 已是 GitHub 直装 | 需 Node 20+ |
| **C** | 豆包市场插件(远端 MCP) | 应用内一键添加 | 必须托管服务、OAuth、多租户,**放弃 local-first** |

**建议**:A 为主,B 为辅,C 只在确有需求时做,且只做纯 Skill 包(不含服务端)。

### 10.3 硬约束:禁止用 npx 承载 hook 与 MCP

`npx` 冷启动 > 1s,超过 hook 的 280ms 预算会静默失效。

| 通道 | 可执行形式 |
|---|---|
| hook | 绝对路径二进制 |
| MCP STDIO | 绝对路径二进制(GUI 子进程不继承 PATH) |
| CLI 手动 | `npx -y sessionpack` 允许 |

因此 `spk adapters install` 必须解析出二进制的绝对路径再写进配置,而不是写 `spk`。

### 10.4 发布检查清单

- [ ] Release 附 sha256,`install.sh` 校验
- [ ] `spk --version` 与 manifest 的 `schema_version` 对齐,不兼容时拒绝写入配置
- [ ] 卸载脚本能干净移除 hook 配置与 rules 标记块
- [ ] 二进制包含 `--self-test`(跑一遍 hook 假 stdin),CI 每个平台都跑

---

## 11. 验证记录

### 2026-11-29 · DSH(Rules 通道)

**结论:Rules 注入链路有效,可作为 DSH 的主通道。**

已验证:
- DSH 在**零工具调用**的情况下,正确读出 `AGENTS.md` 中注入的 goal 与 T1 状态 → 说明注入内容不依赖模型调用任何工具
- 半自动回写:`decision` / `todo.done` / `phase.set` 通过 `spk log` 写入
- `spk sync` 幂等刷新 `spk:rules` 标记块,标记块外内容保留
- supersede 语义正确(D3 被 D5 取代,历史保留)
- 错误 workspace 下写入被 EPERM 拦截 → store 解析没有越界,安全属性成立

未覆盖(必须在下一轮补测):
- **attempts 仍然为 0** —— packet 最有价值的 section 没有被验证过。需要一个真实失败场景
- 出站自动化:DSH 不会自动捕获工具调用/失败,当前完全依赖模型自觉调用 `spk log`

**已知语义(正确,不要"修")**:`AGENTS.md` 中的块是注入快照,权威数据是事件流与 `packet.json`;需要最新状态时跑 `spk sync`。

**下一步建议(按 ROI)**:
1. **写操作后自动 sync** —— 现在 `spk log` 只做 `compileAndWrite`,AGENTS.md 要等手动 sync 才更新。在 CLI/MCP 的每个写命令后调用一次 rules 刷新(`.spk/config.json` 的 `rules.auto_sync`,默认开),把"可能落后"的窗口从"每次写入后"缩到"外部直接改 .spk 时"。
2. **给注入块加摘要标记** —— `<!-- spk:begin at=<ts> digest=<sha256 前 8 位> -->`,`spk doctor --rules` 比对当前 packet,直接报 stale,而不是靠人判断。
3. **DSH 出站三选一**(成本升序):
   - 包一层工具执行器(约 50 行):非零退出 → `attempt.add{failed}`,编辑 → `artifact.add`。不需要模型配合,ROI 最高
   - 接入 `spk mcp` 作为工具源:同时拿到 `get_packet`(入站)和 `log`(出站)
   - Cordis 插件:完整生命周期,最后做

> 注意:工具级 hook 捕获的是"发生了什么"(失败命令、改了哪些文件);**决策是语义信息**,任何 hook 都抓不到,只能靠模型主动写或事后挖掘。所以 DSH 即使加了执行器包装,decision 仍然是半自动 —— 这与 Claude Code 的表现一致,不是缺陷。

### 2026-11-29 · 后续实现

- `spk log` / `todo` / `resume` 与 MCP 写工具在写入后自动刷新已安装的 rules 块；`.spk/config.json` 的 `rules.auto_sync` 默认 `true`
- rules 默认使用 T1（budget 1000），因此决策和 attempts 会进入 `AGENTS.md`；旧块可继续幂等升级
- rules 标记升级为 `<!-- spk:rules:begin agent=<id> at=<ts> digest=<8hex> -->`
- `spk doctor --rules` 比较 marker digest 与当前 packet，输出 `fresh` / `stale`，stale 退出码 1
- 新增 `@spk/dsh-plugin`：观察 `tools/result`；Bash 非零退出写 `attempt.add{failed}`，编辑工具写 `artifact.add`；observer 不捕获 decision
- DSH 观察器已安装到本机 web profile；真实 `ls /definitely/not/here/sessionpack` 失败产生了 A1–A3，AGENTS T1 出现“试过但不要重复”，`doctor --rules` 为 fresh
- 新增 `spk log --capture-method`，DSH observer 的自动失败/编辑记录标记为 `hook`；A1–A4 是修复前的历史 `manual` 记录
- **跨 agent 验收通过**：新会话在零工具调用下读取 T1，正确列出 A1–A4，说明失败根因是 ENOENT，并明确拒绝重复 `ls` / `test -e`，提出换路径或换文件工具
- 观察到一次真实捕获缺口：DSH session 日志证明 `cat /definitely/not/here/sessionpack` 执行且 `exit code: 1`，但 observer 未写事件。按原始 ts 从 transcript 补录为 A5，`capture_method=import`。原因是运行中的 DSH 没有可靠热加载被替换的 observer 文件；更新 `node_modules/@spk/dsh-plugin` 后必须重启 DSH 才能验证新 `hook` 元数据
- 最终状态：5 decisions / 5 attempts / rules fresh（digest 与 packet 一致）

**验收中发现的两个缺陷（已于 2026-11-29 修复）**：

1. **多行 stderr 打断 Markdown 列表** —— 捕获端 `packages/hook/src/index.ts` 增加 `oneLine()`（折叠所有空白 + 截断 200 字符），渲染端 `packages/core/src/render.ts` 增加 `flat()` 作为第二道防线，覆盖所有可能多行的字段。修复后同一失败渲染为：
   ```markdown
   - A1 ✗ ls /definitely/not/here/sessionpack —— 失败原因: [stderr] ls: ...: No such file or directory (重复 3 次)
   ```
2. **attempts 没有去重** —— 编译期合并，规则如下（`packages/core/src/compile.ts`）：
   - 同 `result`，且 `what` 与 `why` 在归一化（NFKC + 去空白 + 小写）后**完全相同**
   - 事件时间距首次出现 ≤ **10 分钟**（`ATTEMPT_MERGE_WINDOW_MS`）
   - 合并时保留首条的 id/ts/what/why，递增可选字段 `repeats`，evidence 取并集
   - **只做完全匹配，不做相似度匹配** —— 相似但不同的命令不是重复，用 0.9 阈值会把"方案 20/方案 21"这类长串误合并（已被 `limits.test.ts` 抓到：30 条变 20 条）
   - 事件流仍保留每一条原始事件；`repeats` 仅在 >1 时写入，历史 golden 夹具不受影响

**observer 热更新的处理意见**：`node_modules/@spk/dsh-plugin` 被替换后运行中的 DSH 不重载，属于宿主行为，不应在协议层规避。做法是让 observer 在事件里带 `plugin_version`，`spk doctor` 比对当前安装版本与「最后一次事件里的版本」，不一致时输出「DSH 需重启」。用 transcript 补录 A5 是正确处置，但补录必须标 `capture_method=import` 并在文档说明原因（已做）。

---

## 12. 第一件要做的事

先做 M2 的 4.1–4.3 三个基础修复,**不要先写 Codex adapter**。这三条决定了后面 10 个 adapter 是各写一遍还是各写 20 行 json。
