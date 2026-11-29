import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { expandPatch, parsePatch, SessionStore } from "@spk/core";
import { autoSyncRules } from "@spk/adapters";

const INSTRUCTIONS = `SessionPack keeps portable work state in the current workspace.
Call spk_get_packet at the start of a session and before choosing an approach.
Before retrying a failed approach listed under "试过但不要重复", explain why this attempt is different.
Record durable technical decisions with spk_decide; record failed/partial/succeeded approaches with spk_attempt.
Do not claim a decision or attempt was saved unless the tool call succeeded.`;

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}
function errorResult(error: unknown) {
  return { content: [{ type: "text" as const, text: `SessionPack error: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
}

export function createMcpServer(cwd = process.env.SPK_ROOT || process.cwd()): McpServer {
  const server = new McpServer({ name: "sessionpack", version: "0.2.0" }, { instructions: INSTRUCTIONS });
  const store = () => SessionStore.resolve(cwd);
  const sync = () => {
    try { autoSyncRules(cwd); }
    catch (error) { process.stderr.write(`spk mcp: rules auto-sync 跳过：${error instanceof Error ? error.message : String(error)}\n`); }
  };

  server.registerTool("spk_get_packet", {
    title: "Get current SessionPack",
    description: "Read the current portable session packet: goal, decisions, failed attempts, findings and next actions.",
    inputSchema: {
      budget: z.number().int().positive().optional().describe("Rendered token budget; defaults to 1000"),
      format: z.enum(["md", "json"]).optional().describe("Markdown for models or JSON for tools"),
    },
  }, async ({ budget, format }) => {
    try {
      const result = store().compile({ budget: budget ?? 1000 });
      return textResult(format === "json" ? JSON.stringify(result.packet, null, 2) : result.markdown);
    } catch (error) { return errorResult(error); }
  });

  server.registerTool("spk_log", {
    title: "Log a SessionPack event",
    description: "Append a validated low-level event of any supported v0.1 type.",
    inputSchema: { type: z.string(), data: z.record(z.unknown()) },
  }, async ({ type, data }) => {
    try {
      const current = store();
      const events = current.appendMany("mcp", [{ type: type as never, data: data as never }], { captureMethod: "mcp" });
      current.compileAndWrite();
      sync();
      return textResult(JSON.stringify({ saved: true, event_ids: events.map((event) => event.id) }));
    } catch (error) { return errorResult(error); }
  });

  server.registerTool("spk_decide", {
    title: "Record a decision",
    description: "Record a durable technical or architectural decision.",
    inputSchema: {
      statement: z.string().min(1), rationale: z.string().optional(), supersedes: z.string().regex(/^D[0-9]+$/).optional(),
    },
  }, async ({ statement, rationale, supersedes }) => {
    try {
      const current = store();
      current.appendMany("mcp", [{ type: "decision.add", data: { statement, rationale: rationale ?? "", ...(supersedes ? { supersedes } : {}) } }], { captureMethod: "mcp" });
      current.compileAndWrite();
      sync();
      return textResult(JSON.stringify({ saved: true }));
    } catch (error) { return errorResult(error); }
  });

  server.registerTool("spk_attempt", {
    title: "Record an attempt",
    description: "Record what was tried and whether it failed, partially worked, or succeeded. Failed attempts are never hidden.",
    inputSchema: {
      what: z.string().min(1), why: z.string().optional(), result: z.enum(["failed", "succeeded", "partial"]),
    },
  }, async ({ what, why, result }) => {
    try {
      const current = store();
      current.appendMany("mcp", [{ type: "attempt.add", data: { what, why: why ?? "", result } }], { captureMethod: "mcp" });
      current.compileAndWrite();
      sync();
      return textResult(JSON.stringify({ saved: true }));
    } catch (error) { return errorResult(error); }
  });

  server.registerTool("spk_list_packets", {
    title: "List local SessionPacks",
    description: "List packet IDs and goals in the current workspace.",
    inputSchema: {},
  }, async () => {
    try {
      const current = store();
      if (!current.spkRoot) throw new Error("当前 store 不在 .spk 工作区中");
      const directory = join(current.spkRoot, "packets");
      const items = readdirSync(directory).sort().map((id) => {
        const packetPath = join(directory, id, "packet.json");
        try {
          const packet = JSON.parse(readFileSync(packetPath, "utf8")) as { intent?: { goal?: string }; updated_at?: string };
          return { id, goal: packet.intent?.goal ?? "", updated_at: packet.updated_at ?? "" };
        } catch { return { id, goal: "", updated_at: "" }; }
      });
      return textResult(JSON.stringify(items, null, 2));
    } catch (error) { return errorResult(error); }
  });

  server.registerTool("spk_apply_patch", {
    title: "Apply a spk-patch",
    description: "Validate and apply an incremental spk-patch object, preserving stale-base audit metadata.",
    inputSchema: { patch: z.record(z.unknown()) },
  }, async ({ patch }) => {
    try {
      const current = store();
      const validated = parsePatch(patch);
      const events = current.appendMany("mcp", expandPatch(validated, current.packetId()), { captureMethod: "mcp" });
      current.compileAndWrite();
      sync();
      return textResult(JSON.stringify({ applied: events.length, stale: validated.base !== current.packetId() }));
    } catch (error) { return errorResult(error); }
  });

  server.registerResource("current-packet", "spk://current", {
    title: "Current SessionPack",
    description: "Rendered T1 packet for the current workspace",
    mimeType: "text/markdown",
  }, async (uri) => {
    const result = store().compile({ budget: 1000 });
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: result.markdown }] };
  });

  server.registerPrompt("resume-session", {
    title: "Resume a SessionPack session",
    description: "Load current state and continue without repeating failed approaches.",
  }, async () => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: "Call spk_get_packet, summarize current goal/state, then continue from next actions. Do not repeat any failed attempt unless you can explain why this attempt differs.",
      },
    }],
  }));

  return server;
}

export async function runMcpServer(cwd?: string): Promise<void> {
  const server = createMcpServer(cwd);
  await server.connect(new StdioServerTransport());
  // stdout belongs to JSON-RPC; diagnostics go to stderr only.
  process.stderr.write(`sessionpack MCP ready (stdio) cwd=${cwd ?? process.env.SPK_ROOT ?? process.cwd()}\n`);
}
