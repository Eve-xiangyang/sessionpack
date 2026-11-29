export interface RedactionResult { text: string; count: number; }

const RULES: Array<[string, RegExp]> = [
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]+/g],
  ["openai-key", /sk-[A-Za-z0-9_-]{20,}/g],
  ["aws-key", /AKIA[0-9A-Z]{16}/g],
  ["github-token", /ghp_[A-Za-z0-9]{36}/g],
  ["jwt", /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g],
  ["credential", /\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi],
  ["home-path", /\/Users\/[^/\s]+/g],
];

export function redactText(text: string): RedactionResult {
  let count = 0;
  let output = text;
  for (const [kind, original] of RULES) {
    const rule = new RegExp(original.source, original.flags);
    output = output.replace(rule, (match) => {
      count += 1;
      return kind === "credential" ? `${match.split(/[:=]/)[0]}=«REDACTED:${kind}»` : `«REDACTED:${kind}»`;
    });
  }
  return { text: output, count };
}
