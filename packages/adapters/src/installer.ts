import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AdapterManifest, CanonicalEvent } from "./registry.js";

type Json = Record<string, unknown>;
const VERSION = "0.2.0";

export interface InstallOptions {
  scope: "project" | "user";
  cwd?: string;
  home?: string;
  dryRun?: boolean;
  configPath?: string;
  now?: string;
  executable?: string;
}
export interface InstallResult {
  changed: boolean;
  created: boolean;
  path: string;
  before: string;
  after: string;
  diff: string;
  wrote: boolean;
}
interface ManagedEntry { hooks?: Array<{ type?: string; command?: string }> }

function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function configPathFor(manifest: AdapterManifest, options: InstallOptions): string {
  if (!manifest.hooks) throw new Error(`${manifest.id} 没有 hooks 接入面`);
  if (options.configPath) return resolve(options.configPath);
  const candidates = manifest.hooks.config;
  const selected = options.scope === "user"
    ? candidates.find((path) => path.startsWith("~"))
    : candidates.find((path) => !path.startsWith("~"));
  if (!selected) throw new Error(`${manifest.id} 没有 ${options.scope} scope 的 hook 配置路径`);
  const home = options.home ?? homedir();
  return selected.startsWith("~") ? join(home, selected.slice(2)) : resolve(options.cwd ?? process.cwd(), selected);
}

function commandFor(manifest: AdapterManifest, event: CanonicalEvent, executable: string): string {
  const command = /\s/.test(executable) ? `"${executable.replaceAll('"', '\\"')}"` : executable;
  return `${command} hook --agent ${manifest.id} --event ${event}`;
}

function ownsCommand(value: unknown, manifest: AdapterManifest): boolean {
  if (!isObject(value)) return false;
  const hooks = Array.isArray(value.hooks) ? value.hooks : [];
  return hooks.some((hook) => {
    if (!isObject(hook) || typeof hook.command !== "string") return false;
    return hook.command.includes(` hook --agent ${manifest.id} `);
  });
}

export function buildManagedConfig(original: Json, manifest: AdapterManifest, uninstall = false, now = new Date().toISOString(), executable = "spk"): Json {
  if (!manifest.hooks || manifest.hooks.format !== "claude-compatible") throw new Error("仅实现 claude-compatible hooks 格式");
  const next = structuredClone(original);
  const originalHooks = isObject(next.hooks) ? next.hooks : {};
  const hooks: Json = {};
  for (const [eventName, entries] of Object.entries(originalHooks)) {
    if (!Array.isArray(entries)) { hooks[eventName] = entries; continue; }
    const kept = entries.filter((entry) => !ownsCommand(entry, manifest));
    if (kept.length) hooks[eventName] = kept;
  }
  if (!uninstall) {
    for (const [rawEvent, canonical] of Object.entries(manifest.hooks.events)) {
      const existing = Array.isArray(hooks[rawEvent]) ? hooks[rawEvent] as unknown[] : [];
      hooks[rawEvent] = [...existing, {
        hooks: [{ type: "command", command: commandFor(manifest, canonical, executable), timeout: 1 }],
      }];
    }
  }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;

  const previousMarker = isObject(next._spk) ? next._spk : {};
  const agents = isObject(previousMarker.agents) ? { ...previousMarker.agents } : {};
  if (uninstall) delete agents[manifest.id];
  else {
    const previous = isObject(agents[manifest.id]) ? agents[manifest.id] as Json : {};
    agents[manifest.id] = { installed_at: typeof previous.installed_at === "string" ? previous.installed_at : now, version: VERSION };
  }
  if (Object.keys(agents).length) {
    next._spk = {
      managed: true,
      version: VERSION,
      ...(previousMarker.createdFile === true ? { createdFile: true } : {}),
      agents,
    };
  } else delete next._spk;
  return next;
}

export function jsonDiff(path: string, before: string, after: string): string {
  if (before === after) return "";
  const lines = [`--- ${path}`, `+++ ${path} (after)`];
  for (const line of before.split("\n")) if (line) lines.push(`-${line}`);
  for (const line of after.split("\n")) if (line) lines.push(`+${line}`);
  return `${lines.join("\n")}\n`;
}

function atomicWrite(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.spk-tmp-${process.pid}`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: mode ?? 0o600 });
  renameSync(temporary, path);
  if (mode) chmodSync(path, mode);
}

export function installHooks(manifest: AdapterManifest, options: InstallOptions): InstallResult {
  const path = configPathFor(manifest, options);
  const created = !existsSync(path);
  const before = created ? "" : readFileSync(path, "utf8");
  let original: Json = {};
  if (before.trim()) {
    try { original = JSON.parse(before) as Json; }
    catch (error) { throw new Error(`${path} 不是有效 JSON，已中止且未写入：${error instanceof Error ? error.message : String(error)}`); }
    if (!isObject(original)) throw new Error(`${path} 顶层必须是对象，已中止`);
  }
  const managed = buildManagedConfig(original, manifest, false, options.now, options.executable ?? "spk");
  if (created) {
    const marker = isObject(managed._spk) ? managed._spk : {};
    managed._spk = {
      managed: true,
      version: VERSION,
      createdFile: true,
      agents: isObject(marker.agents) ? marker.agents : {},
    };
  }
  const after = `${JSON.stringify(managed, null, 2)}\n`;
  const changed = after !== before;
  const diff = jsonDiff(path, before, after);
  const wrote = changed && !options.dryRun;
  if (wrote) {
    const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
    if (before) {
      writeFileSync(`${path}.spk-bak-${(options.now ?? new Date().toISOString()).replace(/[:.]/g, "-")}`, before, { encoding: "utf8", mode });
    }
    atomicWrite(path, after, mode);
  }
  return { changed, created, path, before, after, diff, wrote };
}

export function uninstallHooks(manifest: AdapterManifest, options: InstallOptions): InstallResult {
  const path = configPathFor(manifest, options);
  if (!existsSync(path)) return { changed: false, created: false, path, before: "", after: "", diff: "", wrote: false };
  const before = readFileSync(path, "utf8");
  const original = JSON.parse(before) as Json;
  if (!isObject(original)) throw new Error(`${path} 顶层必须是对象，已中止`);
  const createdFile = isObject(original._spk) && original._spk.createdFile === true;
  const managed = buildManagedConfig(original, manifest, true, options.now);
  if (createdFile && Object.keys(managed).length === 0) {
    if (!options.dryRun) rmSync(path);
    return { changed: true, created: true, path, before, after: "", diff: jsonDiff(path, before, ""), wrote: !options.dryRun };
  }
  const after = `${JSON.stringify(managed, null, 2)}\n`;
  const changed = after !== before;
  if (changed && !options.dryRun) {
    const mode = statSync(path).mode & 0o777;
    writeFileSync(`${path}.spk-bak-${(options.now ?? new Date().toISOString()).replace(/[:.]/g, "-")}`, before, { encoding: "utf8", mode });
    atomicWrite(path, after, mode);
  }
  return { changed, created: false, path, before, after, diff: jsonDiff(path, before, after), wrote: changed && !options.dryRun };
}
