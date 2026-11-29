import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SessionStore } from "@spk/core";
import { getManifest, inspectRules, syncRules } from "@spk/adapters";
import { createMcpServer } from "../src/index.js";

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.find((item) => item.type === "text")?.text ?? "";
}

test("MCP exposes tools, resource, and prompt while writing v0.2 capture_method", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "spk-mcp-"));
  const store = SessionStore.initialize(cwd);
  store.appendMany("manual", [{ type: "goal.set", data: { goal: "验证 MCP" } }]);
  syncRules(getManifest("deepseek-harness"), { cwd });
  const digestBefore = readFileSync(join(cwd, "AGENTS.md"), "utf8").match(/digest=([0-9a-f]{8})/)![1];
  const server = createMcpServer(cwd);
  const client = new Client({ name: "spk-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tools = await client.listTools();
  assert.deepStrictEqual(tools.tools.map((tool) => tool.name), [
    "spk_get_packet", "spk_log", "spk_decide", "spk_attempt", "spk_list_packets", "spk_apply_patch",
  ]);

  const packet = await client.callTool({ name: "spk_get_packet", arguments: { budget: 300 } });
  assert.match(firstText(packet), /验证 MCP/);

  const decided = await client.callTool({ name: "spk_decide", arguments: { statement: "使用 MCP 记录", rationale: "跨客户端复用" } });
  assert.match(firstText(decided), /"saved":true/);
  const digestAfter = readFileSync(join(cwd, "AGENTS.md"), "utf8").match(/digest=([0-9a-f]{8})/)![1];
  assert.notEqual(digestAfter, digestBefore);
  assert.equal(inspectRules(cwd)[0].stale, false);
  await client.callTool({ name: "spk_attempt", arguments: { what: "使用宿主 PATH", result: "failed", why: "GUI 不继承 PATH" } });

  const resource = await client.readResource({ uri: "spk://current" });
  const resourceContent = resource.contents[0];
  assert.match("text" in resourceContent ? resourceContent.text : "", /验证 MCP/);
  const prompts = await client.listPrompts();
  assert.ok(prompts.prompts.some((prompt) => prompt.name === "resume-session"));

  const sources = store.compile().packet.provenance.sources;
  assert.ok(sources.some((source) => source.agent === "mcp" && source.capture_method === "mcp"));
  await client.close();
  await server.close();
});
