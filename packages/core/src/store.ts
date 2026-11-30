import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { compile, verifyPacketChain } from "./compile.js";
import { resolveCaptureMethod } from "./capture-registry.js";
import { UlidFactory, newUlid } from "./clock.js";
import { canonicalJson } from "./canonical.js";
import { actorSchema, parseEvent, workspaceSchema, type Actor, type CaptureMethod, type CompileResult, type Event, type EventData, type EventType, type Workspace } from "./schema.js";

function readJson<T>(path: string): T { return JSON.parse(readFileSync(path, "utf8")) as T; }
function writeJson(path: string, value: unknown): void { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8"); }
export function eventShardName(actor: string): string {
  if (actor === "manual") return "manual.jsonl";
  const safe = actor.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 60) || "actor";
  let hash = 2166136261;
  for (const char of actor) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return `${safe}-${(hash >>> 0).toString(16).padStart(8, "0")}.jsonl`;
}

export interface EventSpec<T extends EventType = EventType> { type: T; data: EventData<T>; }

export class SessionStore {
  constructor(readonly packetDir: string, readonly spkRoot?: string) {}

  static resolve(start?: string): SessionStore {
    let base = resolve(start || process.env.SPK_ROOT || process.cwd());
    const home = resolve(homedir());
    const filesystemRoot = parse(base).root;
    while (true) {
      if (existsSync(join(base, "HEAD.json")) && existsSync(join(base, "workspace.json"))) return new SessionStore(base);
      const spkRoot = base.endsWith("/.spk") ? base : join(base, ".spk");
      if (existsSync(join(spkRoot, "HEAD.json"))) {
        const current = readJson<{ current: string }>(join(spkRoot, "HEAD.json")).current;
        return new SessionStore(join(spkRoot, "packets", current), spkRoot);
      }
      if (base === home || base === filesystemRoot || existsSync(join(base, ".git"))) break;
      const parent = dirname(base);
      if (parent === base) break;
      base = parent;
    }
    throw new Error(`SessionPack 尚未初始化：从 ${resolve(start || process.env.SPK_ROOT || process.cwd())} 向上未找到 .spk/`);
  }

  static initialize(workspaceDir: string, name?: string): SessionStore {
    const root = resolve(workspaceDir);
    const spkRoot = join(root, ".spk");
    if (existsSync(join(spkRoot, "HEAD.json"))) {
      const existing = SessionStore.resolve(root);
      if (!existsSync(join(spkRoot, "config.json"))) {
        writeJson(join(spkRoot, "config.json"), { rules: { auto_sync: true, budget: 1000 } });
      }
      return existing;
    }
    const id = newUlid();
    const packetDir = join(spkRoot, "packets", id);
    mkdirSync(join(packetDir, "events"), { recursive: true });
    mkdirSync(join(packetDir, "blobs"), { recursive: true });
    const workspace: Workspace = { name: name ?? root.split("/").at(-1)!, root, branch: null };
    writeJson(join(spkRoot, "workspace.json"), workspace);
    writeJson(join(spkRoot, "HEAD.json"), { current: id });
    writeJson(join(packetDir, "workspace.json"), workspace);
    writeJson(join(packetDir, "HEAD.json"), { current: id });
    if (!existsSync(join(spkRoot, "config.json"))) {
      writeJson(join(spkRoot, "config.json"), { rules: { auto_sync: true, budget: 1000 } });
    }
    writeFileSync(join(spkRoot, ".gitignore"), "*\n", "utf8");
    const gitignore = join(root, ".gitignore");
    const previous = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
    if (!previous.split(/\r?\n/).includes(".spk/")) appendFileSync(gitignore, `${previous && !previous.endsWith("\n") ? "\n" : ""}.spk/\n`, "utf8");
    return new SessionStore(packetDir, spkRoot);
  }

  static create(workspaceDir: string, goal?: string): SessionStore {
    const store = SessionStore.createFromStore(SessionStore.resolve(resolve(workspaceDir)));
    if (goal) store.appendMany("manual", [{ type: "goal.set", data: { goal } }]);
    return store;
  }

  static createFromStore(existing: SessionStore): SessionStore {
    if (!existing.spkRoot) throw new Error("当前 packet 不在 .spk 工作区中，无法新建 packet");
    const id = newUlid();
    const packetDir = join(existing.spkRoot, "packets", id);
    mkdirSync(join(packetDir, "events"), { recursive: true });
    mkdirSync(join(packetDir, "blobs"), { recursive: true });
    const workspace = existing.workspace();
    writeJson(join(packetDir, "workspace.json"), workspace);
    writeJson(join(packetDir, "HEAD.json"), { current: id });
    writeJson(join(existing.spkRoot, "HEAD.json"), { current: id });
    return new SessionStore(packetDir, existing.spkRoot);
  }

  packetId(): string { return readJson<{ current: string }>(join(this.packetDir, "HEAD.json")).current; }
  workspace(): Workspace { return workspaceSchema.parse(readJson(join(this.packetDir, "workspace.json"))); }
  events(): Event[] {
    const directory = join(this.packetDir, "events");
    if (!existsSync(directory)) return [];
    const events: Event[] = [];
    for (const file of readdirSync(directory).filter((name) => name.endsWith(".jsonl")).sort()) {
      const lines = readFileSync(join(directory, file), "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!line.trim()) return;
        try { events.push(parseEvent(JSON.parse(line))); }
        catch (error) { throw new Error(`${file}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`); }
      });
    }
    return events;
  }

  appendMany(actorName: string, specs: EventSpec[], options: { now?: string; kind?: Actor["kind"]; model?: string; sessionId?: string; captureMethod?: CaptureMethod } = {}): Event[] {
    const now = options.now ?? new Date().toISOString();
    const actor = actorSchema.parse({ kind: options.kind ?? (actorName === "manual" ? "human" : "agent"), name: actorName, ...(options.model ? { model: options.model } : {}) });
    const factory = new UlidFactory();
    const sessionRef = options.sessionId || options.captureMethod
      ? { agent: actorName, ...(options.sessionId ? { session_id: options.sessionId } : {}), ...(options.captureMethod ? { capture_method: options.captureMethod } : {}) }
      : undefined;
    const events = specs.map((spec) => ({
      v: 1 as const, id: factory.next(now), ts: now, actor, type: spec.type, data: spec.data,
      ...(sessionRef ? { session_ref: sessionRef } : {}),
    })) as Event[];
    for (const event of events) parseEvent(event);
    if (events.length) {
      const path = join(this.packetDir, "events", eventShardName(actorName));
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    }
    return events;
  }

  appendExistingEvents(events: Event[]): number {
    if (!events.length) return 0;
    for (const event of events) parseEvent(event);
    const groups = new Map<string, Event[]>();
    for (const event of events) {
      const name = eventShardName(event.actor.name);
      const group = groups.get(name) ?? [];
      group.push(event);
      groups.set(name, group);
    }
    for (const [name, group] of groups) {
      const path = join(this.packetDir, "events", name);
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${group.map((event) => JSON.stringify(event)).join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    }
    return events.length;
  }

  compile(options: { budget?: number; tier?: "T0" | "T1" | "T2"; by?: string; captureMethodFor?: (event: Event) => CaptureMethod } = {}): CompileResult {
    return compile({ events: this.events(), packetId: this.packetId(), workspace: this.workspace(), captureMethodFor: resolveCaptureMethod, ...options });
  }

  compileAndWrite(options: { budget?: number; tier?: "T0" | "T1" | "T2"; by?: string; captureMethodFor?: (event: Event) => CaptureMethod } = {}): CompileResult {
    const result = this.compile(options);
    writeJson(join(this.packetDir, "packet.json"), result.packet);
    writeFileSync(join(this.packetDir, "packet.md"), result.markdown, "utf8");
    return result;
  }

  validate(): { eventCount: number; idempotent: boolean; chainValid: boolean } {
    const first = this.compile();
    const second = this.compile();
    const strip = (result: CompileResult) => {
      const packet = structuredClone(result.packet);
      packet.provenance.chain = [];
      return canonicalJson(packet);
    };
    const idempotent = strip(first) === strip(second) && first.markdown === second.markdown;
    const chainValid = verifyPacketChain(first.packet);
    if (!idempotent || !chainValid) throw new Error(`校验失败：idempotent=${idempotent}, chain=${chainValid}`);
    return { eventCount: this.events().length, idempotent, chainValid };
  }
}
