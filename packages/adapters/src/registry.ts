import { existsSync, readFileSync, readdirSync } from "node:fs";
import { embeddedManifests } from "./generated-manifests.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { formatZodError } from "@spk/core";

export const CANONICAL_EVENTS = ["session-start", "post-tool", "pre-compact", "stop", "session-end"] as const;
export type CanonicalEvent = typeof CANONICAL_EVENTS[number];
export type HookInputFormat = "claude-json" | "codex-json" | "gemini-json" | "cursor-json";
export type HookOutputFormat = "claude-json" | "gemini-json" | "cursor-json" | "text";

const manifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  homepage: z.string().url().optional(),
  detect: z.object({
    bin: z.array(z.string()).default([]),
    config_dirs: z.array(z.string()).default([]),
    rules_files: z.array(z.string()).default([]),
  }).strict(),
  hooks: z.object({
    config: z.array(z.string()).min(1),
    format: z.enum(["claude-compatible"]),
    events: z.record(z.enum(CANONICAL_EVENTS)),
    input: z.enum(["claude-json", "codex-json", "gemini-json", "cursor-json"]),
    output: z.enum(["claude-json", "gemini-json", "cursor-json", "text"]),
    edit_tools: z.array(z.string()).default([]),
    shell_tools: z.array(z.string()).default([]),
  }).strict().optional(),
  rules: z.object({ files: z.array(z.string()), format: z.literal("html-comment") }).strict().optional(),
  transcript: z.object({ glob: z.string(), parser: z.string() }).strict().optional(),
  mcp: z.object({ config: z.array(z.string()), format: z.string(), server: z.record(z.unknown()) }).strict().optional(),
  reliability: z.object({ inbound: z.string(), outbound: z.string() }).strict().optional(),
}).strict();
export type AdapterManifest = z.infer<typeof manifestSchema>;

export function expandHome(path: string, home = homedir()): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function manifestDirectories(): string[] {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return [...new Set([
    process.env.SPK_MANIFESTS,
    join(moduleDir, "manifests"),
    join(moduleDir, "..", "manifests"),
    join(moduleDir, "..", "..", "manifests"),
  ].filter((value): value is string => Boolean(value)))];
}

export function findManifestDirectory(): string | undefined {
  for (const directory of manifestDirectories()) {
    if (existsSync(directory) && readdirSync(directory).some((name) => name.endsWith(".json"))) return resolve(directory);
  }
  return undefined;
}

export function manifestDirectory(): string {
  return findManifestDirectory() ?? "<embedded>";
}

function parseManifest(name: string, value: unknown): AdapterManifest {
  const result = manifestSchema.safeParse(value);
  if (!result.success) throw new Error(`${name}: manifest 校验失败\n${formatZodError(result.error)}`);
  return result.data;
}

export function loadManifests(directory?: string): AdapterManifest[] {
  if (directory || findManifestDirectory()) {
    const target = directory ?? findManifestDirectory()!;
    return readdirSync(target)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => {
        let value: unknown;
        try { value = JSON.parse(readFileSync(join(target, name), "utf8")); }
        catch (error) { throw new Error(`${name}: JSON 解析失败：${error instanceof Error ? error.message : String(error)}`); }
        return parseManifest(name, value);
      });
  }
  return Object.entries(embeddedManifests)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, value]) => parseManifest(`${id}.json`, value));
}

export function getManifest(id: string, directory?: string): AdapterManifest {
  const manifest = loadManifests(directory).find((candidate) => candidate.id === id);
  if (!manifest) throw new Error(`未知 adapter：${id}`);
  return manifest;
}

export function loadCustomManifest(path: string): AdapterManifest {
  const value = JSON.parse(readFileSync(resolve(path), "utf8")) as unknown;
  const result = manifestSchema.safeParse(value);
  if (!result.success) throw new Error(`自定义 manifest 校验失败\n${formatZodError(result.error)}`);
  return result.data;
}

export function commandExists(bin: string): boolean {
  return spawnSync("which", [bin], { stdio: "ignore" }).status === 0;
}

export interface DetectionResult {
  manifest: AdapterManifest;
  detected: boolean;
  bins: string[];
  configDirs: string[];
  rulesFiles: string[];
  mainChannel: "A" | "B" | "C" | "E";
}

export function detectAdapters(cwd = process.cwd(), home = homedir(), manifests = loadManifests()): DetectionResult[] {
  return manifests.map((manifest) => {
    const bins = manifest.detect.bin.filter(commandExists);
    const configDirs = manifest.detect.config_dirs.map((path) => expandHome(path, home)).filter(existsSync);
    const rulesFiles = manifest.detect.rules_files.map((path) => join(cwd, path)).filter(existsSync);
    const mainChannel = manifest.hooks ? "A" : manifest.mcp ? "B" : manifest.rules ? "C" : "E";
    return { manifest, detected: bins.length + configDirs.length + rulesFiles.length > 0, bins, configDirs, rulesFiles, mainChannel };
  });
}
