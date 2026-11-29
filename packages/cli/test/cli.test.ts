import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { SessionStore } from "@spk/core";

const cli = resolve("dist/src/index.js");
const fixtures = resolve("../core/test/fixtures");
function temporaryInput(): string {
  const target = mkdtempSync(join(tmpdir(), "spk-cli-"));
  cpSync(join(fixtures, "m0-basic/input"), target, { recursive: true });
  return target;
}
function run(args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("CLI reproduces all three golden markdown files and validates", () => {
  const input = temporaryInput();
  for (const [budget, name] of [[300, "t0"], [1000, "t1"], [2000, "t2"]] as const) {
    const output = join(input, `got.${name}.md`);
    const result = run(["compile", "-C", input, "--budget", String(budget), "--out", output]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, "utf8").replace(/\n+$/, "\n"), readFileSync(join(fixtures, `m0-basic/expected/packet.${name}.md`), "utf8").replace(/\n+$/, "\n"));
  }
  const validation = run(["validate", "-C", input]);
  assert.equal(validation.status, 0, validation.stderr);
  assert.deepStrictEqual(JSON.parse(validation.stdout), { eventCount: 19, idempotent: true, chainValid: true });
});

test("resume appends eight ordered events and recompiles", () => {
  const input = temporaryInput();
  const result = run(["resume", "-C", input, "--patch", join(fixtures, "m0-patch/input/patch.doubao.json"), "--actor", "doubao", "--now", "2026-11-29T10:00:00.000Z", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), { applied: 8, stale: false, packet_id: "01M8K8KEGG5TFVWVS32Z48NRC6" });
  const shard = readdirSync(join(input, "events")).find((name) => name.startsWith("doubao-") && name.endsWith(".jsonl"));
  assert.ok(shard);
  const lines = readFileSync(join(input, "events", shard), "utf8").trim().split("\n");
  assert.equal(lines.length, 8);
  const store = new SessionStore(input);
  const compiled = store.compile();
  assert.equal(compiled.packet.decisions.length, 6);
  assert.equal(compiled.packet.attempts.length, 5);
  assert.equal(compiled.packet.state.phase, "debugging");
  assert.equal(compiled.packet.state.current_focus, "修 patch 解析");
  assert.equal(compiled.packet.intent.goal, "给 SessionPack 实现 M0 核心编译链");
  assert.ok(compiled.packet.provenance.sources.some((source) => source.agent === "doubao" && source.capture_method === "extension"));
});

test("invalid patch is atomic and returns an error", () => {
  const input = temporaryInput();
  const bad = join(input, "bad.md");
  writeFileSync(bad, "```spk-patch\n{bad json\n```", "utf8");
  const before = readFileSync(join(input, "events/manual.jsonl"), "utf8");
  const result = run(["resume", "-C", input, "--patch", bad]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /原文片段/);
  assert.equal(readFileSync(join(input, "events/manual.jsonl"), "utf8"), before);
});

test("handoff redacts outbound credentials", () => {
  const input = temporaryInput();
  const store = new SessionStore(input);
  store.appendMany("manual", [{ type: "decision.add", data: { statement: "交接时隐藏 api_key=super-secret-value", rationale: "安全" } }]);
  const result = run(["handoff", "-C", input, "--budget", "1000"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes("super-secret-value"));
  assert.match(result.stderr, /脱敏/);
});
