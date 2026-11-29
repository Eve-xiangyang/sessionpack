import { ZodError } from "zod";
import { formatZodError, parsePatch, type Patch } from "./schema.js";
import type { EventSpec } from "./store.js";

export class PatchInputError extends Error {}

export function parsePatchText(input: string): Patch {
  const fenced = input.match(/`{3,4}spk-patch\s*\n([\s\S]*?)`{3,4}/i);
  const source = fenced ? fenced[1].trim() : input.trim();
  let value: unknown;
  try { value = JSON.parse(source); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const position = Number(message.match(/position\s+(\d+)/i)?.[1] ?? 0);
    const before = source.slice(0, position);
    const line = before.split("\n").length;
    const column = position - before.lastIndexOf("\n");
    throw new PatchInputError(`Patch JSON 解析失败（${line}:${column}）：${message}\n原文片段：${source.slice(Math.max(0, position - 60), position + 100)}`);
  }
  try { return parsePatch(value); }
  catch (error) {
    if (error instanceof ZodError) throw new PatchInputError(`Patch schema 校验失败：\n${formatZodError(error)}\n原文：${source.slice(0, 1000)}`);
    throw error;
  }
}

export function expandPatch(patch: Patch, currentPacketId: string): EventSpec[] {
  const specs: EventSpec[] = [{ type: "patch.apply", data: { patch: structuredClone(patch), stale: patch.base !== currentPacketId } }];
  for (const decision of patch.add?.decisions ?? []) specs.push({ type: "decision.add", data: { statement: decision.statement, rationale: decision.rationale ?? "", ...(decision.supersedes ? { supersedes: decision.supersedes } : {}) } });
  for (const attempt of patch.add?.attempts ?? []) specs.push({ type: "attempt.add", data: { what: attempt.what, why: attempt.why ?? "", result: attempt.result } });
  for (const finding of patch.add?.findings ?? []) specs.push({ type: "finding.add", data: { statement: finding.statement, confidence: finding.confidence ?? "high" } });
  for (const action of patch.add?.next_actions ?? []) specs.push({ type: "todo.add", data: { text: action.text, owner: "agent" } });
  if (patch.set && Object.hasOwn(patch.set, "intent.goal")) specs.push({ type: "goal.set", data: { goal: patch.set["intent.goal"]! } });
  if (patch.set?.["state.phase"]) specs.push({ type: "phase.set", data: { phase: patch.set["state.phase"] } });
  if (patch.set && Object.hasOwn(patch.set, "state.current_focus")) specs.push({ type: "focus.set", data: { text: patch.set["state.current_focus"]! } });
  return specs;
}
