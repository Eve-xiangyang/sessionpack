import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionStore } from "@spk/core";
import { getManifest } from "@spk/adapters";
import { normalizeInput, runCanonicalHook } from "../src/index.js";

const codex = getManifest("codex");
function setup() {
  const root = mkdtempSync(join(tmpdir(), "spk-hook-"));
  const store = SessionStore.initialize(root);
  store.appendMany("manual", [{ type: "goal.set", data: { goal: "验证通用 hook" } }]);
  const nested = join(root, "src", "nested");
  mkdirSync(nested, { recursive: true });
  return { root, nested, store };
}

test("Codex-compatible input maps to the canonical structure", () => {
  const normalized = normalizeInput({ cwd: "/tmp/x", session_id: "s1", tool_name: "shell", tool_input: { command: "false" }, tool_response: { exit_code: 1 } }, codex);
  assert.deepStrictEqual(normalized, { cwd: "/tmp/x", sessionId: "s1", toolName: "shell", toolInput: { command: "false" }, toolResponse: { exit_code: 1 } });
});

test("session-start injects redacted T0 through the Claude envelope from a nested cwd", () => {
  const { nested } = setup();
  const result = runCanonicalHook("session-start", { cwd: nested }, codex, { rawEvent: "SessionStart" });
  const output = JSON.parse(result.output);
  assert.equal(output.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(output.hookSpecificOutput.additionalContext, /验证通用 hook/);
});

test("post-tool captures apply_patch files, shell failures, and hook capture_method", () => {
  const { nested, store } = setup();
  runCanonicalHook("post-tool", { cwd: nested, tool_name: "apply_patch", tool_input: { input: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" } }, codex);
  runCanonicalHook("post-tool", { cwd: nested, tool_name: "shell", tool_input: { command: "false" }, tool_response: { exit_code: 2, stderr: "boom" } }, codex);
  runCanonicalHook("stop", { cwd: nested }, codex);
  const events = store.events();
  assert.ok(events.some((event) => event.type === "artifact.add" && event.data.ref === "src/a.ts"));
  const attempt = events.find((event) => event.type === "attempt.add")!;
  assert.equal(attempt.data.result, "failed");
  assert.equal(attempt.session_ref?.capture_method, "hook");
  assert.ok(existsSync(join(store.packetDir, "packet.md")));
});

test("multi-line stderr is collapsed before it reaches prior attempts", () => {
  const { nested, store } = setup();
  runCanonicalHook("post-tool", {
    cwd: nested,
    tool_name: "shell",
    tool_input: { command: "ls /definitely/not/here\n extra" },
    tool_response: { exit_code: 1, stderr: "ls: /definitely/not/here: No such file or directory\nexit code 1\n\n" },
  }, codex);
  const attempt = store.events().find((event) => event.type === "attempt.add")!;
  assert.doesNotMatch(attempt.data.what, /\n/);
  assert.doesNotMatch(attempt.data.why, /\n/);
  assert.equal(attempt.data.why, "ls: /definitely/not/here: No such file or directory exit code 1");
});

test("missing store is a silent no-op", () => {
  const root = mkdtempSync(join(tmpdir(), "spk-empty-"));
  const result = runCanonicalHook("session-start", { cwd: root }, codex);
  assert.deepStrictEqual(result, { output: "", stored: false });
});
