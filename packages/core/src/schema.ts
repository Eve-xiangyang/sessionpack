import { z } from "zod";

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const PHASES = ["exploring", "implementing", "debugging", "reviewing", "blocked", "done"] as const;
export const RESULTS = ["failed", "succeeded", "partial"] as const;
export const CAPTURE_METHODS = ["hook", "mcp", "extension", "manual", "import"] as const;
export type CaptureMethod = typeof CAPTURE_METHODS[number];

const ulid = z.string().regex(ULID_PATTERN);
const isots = z.string().regex(ISO_PATTERN);
const id = (prefix: "D" | "A" | "T") => z.string().regex(new RegExp(`^${prefix}[0-9]+$`));
const findingId = z.string().regex(/^(F[0-9]+|[A-Za-z][A-Za-z0-9_-]{1,31})$/);

export const actorSchema = z.object({
  kind: z.enum(["agent", "human", "system"]),
  name: z.string().min(1),
  model: z.string().optional(),
}).strict();
export type Actor = z.infer<typeof actorSchema>;

export const workspaceSchema = z.object({
  name: z.string().min(1),
  root: z.string(),
  branch: z.string().nullable().optional(),
}).strict();
export type Workspace = z.infer<typeof workspaceSchema>;

export const dataSchemas = {
  "goal.set": z.object({ goal: z.string().min(1), success_criteria: z.array(z.string()).optional(), constraints: z.array(z.string()).optional() }).strict(),
  "phase.set": z.object({ phase: z.enum(PHASES) }).strict(),
  "focus.set": z.object({ text: z.string() }).strict(),
  "decision.add": z.object({ id: id("D").optional(), statement: z.string().min(1), rationale: z.string().optional(), supersedes: id("D").optional() }).strict(),
  "attempt.add": z.object({ id: id("A").optional(), what: z.string().min(1), why: z.string(), result: z.enum(RESULTS), evidence: z.array(z.string()).optional() }).strict(),
  "finding.add": z.object({ id: findingId.optional(), statement: z.string().min(1), source: z.string().optional(), confidence: z.enum(["high", "low"]).optional() }).strict(),
  "todo.add": z.object({ text: z.string().min(1), owner: z.enum(["agent", "human"]).optional() }).strict(),
  "todo.done": z.object({ id: id("T") }).strict(),
  "artifact.add": z.object({ kind: z.enum(["file", "url", "command", "snippet"]), ref: z.string().min(1), note: z.string().optional() }).strict(),
  "question.add": z.object({ text: z.string().min(1) }).strict(),
  "turn.capture": z.object({ role: z.enum(["user", "assistant", "system", "tool"]), text: z.string(), ref: z.string().optional() }).strict(),
  "packet.import": z.object({ packet: z.record(z.unknown()) }).strict(),
  "patch.apply": z.object({ patch: z.record(z.unknown()), stale: z.boolean().optional() }).strict(),
  note: z.object({ text: z.string() }).strict(),
} as const;

export type EventType = keyof typeof dataSchemas;
export type EventData<T extends EventType = EventType> = z.infer<(typeof dataSchemas)[T]>;
export type Event = {
  [T in EventType]: {
    v: 1;
    id: string;
    ts: string;
    actor: Actor;
    type: T;
    data: EventData<T>;
    caused_by?: string;
    session_ref?: { agent?: string; session_id?: string; capture_method?: CaptureMethod };
  }
}[EventType];

const eventBase = z.object({
  v: z.literal(1),
  id: ulid,
  ts: isots,
  actor: actorSchema,
  type: z.enum(Object.keys(dataSchemas) as [EventType, ...EventType[]]),
  data: z.record(z.unknown()),
  caused_by: z.string().optional(),
  session_ref: z.object({ agent: z.string().optional(), session_id: z.string().optional(), capture_method: z.enum(CAPTURE_METHODS).optional() }).strict().optional(),
}).strict();

export function parseEvent(input: unknown): Event {
  const event = eventBase.parse(input);
  dataSchemas[event.type].parse(event.data);
  return event as Event;
}

export const patchSchema = z.object({
  spk_version: z.literal("0.1"),
  base: ulid,
  add: z.object({
    decisions: z.array(z.object({ statement: z.string().min(1).max(300), rationale: z.string().max(300).optional(), supersedes: id("D").optional() }).strict()).max(10).optional(),
    attempts: z.array(z.object({ what: z.string().min(1).max(300), why: z.string().max(300).optional(), result: z.enum(RESULTS) }).strict()).max(10).optional(),
    findings: z.array(z.object({ statement: z.string().min(1).max(300), confidence: z.enum(["high", "low"]).optional() }).strict()).max(10).optional(),
    next_actions: z.array(z.object({ text: z.string().min(1).max(300) }).strict()).max(10).optional(),
  }).strict().optional(),
  set: z.object({
    "intent.goal": z.string().max(300).optional(),
    "state.phase": z.enum(PHASES).optional(),
    "state.current_focus": z.string().max(300).optional(),
  }).strict().optional(),
}).strict();
export type Patch = z.infer<typeof patchSchema>;
export function parsePatch(input: unknown): Patch { return patchSchema.parse(input); }

export interface Decision { id: string; ts: string; statement: string; rationale: string; status: "active" | "superseded"; supersedes: string | null; }
export interface Attempt {
  id: string; ts: string; what: string; why: string; result: typeof RESULTS[number]; evidence: string[];
  /** 窗口内被合并的重复次数；仅在 >1 时出现（事件流仍保留每一条原始事件）。 */
  repeats?: number;
}
export interface Finding { id: string; statement: string; source: string; confidence: "high" | "low"; }
export interface Todo { id: string; text: string; owner: "agent" | "human"; status: "todo" | "doing" | "done"; }
export interface Artifact { kind: "file" | "url" | "command" | "snippet"; ref: string; note: string; hash?: string; }
export interface Source { agent: string; model?: string; session_id?: string; message_range?: [number, number]; captured_at: string; capture_method: CaptureMethod; }
export interface ChainEntry { op: "compile" | "merge" | "patch" | "import"; by: string; at: string; prev: string | null; self: string; }

export interface Packet {
  spk_version: "0.1";
  id: string;
  created_at: string;
  updated_at: string;
  workspace: Workspace;
  intent: { goal: string; success_criteria: string[]; constraints: string[] };
  state: { phase: typeof PHASES[number]; current_focus: string; next_actions: Todo[] };
  decisions: Decision[];
  attempts: Attempt[];
  findings: Finding[];
  artifacts: Artifact[];
  open_questions: string[];
  archive: { decisions: Decision[]; attempts: Attempt[]; findings: Finding[] };
  provenance: { sources: Source[]; chain: ChainEntry[]; redacted: number };
  payload: { type: "none" | "transcript"; path?: string; hash?: string };
}

export interface CompileInput {
  events: Event[];
  packetId: string;
  workspace: Workspace;
  budget?: number;
  tier?: "T0" | "T1" | "T2";
  by?: string;
  captureMethodFor?: (event: Event) => CaptureMethod;
}
export interface CompileResult { packet: Packet; markdown: string; tier: "T0" | "T1" | "T2"; tokens: number; warnings: string[]; }

export function formatZodError(error: z.ZodError): string {
  return error.issues.map((issue) => `/${issue.path.join("/")} ${issue.message}`).join("\n");
}
