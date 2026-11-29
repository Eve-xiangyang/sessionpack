import { redactText, SessionStore, type EventSpec } from "@spk/core";
import type { AdapterManifest, CanonicalEvent } from "@spk/adapters";

type Json = Record<string, unknown>;
export interface NormalizedHookInput {
  cwd: string;
  sessionId?: string;
  toolName?: string;
  toolInput: Json;
  toolResponse: unknown;
}

function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }

export function normalizeInput(raw: unknown, manifest: AdapterManifest, fallbackCwd = process.env.SPK_ROOT || process.cwd()): NormalizedHookInput {
  if (!isObject(raw)) throw new Error("hook stdin 必须是 JSON 对象");
  if (!manifest.hooks) throw new Error(`${manifest.id} 没有 hooks 输入定义`);
  if (manifest.hooks.input === "claude-json" || manifest.hooks.input === "codex-json") {
    return {
      cwd: string(raw.cwd) || fallbackCwd,
      sessionId: string(raw.session_id) || undefined,
      toolName: string(raw.tool_name) || undefined,
      toolInput: isObject(raw.tool_input) ? raw.tool_input : {},
      toolResponse: raw.tool_response,
    };
  }
  throw new Error(`尚未实现 ${manifest.hooks.input} 输入格式`);
}

function writeContext(text: string, manifest: AdapterManifest, rawEvent: unknown): string {
  if (!manifest.hooks) return "";
  if (manifest.hooks.output === "claude-json") {
    return `${JSON.stringify({ hookSpecificOutput: { hookEventName: string(rawEvent) || "SessionStart", additionalContext: text } })}\n`;
  }
  if (manifest.hooks.output === "text") return text;
  throw new Error(`尚未实现 ${manifest.hooks.output} 输出格式`);
}

function exitCode(response: unknown): number {
  if (!isObject(response)) return 0;
  const value = response.exit_code ?? response.exitCode ?? response.returncode ?? response.code;
  if (typeof value === "number") return value;
  if (response.success === false) return 1;
  return 0;
}
/**
 * 多行 stderr 原样进入 attempt.why 会打断 packet.md 的列表结构，
 * 因此在捕获端先压成单行；渲染端还有 flat() 作为第二道防线。
 */
function oneLine(text: string, limit = 200): string {
  return text.replace(/\s+/g, " ").trim().slice(0, limit);
}
function errorText(response: unknown): string {
  if (typeof response === "string") return oneLine(response);
  if (!isObject(response)) return "";
  const output = isObject(response.output) ? response.output : response;
  return oneLine(string(output.stderr ?? output.error ?? output.message));
}

function editedPaths(toolInput: Json): string[] {
  const direct = toolInput.file_path ?? toolInput.path;
  if (typeof direct === "string" && direct) return [direct];
  const patch = toolInput.input ?? toolInput.patch;
  if (typeof patch === "string") {
    return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1].trim());
  }
  return [];
}

export interface HookRunOptions {
  rawEvent?: string;
  captureMethod?: "hook";
}
export interface HookRunResult { output: string; stored: boolean; }

export function runCanonicalHook(
  event: CanonicalEvent,
  raw: unknown,
  manifest: AdapterManifest,
  options: HookRunOptions = {},
): HookRunResult {
  if (!manifest.hooks) throw new Error(`${manifest.id} 未配置 hooks`);
  const input = normalizeInput(raw, manifest);
  let current: SessionStore;
  try { current = SessionStore.resolve(input.cwd); }
  catch (error) {
    if (process.env.SPK_DEBUG) process.stderr.write(`spk hook: ${error instanceof Error ? error.message : String(error)}\n`);
    return { output: "", stored: false };
  }

  if (event === "session-start") {
    const result = current.compile({ budget: 300, tier: "T0" });
    return { output: writeContext(redactText(result.markdown).text, manifest, options.rawEvent ?? "SessionStart"), stored: false };
  }
  if (event === "post-tool") {
    if (input.toolName && manifest.hooks?.edit_tools.includes(input.toolName)) {
      const specs: EventSpec[] = editedPaths(input.toolInput).map((path) => ({
        type: "artifact.add", data: { kind: "file", ref: path, note: input.toolName ?? "edit" },
      }));
      if (specs.length) current.appendMany(manifest.id, specs, { sessionId: input.sessionId, captureMethod: "hook" });
    }
    if (input.toolName && manifest.hooks?.shell_tools.includes(input.toolName)) {
      const code = exitCode(input.toolResponse);
      if (code !== 0) {
        const command = oneLine(string(input.toolInput.command));
        const why = errorText(input.toolResponse) || `exit code ${code}`;
        current.appendMany(manifest.id, [{
          type: "attempt.add", data: { what: command || "shell command failed", why, result: "failed", evidence: [`exit code ${code}`] },
        }], { sessionId: input.sessionId, captureMethod: "hook" });
      }
    }
    return { output: "", stored: true };
  }
  if (event === "pre-compact" || event === "stop" || event === "session-end") {
    current.compileAndWrite({ budget: 1000 });
    return { output: "", stored: true };
  }
  return { output: "", stored: false };
}
