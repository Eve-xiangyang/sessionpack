import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { expandPatch, parsePatchText, type Patch } from "../src/index.js";

const root = resolve("test/fixtures");
const patch = JSON.parse(readFileSync(join(root, "m0-patch/input/patch.doubao.json"), "utf8")) as Patch;
const expanded = JSON.parse(readFileSync(join(root, "m0-patch/expected/expanded.json"), "utf8")) as { events: Array<{ type: string; data: unknown }> };

test("patch expansion follows the authoritative order and defaults", () => {
  const events = expandPatch(patch, patch.base);
  assert.equal(events.length, 8);
  assert.equal(events[0].type, "patch.apply");
  assert.deepStrictEqual(events[0].data, { patch, stale: false });
  assert.deepStrictEqual(events.slice(1).map((event) => ({ type: event.type, data: event.data })), expanded.events.slice(1).map(({ type, data }) => ({ type, data })));
});

test("patch parser accepts prose around a fenced block and marks stale", () => {
  const parsed = parsePatchText(`前言\n\`\`\`\`spk-patch\n${JSON.stringify(patch)}\n\`\`\`\`\n后文`);
  const events = expandPatch({ ...parsed, base: "01M8K8KEGG5TFVWVS32Z48NRAA" }, patch.base);
  assert.equal((events[0].data as { stale: boolean }).stale, true);
});

test("invalid patch never expands to events", () => {
  assert.throws(() => parsePatchText('{"spk_version":"0.1",'), /行|列|原文/);
  assert.throws(() => parsePatchText(JSON.stringify({ ...patch, set: { "state.next_actions": [] } })), /state.next_actions/);
});
