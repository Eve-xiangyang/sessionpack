import { spawn } from "node:child_process";

export const name = "sessionpack-observer";
export const inject = ["tools"];

const DEFAULT_SHELL_TOOLS = ["bash", "Bash", "shell"];
const DEFAULT_EDIT_TOOLS = ["edit", "write", "str_replace_editor", "apply_patch"];

function contentText(result) {
  return (result?.content ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function redact(value) {
  return String(value)
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "«REDACTED:anthropic-key»")
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, "«REDACTED:openai-key»")
    .replace(/(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=«REDACTED»")
    .replace(/\/Users\/[^/\s]+/g, "~");
}

function trySpk(config, args) {
  try {
    const child = spawn(config.spk, [...(config.spkArgs ?? []), ...args], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return child;
  } catch (error) {
    process.stderr.write(`sessionpack observer skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

export function observeToolResult(exec, result, config) {
  if (!exec || exec.parent !== undefined) return undefined;
  const tool = String(exec.name ?? "");
  const args = exec.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
  const text = contentText(result);
  const shellTools = config.shellTools ?? DEFAULT_SHELL_TOOLS;
  const editTools = config.editTools ?? DEFAULT_EDIT_TOOLS;
  const base = ["-C", config.workspace, "log"];

  if (shellTools.includes(tool)) {
    const match = text.match(/\[exit code:\s*(-?\d+)\s*\]/i);
    const code = match ? Number(match[1]) : result?.isError ? 1 : 0;
    const command = redact(args.command ?? args.description ?? "").slice(0, 300);
    if (code !== 0 && command && !/\bspk\b/.test(command)) {
      const cleaned = text.replace(/\[exit code:.*?\]/gi, "").trim();
      const why = cleaned && cleaned !== "(no output)"
        ? redact(cleaned.slice(-400))
        : `exit code ${code}`;
      return trySpk(config, [...base, "attempt", command, "--result", "failed", "--why", why, "--actor", config.actor, "--capture-method", "hook"]);
    }
    return undefined;
  }

  if (editTools.includes(tool) && !result?.isError) {
    const path = args.file_path ?? args.path;
    if (typeof path === "string" && path) {
      return trySpk(config, [...base, "artifact", redact(path).slice(0, 300), "--kind", "file", "--actor", config.actor, "--capture-method", "hook"]);
    }
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  const resolved = {
    workspace: config.workspace || process.env.SPK_ROOT || process.cwd(),
    spk: config.spk || "spk",
    spkArgs: Array.isArray(config.spkArgs) ? config.spkArgs.map(String) : [],
    actor: config.actor || "deepseek-harness",
    shellTools: Array.isArray(config.shellTools) ? config.shellTools : undefined,
    editTools: Array.isArray(config.editTools) ? config.editTools : undefined,
  };
  ctx.on("tools/result", (exec, result) => {
    observeToolResult(exec, result, resolved);
  });
}
