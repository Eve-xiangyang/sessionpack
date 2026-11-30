import { canonicalJson, sha256 } from "./canonical.js";
import { renderWithBudget } from "./render.js";
import type { Attempt, CaptureMethod, CompileInput, CompileResult, Decision, Event, Finding, Packet, Source, Workspace } from "./schema.js";

function normalizeStatement(text: string): string {
  return text.normalize("NFKC").replace(/\s/g, "").toLowerCase();
}
function levenshtein(a: string, b: string): number {
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}
export function statementSimilarity(a: string, b: string): number {
  const left = normalizeStatement(a);
  const right = normalizeStatement(b);
  const longest = Math.max(left.length, right.length);
  return longest ? 1 - levenshtein(left, right) / longest : 1;
}

/**
 * 重复的失败尝试会在窗口内合并为一条（渲染为「重复 N 次」）。
 * 事件流中仍保留每一条原始事件，合并只发生在 packet 投影层。
 */
export const ATTEMPT_MERGE_WINDOW_MS = 10 * 60 * 1000;

function mergeCandidate(attempts: Attempt[], event: Event & { type: "attempt.add" }): Attempt | undefined {
  const at = Date.parse(event.ts);
  const what = normalizeStatement(event.data.what);
  const why = normalizeStatement(event.data.why);
  // 只合并「完全相同」的失败；相似但不同的命令不是重复，合并会丢信息。
  return attempts.find((attempt) =>
    attempt.result === event.data.result
    && normalizeStatement(attempt.what) === what
    && normalizeStatement(attempt.why) === why
    && at - Date.parse(attempt.ts) <= ATTEMPT_MERGE_WINDOW_MS,
  );
}

interface IdAllocator { allocate(explicit?: string): string; }
function ids(events: Event[], type: Event["type"], prefix: string): IdAllocator {
  const used = new Set<string>();
  for (const event of events) {
    if (event.type !== type) continue;
    const value = (event.data as { id?: string }).id;
    if (value) used.add(value);
  }
  let next = 1;
  return {
    allocate(explicit?: string) {
      if (explicit) { used.add(explicit); return explicit; }
      while (used.has(`${prefix}${next}`)) next += 1;
      const value = `${prefix}${next++}`;
      used.add(value);
      return value;
    },
  };
}

function buildSources(events: Event[], resolver?: (event: Event) => Source["capture_method"]): Source[] {
  const sources = new Map<string, Source & { kind: string }>();
  for (const event of events) {
    const key = `${event.actor.kind}:${event.actor.name}`;
    const existing = sources.get(key);
    const sessionId = event.session_ref?.session_id;
    const capture = event.session_ref?.capture_method;
    if (existing) {
      existing.captured_at = event.ts;
      if (!existing.model && event.actor.model) existing.model = event.actor.model;
      if (!existing.session_id && sessionId) existing.session_id = sessionId;
      if (capture) existing.capture_method = capture;
    } else {
      sources.set(key, {
        kind: event.actor.kind,
        agent: event.actor.name,
        ...(event.actor.model ? { model: event.actor.model } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
        captured_at: event.ts,
        capture_method: capture ?? resolver?.(event) ?? "import",
      });
    }
  }
  return [...sources.values()].map(({ kind: _kind, ...source }) => source);
}

function keepRecent<T>(items: T[], limit: number): { kept: T[]; archived: T[] } {
  return items.length <= limit
    ? { kept: items, archived: [] }
    : { kept: items.slice(items.length - limit), archived: items.slice(0, items.length - limit) };
}

function attemptClassKey(what: string): string {
  return what.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().split(" ").slice(0, 3).join(" ");
}

function retainAttempts(attempts: Attempt[]): { kept: Attempt[]; archived: Attempt[] } {
  if (attempts.length <= 30) return { kept: attempts, archived: [] };
  const grouped: Attempt[] = [];
  const failedClasses = new Map<string, Attempt>();
  for (const attempt of attempts) {
    if (attempt.result !== "failed") {
      grouped.push(attempt);
      continue;
    }
    const key = attemptClassKey(attempt.what) || "(empty)";
    const existing = failedClasses.get(key);
    if (!existing) {
      const representative = { ...attempt, evidence: [...attempt.evidence], repeats: attempt.repeats };
      failedClasses.set(key, representative);
      grouped.push(representative);
      continue;
    }
    const added = attempt.repeats ?? 1;
    existing.repeats = (existing.repeats ?? 1) + added;
    for (const evidence of attempt.evidence) if (!existing.evidence.includes(evidence)) existing.evidence.push(evidence);
  }
  if (grouped.length <= 30) return { kept: grouped, archived: [] };

  const failed = grouped.filter((attempt) => attempt.result === "failed");
  const others = grouped.filter((attempt) => attempt.result !== "failed");
  const keptFailed = failed.length <= 30 ? failed : failed.slice(-30);
  const keptSet = new Set(keptFailed);
  for (const attempt of others.slice(-(30 - keptFailed.length))) keptSet.add(attempt);
  return {
    kept: grouped.filter((attempt) => keptSet.has(attempt)),
    archived: grouped.filter((attempt) => !keptSet.has(attempt)),
  };
}

export function compile(input: CompileInput): CompileResult {
  if (!input.events.length) throw new Error("没有事件，无法推导 created_at / updated_at");
  const events = [...input.events].sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
  const warnings: string[] = [];
  const decisionIds = ids(events, "decision.add", "D");
  const attemptIds = ids(events, "attempt.add", "A");
  const findingIds = ids(events, "finding.add", "F");
  const todoIds = ids(events, "todo.add", "T");
  const packet: Packet = {
    spk_version: "0.1",
    id: input.packetId,
    created_at: events[0].ts,
    updated_at: events[events.length - 1].ts,
    workspace: input.workspace as Workspace,
    intent: { goal: "", success_criteria: [], constraints: [] },
    state: { phase: "exploring", current_focus: "", next_actions: [] },
    decisions: [],
    attempts: [],
    findings: [],
    artifacts: [],
    open_questions: [],
    archive: { decisions: [], attempts: [], findings: [] },
    provenance: { sources: buildSources(events, input.captureMethodFor), chain: [], redacted: 0 },
    payload: { type: "none" },
  };

  for (const event of events) {
    switch (event.type) {
      case "goal.set":
        packet.intent.goal = event.data.goal;
        if (event.data.success_criteria !== undefined) packet.intent.success_criteria = [...event.data.success_criteria];
        if (event.data.constraints !== undefined) packet.intent.constraints = [...event.data.constraints];
        break;
      case "phase.set": packet.state.phase = event.data.phase; break;
      case "focus.set": packet.state.current_focus = event.data.text; break;
      case "decision.add": {
        if (packet.decisions.some((decision) => statementSimilarity(decision.statement, event.data.statement) >= 0.9)) break;
        packet.decisions.push({
          id: decisionIds.allocate(event.data.id), ts: event.ts, statement: event.data.statement,
          rationale: event.data.rationale ?? "", status: "active", supersedes: event.data.supersedes ?? null,
        });
        break;
      }
      case "attempt.add": {
        const repeated = event.data.id ? undefined : mergeCandidate(packet.attempts, event);
        if (repeated) {
          repeated.repeats = (repeated.repeats ?? 1) + 1;
          for (const item of event.data.evidence ?? []) if (!repeated.evidence.includes(item)) repeated.evidence.push(item);
          break;
        }
        packet.attempts.push({
          id: attemptIds.allocate(event.data.id), ts: event.ts, what: event.data.what, why: event.data.why,
          result: event.data.result, evidence: [...(event.data.evidence ?? [])],
        });
        break;
      }
      case "finding.add":
        packet.findings.push({
          id: findingIds.allocate(event.data.id), statement: event.data.statement,
          source: event.data.source ?? "", confidence: event.data.confidence ?? "high",
        });
        break;
      case "todo.add":
        packet.state.next_actions.push({ id: todoIds.allocate(), text: event.data.text, owner: event.data.owner ?? "agent", status: "todo" });
        break;
      case "todo.done": {
        const todo = packet.state.next_actions.find((item) => item.id === event.data.id);
        if (todo) todo.status = "done";
        else warnings.push(`todo.done 目标 ${event.data.id} 不存在`);
        break;
      }
      case "artifact.add":
        packet.artifacts.push({ kind: event.data.kind, ref: event.data.ref, note: event.data.note ?? "" });
        break;
      case "question.add": packet.open_questions.push(event.data.text); break;
      default: break;
    }
  }

  for (const decision of packet.decisions) {
    if (!decision.supersedes) continue;
    const target = packet.decisions.find((candidate) => candidate.id === decision.supersedes);
    if (target) target.status = "superseded";
    else warnings.push(`${decision.id} supersedes 不存在的 ${decision.supersedes}`);
  }

  const decisions = keepRecent(packet.decisions, 30);
  packet.decisions = decisions.kept;
  packet.archive.decisions = decisions.archived;
  const attempts = retainAttempts(packet.attempts);
  packet.attempts = attempts.kept;
  packet.archive.attempts = attempts.archived;
  const findings = keepRecent(packet.findings, 50);
  packet.findings = findings.kept;
  packet.archive.findings = findings.archived;
  if (packet.artifacts.length > 50) packet.artifacts = packet.artifacts.slice(-50);
  if (packet.state.next_actions.length > 20) packet.state.next_actions = packet.state.next_actions.slice(-20);

  // This digest detects edits; it is not a Merkle proof or protection against deliberate chain forgery.
  const self = sha256(canonicalJson(packet));
  packet.provenance.chain = [{ op: "compile", by: input.by ?? "spk/0.1.0", at: packet.updated_at, prev: null, self }];
  const rendered = renderWithBudget(packet, input.budget ?? 1000, input.tier);
  return { packet, ...rendered, warnings: [...warnings, ...rendered.warnings] };
}

export function verifyPacketChain(packet: Packet): boolean {
  const entry = packet.provenance.chain.at(-1);
  if (!entry) return false;
  const copy: Packet = structuredClone(packet);
  copy.provenance.chain = [];
  return sha256(canonicalJson(copy)) === entry.self;
}
