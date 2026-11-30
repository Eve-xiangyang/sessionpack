import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const spk = join(root, "dist/spk.js");
const fixtureRoot = join(root, "tests/acceptance/fixtures");
const temp = mkdtempSync(join(tmpdir(), "sessionpack-acceptance-"));
const workspace = join(temp, "workspace");
const home = join(temp, "home");
mkdirSync(workspace, { recursive: true });
mkdirSync(home, { recursive: true });

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [spk, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, SPK_EXECUTABLE: spk, ...options.env },
    input: options.input,
  });
  assert.equal(result.status, 0, `${args.join(" ")}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`);
  return result;
}
function replay(agent, file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const event = raw.__event;
  delete raw.__event;
  raw.cwd = workspace;
  const result = run(["hook", "--agent", agent, "--event", event], { input: JSON.stringify(raw) });
  return result.stdout;
}

try {
  run(["init", "--dir", workspace]);
  run(["-C", workspace, "log", "goal", "SessionPack L2 acceptance"]);
  const homeBefore = join(temp, "home-marker");
  mkdirSync(homeBefore);

  const claudeConfig = join(temp, "claude-hooks.json");
  const codexConfig = join(temp, "codex-hooks.json");
  run(["adapters", "install", "claude-code", "--config", claudeConfig, "--now", "2026-11-30T00:00:00.000Z"]);
  run(["adapters", "install", "codex", "--config", codexConfig, "--now", "2026-11-30T00:00:00.000Z"]);
  assert.match(readFileSync(claudeConfig, "utf8"), /claude-code/);
  assert.match(readFileSync(codexConfig, "utf8"), /codex/);
  const codexCommand = JSON.parse(readFileSync(codexConfig, "utf8")).hooks.SessionStart[0].hooks[0].command;
  const configuredBinary = codexCommand.replace(/ hook --agent .*$/, "").replace(/^"|"$/g, "");
  assert.equal(realpathSync(spk), realpathSync(configuredBinary));

  const second = run(["adapters", "install", "codex", "--config", codexConfig, "--now", "2026-11-30T00:00:00.000Z"]);
  assert.match(second.stdout, /无变化/);

  for (const agent of ["claude-code", "codex"]) {
    const directory = join(fixtureRoot, agent);
    const files = ["session-start.json", "bash-failure.json", "shell-failure.json", "edit.json", "apply-patch.json"]
      .map((name) => join(directory, name))
      .filter(existsSync);
    for (const file of files) {
      const output = replay(agent, file);
      if (file.endsWith("session-start.json")) assert.match(output, /SessionPack L2 acceptance/);
    }
  }

  const packetResult = run(["-C", workspace, "compile", "--budget", "5000", "--format", "json"]);
  const packet = JSON.parse(packetResult.stdout);
  assert.equal(packet.attempts.length, 2);
  assert.deepStrictEqual(packet.artifacts.map((artifact) => artifact.ref).sort(), ["src/acceptance-claude.ts", "src/acceptance-codex.ts"]);

  run(["-C", workspace, "sync", "--agent", "deepseek-harness"]);
  const doctor = run(["-C", workspace, "doctor", "--rules"]);
  assert.match(doctor.stdout, /rules=fresh/);
  assert.match(doctor.stdout, /agent=deepseek-harness/);

  const events = run(["-C", workspace, "compile", "--budget", "5000", "--format", "json"]);
  assert.equal(JSON.parse(events.stdout).attempts.length, 2);
  console.log(JSON.stringify({ ok: true, adapters: ["claude-code", "codex", "deepseek-harness"], attempts: 2, artifacts: 2 }));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
