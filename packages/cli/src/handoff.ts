import type { Packet } from "@spk/core";

export function handoffText(packetMarkdown: string, packet: Packet, tier: string): string {
  return `你正在接手一段未完成的工作。以下是上一个 agent 留下的可移植状态。

规则:
1. 不要把「试过但不要重复」里的方案再试一遍,除非你能说明为什么这次不同。
2. 需要更多细节时,直接问,不要猜。
3. 完成后(或这一轮结束时),输出且只输出一个 \`\`\`spk-patch 代码块,格式见下,不要加解释文字。

--- SESSION PACKET (${tier}) ---
${packetMarkdown.trim()}
--- END SESSION PACKET ---

输出格式(把内容替换成你的更新,没有变化就给空数组):
\`\`\`spk-patch
{"spk_version":"0.1","base":"${packet.id}","add":{"decisions":[],"attempts":[],"findings":[],"next_actions":[]},"set":{}}
\`\`\`
`;
}
