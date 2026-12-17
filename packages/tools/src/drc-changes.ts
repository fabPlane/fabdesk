import { readJsonOrNull } from "./fs";
import type { DrcReport, DrcViolation } from "./services";

type Scope = { cli: string; severity: string; parity: boolean; refill: boolean; dependencies: string };
type Report = DrcReport & { pcbRevision: { sha256: string } };
const categories = ["violations", "unconnected", "schematicParity"] as const;

// Keep the same category order as normalizeReport. Use a multiset since one pair
// of objects can trigger the same rule more than once. A coordinate fallback
// is intentionally conservative when KiCad supplies no durable item ID.
export function findingKey(v: DrcViolation) {
  if (typeof v.rule !== "string" || typeof v.severity !== "string" || typeof v.description !== "string")
    throw Error("Unrecognized finding");
  const items = v.items.map(item => item.uuid || JSON.stringify([item.description, item.pos?.x, item.pos?.y])).sort();
  return JSON.stringify([v.rule, v.severity, items, items.length ? null : v.description]);
}

function keys(report: Report) {
  return categories.flatMap(category => report[category].map(v => category + ":" + findingKey(v)));
}

export function addedFindingIndices(old: string[], next: string[]) {
  const remaining = new Map<string, number>();
  for (const key of old) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const added: number[] = [];
  next.forEach((key, index) => {
    const n = remaining.get(key) ?? 0;
    if (n) remaining.set(key, n - 1);
    else added.push(index);
  });
  return added;
}

/** Compare the last two completed checks only. Never treat a missing/older format as a clean baseline. */
export async function compareDrc(path: string, current: Report, scope: Scope) {
  const checkScope = scope;
  const previous = await readJsonOrNull<Report & { checkScope?: Scope }>(path);
  const from = previous?.pcbRevision?.sha256;
  if (!previous || !from || !/^[0-9a-f]{64}$/.test(from) ||
      JSON.stringify(previous.checkScope) !== JSON.stringify(scope)) return { checkScope };
  try {
    const old = keys(previous);
    const next = keys(current);
    const added = addedFindingIndices(old, next);
    const retained = next.length - added.length;
    return { checkScope, changes: { from, added, retained, removed: old.length - retained } };
  } catch {
    // Unusable prior report must not prevent a fresh measurement.
    return { checkScope };
  }
}

export function changeSummary(result: Awaited<ReturnType<typeof compareDrc>>) {
  const changes = result.changes;
  return changes ? [`Since previous PCB check (${changes.from.slice(0, 12)}): ${changes.added.length} new, ${changes.retained} repeated, ${changes.removed} no longer reported.`] : [];
}

/** Never reorder persisted reports. The desktop's board links use their original indexes. */
export function prioritizeChanges(report: DrcReport, result?: Awaited<ReturnType<typeof compareDrc>>) {
  const added = new Set(result?.changes?.added);
  let offset = 0;
  const fresh = new Set<DrcReport["violations"][number]>();
  function order(items: DrcReport["violations"]) {
    const first = [], rest = [];
    for (const v of items) {
      if (added.has(offset++)) {
        fresh.add(v);
        first.push(v);
      } else rest.push(v);
    }
    return first.concat(rest);
  }
  return {
    violations: order(report.violations),
    unconnected: order(report.unconnected),
    schematicParity: order(report.schematicParity),
    label: (v: DrcReport["violations"][number]) => fresh.has(v) ? "[NEW] " : "",
  };
}
