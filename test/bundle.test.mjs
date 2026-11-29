import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const spk = join(root, "dist/spk.js");
function run(args, options = {}) {
  return spawnSync(process.execPath, [spk, ...args], { encoding: "utf8", ...options });
}

test("single-file bundle exposes the global command surface", () => {
  assert.equal(run(["--version"]).stdout.trim(), "0.2.0");
  const list = run(["adapters", "list", "--json"]);
  assert.equal(list.status, 0, list.stderr);
  const rows = JSON.parse(list.stdout);
  assert.deepStrictEqual(rows.map((row) => row.id), ["claude-code", "codex", "deepseek-harness", "doubao"]);
});

test("bundled hook injects context from a nested directory", () => {
  const workspace = mkdtempSync(join(tmpdir(), "spk-bundle-"));
  assert.equal(run(["init", "--dir", workspace]).status, 0);
  assert.equal(run(["-C", workspace, "log", "goal", "验证单文件分发"]).status, 0);
  const nested = join(workspace, "a", "b");
  mkdirSync(nested, { recursive: true });
  const hooked = run(["hook", "--agent", "codex", "--event", "session-start"], {
    input: JSON.stringify({ hook_event_name: "SessionStart", cwd: nested, session_id: "s" }),
  });
  assert.equal(hooked.status, 0, hooked.stderr);
  const output = JSON.parse(hooked.stdout);
  assert.match(output.hookSpecificOutput.additionalContext, /验证单文件分发/);
});

test("DeepSeek Harness can validate through AGENTS.md rules injection", () => {
  const workspace = mkdtempSync(join(tmpdir(), "spk-dsh-bundle-"));
  assert.equal(run(["init", "--dir", workspace]).status, 0);
  assert.equal(run(["-C", workspace, "log", "goal", "DSH rules 验收"]).status, 0);
  writeFileSync(join(workspace, "AGENTS.md"), "# 手写规则\n\n不要删除我。\n");
  const synced = run(["-C", workspace, "sync", "--agent", "deepseek-harness"]);
  assert.equal(synced.status, 0, synced.stderr);
  const content = readFileSync(join(workspace, "AGENTS.md"), "utf8");
  assert.match(content, /DSH rules 验收/);
  assert.match(content, /spk log decision/);
  assert.match(content, /spk:rules:begin agent=deepseek-harness at=\S+ digest=[0-9a-f]{8}/);
  assert.ok(content.startsWith("# 手写规则\n\n不要删除我。"));
  const digestBefore = content.match(/digest=([0-9a-f]{8})/)[1];
  const again = run(["-C", workspace, "sync", "--agent", "deepseek-harness"]);
  assert.match(again.stdout, /无变化/);

  assert.equal(run(["-C", workspace, "log", "note", "触发 auto sync"]).status, 0);
  assert.notEqual(readFileSync(join(workspace, "AGENTS.md"), "utf8").match(/digest=([0-9a-f]{8})/)[1], digestBefore);
  const fresh = run(["-C", workspace, "doctor", "--rules"]);
  assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
  assert.match(fresh.stdout, /rules=fresh/);

  assert.equal(run(["-C", workspace, "log", "note", "跳过 auto sync"], { env: { ...process.env, SPK_AUTO_SYNC: "0" } }).status, 0);
  const stale = run(["-C", workspace, "doctor", "--rules"]);
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /rules=stale/);

  const removed = run(["-C", workspace, "adapters", "uninstall", "deepseek-harness"]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.ok(!readFileSync(join(workspace, "AGENTS.md"), "utf8").includes("spk:rules:begin"));
});

test("self-test and Doubao connector use the absolute executable", () => {
  const selfTest = run(["--self-test"]);
  assert.equal(selfTest.status, 0, selfTest.stderr);
  const result = JSON.parse(selfTest.stdout);
  assert.equal(result.ok, true);
  assert.ok(result.manifests >= 4);

  const workspace = mkdtempSync(join(tmpdir(), "spk-doubao-"));
  assert.equal(run(["init", "--dir", workspace]).status, 0);
  const connector = run(["-C", workspace, "--json", "adapters", "install", "doubao"], {
    env: { ...process.env, SPK_EXECUTABLE: spk },
  });
  assert.equal(connector.status, 0, connector.stderr);
  const config = JSON.parse(connector.stdout);
  assert.equal(config.transport, "stdio");
  assert.equal(config.command, realpathSync(spk));
  assert.deepStrictEqual(config.args, ["mcp", "--stdio"]);
  assert.equal(config.env.SPK_ROOT, workspace);
});

test("adapters test writes a failed attempt into the workspace", () => {
  const workspace = mkdtempSync(join(tmpdir(), "spk-adapter-test-"));
  assert.equal(run(["init", "--dir", workspace]).status, 0);
  assert.equal(run(["-C", workspace, "log", "goal", "验证 adapter test"]).status, 0);
  const tested = run(["-C", workspace, "adapters", "test", "codex", "--event", "post-tool", "--cwd", workspace]);
  assert.equal(tested.status, 0, tested.stderr);
  assert.match(tested.stdout, /stored/);
  const status = run(["-C", workspace, "status"]);
  assert.match(status.stdout, /1 attempts/);
});
