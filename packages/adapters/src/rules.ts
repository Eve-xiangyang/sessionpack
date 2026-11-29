import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson, SessionStore, sha256, type Packet } from "@spk/core";
import { loadManifests, type AdapterManifest } from "./registry.js";

const BEGIN = "spk:rules:begin";
const BEGIN_PATTERN = /<!-- spk:rules:begin(?:\s+[^>]*)?-->/;
const END = "<!-- spk:rules:end -->";

function packetDigest(packet: Packet): string {
  return sha256(canonicalJson(packet)).replace(/^sha256:/, "").slice(0, 8);
}

export interface RulesSyncOptions {
  cwd?: string;
  budget?: number;
  dryRun?: boolean;
  agent?: string;
  now?: string;
}
export interface RulesSyncResult {
  path: string;
  changed: boolean;
  wrote: boolean;
  before: string;
  after: string;
  diff: string;
  at: string;
  digest: string;
}

export function renderRulesBlock(markdown: string, agent: string, at: string, digest: string): string {
  return `<!-- ${BEGIN} agent=${agent} at=${at} digest=${digest} -->
## SessionPack 当前状态（自动生成，勿手改）

${markdown.trim()}

### 协作约定
- 做出技术/架构决定后，运行：\`spk log decision "<内容>" --rationale "<理由>" --actor ${agent}\`
- 某方案失败、准备换路前，运行：\`spk log attempt "<内容>" --result failed --why "<原因>" --actor ${agent}\`
- 发现需要大量搜索才确认的环境事实，运行：\`spk log finding "<内容>" --actor ${agent} --confidence high\`
- 完成一批状态更新后，运行：\`spk sync --agent ${agent}\`，让本区块与本机 packet 保持同步
${END}`;
}

function replaceBlock(before: string, block: string, uninstall = false): string {
  const marker = before.match(BEGIN_PATTERN);
  const start = marker?.index ?? -1;
  const end = start >= 0 ? before.indexOf(END, start) : -1;
  if (start >= 0 && end >= start) {
    const tail = before.slice(end + END.length);
    if (uninstall) return `${before.slice(0, start)}${tail}`.replace(/\n{3,}/g, "\n\n").trimEnd() + (tail.endsWith("\n") ? "\n" : "");
    return `${before.slice(0, start)}${block}${tail}`;
  }
  if (uninstall) return before;
  const separator = before && !before.endsWith("\n") ? "\n\n" : before ? "\n" : "";
  return `${before}${separator}${block}${before ? "\n" : ""}`;
}

function lineDiff(path: string, before: string, after: string): string {
  if (before === after) return "";
  return [`--- ${path}`, `+++ ${path} (after)`, ...before.split("\n").filter(Boolean).map((line) => `-${line}`), ...after.split("\n").filter(Boolean).map((line) => `+${line}`)].join("\n") + "\n";
}

export function syncRules(manifest: AdapterManifest, options: RulesSyncOptions = {}): RulesSyncResult[] {
  if (!manifest.rules) throw new Error(`${manifest.id} 没有 rules 接入面`);
  const cwd = resolve(options.cwd ?? process.cwd());
  const store = SessionStore.resolve(cwd);
  const compiled = store.compile({ budget: options.budget ?? 1000 });
  const at = compiled.packet.updated_at;
  const digest = packetDigest(compiled.packet);
  const block = renderRulesBlock(compiled.markdown, manifest.id, at, digest);
  return manifest.rules.files.map((relative) => {
    const path = join(cwd, relative);
    const created = !existsSync(path);
    const before = created ? "" : readFileSync(path, "utf8");
    const after = replaceBlock(before, block);
    const changed = before !== after;
    const wrote = changed && !options.dryRun;
    if (wrote) {
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.spk-tmp-${process.pid}`;
      writeFileSync(temporary, after, "utf8");
      renameSync(temporary, path);
    }
    return { path, changed, wrote, before, after, diff: lineDiff(path, before, after), at, digest };
  });
}

export function uninstallRules(manifest: AdapterManifest, options: RulesSyncOptions = {}): RulesSyncResult[] {
  if (!manifest.rules) throw new Error(`${manifest.id} 没有 rules 接入面`);
  const cwd = resolve(options.cwd ?? process.cwd());
  return manifest.rules.files.map((relative) => {
    const path = join(cwd, relative);
    if (!existsSync(path)) return { path, changed: false, wrote: false, before: "", after: "", diff: "", at: "", digest: "" };
    const before = readFileSync(path, "utf8");
    const after = replaceBlock(before, "", true);
    const changed = before !== after;
    if (changed && !options.dryRun) writeFileSync(path, after, "utf8");
    return { path, changed, wrote: changed && !options.dryRun, before, after, diff: lineDiff(path, before, after), at: "", digest: "" };
  });
}

function workspaceRulesConfig(cwd: string): { autoSync: boolean; budget: number } {
  let autoSync = process.env.SPK_AUTO_SYNC !== "0";
  let budget = 1000;
  try {
    const store = SessionStore.resolve(cwd);
    if (!store.spkRoot) return { autoSync, budget };
    const path = join(store.spkRoot, "config.json");
    if (existsSync(path)) {
      const config = JSON.parse(readFileSync(path, "utf8")) as { rules?: { auto_sync?: boolean; budget?: number } };
      if (config.rules?.auto_sync === false) autoSync = false;
      if (Number.isFinite(config.rules?.budget)) budget = Number(config.rules?.budget);
    }
  } catch { autoSync = false; }
  return { autoSync, budget: Math.max(1, budget) };
}

function markerAgent(content: string): string {
  const marker = content.match(BEGIN_PATTERN)?.[0] ?? "";
  return marker.match(/\bagent=([a-z0-9-]+)\b/)?.[1]
    ?? content.match(/--actor ([a-z0-9-]+)/)?.[1]
    ?? "";
}

export function autoSyncRules(cwd = process.cwd(), manifests = loadManifests()): RulesSyncResult[] {
  const config = workspaceRulesConfig(cwd);
  if (!config.autoSync) return [];
  const results: RulesSyncResult[] = [];
  const seen = new Set<string>();
  for (const manifest of manifests) {
    if (!manifest.rules) continue;
    for (const relative of manifest.rules.files) {
      const path = join(cwd, relative);
      if (seen.has(path) || !existsSync(path)) continue;
      const content = readFileSync(path, "utf8");
      if (!BEGIN_PATTERN.test(content) || markerAgent(content) !== manifest.id) continue;
      seen.add(path);
      results.push(...syncRules(manifest, { cwd, budget: config.budget }));
    }
  }
  return results;
}

export interface RulesState {
  path: string;
  agent: string;
  at: string;
  digest: string;
  currentDigest: string;
  stale: boolean;
}

export function inspectRules(cwd = process.cwd(), manifests = loadManifests()): RulesState[] {
  const store = SessionStore.resolve(cwd);
  const packet = store.compile({ budget: workspaceRulesConfig(cwd).budget }).packet;
  const currentDigest = packetDigest(packet);
  const states: RulesState[] = [];
  const seen = new Set<string>();
  for (const manifest of manifests) {
    if (!manifest.rules) continue;
    for (const relative of manifest.rules.files) {
      const path = join(cwd, relative);
      if (seen.has(path) || !existsSync(path)) continue;
      const content = readFileSync(path, "utf8");
      const marker = content.match(BEGIN_PATTERN)?.[0];
      if (!marker) continue;
      const agent = markerAgent(content);
      if (agent && agent !== manifest.id) continue;
      seen.add(path);
      const at = marker.match(/\bat=([^\s]+)/)?.[1] ?? "";
      const digest = marker.match(/\bdigest=([0-9a-f]+)/)?.[1] ?? "";
      states.push({ path, agent, at, digest, currentDigest, stale: digest !== currentDigest });
    }
  }
  return states;
}
