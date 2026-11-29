import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { compile, estimateTokens, SessionStore, verifyPacketChain, type Packet } from "../src/index.js";

const fixture = resolve("test/fixtures/m0-basic");
const input = join(fixture, "input");
const expectedPacket = JSON.parse(readFileSync(join(fixture, "expected/packet.json"), "utf8")) as Packet;
function withoutChain(packet: Packet): Packet { const copy = structuredClone(packet); copy.provenance.chain = []; return copy; }
function markdown(path: string): string { return readFileSync(path, "utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "\n"); }

for (const [budget, name] of [[300, "t0"], [1000, "t1"], [2000, "t2"]] as const) {
  test(`golden ${name}`, () => {
    const store = new SessionStore(input);
    const result = store.compile({ budget });
    assert.deepStrictEqual(withoutChain(result.packet), expectedPacket);
    assert.equal(markdown(join(fixture, `expected/packet.${name}.md`)), result.markdown.replace(/\n+$/, "\n"));
    assert.equal(verifyPacketChain(result.packet), true);
  });
}

test("compile is deterministic, shuffle-independent, and validates the chain", () => {
  const store = new SessionStore(input);
  const events = store.events();
  const first = compile({ events, packetId: store.packetId(), workspace: store.workspace(), budget: 1000 });
  const second = compile({ events: [...events].reverse(), packetId: store.packetId(), workspace: store.workspace(), budget: 1000 });
  assert.deepStrictEqual(first, second);
  const tampered = structuredClone(first.packet);
  tampered.intent.goal = "tampered";
  assert.equal(verifyPacketChain(tampered), false);
});

test("duplicate failures merge inside the window and keep distinct ones apart", () => {
  const root = mkdtempSync(join(tmpdir(), "spk-repeat-"));
  const store = SessionStore.initialize(root);
  store.appendMany("manual", [{ type: "goal.set", data: { goal: "去重" } }], { now: "2026-11-29T00:00:00.000Z" });
  const same = { type: "attempt.add" as const, data: { what: "ls /definitely/not/here", why: "No such file or directory", result: "failed" as const } };
  store.appendMany("manual", [same], { now: "2026-11-29T00:00:10.000Z" });
  store.appendMany("manual", [same], { now: "2026-11-29T00:00:20.000Z" });
  store.appendMany("manual", [same], { now: "2026-11-29T00:00:30.000Z" });
  store.appendMany("manual", [{ type: "attempt.add", data: { what: "ls /definitely/not/here", why: "Permission denied", result: "failed" } }], { now: "2026-11-29T00:00:40.000Z" });
  store.appendMany("manual", [same], { now: "2026-11-29T01:00:00.000Z" });

  const { packet, markdown: md } = store.compile();
  assert.equal(packet.attempts.length, 3);
  assert.equal(packet.attempts[0].repeats, 3);
  assert.equal(packet.attempts[1].repeats, undefined);
  assert.equal(packet.attempts[2].repeats, undefined);
  assert.match(md, /\(重复 3 次\)/);

  // 事件流本身不被合并
  assert.equal(store.events().filter((event) => event.type === "attempt.add").length, 5);
});

test("budget 400 stays within the 20 percent tolerance", () => {
  const result = new SessionStore(input).compile({ budget: 400 });
  assert.equal(result.tier, "T0");
  assert.ok(result.tokens <= 480, `${result.tokens} > 480`);
  assert.equal(result.tokens, estimateTokens(result.markdown));
});
