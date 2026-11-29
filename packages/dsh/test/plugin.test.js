import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { SessionStore } from "@spk/core";
import { apply, observeToolResult } from "../index.js";

const cli = resolve("../cli/dist/src/index.js");
function setup() {
  const workspace = mkdtempSync(join(tmpdir(), "spk-dsh-plugin-"));
  const store = SessionStore.initialize(workspace);
  store.appendMany("manual", [{ type: "goal.set", data: { goal: "验证 DSH 工具观察器" } }]);
  return { workspace, store, config: { workspace, spk: process.execPath, spkArgs: [cli], actor: "deepseek-harness" } };
}
async function wait(child) {
  if (!child) return;
  await once(child, "exit");
}

test("failed Bash result becomes a redacted attempt.add", async () => {
  const { workspace, store, config } = setup();
  const child = observeToolResult(
    { name: "bash", arguments: { command: "cat /Users/alice/private token=abc123" }, parent: undefined },
    { isError: false, content: [{ type: "text", text: "secret output\n[exit code: 1]" }] },
    config,
  );
  await wait(child);
  const events = store.events();
  const attempt = events.find((event) => event.type === "attempt.add");
  assert.ok(attempt);
  assert.equal(attempt.data.result, "failed");
  assert.equal(attempt.session_ref.capture_method, "hook");
  assert.ok(!JSON.stringify(attempt).includes("alice"));
  assert.ok(!JSON.stringify(attempt).includes("abc123"));
});

test("silent nonzero shell results use the exit code as reason", async () => {
  const { store, config } = setup();
  await wait(observeToolResult(
    { name: "bash", arguments: { command: "test -e /definitely/not/here" }, parent: undefined },
    { isError: false, content: [{ type: "text", text: "(no output)\n[exit code: 1]" }] },
    config,
  ));
  const attempt = store.events().find((event) => event.type === "attempt.add");
  assert.equal(attempt.data.why, "exit code 1");
  assert.equal(attempt.session_ref.capture_method, "hook");
});

test("successful Bash is ignored and edit tools become artifact.add", async () => {
  const { store, config } = setup();
  observeToolResult(
    { name: "bash", arguments: { command: "true" }, parent: undefined },
    { isError: false, content: [{ type: "text", text: "ok" }] },
    config,
  );
  await wait(observeToolResult(
    { name: "edit", arguments: { file_path: "src/a.ts" }, parent: undefined },
    { isError: false, content: [{ type: "text", text: "edited" }] },
    config,
  ));
  const events = store.events();
  assert.ok(!events.some((event) => event.type === "attempt.add"));
  assert.ok(events.some((event) => event.type === "artifact.add" && event.data.ref === "src/a.ts"));
});

test("apply registers a tools/result observer", () => {
  let listener;
  apply({ on(event, callback) { listener = callback; } }, { workspace: "/tmp/x", spk: "/bin/true" });
  assert.equal(typeof listener, "function");
});
