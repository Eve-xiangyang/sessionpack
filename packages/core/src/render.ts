import type { Packet } from "./schema.js";

export type Tier = "T0" | "T1" | "T2";
const CJK = /[一-鿿　-〿＀-￯]/g;
const LATIN = /[A-Za-z0-9_./-]+/g;

export function tierForBudget(budget: number): Tier {
  return budget < 500 ? "T0" : budget < 1500 ? "T1" : "T2";
}

export function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  const latin = text.match(LATIN)?.length ?? 0;
  const remainder = text.replace(CJK, "").replace(LATIN, "").replace(/\s/g, "");
  const symbols = [...remainder].length;
  return Math.ceil(cjk * 0.6 + latin * 1.3 + symbols * 0.5);
}

function section(title: string, lines: string[]): string {
  return lines.length ? `## ${title}\n${lines.join("\n")}` : "";
}

/** 任何字段里的换行都会打断 Markdown 列表，渲染前统一压成单行。 */
function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function renderPacket(packet: Packet, budget = 1000, requestedTier?: Tier): string {
  const tier = requestedTier ?? tierForBudget(budget);
  const sections: string[] = [];
  const goal = section("目标", [
    packet.intent.goal ? `- ${flat(packet.intent.goal)}` : "- (未设定目标)",
    ...(tier !== "T0" && packet.intent.success_criteria.length ? [`- 验收: ${packet.intent.success_criteria.map(flat).join("; ")}`] : []),
    ...(tier === "T2" && packet.intent.constraints.length ? [`- 约束: ${packet.intent.constraints.map(flat).join("; ")}`] : []),
  ]);
  sections.push(goal);

  sections.push(section("当前状态", [
    `- 阶段: ${packet.state.phase}${packet.state.current_focus ? ` · 焦点: ${flat(packet.state.current_focus)}` : ""}`,
  ]));

  if (tier !== "T0") {
    const superseder = new Map<string, { id: string; ts: string }>();
    for (const decision of packet.decisions) {
      if (!decision.supersedes) continue;
      const previous = superseder.get(decision.supersedes);
      if (!previous || decision.ts < previous.ts) superseder.set(decision.supersedes, { id: decision.id, ts: decision.ts });
    }
    const decisions = [...packet.decisions].sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      return a.ts.localeCompare(b.ts);
    });
    sections.push(section("已定的决策", decisions.map((decision) => {
      if (decision.status === "superseded") {
        const replacement = superseder.get(decision.id);
        return replacement ? `- ~~${decision.id} ${flat(decision.statement)}~~ —— 已被 ${replacement.id} 取代` : `- ~~${decision.id} ${flat(decision.statement)}~~`;
      }
      return `- ${decision.id} ${flat(decision.statement)}${decision.rationale ? ` —— ${flat(decision.rationale)}` : ""}`;
    })));

    const rank = { failed: 0, partial: 1, succeeded: 2 } as const;
    const attempts = [...packet.attempts].sort((a, b) => rank[a.result] - rank[b.result] || a.ts.localeCompare(b.ts));
    const attemptLines = attempts.map((attempt) => {
      const repeat = attempt.repeats && attempt.repeats > 1 ? ` (重复 ${attempt.repeats} 次)` : "";
      if (attempt.result === "failed") return `- ${attempt.id} ✗ ${flat(attempt.what)}${attempt.why ? ` —— 失败原因: ${flat(attempt.why)}` : ""}${repeat}`;
      if (attempt.result === "partial") return `- ${attempt.id} ◐ ${flat(attempt.what)} —— 部分有效${attempt.why ? `(${flat(attempt.why)})` : ""}${repeat}`;
      return `- ${attempt.id} ✓ ${flat(attempt.what)} —— 已完成${attempt.why ? `(${flat(attempt.why)})` : ""},不要重做${repeat}`;
    });
    const archivedFailures = packet.archive.attempts.filter((attempt) => attempt.result === "failed").length;
    if (archivedFailures) attemptLines.push(`- 另有 ${archivedFailures} 条失败已归档(历史同类),运行 \`spk show --all\` 查看`);
    sections.push(section("试过但不要重复", attemptLines));

    const findings = packet.findings
      .filter((finding) => tier === "T2" || finding.confidence === "high")
      .map((finding, index) => ({ finding, index }))
      .sort((a, b) => (a.finding.confidence === b.finding.confidence ? a.index - b.index : a.finding.confidence === "high" ? -1 : 1));
    sections.push(section("环境事实(别再去查)", findings.map(({ finding }) =>
      `- ${finding.id} ${flat(finding.statement)}${finding.confidence === "low" ? "(低置信)" : ""}`,
    )));
  }

  if (tier === "T2") {
    const artifacts = [...packet.artifacts].sort((a, b) => a.ref.localeCompare(b.ref));
    sections.push(section("产出物", artifacts.map((artifact) => `- ${flat(artifact.ref)}${artifact.note ? ` — ${flat(artifact.note)}` : ""}`)));
  }

  const actions = packet.state.next_actions.map((todo, index) => ({ todo, index }))
    .sort((a, b) => (a.todo.status === "done") === (b.todo.status === "done") ? a.index - b.index : a.todo.status === "done" ? 1 : -1);
  sections.push(section("下一步", actions.map(({ todo }) => `- [${todo.status === "done" ? "x" : " "}] ${todo.id} ${flat(todo.text)}`)));

  if (tier === "T2") sections.push(section("未决", packet.open_questions.map((question) => `- ${flat(question)}`)));

  return `# Session Packet · ${flat(packet.intent.goal)}\n<!-- spk:packet id=${packet.id} v=0.1 budget=${budget} -->\n\n${sections.filter(Boolean).join("\n\n")}\n\n<!-- spk:end -->\n`;
}

export function renderWithBudget(packet: Packet, budget = 1000, requestedTier?: Tier): { markdown: string; tier: Tier; tokens: number; warnings: string[] } {
  let tier = requestedTier ?? tierForBudget(budget);
  let markdown = renderPacket(packet, budget, tier);
  let tokens = estimateTokens(markdown);
  const warnings: string[] = [];
  while (tokens > budget * 1.2 && tier !== "T0") {
    const previous = tier;
    tier = tier === "T2" ? "T1" : "T0";
    warnings.push(`budget ${budget}: ${previous} 估算 ${tokens} tokens，降为 ${tier}`);
    markdown = renderPacket(packet, budget, tier);
    tokens = estimateTokens(markdown);
  }
  if (tokens > budget * 1.2) warnings.push(`T0 仍超出 budget 容差：${tokens} > ${budget * 1.2}`);
  return { markdown, tier, tokens, warnings };
}
