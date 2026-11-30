import { gunzipSync, gzipSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { canonicalJson, sha256 } from "./canonical.js";
import { compile } from "./compile.js";
import { redactText } from "./redact.js";
import { SessionStore, eventShardName } from "./store.js";
import { parseEvent, workspaceSchema, type Event, type Workspace } from "./schema.js";

const BLOCK = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK);
const TEXT_MODE = "0000644";

export interface BundleMetadata {
  spk_version: "0.3";
  packet_id: string;
  created_at: string;
  workspace: { name: string; root: string };
  counts: { events: number; decisions: number; attempts: number };
  files: Record<string, string>;
  redacted: number;
}

export interface ExportBundleOptions {
  since?: string;
  redact?: boolean;
}

export interface ExportBundleResult {
  buffer: Buffer;
  metadata: BundleMetadata;
  filename: string;
}

export interface ImportBundleResult {
  imported: number;
  skipped: number;
  packet_id: string;
  dry_run: boolean;
  target: "current" | "new";
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

function splitName(name: string): { name: string; prefix: string } {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: "" };
  for (let index = name.lastIndexOf("/"); index > 0; index = name.lastIndexOf("/", index - 1)) {
    const prefix = name.slice(0, index);
    const rest = name.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { name: rest, prefix };
  }
  throw new Error(`tar 路径过长：${name}`);
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  const split = splitName(name);
  header.write(split.name, 0, 100, "utf8");
  header.write(TEXT_MODE, 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(size, 12), 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(split.prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

export function createTarGz(files: Map<string, Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const name of [...files.keys()].sort()) {
    validateArchivePath(name);
    const data = files.get(name)!;
    blocks.push(tarHeader(name, data.length), data);
    const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (padding) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(ZERO_BLOCK, ZERO_BLOCK);
  const compressed = gzipSync(Buffer.concat(blocks), { level: 9 });
  compressed.writeUInt32LE(0, 4); // Force gzip header mtime to zero for deterministic bytes.
  compressed[9] = 255; // OS=unknown, so hashes do not depend on the build platform.
  return compressed;
}

function validateArchivePath(name: string): void {
  if (!name || name.startsWith("/") || name.includes("\\") || name.split("/").some((part) => part === ".." || part === "")) {
    throw new Error(`非法 bundle 路径：${name}`);
  }
}

export function readTarGz(buffer: Buffer): Map<string, Buffer> {
  if (buffer.length > 100 * 1024 * 1024) throw new Error("bundle 超过 100 MB 上限");
  const tar = gunzipSync(buffer);
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.equals(ZERO_BLOCK)) break;
    const storedChecksum = Number.parseInt(header.subarray(148, 156).toString("ascii").trim(), 8);
    const checksumHeader = Buffer.from(header);
    checksumHeader.write("        ", 148, 8, "ascii");
    let checksum = 0;
    for (const byte of checksumHeader) checksum += byte;
    if (!Number.isFinite(storedChecksum) || storedChecksum !== checksum) throw new Error("tar header checksum 校验失败");
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    validateArchivePath(name);
    if (files.has(name)) throw new Error(`bundle 包含重复路径：${name}`);
    const type = header.subarray(156, 157).toString("ascii");
    if (type !== "0" && type !== "\0") throw new Error(`bundle 只允许普通文件：${name}`);
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim(), 8);
    if (!Number.isFinite(size) || size < 0) throw new Error(`bundle 文件大小无效：${name}`);
    const start = offset + BLOCK;
    const end = start + size;
    if (end > tar.length) throw new Error(`bundle 文件被截断：${name}`);
    files.set(name, Buffer.from(tar.subarray(start, end)));
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}

function safeWorkspace(workspace: Workspace, redact: boolean): { workspace: Workspace; redacted: number } {
  if (!redact) return { workspace: { ...workspace }, redacted: 0 };
  const result = redactText(workspace.root);
  return { workspace: { ...workspace, root: result.text }, redacted: result.count };
}

export function exportBundle(store: SessionStore, options: ExportBundleOptions = {}): ExportBundleResult {
  const since = options.since;
  if (since && !/^\d{4}-\d{2}-\d{2}T/.test(since)) throw new Error(`--since 必须是 ISO 时间：${since}`);
  const sourceEvents = store.events().filter((event) => !since || event.ts >= since);
  if (!sourceEvents.length) throw new Error("没有可导出的事件");
  const redact = options.redact !== false;
  let redacted = 0;
  const events: Event[] = [];
  for (const event of sourceEvents) {
    if (!redact) { events.push(event); continue; }
    const result = redactText(JSON.stringify(event));
    redacted += result.count;
    events.push(parseEvent(JSON.parse(result.text)));
  }
  const { workspace, redacted: workspaceRedactions } = safeWorkspace(store.workspace(), redact);
  redacted += workspaceRedactions;
  events.sort((left, right) => left.ts.localeCompare(right.ts) || left.id.localeCompare(right.id));
  const packetId = store.packetId();
  const compiled = compile({ events, packetId, workspace, budget: 1000 });
  const packet = compiled.packet;

  const actorGroups = new Map<string, Event[]>();
  for (const event of events) {
    const name = eventShardName(event.actor.name);
    const group = actorGroups.get(name) ?? [];
    group.push(event);
    actorGroups.set(name, group);
  }
  const files = new Map<string, Buffer>();
  for (const [name, group] of [...actorGroups].sort(([left], [right]) => left.localeCompare(right))) {
    files.set(`events/${name}`, Buffer.from(`${group.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8"));
  }
  files.set("workspace.json", Buffer.from(`${JSON.stringify(workspace, null, 2)}\n`, "utf8"));
  files.set("packet.json", Buffer.from(`${JSON.stringify(packet, null, 2)}\n`, "utf8"));
  const manifest = Object.fromEntries([...files].sort(([left], [right]) => left.localeCompare(right)).map(([name, data]) => [name, sha256(data)]));
  const metadata: BundleMetadata = {
    spk_version: "0.3",
    packet_id: packetId,
    created_at: packet.updated_at,
    workspace: { name: workspace.name, root: workspace.root },
    counts: { events: events.length, decisions: packet.decisions.length, attempts: packet.attempts.length },
    files: manifest,
    redacted,
  };
  const archive = new Map(files);
  archive.set("bundle.json", Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, "utf8"));
  return {
    buffer: createTarGz(archive),
    metadata,
    filename: `sessionpack-${packetId}-${packet.updated_at.slice(0, 10).replaceAll("-", "")}.spkb`,
  };
}

export function exportBundleFile(store: SessionStore, path: string, options: ExportBundleOptions = {}): { metadata: BundleMetadata; buffer: Buffer; sha256: string } {
  const result = exportBundle(store, options);
  writeFileSync(path, result.buffer, { mode: 0o600 });
  return { metadata: result.metadata, buffer: result.buffer, sha256: sha256(result.buffer) };
}

export function importBundleBuffer(
  buffer: Buffer,
  store: SessionStore,
  options: { dryRun?: boolean; into?: "current" | "new" } = {},
): ImportBundleResult {
  const files = readTarGz(buffer);
  const bundleRaw = files.get("bundle.json");
  if (!bundleRaw) throw new Error("bundle 缺少 bundle.json");
  let metadata: BundleMetadata;
  try { metadata = JSON.parse(bundleRaw.toString("utf8")) as BundleMetadata; }
  catch { throw new Error("bundle.json 不是有效 JSON"); }
  if (metadata.spk_version !== "0.3") throw new Error(`不支持的 bundle 版本：${metadata.spk_version}`);
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(metadata.packet_id)) throw new Error("bundle packet_id 无效");
  if (!metadata.files || typeof metadata.files !== "object") throw new Error("bundle files 清单缺失");
  for (const [name, expected] of Object.entries(metadata.files)) {
    validateArchivePath(name);
    if (!/^(events\/[A-Za-z0-9_.-]+\.jsonl|workspace\.json|packet\.json)$/.test(name)) throw new Error(`不支持的 bundle 文件：${name}`);
    const data = files.get(name);
    if (!data) throw new Error(`bundle 缺文件：${name}`);
    if (sha256(data) !== expected) throw new Error(`bundle 文件哈希不匹配：${name}`);
  }
  for (const name of files.keys()) {
    if (name !== "bundle.json" && !Object.hasOwn(metadata.files, name)) throw new Error(`bundle 含未登记文件：${name}`);
  }
  const workspaceRaw = files.get("workspace.json");
  if (!workspaceRaw) throw new Error("bundle 缺少 workspace.json");
  workspaceSchema.parse(JSON.parse(workspaceRaw.toString("utf8")));
  const packetRaw = files.get("packet.json");
  if (!packetRaw) throw new Error("bundle 缺少 packet.json");
  const packetSnapshot = JSON.parse(packetRaw.toString("utf8")) as { id?: string };
  if (packetSnapshot.id !== metadata.packet_id) throw new Error("packet.json 与 bundle packet_id 不一致");

  const bundleEvents: Event[] = [];
  const bundleIds = new Set<string>();
  let skipped = 0;
  for (const [name, data] of [...files].sort(([left], [right]) => left.localeCompare(right))) {
    if (!name.startsWith("events/")) continue;
    const lines = data.toString("utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      let event: Event;
      try { event = parseEvent(JSON.parse(line)); }
      catch (error) { throw new Error(`${name}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`); }
      if (bundleIds.has(event.id)) { skipped += 1; return; }
      bundleIds.add(event.id);
      bundleEvents.push(event);
    });
  }
  if (!bundleEvents.length) throw new Error("bundle 没有事件");

  const targetMode = options.into ?? "current";
  let target = store;
  if (targetMode === "new" && !options.dryRun) target = SessionStore.createFromStore(store);
  const currentIds = new Set(target.events().map((event) => event.id));
  const incoming = bundleEvents.filter((event) => {
    if (currentIds.has(event.id)) { skipped += 1; return false; }
    return true;
  });
  const result: ImportBundleResult = {
    imported: incoming.length,
    skipped,
    packet_id: targetMode === "new" && options.dryRun ? "(new)" : target.packetId(),
    dry_run: Boolean(options.dryRun),
    target: targetMode,
  };
  if (options.dryRun) return result;
  target.appendExistingEvents(incoming);
  target.compileAndWrite({ budget: 1000 });
  return result;
}

export function importBundleFile(path: string, store: SessionStore, options: { dryRun?: boolean; into?: "current" | "new" } = {}): ImportBundleResult {
  return importBundleBuffer(readFileSync(path), store, { ...options });
}

export function bundleFilename(path: string): string {
  return basename(path);
}

export function bundleDigest(metadata: BundleMetadata): string {
  return sha256(canonicalJson(metadata));
}
