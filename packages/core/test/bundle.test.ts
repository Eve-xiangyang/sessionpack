import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createTarGz,
  exportBundle,
  importBundleBuffer,
  readTarGz,
  SessionStore,
  sha256,
  type BundleMetadata,
} from "../src/index.js";

const fixture = resolve("test/fixtures/m0-basic/input");
function source(): SessionStore { return new SessionStore(fixture); }
function emptyRoundtripTarget(): string {
  const root = mkdtempSync(join(tmpdir(), "spk-roundtrip-"));
  cpSync(fixture, root, { recursive: true });
  rmSync(join(root, "events"), { recursive: true, force: true });
  return root;
}

test("export is deterministic and import round-trips packet state", () => {
  const first = exportBundle(source());
  const second = exportBundle(source());
  assert.deepStrictEqual(first.buffer, second.buffer);
  assert.equal(sha256(first.buffer), sha256(second.buffer));

  const target = new SessionStore(emptyRoundtripTarget());
  const imported = importBundleBuffer(first.buffer, target);
  assert.equal(imported.imported, 19);
  assert.equal(imported.skipped, 0);
  assert.deepStrictEqual(target.compile().packet, source().compile().packet);
  assert.equal(target.validate().chainValid, true);

  const again = importBundleBuffer(first.buffer, target);
  assert.equal(again.imported, 0);
  assert.equal(again.skipped, 19);
});

test("dry-run and import into a new packet do not mutate current events", () => {
  const root = mkdtempSync(join(tmpdir(), "spk-import-new-"));
  const target = SessionStore.initialize(root);
  const bundle = exportBundle(source());
  const dry = importBundleBuffer(bundle.buffer, target, { dryRun: true, into: "new" });
  assert.deepStrictEqual({ imported: dry.imported, dry: dry.dry_run, target: dry.target }, { imported: 19, dry: true, target: "new" });
  assert.equal(target.events().length, 0);

  const created = importBundleBuffer(bundle.buffer, target, { into: "new" });
  assert.equal(created.imported, 19);
  assert.notEqual(created.packet_id, bundle.metadata.packet_id);
  const after = SessionStore.resolve(root);
  assert.equal(after.events().length, 19);
  assert.equal(after.compile().packet.decisions.length, 4);
});

test("default export redacts content and paths before archiving", () => {
  const root = mkdtempSync(join(tmpdir(), "spk-redact-"));
  const store = SessionStore.initialize(root, "project");
  store.appendMany("manual", [
    { type: "goal.set", data: { goal: "keep safe" } },
    { type: "note", data: { text: "token=abc123 /Users/alice/private" } },
  ]);
  const bundle = exportBundle(store);
  assert.ok(bundle.metadata.redacted >= 2);
  const files = readTarGz(bundle.buffer);
  const content = [...files.values()].map((buffer) => buffer.toString("utf8")).join("\n");
  assert.ok(!content.includes("alice"));
  assert.ok(!content.includes("abc123"));
  assert.equal(importBundleBuffer(bundle.buffer, store).skipped, 2);
});

test("tampering and traversal are rejected before writing", () => {
  const bundle = exportBundle(source());
  const files = readTarGz(bundle.buffer);
  const metadata = JSON.parse(files.get("bundle.json")!.toString("utf8")) as BundleMetadata;
  files.set("workspace.json", Buffer.from('{"name":"tampered","root":"/tmp"}\n'));
  files.set("bundle.json", Buffer.from(`${JSON.stringify(metadata)}\n`));
  const target = new SessionStore(emptyRoundtripTarget());
  assert.throws(() => importBundleBuffer(createTarGz(files), target), /哈希不匹配/);
  assert.equal(target.events().length, 0);
  assert.throws(() => createTarGz(new Map([["../escape", Buffer.from("x")]])), /非法 bundle 路径/);
});

test("since filters events and no-redact leaves source text intact", () => {
  const sinceBundle = exportBundle(source(), { since: "2026-11-29T09:01:00.000Z" });
  assert.equal(sinceBundle.metadata.counts.events, 3);
  const root = mkdtempSync(join(tmpdir(), "spk-no-redact-"));
  const store = SessionStore.initialize(root);
  store.appendMany("manual", [{ type: "note", data: { text: "token=abc123" } }]);
  const plain = exportBundle(store, { redact: false });
  assert.equal(plain.metadata.redacted, 0);
  const content = [...readTarGz(plain.buffer).values()].map((item) => item.toString("utf8")).join("\n");
  assert.ok(content.includes("abc123"));
});
