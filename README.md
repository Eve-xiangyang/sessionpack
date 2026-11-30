# SessionPack

把一段 AI agent 会话编译成可移植的本地状态：目标、决策、失败尝试、环境事实、产出物和下一步。核心编译是确定性纯函数，不调用 LLM。

本仓库当前实现 **M0（core + CLI）、M1（Claude Code）、M2（统一 hook/manifest 层）、M3（Codex）、M5-B（MCP stdio）、M5-C（Rules 注入）和 M5.5（豆包连接器配置）**。Gemini/Cursor hook、Transcript 摄取、浏览器扩展、merge/export/serve 尚未实现。

## 环境与安装

需要 Node.js 20+ 和 pnpm 10。

```bash
git clone https://github.com/Eve-xiangyang/sessionpack.git
cd sessionpack
pnpm install
pnpm build
pnpm test
npm install -g .
spk doctor
```

`npm install -g .` 只安装单文件 `dist/spk.js` 和内置 manifests，不依赖 workspace 路径。若 npm 全局目录没有写入权限，使用 `npm pack` 后按团队策略安装。

本机若没有 pnpm，可把上述 `pnpm` 换成 `npx --yes pnpm@10.28.2`。

## M2/M3：统一接入层

```bash
spk adapters list
spk adapters test claude-code --event session-start --cwd /path/to/project
spk adapters install codex --scope project --dry-run
spk adapters install codex --scope user
spk adapters doctor codex
spk adapters uninstall codex --scope user
```

- `SessionStore.resolve` 会从任意子目录向上寻找 `.spk/`，并在没有 `cwd` 时使用 `SPK_ROOT`。
- 新事件会在 `session_ref.capture_method` 中显式记录入口；旧夹具通过兼容注册表保持原输出。
- `spk hook --agent <id> --event <canonical>` 是唯一 hook 入口，内部 280ms 超时、异常退出 0。
- 安装器只改带 `_spk` marker 的条目；写入前备份、打印 diff、支持 `--dry-run`，卸载不删除无关 hooks。
- 新增同构 agent 只需新增 `packages/adapters/manifests/<id>.json` 并重新打包。

**Codex 状态**：manifest、配置安装、卸载和假 stdin hook 测试已通过；本机没有 Codex CLI，且当前网络无法读取官方 hook schema，因此尚未做真实 Codex 会话验收。写入真实 `~/.codex/hooks.json` 前应先运行 `--dry-run` 并核对 Codex 当前官方文档。`--scope user` 会写用户全局文件，默认建议用 `--scope project` 试点。

## 单文件二进制与发布

A 层分发用于 hook、MCP STDIO 和 CLI，不需要 Node。构建当前平台：

```bash
pnpm build:binary
dist/spk-macos-arm64 --version
dist/spk-macos-arm64 --self-test
```

GitHub Actions 在 tag `v*` 或手动触发时构建 macOS arm64/x64、Linux x64、Windows x64，并上传同名 `.sha256`。`scripts/install.sh` 需要：

```bash
curl -fsSL https://github.com/<owner>/sessionpack/releases/latest/download/install.sh \
  | SESSIONPACK_REPO=<owner>/sessionpack sh
```

Homebrew 模板在 `packaging/homebrew/sessionpack.rb.tmpl`，发布时填入版本和 sha256。

**运行时禁止用 npx**：hook 和 MCP STDIO 必须写二进制绝对路径。安装 hooks 时 `spk adapters install` 会解析并写入绝对路径；MCP 客户端配置同样使用绝对路径。

## 豆包电脑版：MCP 连接器

```bash
spk adapters install doubao
```

该命令不写豆包配置，只打印可直接粘贴的 STDIO 配置：

- `command` 是绝对路径
- `args` 为 `mcp --stdio`
- `env.SPK_ROOT` 指向当前工作区

豆包电脑版新建“自定义连接器”后填写命令与参数。第一轮提示模型先调用 `spk_get_packet`。网页版/手机版没有本机 MCP 连接器，只能使用扩展或手工交接。

手动接入任意 MCP 客户端：

```bash
/absolute/path/to/spk mcp --stdio
```

MCP 工具：`spk_get_packet`、`spk_log`、`spk_decide`、`spk_attempt`、`spk_list_packets`、`spk_apply_patch`；资源 `spk://current`；Prompt `resume-session`。

## DeepSeek Harness（Rules 通道）

DSH 使用 Cordis profile，不是 Claude Code hook。本版通过它自动读取的 `AGENTS.md` 注入 T0：

```bash
cd /path/to/project
spk adapters install deepseek-harness --scope project
dsh web
```

必须从目标工作区启动 `dsh web`，并在已打开的 DSH 中新建会话，才会重新读取 `AGENTS.md`。规则块使用 T1（budget 1000），因此包含决策和“试过但不要重复”；写操作后默认自动刷新。

`.spk/config.json` 可控制：

```json
{ "rules": { "auto_sync": true, "budget": 1000 } }
```

检查注入块是否落后：

```bash
spk doctor --rules
```

### DSH 工具观察器

本地开发可用 `packages/dsh` 观察 `tools/result`：Bash 非零退出写入 `attempt.add{failed}`，编辑工具写入 `artifact.add`。在 web profile 的 `cordis.patch.yml` 中插入：

```yaml
- insert:
    - id: sessionpack-observer
      name: "@spk/dsh-plugin"
      config:
        workspace: /absolute/workspace
        spk: /absolute/path/to/spk
        actor: deepseek-harness
```

插件只捕获“发生了什么”；决策仍是语义信息，需要模型主动调用 `spk log decision`。这是与 Claude Code 一致的边界，不是待办缺陷。卸载：

```bash
spk adapters uninstall deepseek-harness
```

## M0：编译黄金夹具

```bash
SPK="node $PWD/packages/cli/dist/src/index.js"
FIXTURE="$PWD/packages/core/test/fixtures/m0-basic"

$SPK validate -C "$FIXTURE/input"
$SPK compile -C "$FIXTURE/input" --budget 300  --out /tmp/spk.t0.md
$SPK compile -C "$FIXTURE/input" --budget 1000 --out /tmp/spk.t1.md
$SPK compile -C "$FIXTURE/input" --budget 2000 --out /tmp/spk.t2.md

diff -u "$FIXTURE/expected/packet.t0.md" /tmp/spk.t0.md
diff -u "$FIXTURE/expected/packet.t1.md" /tmp/spk.t1.md
diff -u "$FIXTURE/expected/packet.t2.md" /tmp/spk.t2.md
```

编译器保证：

- 事件按 `(ts,id)` 归并，结果与分片行顺序无关；
- 决策去重发生在自动编号之前；
- 显式 ID 保留，不占自动序号；
- attempts 按 failed → partial → succeeded 渲染，但编号仍按时间序；
- 三档渲染、token 估算、超预算降档和 RFC 8785/JCS 内容摘要；
- 同样输入重复编译结果一致。

## v0.3：.spkb 导出与导入

```bash
spk export [--out snapshot.spkb] [--since 2026-11-29T00:00:00.000Z] [--no-redact]
spk import snapshot.spkb [--dry-run] [--into current|new]
```

- 包是确定性 tar.gz；同一输入两次导出字节一致
- `bundle.json` 记录每个文件的 SHA-256
- 默认强制脱敏，`--no-redact` 才会保留原文
- 导入按事件 ID 去重；重复导入返回 `imported=0`
- `--dry-run` 不创建事件或 packet
- `--into new` 在当前工作区创建新 packet 后导入

`merge` 尚未实现，本轮只交付 M1 的 export/import。

## 工作区使用

```bash
SPK="node $PWD/packages/cli/dist/src/index.js"

$SPK init --dir /path/to/project
$SPK -C /path/to/project log goal "完成 M0"
$SPK -C /path/to/project log decision "核心编译不调用 LLM" --rationale "需要可复现"
$SPK -C /path/to/project log attempt "使用某 native 库" --result failed --why "CI 安装失败"
$SPK -C /path/to/project show
$SPK -C /path/to/project handoff --out /tmp/handoff.md
$SPK -C /path/to/project resume --patch /tmp/reply.md --actor doubao
```

`.spk/` 自动加入 Git 忽略。事件只追加，不直接修改 JSONL。`handoff` 会脱敏常见密钥和本机用户名路径。

## M1：Claude Code 插件

必须先 `npm install -g .` 并确认 `spk` 在 PATH，因为插件 hooks 统一调用 `spk hook`。然后：

```text
/plugin marketplace add /path/to/sessionpack
/plugin install sessionpack@sessionpack-local
```

插件包括：

- `SessionStart`：注入 T0 packet；
- `PostToolUse`：统一 `post-tool` 入口，区分编辑和 shell；
- `Stop`、`PreCompact`、`SessionEnd`：确定性重编译；
- `/spk:init`、`/spk:decide`、`/spk:tried`、`/spk:status`、`/spk:handoff`、`/spk:resume`。

## 目录

```text
packages/core         schema、编译、渲染、存储、patch、脱敏
packages/adapters     manifest 注册表、安装器、探测器
packages/hook         规范化 hook 处理器
packages/cli          spk 命令
packages/claude-code  Claude manifest、slash commands、skill
docs/schema           v0.1 JSON Schema 副本
examples              编译器生成的示例
```

权威编译语义以 `packages/core/test/fixtures/m0-basic/README.md` 为准。

## 尚未实测的边界

- 尚未在真实新 Claude Code 进程中完成插件安装、`/compact` 和全局 `npm i -g` 端到端验收；
- Codex 配置 schema 缺少当前官方文档可核验性，只完成本地安装/卸载/hook 测试；
- 未实现浏览器扩展、Transcript 摄取、Gemini/Cursor hook、merge/export/serve；
- 超过 30 条失败 attempts 时会明确报错，避免静默违反“失败项免淘汰”和 packet 上限。
