/** Reply-only summaries; complete router output remains in edit.json and .lastmile. */
export interface RepairAttempt {
  action: string; engines?: string[]; message?: string; reasons?: string[];
  from?: number; open?: number; applied?: boolean; wall_s?: number;
}
export function repairReply(attempts: RepairAttempt[]): string[] {
  const reasons = new Map<string, Set<string>>();
  const lines = attempts.map(a=>{
    const message = a.message ?? a.reasons?.join('; ') ?? '';
    // KRT serializes stage logs with || between stages and | between lines.
    // Preserve each line and its stage context; filter bookkeeping, never failure substrings.
    for (const block of message.split(/\|\|/)) {
      let prefix = "";
      for (const [i, raw] of block.trim().split(/\s*\|\s*|\n/).entries()) {
        let line = raw.trim();
        if (!line) continue;
        if (i === 0) {
          const stage = /^((?:pair:[^:]+|[\w.-]+):)\s*(.*)$/.exec(line);
          if (stage) { prefix = stage[1]!; line = stage[2]!; }
        }
        if (/^(?:Total time|Iterations|Writing output|Successfully wrote|Wrote unchanged copy to|EXIT=|JSON_|VIA_IN_PAD_JSON)/.test(line) || /recorded in/.test(line) || /^=+$/.test(line)) continue;
        const fact = prefix ? `${prefix} ${line}` : line;
        const steps = reasons.get(fact) ?? new Set<string>();
        steps.add(a.action);
        reasons.set(fact, steps);
      }
    }
    return `${a.action}${a.engines?.length ? ` (${a.engines.join(', ')})` : ''}: ${a.applied ? 'applied' : 'not applied'}${a.from !== undefined && a.open !== undefined ? `; open ${a.from} → ${a.open}` : ''}${a.wall_s !== undefined ? `; ${a.wall_s}s` : ''}`;
  });
  return [...lines,...[...reasons].map(([line, steps])=>`${[...steps].join(', ')}: ${line}`)];
}
