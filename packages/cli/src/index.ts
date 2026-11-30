import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { expandPatch, exportBundle, importBundleFile, parsePatchText, PatchInputError, redactText, SessionStore, sha256, type EventSpec, type Packet } from "@spk/core";
import {
  autoSyncRules,
  CANONICAL_EVENTS,
  commandExists,
  configPathFor,
  detectAdapters,
  getManifest,
  inspectRules,
  installHooks,
  loadCustomManifest,
  loadManifests,
  manifestDirectory,
  mcpConnectorConfig,
  renderConnectorInstructions,
  resolveSpkExecutable,
  syncRules,
  uninstallHooks,
  uninstallRules,
  type CanonicalEvent,
} from "@spk/adapters";
import { runCanonicalHook } from "@spk/hook";
import { runMcpServer } from "@spk/mcp";
import { handoffText } from "./handoff.js";

function integer(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`无效数字：${value}`);
  return parsed;
}
function store(program: Command): SessionStore { return SessionStore.resolve(program.opts().directory); }
function autoRefreshRules(cwd: string): void {
  try { autoSyncRules(cwd); }
  catch (error) { process.stderr.write(`spk: rules auto-sync 跳过：${error instanceof Error ? error.message : String(error)}\n`); }
}
function save(path: string | undefined, content: string): void {
  if (!path) return;
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}
function clipboard(content: string, paste = false): string {
  if (process.platform !== "darwin") throw new Error("当前剪贴板集成仅支持 macOS；请使用 --file/--out");
  if (paste) return execFileSync("pbpaste", { encoding: "utf8" });
  const result = spawnSync("pbcopy", { input: content, encoding: "utf8" });
  if (result.status !== 0) throw new Error("pbcopy 失败");
  return content;
}
async function readStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

export function createProgram(): Command {
  const program = new Command();
  program.name("spk").description("Local-first portable session state").version("0.2.0")
    .option("-C, --directory <path>", "packet 目录或工作区；默认从 cwd 向上查找")
    .option("--json", "机器可读输出", false);

  program.command("init").description("初始化工作区").option("--dir <path>", "工作区目录", process.cwd()).option("--name <name>")
    .action((options) => {
      const created = SessionStore.initialize(options.dir, options.name);
      process.stdout.write(`${program.opts().json ? JSON.stringify({ packet_id: created.packetId(), path: created.packetDir }) : `已初始化：${created.packetDir}`}\n`);
    });

  program.command("new").description("新建 packet").option("--goal <text>")
    .action((options) => {
      const created = SessionStore.create(program.opts().directory ?? process.cwd(), options.goal);
      if (options.goal) created.compileAndWrite();
      process.stdout.write(`${program.opts().json ? JSON.stringify({ packet_id: created.packetId() }) : created.packetId()}\n`);
    });

  program.command("log").description("追加事件").argument("<type>", "decision/attempt/finding/artifact/note/question/goal/phase/focus").argument("<text>")
    .option("--rationale <text>").option("--why <text>").option("--result <result>", "failed/succeeded/partial", "failed")
    .option("--source <text>").option("--confidence <confidence>", "high/low", "high").option("--supersedes <id>")
    .option("--kind <kind>", "artifact kind", "file").option("--capture-method <method>", "hook/mcp/extension/manual/import", "manual")
    .option("--actor <name>", "事件 actor", "manual").option("--now <timestamp>")
    .action((type, text, options) => {
      let spec: EventSpec;
      if (type === "decision") spec = { type: "decision.add", data: { statement: text, rationale: options.rationale ?? "", ...(options.supersedes ? { supersedes: options.supersedes } : {}) } };
      else if (type === "attempt") spec = { type: "attempt.add", data: { what: text, why: options.why ?? "", result: options.result } };
      else if (type === "finding") spec = { type: "finding.add", data: { statement: text, source: options.source ?? "", confidence: options.confidence } };
      else if (type === "artifact") spec = { type: "artifact.add", data: { kind: options.kind, ref: text, note: options.rationale ?? "" } };
      else if (type === "note") spec = { type: "note", data: { text } };
      else if (type === "question") spec = { type: "question.add", data: { text } };
      else if (type === "goal") spec = { type: "goal.set", data: { goal: text } };
      else if (type === "phase") spec = { type: "phase.set", data: { phase: text } };
      else if (type === "focus") spec = { type: "focus.set", data: { text } };
      else throw new Error(`不支持的 log type：${type}`);
      const current = store(program);
      current.appendMany(options.actor, [spec], { now: options.now, captureMethod: options.captureMethod });
      const result = current.compileAndWrite();
      autoRefreshRules(program.opts().directory ?? process.cwd());
      process.stdout.write(`${program.opts().json ? JSON.stringify({ packet_id: result.packet.id }) : `已记录 ${type}\n`}`);
    });

  const todo = program.command("todo").description("管理下一步");
  todo.command("add").argument("<text>").option("--owner <owner>", "agent/human", "agent")
    .action((text, options) => { const current = store(program); current.appendMany("manual", [{ type: "todo.add", data: { text, owner: options.owner } }]); current.compileAndWrite(); autoRefreshRules(program.opts().directory ?? process.cwd()); process.stdout.write("已添加 todo\n"); });
  todo.command("done").argument("<id>")
    .action((id) => { const current = store(program); current.appendMany("manual", [{ type: "todo.done", data: { id } }]); current.compileAndWrite(); autoRefreshRules(program.opts().directory ?? process.cwd()); process.stdout.write(`已完成 ${id}\n`); });

  program.command("compile").description("确定性编译 packet").option("--budget <tokens>", "预算", integer, 1000)
    .option("--tier <tier>", "T0/T1/T2").option("--format <format>", "md/json", "md").option("--out <path>")
    .action((options) => {
      const result = store(program).compileAndWrite({ budget: options.budget, tier: options.tier });
      for (const warning of result.warnings) process.stderr.write(`spk: ${warning}\n`);
      const content = options.format === "json" ? `${JSON.stringify(result.packet, null, 2)}\n` : result.markdown;
      save(options.out, content);
      if (!options.out) process.stdout.write(content);
    });

  program.command("show").description("显示当前 packet").option("--budget <tokens>", "预算", integer, 1000).option("--diff").option("--all", "显示归档项")
    .action((options) => {
      const current = store(program);
      const previousPath = resolve(current.packetDir, "packet.json");
      const previous = options.diff && existsSync(previousPath) ? JSON.parse(readFileSync(previousPath, "utf8")) as Packet : undefined;
      const result = current.compileAndWrite({ budget: options.budget });
      const stale = current.events().some((event) => event.type === "patch.apply" && event.data.stale);
      if (stale) process.stderr.write("⚠ 基于过期 packet 的 patch 已应用\n");
      if (previous) {
        const oldIds = new Set(previous.decisions.map((item) => item.id));
        const added = result.packet.decisions.filter((item) => !oldIds.has(item.id));
        if (added.length) process.stdout.write(`新增决策：${added.map((item) => item.id).join(", ")}\n`);
      }
      process.stdout.write(result.markdown);
      if (options.all) process.stdout.write(`\n## 归档\n\n\`\`\`json\n${JSON.stringify(result.packet.archive, null, 2)}\n\`\`\`\n`);
    });

  program.command("status").description("一行状态").action(() => {
    const result = store(program).compile({ budget: 300 });
    const pending = result.packet.state.next_actions.filter((item) => item.status !== "done").length;
    process.stdout.write(`${result.packet.id} ${result.packet.state.phase} · ${pending} next · ${result.packet.decisions.length} decisions · ${result.packet.attempts.length} attempts\n`);
  });

  program.command("handoff").description("生成网页模型交接提示词").option("--budget <tokens>", "预算", integer, 1000)
    .option("--out <path>").option("--clip", "复制到剪贴板")
    .action((options) => {
      const result = store(program).compile({ budget: options.budget });
      const redacted = redactText(result.markdown);
      const content = handoffText(redacted.text, result.packet, result.tier);
      if (redacted.count) process.stderr.write(`已脱敏 ${redacted.count} 处\n`);
      save(options.out, content);
      if (options.clip) clipboard(content);
      if (!options.out && !options.clip) process.stdout.write(content);
    });

  program.command("resume").description("应用网页模型 spk-patch").option("--patch <path>", "patch JSON/Markdown 文件")
    .option("--file <path>", "--patch 的别名").option("--from-clip").option("--actor <name>", "来源 actor", "manual")
    .option("--now <timestamp>", "可复现事件时间")
    .action((options) => {
      const path = options.patch ?? options.file;
      if (!path && !options.fromClip) throw new Error("请提供 --patch、--file 或 --from-clip");
      const source = options.fromClip ? clipboard("", true) : readFileSync(resolve(path), "utf8");
      const patch = parsePatchText(source);
      const current = store(program);
      const specs = expandPatch(patch, current.packetId());
      const events = current.appendMany(options.actor, specs, { now: options.now });
      current.compileAndWrite();
      autoRefreshRules(program.opts().directory ?? process.cwd());
      const output = { applied: events.length, stale: patch.base !== current.packetId(), packet_id: current.packetId() };
      process.stdout.write(program.opts().json ? `${JSON.stringify(output)}\n` : `已应用 ${events.length} 条事件${output.stale ? "（stale）" : ""}\n`);
    });

  program.command("export").description("导出确定性 .spkb 会话包")
    .option("--out <path>", "输出文件").option("--since <ts>", "只导出该 ISO 时间之后的事件")
    .option("--no-redact", "关闭默认脱敏（不推荐）")
    .action((options) => {
      const current = store(program);
      const result = exportBundle(current, { since: options.since, redact: options.redact });
      const target = resolve(options.out ?? join(program.opts().directory ?? process.cwd(), result.filename));
      writeFileSync(target, result.buffer, { mode: 0o600 });
      const output = {
        path: target,
        packet_id: result.metadata.packet_id,
        events: result.metadata.counts.events,
        decisions: result.metadata.counts.decisions,
        attempts: result.metadata.counts.attempts,
        redacted: result.metadata.redacted,
        sha256: sha256(result.buffer),
      };
      process.stdout.write(program.opts().json ? `${JSON.stringify(output)}\n` : `已导出：${target}\n事件 ${output.events} · 决策 ${output.decisions} · 尝试 ${output.attempts} · 脱敏 ${output.redacted}\n`);
    });

  program.command("import").description("导入 .spkb 会话包").argument("<file>")
    .option("--dry-run", "只打印摘要，不写事件").option("--into <mode>", "current|new", "current")
    .action((file: string, options) => {
      if (!["current", "new"].includes(options.into)) throw new Error("--into 只能是 current 或 new");
      const result = importBundleFile(resolve(file), store(program), { dryRun: options.dryRun, into: options.into });
      if (!options.dryRun) autoRefreshRules(program.opts().directory ?? process.cwd());
      process.stdout.write(program.opts().json
        ? `${JSON.stringify(result)}\n`
        : `${result.dry_run ? "将导入" : "已导入"} ${result.imported} 条，跳过 ${result.skipped} 条，packet=${result.packet_id}\n`);
    });

  program.command("hook").description("统一 hook 入口（失败不阻塞宿主）")
    .requiredOption("--agent <id>", "adapter id").requiredOption("--event <event>", CANONICAL_EVENTS.join("|"))
    .action(async (options) => {
      const timer = setTimeout(() => { process.stderr.write("spk hook: 280ms timeout，已跳过\n"); process.exit(0); }, 280);
      try {
        if (!CANONICAL_EVENTS.includes(options.event as CanonicalEvent)) throw new Error(`未知 canonical event：${options.event}`);
        const manifest = getManifest(options.agent);
        const raw = JSON.parse(await readStdin()) as unknown;
        const result = runCanonicalHook(options.event as CanonicalEvent, raw, manifest, { rawEvent: (raw as {hook_event_name?:string})?.hook_event_name });
        if (result.output) process.stdout.write(result.output);
      } catch (error) {
        process.stderr.write(`spk hook ignored: ${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        clearTimeout(timer);
        process.exitCode = 0;
      }
    });

  program.command("mcp").description("启动 MCP stdio server（stdout 仅用于 JSON-RPC）")
    .option("--stdio", "使用 STDIO 传输", true).option("--cwd <path>", "SessionPack 工作区")
    .action(async (options) => {
      if (!options.stdio) throw new Error("当前仅支持 --stdio；HTTP 模式不在 local-first v0.2 范围内");
      await runMcpServer(options.cwd);
    });

  const adapters = program.command("adapters").description("管理和诊断 agent 接入");
  adapters.command("list").description("列出已知和检测到的 agent")
    .action(() => {
      const rows = detectAdapters(program.opts().directory ?? process.cwd()).map((row) => ({
        id: row.manifest.id, name: row.manifest.name, detected: row.detected, channel: row.mainChannel,
        bins: row.bins, config_dirs: row.configDirs, rules_files: row.rulesFiles,
      }));
      if (program.opts().json) process.stdout.write(`${JSON.stringify(rows)}\n`);
      else for (const row of rows) process.stdout.write(`${row.detected ? "✓" : "·"} ${row.id.padEnd(14)} ${row.channel}  ${row.name}\n`);
    });
  adapters.command("install").description("安装 hook 配置").argument("<ids...>")
    .option("--scope <scope>", "project|user", "project").option("--dry-run", "只显示 diff，不写入")
    .option("--config <path>", "覆盖配置文件路径").option("--now <timestamp>", "可复现备份时间")
    .action((ids: string[], options) => {
      for (const id of ids) {
        const manifest = getManifest(id);
        const cwd = program.opts().directory ?? process.cwd();
        if (!manifest.hooks && manifest.rules) {
          for (const result of syncRules(manifest, { cwd, dryRun: options.dryRun })) {
            if (result.diff) process.stdout.write(result.diff);
            if (program.opts().json) process.stdout.write(`${JSON.stringify({ id, changed: result.changed, wrote: result.wrote, path: result.path })}\n`);
            else process.stdout.write(`${result.wrote ? "已写入" : result.changed ? "dry-run" : "无变化"}：${result.path}\n`);
          }
          continue;
        }
        if (!manifest.hooks && manifest.mcp) {
          const connector = mcpConnectorConfig(manifest, cwd);
          if (connector.command.endsWith(".js")) {
            process.stderr.write("警告：当前解析到 npm JS 启动器。GUI MCP 客户端不继承 PATH，正式使用请下载单文件二进制并通过 SPK_EXECUTABLE 指定。\n");
          }
          process.stdout.write(program.opts().json ? `${JSON.stringify(connector)}\n` : renderConnectorInstructions(manifest, connector));
          continue;
        }
        const executable = resolveSpkExecutable();
        if (executable.endsWith(".js")) process.stderr.write("警告：hook 指向 npm JS 启动器，不满足 280ms 预算；发布环境请改用单文件二进制。\n");
        const result = installHooks(manifest, {
          scope: options.scope, cwd, dryRun: options.dryRun,
          configPath: options.config, now: options.now,
          executable,
        });
        if (result.diff) process.stdout.write(result.diff);
        if (program.opts().json) process.stdout.write(`${JSON.stringify({ id, changed: result.changed, wrote: result.wrote, path: result.path })}\n`);
        else process.stdout.write(`${result.wrote ? "已写入" : result.changed ? "dry-run" : "无变化"}：${result.path}\n`);
      }
    });
  adapters.command("uninstall").description("移除 hook 配置").argument("<ids...>")
    .option("--scope <scope>", "project|user", "project").option("--dry-run", "只显示 diff")
    .option("--config <path>", "覆盖配置文件路径").option("--now <timestamp>", "可复现备份时间")
    .action((ids: string[], options) => {
      for (const id of ids) {
        const manifest = getManifest(id);
        const cwd = program.opts().directory ?? process.cwd();
        if (!manifest.hooks && manifest.rules) {
          for (const result of uninstallRules(manifest, { cwd, dryRun: options.dryRun })) {
            if (result.diff) process.stdout.write(result.diff);
            process.stdout.write(`${result.wrote ? "已移除" : result.changed ? "dry-run" : "无变化"}：${result.path}\n`);
          }
          continue;
        }
        if (!manifest.hooks && manifest.mcp) {
          process.stdout.write(`豆包连接器由客户端管理：请在豆包电脑版中删除 sessionpack 连接器。\n`);
          continue;
        }
        const result = uninstallHooks(manifest, {
          scope: options.scope, cwd, dryRun: options.dryRun,
          configPath: options.config, now: options.now,
        });
        if (result.diff) process.stdout.write(result.diff);
        process.stdout.write(`${result.wrote ? "已移除" : result.changed ? "dry-run" : "无变化"}：${result.path}\n`);
      }
    });
  adapters.command("doctor").description("检查 adapter 安装和 PATH").argument("[id]")
    .action((id?: string) => {
      const manifests = id ? [getManifest(id)] : detectAdapters(program.opts().directory ?? process.cwd()).map((row) => row.manifest);
      const spkOnPath = commandExists("spk");
      let lastEvent: string | null = null;
      let lastMcpEvent: string | null = null;
      try {
        const events = SessionStore.resolve(program.opts().directory).events();
        lastEvent = events.map((event) => event.ts).sort().at(-1) ?? null;
        lastMcpEvent = events.filter((event) => event.session_ref?.capture_method === "mcp").map((event) => event.ts).sort().at(-1) ?? null;
      } catch { /* no store is reported below */ }
      for (const manifest of manifests) {
        const scopes = manifest.hooks ? ["project", "user"].map((scope) => {
          try { return `${scope}=${configPathFor(manifest, { scope: scope as "project" | "user", cwd: program.opts().directory ?? process.cwd() })}`; }
          catch { return `${scope}=unsupported`; }
        }) : [];
        const mcp = manifest.mcp ? ` mcp=stdio last_mcp_event=${lastMcpEvent ?? "none"}` : "";
        process.stdout.write(`${manifest.id}: spk=${spkOnPath ? "ok" : "missing"} last_event=${lastEvent ?? "none"}${mcp}${scopes.length ? ` ${scopes.join(" ")}` : ""}\n`);
      }
      if (!spkOnPath) process.stderr.write("spk 不在 PATH，hooks 将无法执行\n");
    });
  adapters.command("test").description("用假 stdin 验证 adapter hook").argument("<id>")
    .option("--event <event>", CANONICAL_EVENTS.join("|"), "session-start").option("--cwd <path>")
    .option("--tool <name>", "工具名", "shell").option("--exit-code <code>", "退出码", "1")
    .action((id: string, options) => {
      const manifest = getManifest(id);
      if (!manifest.hooks && manifest.rules) {
        const results = syncRules(manifest, { cwd: options.cwd ?? process.cwd(), dryRun: true });
        process.stdout.write(results.map((result) => result.diff || `无变化：${result.path}\n`).join(""));
        return;
      }
      if (!manifest.hooks && manifest.mcp) {
        const connector = mcpConnectorConfig(manifest, options.cwd ?? process.cwd());
        process.stdout.write(`${JSON.stringify({ transport: "stdio", command: connector.command, args: connector.args, note: "使用 MCP 客户端连接后调用 spk_get_packet" })}\n`);
        return;
      }
      if (!CANONICAL_EVENTS.includes(options.event as CanonicalEvent)) throw new Error(`未知 canonical event：${options.event}`);
      const raw = {
        hook_event_name: options.event, cwd: options.cwd ?? process.cwd(), session_id: "spk-adapter-test",
        tool_name: options.tool, tool_input: { command: "false", file_path: "src/spk-test.ts" },
        tool_response: { exit_code: Number.parseInt(options.exitCode, 10), stderr: "test failure" },
      };
      const result = runCanonicalHook(options.event as CanonicalEvent, raw, getManifest(id), { rawEvent: options.event });
      process.stdout.write(result.output || `${JSON.stringify({ stored: result.stored })}\n`);
    });
  adapters.command("add").description("校验第三方 manifest").option("--custom <path>", "manifest JSON 路径")
    .action((options) => {
      if (!options.custom) throw new Error("请提供 --custom <path>");
      const manifest = loadCustomManifest(options.custom);
      process.stdout.write(`${JSON.stringify({ id: manifest.id, name: manifest.name, hooks: Boolean(manifest.hooks) })}\n`);
    });

  program.command("sync").description("刷新 rules 注入块")
    .option("--agent <id>", "只刷新指定 adapter").option("--budget <tokens>", "规则块预算", integer, 1000).option("--dry-run")
    .action((options) => {
      const manifests = options.agent ? [getManifest(options.agent)] : loadManifests().filter((manifest) => manifest.rules);
      for (const manifest of manifests) {
        if (!manifest.rules) continue;
        for (const result of syncRules(manifest, { cwd: program.opts().directory ?? process.cwd(), budget: options.budget, dryRun: options.dryRun })) {
          if (result.diff) process.stdout.write(result.diff);
          process.stdout.write(`${result.wrote ? "已刷新" : result.changed ? "dry-run" : "无变化"}：${result.path}\n`);
        }
      }
    });

  program.command("doctor").description("检查全局分发、manifest 与 store").option("--rules", "检查 rules 注入块是否 stale")
    .action((options) => {
      if (options.rules) {
        const states = inspectRules(program.opts().directory ?? process.cwd());
        if (!states.length) process.stdout.write("rules=none\n");
        for (const state of states) {
          process.stdout.write(`rules=${state.stale ? "stale" : "fresh"} agent=${state.agent || "unknown"} at=${state.at || "unknown"} digest=${state.digest || "none"} current=${state.currentDigest} path=${state.path}\n`);
        }
        if (states.some((state) => state.stale)) process.exitCode = 1;
        return;
      }
      const spkOnPath = commandExists("spk");
      let storeStatus = "missing";
      try { storeStatus = SessionStore.resolve(program.opts().directory).packetDir; } catch { /* reported below */ }
      process.stdout.write(`spk=${spkOnPath ? "ok" : "missing"} node=${process.version} manifests=${manifestDirectory()} store=${storeStatus}\n`);
      if (!spkOnPath) process.stderr.write("把 spk 加入 PATH：npm i -g sessionpack\n");
    });

  program.command("validate").description("schema + 哈希链 + 幂等校验").argument("[file]", "保留给未来单文件校验")
    .action(() => { const result = store(program).validate(); process.stdout.write(`${JSON.stringify(result)}\n`); });
  return program;
}

export async function runSelfTest(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), "spk-self-test-"));
  try {
    const store = SessionStore.initialize(temp);
    store.appendMany("manual", [{ type: "goal.set", data: { goal: "SessionPack self-test" } }]);
    const isBunRuntime = "Bun" in globalThis;
    const prefix = isBunRuntime ? [] : [fileURLToPath(import.meta.url)];
    const hook = spawnSync(process.execPath, [...prefix, "hook", "--agent", "codex", "--event", "session-start"], {
      input: JSON.stringify({ hook_event_name: "SessionStart", cwd: temp, session_id: "self-test" }),
      encoding: "utf8",
      timeout: 2_000,
    });
    if (hook.status !== 0) throw new Error(`hook exit ${hook.status}: ${hook.stderr}`);
    const envelope = JSON.parse(hook.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
    if (!envelope.hookSpecificOutput?.additionalContext?.includes("SessionPack self-test")) throw new Error("hook context missing self-test goal");
    const manifests = loadManifests();
    if (!manifests.some((manifest) => manifest.id === "codex") || !manifests.some((manifest) => manifest.id === "doubao")) throw new Error("embedded manifests incomplete");
    process.stdout.write(`${JSON.stringify({ ok: true, version: "0.2.0", platform: process.platform, arch: process.arch, manifests: manifests.length })}\n`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  if (argv.slice(2).includes("--self-test")) {
    await runSelfTest();
    return;
  }
  await createProgram().parseAsync(argv);
}

function isEntrypoint(): boolean {
  if ((import.meta as ImportMeta & { main?: boolean }).main === true) return true;
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (isEntrypoint()) runCli().catch((error) => {
  const prefix = error instanceof PatchInputError ? "Patch 错误" : "spk 错误";
  process.stderr.write(`${prefix}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
