import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compile, redactText, SessionStore, UlidFactory, type Event, type Workspace } from "../src/index.js";

const workspace: Workspace = { name: "limits", root: "/tmp/limits", branch: null };
function failedEvents(count: number, what: (index: number) => string): Event[] {
  const factory = new UlidFactory();
  return Array.from({ length: count }, (_, index) => {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    return {
      v: 1, id: factory.next(ts), ts, actor: { kind: "human", name: "manual" }, type: "attempt.add",
      data: { what: what(index), why: `reason ${index}`, result: "failed" },
    } as Event;
  });
}

function eventsFor(attempts: number): Event[] {
  const factory = new UlidFactory();
  return Array.from({ length: attempts }, (_, index) => {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, 0, index)).toISOString();
    return {
      v: 1, id: factory.next(ts), ts, actor: { kind: "human", name: "manual" }, type: "attempt.add",
      data: { what: `方案 ${index} ${"细节".repeat(index)}`, why: "测试", result: index === 0 ? "failed" : "succeeded" },
    } as Event;
  });
}

test("failed attempts are retained when old successful attempts are archived", () => {
  const result = compile({ events: eventsFor(31), packetId: "01M8K8KEGG5TFVWVS32Z48NRC6", workspace });
  assert.equal(result.packet.attempts.length, 30);
  assert.equal(result.packet.archive.attempts.length, 1);
  assert.ok(result.packet.attempts.some((attempt) => attempt.id === "A1" && attempt.result === "failed"));
});

test("attempts never throw and compress failures by class", () => {
  const grouped = compile({
    events: failedEvents(50, () => "same failure command"),
    packetId: "01M8K8KEGG5TFVWVS32Z48NRC6",
    workspace,
    budget: 5000,
  });
  assert.equal(grouped.packet.attempts.length, 1);
  assert.equal(grouped.packet.attempts[0].repeats, 50);
  assert.equal(grouped.packet.archive.attempts.length, 0);

  const distinct = compile({
    events: failedEvents(20, (index) => `unique-${index} command`),
    packetId: "01M8K8KEGG5TFVWVS32Z48NRC6",
    workspace,
    budget: 5000,
  });
  assert.equal(distinct.packet.attempts.length, 20);
  assert.equal(distinct.packet.archive.attempts.length, 0);

  const capped = compile({
    events: failedEvents(50, (index) => `unique-${index} command`),
    packetId: "01M8K8KEGG5TFVWVS32Z48NRC6",
    workspace,
    budget: 5000,
  });
  assert.equal(capped.packet.attempts.length, 30);
  assert.equal(capped.packet.archive.attempts.length, 20);
  assert.match(capped.markdown, /另有 20 条失败已归档/);
});

test("redaction masks common credentials and home paths", () => {
  const result = redactText("api_key=abc123 /Users/alice/project sk-ant-abcdefghijklmnopqrstuvwxyz");
  assert.equal(result.count, 3);
  assert.ok(!result.text.includes("abc123"));
  assert.ok(!result.text.includes("alice"));
  assert.ok(!result.text.includes("sk-ant"));
});

test("resolve walks upward from nested directories and honors SPK_ROOT", () => {
  const root = mkdtempSync(join(tmpdir(), "spk-upward-"));
  const store = SessionStore.initialize(root);
  const nested = join(root, "src", "deep");
  mkdirSync(nested, { recursive: true });
  assert.equal(SessionStore.resolve(nested).packetDir, store.packetDir);
  const previous = process.env.SPK_ROOT;
  process.env.SPK_ROOT = root;
  try { assert.equal(SessionStore.resolve().packetDir, store.packetDir); }
  finally {
    if (previous === undefined) delete process.env.SPK_ROOT;
    else process.env.SPK_ROOT = previous;
  }
});

test("capture_method travels in events and does not require a hardcoded actor", () => {
  const root = mkdtempSync(join(tmpdir(), "spk-capture-"));
  const store = SessionStore.initialize(root);
  store.appendMany("future-agent", [{ type: "goal.set", data: { goal: "future" } }], { captureMethod: "mcp" });
  const packet = store.compile().packet;
  assert.equal(packet.provenance.sources[0].agent, "future-agent");
  assert.equal(packet.provenance.sources[0].capture_method, "mcp");
});
