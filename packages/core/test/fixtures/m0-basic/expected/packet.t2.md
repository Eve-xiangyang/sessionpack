# Session Packet · 给 SessionPack 实现 M0 核心编译链
<!-- spk:packet id=01M8K8KEGG5TFVWVS32Z48NRC6 v=0.1 budget=2000 -->

## 目标
- 给 SessionPack 实现 M0 核心编译链
- 验收: events→packet 幂等; budget 400 不超 480 token
- 约束: 核心路径零 LLM; 不引入 native 依赖

## 当前状态
- 阶段: implementing · 焦点: 写 compile.ts 的截断逻辑

## 已定的决策
- D2 核心编译不调用 LLM —— 要可复现、能跑快照测试
- D3 改用单包 + 内部目录结构 —— 只有 5 个模块,workspace 配置成本高于收益
- D4 packet.md 用 HTML 注释做机器锚点 —— 渲染与解析共用一套标记
- ~~D1 用 pnpm workspace 组织 monorepo~~ —— 已被 D3 取代

## 试过但不要重复
- A1 ✗ 用 tiktoken 精确估算 token —— 失败原因: 需要 native 编译,CI 装不上
- A2 ✗ 用 wrangler 做本机转发 —— 失败原因: 需要 Cloudflare 账号登录
- A4 ✗ 直接用 CoBridge 的 .cobridge/AI_CONTEXT.md 格式 —— 失败原因: 只存最后一份上下文,没有决策和失败记录
- A3 ✓ 用 node:crypto 的 sha256 代替 blake3 —— 已完成(避免 native 依赖),不要重做

## 环境事实(别再去查)
- F1 Claude Code hooks 的 stdin JSON 包含 transcript_path、session_id、cwd
- F-env Node 版本要求 20+,CI 用 22(低置信)

## 产出物
- src/compile.ts — 核心编译入口

## 下一步
- [ ] T2 写 M0 snapshot 测试
- [x] T1 实现 compile.ts

## 未决
- 被截断淘汰的决策,要不要在 md 里留一行提示?

<!-- spk:end -->
