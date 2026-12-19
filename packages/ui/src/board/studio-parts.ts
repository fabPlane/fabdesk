import type { StudioComponent, StudioReport } from "@fabdesk/protocol";
import type { Edit } from "./useComponentStudio";

export function netIndex(parts: StudioComponent[]) {
  const nets = new Map<string, Set<string>>();
  for (const part of parts) {
    for (const net of part.nets) {
      if (!net.trim() || /^unconnected-\(/i.test(net)) continue;
      const refs = nets.get(net) ?? new Set<string>();
      refs.add(part.ref);
      nets.set(net, refs);
    }
  }
  return nets;
}

export function findParts(parts: StudioComponent[], term: string, net: string | null) {
  const q = term.trim().toLowerCase();
  return parts.flatMap((part) => {
    const matches = [
      ...new Set(
        part.nets.filter((n) =>
          net !== null ? n === net : q !== "" && n.toLowerCase().includes(q),
        ),
      ),
    ];
    if (
      matches.length ||
      (net === null &&
        (!q ||
          [part.ref, part.mpn, part.lcsc, part.value, part.footprint, part.manufacturer].some((s) =>
            s.toLowerCase().includes(q),
          )))
    )
      return [{ part, matches }];
    return [];
  });
}

// Only carry edits to the next revision after our own successful save.
// Never apply a pose to a replaced footprint with a recycled reference.
export type Drafts = { scope: string; revision: string; edits: Map<string, Edit> };
export function afterSave(
  prev: Drafts | null,
  scope: string,
  revision: string | undefined,
  saved: Edit[],
  report: StudioReport,
) {
  if (!prev || prev.scope !== scope || prev.revision !== revision) return prev;
  const keys = new Map(report.parts.map((p) => [p.ref, p.key]));
  const updated = new Set(saved.map((p) => p.ref));
  const edits = new Map(
    [...prev.edits].filter(([ref, e]) => !updated.has(ref) && keys.get(ref) === e.key),
  );
  return edits.size ? { scope, revision: report.revision, edits } : null;
}
