/**
 * KiCad's DRC findings in KiCad's own words, for replies: the rule KiCad names, each item's description as KiCad wrote it
 * and its position. No Fabdesk vocabulary, no verdict.
 */
import type { DrcReport, DrcViolation } from "./services";

const at = (p?: { x: number; y: number }) => (p ? ` @(${p.x}, ${p.y})` : "");

/** `unconnected_items: Track [GND] on B.Cu @(90.22, 72.6) / Track [GND] on F.Cu @(88.58, 70.38)` */
export function kicadFindingLine(v: Pick<DrcViolation, "rule" | "description" | "items">): string {
  const items = v.items.map((i) => `${i.description}${at(i.pos)}`).join(" / ");
  return `${v.rule}: ${items || v.description || "(no items)"}`;
}

/** `silk_over_copper 32, silk_overlap 11`: count per KiCad rule, most frequent first. */
export function countByRule(vs: Array<Pick<DrcViolation, "rule">>): string {
  const n = new Map<string, number>();
  for (const v of vs) n.set(v.rule, (n.get(v.rule) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([r, c]) => `${r} ${c}`).join(", ");
}

/**
 * The report's headline and every error and unconnected item (up to `limit` lines; the rest are counted and left in `file`).
 * Warnings are counted by rule.
 */
export function kicadReportLines(title: string, r: Pick<DrcReport, "violations" | "unconnected" | "counts">, o: { limit?: number; file?: string } = {}): string[] {
  const errors = r.violations.filter((v) => v.severity === "error");
  const warnings = r.violations.filter((v) => v.severity === "warning");
  const head = `${title}: ${r.counts.errors} errors, ${r.counts.unconnected} unconnected, ${r.counts.warnings} warnings${warnings.length ? ` (${countByRule(warnings)})` : ""}`;
  const listed = [...errors, ...r.unconnected];
  const limit = o.limit ?? 20;
  const more = listed.length - limit;
  return [head, ...listed.slice(0, limit).map(kicadFindingLine), ...(more > 0 ? [`(+${more} more${o.file ? ` in ${o.file}` : ""})`] : [])];
}
