import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionStore } from "@spk/core";
import {
  autoSyncRules,
  buildManagedConfig,
  configPathFor,
  detectAdapters,
  getManifest,
  inspectRules,
  installHooks,
  loadManifests,
  mcpConnectorConfig,
  syncRules,
  uninstallHooks,
  uninstallRules,
} from "../src/index.js";

const manifests = loadManifests();

test("built-in manifests load and Codex uses canonical hook commands", () => {
  assert.deepStrictEqual(manifests.map((manifest) => manifest.id), ["claude-code", "codex", "deepseek-harness", "doubao"]);
  const codex = getManifest("codex");
  const config = buildManagedConfig({}, codex, false, "2026-11-29T00:00:00.000Z") as any;
  const command = config.hooks.SessionStart[0].hooks[0].command;
  assert.equal(command, "spk hook --agent codex --event session-start");
  assert.equal(config._spk.agents.codex.installed_at, "2026-11-29T00:00:00.000Z");
  const absolute = buildManagedConfig({}, codex, false, "2026-11-29T00:00:00.000Z", "/opt/spk binary/spk") as any;
  assert.match(absolute.hooks.SessionStart[0].hooks[0].command, /^"\/opt\/spk binary\/spk" hook/);
});

test("installer preserves unrelated hooks, is idempotent, dry-run is read-only, uninstall restores semantics", () => {
  const home = mkdtempSync(join(tmpdir(), "spk-home-"));
  const path = join(home, ".codex/hooks.json");
  mkdirSync(join(home, ".codex"), { recursive: true });
  const original = {
    theme: "dark",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }] }],
    },
  };
  writeFileSync(path, `${JSON.stringify(original, null, 2)}\n`);
  const manifest = getManifest("codex");
  const options = { scope: "user" as const, home, now: "2026-11-29T00:00:00.000Z" };

  const dry = installHooks(manifest, { ...options, dryRun: true });
  assert.equal(dry.changed, true);
  assert.equal(readFileSync(path, "utf8"), `${JSON.stringify(original, null, 2)}\n`);
  assert.match(dry.diff, /spk hook --agent codex/);

  const first = installHooks(manifest, options);
  assert.equal(first.wrote, true);
  const installed = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(installed.theme, "dark");
  assert.equal(installed.hooks.Stop[0].hooks[0].command, "echo user-hook");
  assert.ok(existsSync(`${path}.spk-bak-2026-11-29T00-00-00-000Z`));

  const second = installHooks(manifest, options);
  assert.equal(second.changed, false, "second install must be byte-idempotent");

  uninstallHooks(manifest, options);
  const restored = JSON.parse(readFileSync(path, "utf8"));
  assert.deepStrictEqual(restored, original);
});

test("uninstall deletes a file created by the installer", () => {
  const home = mkdtempSync(join(tmpdir(), "spk-home-"));
  const manifest = getManifest("codex");
  const options = { scope: "user" as const, home, now: "2026-11-29T00:00:00.000Z" };
  const installed = installHooks(manifest, options);
  assert.equal(installed.created, true);
  assert.equal(installHooks(manifest, options).changed, false);
  const path = configPathFor(manifest, options);
  uninstallHooks(getManifest("claude-code"), options);
  assert.ok(existsSync(path));
  uninstallHooks(manifest, options);
  assert.equal(existsSync(path), false);
});

test("invalid existing JSON aborts without touching the file", () => {
  const home = mkdtempSync(join(tmpdir(), "spk-home-"));
  const path = join(home, ".codex/hooks.json");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(path, "{broken");
  assert.throws(() => installHooks(getManifest("codex"), { scope: "user", home }), /不是有效 JSON/);
  assert.equal(readFileSync(path, "utf8"), "{broken");
});

test("DeepSeek Harness rules injection is dry-runnable, idempotent, and reversible", () => {
  const cwd = mkdtempSync(join(tmpdir(), "spk-dsh-"));
  const store = SessionStore.initialize(cwd);
  store.appendMany("manual", [{ type: "goal.set", data: { goal: "在 DSH 中验证 SessionPack" } }]);
  const agentsPath = join(cwd, "AGENTS.md");
  writeFileSync(agentsPath, "# 用户手写规则\n\n保留我。\n");
  const manifest = getManifest("deepseek-harness");

  const dry = syncRules(manifest, { cwd, dryRun: true })[0];
  assert.equal(dry.changed, true);
  assert.equal(readFileSync(agentsPath, "utf8"), "# 用户手写规则\n\n保留我。\n");

  const first = syncRules(manifest, { cwd })[0];
  assert.equal(first.wrote, true);
  const content = readFileSync(agentsPath, "utf8");
  assert.match(content, /在 DSH 中验证 SessionPack/);
  assert.match(content, /spk:rules:begin agent=deepseek-harness at=\S+ digest=[0-9a-f]{8}/);
  assert.match(content, /spk log decision .*--actor deepseek-harness/);
  assert.ok(content.startsWith("# 用户手写规则\n\n保留我。"));
  assert.equal(syncRules(manifest, { cwd })[0].changed, false);
  assert.equal(inspectRules(cwd).length, 1);
  assert.equal(inspectRules(cwd)[0].stale, false);

  store.appendMany("deepseek-harness", [{ type: "decision.add", data: { statement: "auto sync 测试" } }], { captureMethod: "manual" });
  store.compileAndWrite();
  assert.equal(inspectRules(cwd)[0].stale, true);
  assert.equal(autoSyncRules(cwd)[0].wrote, true);
  assert.equal(inspectRules(cwd)[0].stale, false);

  uninstallRules(manifest, { cwd });
  assert.ok(!readFileSync(agentsPath, "utf8").includes("spk:rules:begin"));
  assert.ok(readFileSync(agentsPath, "utf8").includes("保留我。"));
});

test("Doubao connector uses an absolute STDIO command and project SPK_ROOT", () => {
  const config = mcpConnectorConfig(getManifest("doubao"), "/project/example", "/usr/local/bin/spk");
  assert.deepStrictEqual(config, {
    name: "sessionpack",
    transport: "stdio",
    command: "/usr/local/bin/spk",
    args: ["mcp", "--stdio"],
    env: { SPK_ROOT: "/project/example" },
  });
});

test("detection reports capabilities and project config path", () => {
  const cwd = mkdtempSync(join(tmpdir(), "spk-project-"));
  writeFileSync(join(cwd, "AGENTS.md"), "# agents\n");
  const rows = detectAdapters(cwd, mkdtempSync(join(tmpdir(), "spk-home-")), manifests);
  const codex = rows.find((row) => row.manifest.id === "codex")!;
  assert.equal(codex.detected, true);
  assert.equal(codex.mainChannel, "A");
  assert.equal(configPathFor(codex.manifest, { scope: "project", cwd }), join(cwd, ".codex", "hooks.json"));
});
