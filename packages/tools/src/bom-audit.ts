import { ambiguousBomRefs, type NetlistComponent, type ProjectBomLine } from "@fabdesk/protocol";
import { z } from "zod/v4";

const label = z.string().trim().min(1).max(256).refine(value => value !== "~");
const identity = { manufacturer: label, mpn: label, source: label };
export const ApprovedParts = z.array(z.strictObject({
  ...identity,
  alternates: z.array(z.strictObject({ ...identity, approved: z.literal(true) })).max(20).optional(),
})).max(5000).describe("Caller-approved identities with source labels. Alternates require their own source and explicit approval. Both fields match exactly after trimming, including case.");

export type ApprovedParts = z.infer<typeof ApprovedParts>;

export function auditBom(
  parts: ApprovedParts,
  components: readonly NetlistComponent[],
  lines: readonly ProjectBomLine[],
  exclusionIssues: ReadonlyMap<string, "exclusion-conflict" | "exclusion-unknown">,
) {
  const ambiguous = ambiguousBomRefs(components, lines);
  const sources = new Map<string, Set<string>>();
  for (const part of parts) {
    for (const entry of [part, ...(part.alternates ?? []).filter(alt => alt.approved === true)]) {
      const key = JSON.stringify([entry.manufacturer.trim(), entry.mpn.trim()]);
      const labels = sources.get(key) ?? new Set<string>();
      labels.add(entry.source.trim());
      sources.set(key, labels);
    }
  }

  return lines.map(({ source, refs, manufacturer, mpn }, lineIndex) => {
    if (source === "pcb") {
      const issue = refs.map(ref => exclusionIssues.get(ref)).find(Boolean);
      if (issue) return { lineIndex, status: "unknown", reason: issue } as const;
      if (refs.some(ref => ambiguous.has(ref))) {
        return { lineIndex, status: "unknown", reason: "ambiguous-identity" } as const;
      }
    }
    const maker = manufacturer?.trim(), number = mpn?.trim();
    if (!maker || !number || maker === "~" || number === "~") {
      return { lineIndex, status: "unknown", reason: "missing-identity" } as const;
    }
    const matches = sources.get(JSON.stringify([maker, number]));
    return matches
      ? { lineIndex, status: "approved", sources: [...matches] } as const
      : { lineIndex, status: "unapproved" } as const;
  });
}
