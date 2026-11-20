/**
 * What an edit candidate is, in the standard source's words: KiCad's DRC of the candidate (each error, unconnected item
 * and new warning as KiCad reports it, marked when KiCad reported the same finding on the board before the edit) and
 * what changed against that board (parts, copper per net in mm). Measurements only; no verdict.
 */
import type { NativeDrc, NativeFinding } from "./native-cleanup";
import type { BoardDiff } from "./diff";
import { compareNativeFindings } from "../native-diff";

const live = (xs: NativeFinding[] | undefined) => (xs ?? []).filter((x) => !x.excluded && x.severity !== "exclusion");
const at = (p?: { x: number; y: number }) => (p ? ` @(${p.x}, ${p.y})` : "");
/**
 * `clearance: Clearance violation (netclass 'Default' clearance 0.2000 mm; actual 0.1000 mm): Track [A] on F.Cu @(1, 2) / ...`:
 * KiCad's rule, its own description of the finding (when it says more than the rule) and every item with its position.
 */
export function nativeFindingLine(f: NativeFinding): string {
  const items = (f.items ?? []).map((i) => `${i.description ?? i.uuid ?? "item"}${at(i.pos)}`).join(" / ");
  const said = f.description && f.description !== f.type ? f.description : "";
  return `${f.type ?? "finding"}: ${[said, items].filter(Boolean).join(": ") || "(no items)"}`;
}
const byRule = (xs: NativeFinding[]) => {
  const n = new Map<string, number>();
  for (const x of xs) n.set(x.type ?? "finding", (n.get(x.type ?? "finding") ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([r, c]) => `${r} ${c}`).join(", ");
};
const counts = (d: NativeDrc) => {
  const v = live(d.violations);
  const warnings = v.filter((x) => x.severity === "warning");
  return { errors: v.filter((x) => x.severity === "error"), warnings, unconnected: live(d.unconnected_items) };
};
const head = (c: ReturnType<typeof counts>) =>
  `${c.errors.length} errors, ${c.unconnected.length} unconnected, ${c.warnings.length} warnings${c.warnings.length ? ` (${byRule(c.warnings)})` : ""}`;

/**
 * KiCad's DRC of the candidate against the board before the edit, all of it: every error and unconnected item (marked
 * "also before the edit" only when the KiCad finding diff matched it), every warning KiCad did not report before (and
 * those it cannot tell apart), and the other warnings counted by rule. Without a "before", every warning is listed.
 */
export function kicadFacts(after: NativeDrc, before: NativeDrc | null, o: { title?: string } = {}): string[] {
  const a = counts(after);
  const b = before ? counts(before) : null;
  const lines = [`${o.title ?? "KiCad DRC of the candidate"}: ${head(a)}${b ? `; before the edit: ${head(b)}` : ""}`];
  const unsureNote = " (KiCad's items cannot tell whether it was there before the edit)";
  for (const [now, was] of [[a.errors, b?.errors], [a.unconnected, b?.unconnected]] as const) {
    // nothing of this kind before the edit: every finding is new
    const cmp = was?.length ? compareNativeFindings(was, now) : null;
    const added = new Set(cmp?.added), unsure = new Set(cmp?.uncertain);
    for (const f of now) lines.push(nativeFindingLine(f) + (!cmp || added.has(f) ? "" : unsure.has(f) ? unsureNote : " (also before the edit)"));
  }
  if (!b) for (const f of a.warnings) lines.push(nativeFindingLine(f));
  else {
    const cmp = b.warnings.length ? compareNativeFindings(b.warnings, a.warnings) : { added: a.warnings, uncertain: [] as NativeFinding[] };
    for (const f of cmp.added) lines.push(`${nativeFindingLine(f)} (new warning)`);
    for (const f of cmp.uncertain) lines.push(`${nativeFindingLine(f)}${unsureNote}`);
  }
  return lines;
}

/** Parts and copper that differ from the board before the edit: `Copper changed: USB_A2_DP 4.53 → 1.37 mm, ...`. */
export function changeFacts(d: BoardDiff, o: { netLimit?: number } = {}): string[] {
  const list = (xs: string[]) => xs.join(", ");
  const nets = Object.entries(d.copper_changed_nets).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const limit = o.netLimit ?? 12;
  const parts = [
    ...(d.moved.length ? [`moved ${list(d.moved)}`] : []),
    ...(d.removed.length ? [`removed ${list(d.removed)}`] : []),
    ...(d.added.length ? [`added ${list(d.added)}`] : []),
    ...(d.pin_net_changed.length ? [`pin nets changed on ${list(d.pin_net_changed.flatMap((x) => Object.keys(x)))}`] : []),
  ];
  return [
    `Changed from the board before the edit: ${parts.length ? parts.join("; ") : "no parts"}; vias ${d.vias[0]} → ${d.vias[1]}.`,
    ...(nets.length
      ? [`Copper changed (track length per net): ${nets.slice(0, limit).map(([n, [x, y]]) => `${n} ${x} → ${y} mm`).join(", ")}${nets.length > limit ? `, +${nets.length - limit} more nets in diff.json` : ""}.`]
      : ["Copper changed: none."]),
  ];
}
