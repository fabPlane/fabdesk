/** Presentation comparisons only. The unedited board remains the proof/judge basis. */
import { compareMeasurement, completeNativeReport, measurementCounts } from "../native-report";
import type { NativeDrc, NativeFinding } from "./native-cleanup";
import type { BoardDiff } from "./diff";
import { kicadFacts, nativeFindingLine } from "./facts";

export interface PreviousEditMeasurement {
  report: NativeDrc;
  record?: string;
  /** From the saved reply for this exact KiCad record; absent if retention removed it. */
  diff?: BoardDiff;
}
const live = (fs: NativeFinding[] = []) =>
  fs.filter((f) => !f.excluded && f.severity !== "exclusion");
const warningCounts = (d: NativeDrc) => {
  const out: Record<string, number> = {};
  for (const f of live(d.violations).filter((f) => f.severity === "warning"))
    out[f.type ?? "finding"] = (out[f.type ?? "finding"] ?? 0) + 1;
  return out;
};
/** Both diffs share the same unedited board. Missing nets have that board's length. */
export function copperSince(previous: BoardDiff, current: BoardDiff): BoardDiff {
  const nets: BoardDiff["copper_changed_nets"] = {};
  for (const n of new Set([
    ...Object.keys(previous.copper_changed_nets),
    ...Object.keys(current.copper_changed_nets),
  ])) {
    const p = previous.copper_changed_nets[n],
      c = current.copper_changed_nets[n];
    const from = p?.[1] ?? c![0],
      to = c?.[1] ?? p![0];
    if (from !== to) nets[n] = [from, to];
  }
  const pairs = new Map(
    [...(previous.pair_lengths ?? []), ...(current.pair_lengths ?? [])].map((p) => [
      p.pair.join("\0"),
      p,
    ]),
  );
  return {
    removed: [],
    added: [],
    moved: [],
    pin_net_changed: [],
    copper_changed_nets: nets,
    vias: [previous.vias[1], current.vias[1]],
    pair_lengths: [...pairs.values()].flatMap((p) => {
      const old = previous.pair_lengths?.find((x) => x.pair.join("\0") === p.pair.join("\0"));
      const now = current.pair_lengths?.find((x) => x.pair.join("\0") === p.pair.join("\0"));
      const before = old?.after ?? p.before,
        after = now?.after ?? p.before;
      if (before.every((n, i) => n === after[i])) return [];
      const skew = (v: [number|null, number|null]) => v[0] === null || v[1] === null ? null : Math.round(Math.abs(v[0] - v[1]) * 100) / 100;
      return [
        {
          ...(p.measurement ? {measurement:p.measurement} : {}),
          ...(p.pad_to_pad ? {pad_to_pad:{...(old?.pad_to_pad?.after ? {before:old.pad_to_pad.after} : p.pad_to_pad.before ? {before:p.pad_to_pad.before} : {}),...(now?.pad_to_pad?.after ? {after:now.pad_to_pad.after} : p.pad_to_pad.before ? {after:p.pad_to_pad.before} : {})}} : {}),
          pair: p.pair,
          before,
          after,
          difference: [old?.difference[1] ?? (old ? null : skew(before)), now?.difference[1] ?? (now ? null : skew(after))] as [number|null, number|null],
        },
      ];
    }),
  };
}
export function editMeasurementComparisons(
  after: NativeDrc,
  before: NativeDrc,
  diff: BoardDiff | undefined,
  previous: PreviousEditMeasurement | undefined,
  record: string | null,
) {
  const valid = completeNativeReport(after);
  const prior = previous && completeNativeReport(previous.report) ? previous : undefined;
  const comparison = prior && valid ? compareMeasurement(prior.report, after) : null;
  const copper = prior?.diff && diff ? copperSince(prior.diff, diff) : null;
  const warningBefore = prior ? warningCounts(prior.report) : {};
  const warningAfter = warningCounts(after);
  const warnings = Object.fromEntries(
    [...new Set([...Object.keys(warningBefore), ...Object.keys(warningAfter)])]
      .sort()
      .flatMap((t) =>
        (warningBefore[t] ?? 0) === (warningAfter[t] ?? 0)
          ? []
          : [[t, [warningBefore[t] ?? 0, warningAfter[t] ?? 0]]],
      ),
  );
  const groups = comparison ? Object.values(comparison) : [];
  const unchanged =
    !!comparison &&
    !!copper &&
    !groups.some((g) => g.added.length || g.gone.length || g.uncertain.length) &&
    !Object.keys(copper.copper_changed_nets).length &&
    copper.vias[0] === copper.vias[1];
  const counts = {
    before: prior ? measurementCounts(prior.report) : null,
    after: valid ? measurementCounts(after) : null,
  };
  const compactComparison = (
    c: ReturnType<typeof compareMeasurement>,
    visible?: Set<NativeFinding>,
  ) =>
    Object.fromEntries(
      Object.entries(c).flatMap(([category, g]) => {
        const counts = Object.fromEntries(
          Object.entries(g)
            .filter(([, fs]) => fs.length)
            .map(([key, fs]) => [key, fs.length]),
        );
        if (!Object.keys(counts).length) return [];
        const items = Object.fromEntries(
          Object.entries(g).flatMap(([key, fs]) => {
            const shown =
              key === "present" && !visible ? [] : fs.filter((f) => !visible || visible.has(f));
            return shown.length ? [[key, shown]] : [];
          }),
        );
        return [[category, { counts, ...items }]];
      }),
    );
  const sincePrevious = !valid
    ? { status: "unavailable" }
    : !prior
      ? { status: "first_measurement" }
      : {
          status: "compared",
          record: prior.record ?? null,
          unchanged,
          counts,
          warnings,
          comparison: comparison ? compactComparison(comparison) : null,
          copper,
        };
  const deltaLines = !valid
    ? ["Since previous measurement: KiCad evidence incomplete."]
    : !prior
      ? ["First measurement of this candidate; no previous measurement to compare."]
      : unchanged
        ? ["Candidate's KiCad measurement is unchanged since the last call."]
        : [
            `Since previous measurement: open connections ${counts.before!.unconnected} → ${counts.after!.unconnected}; KiCad errors ${counts.before!.errors} → ${counts.after!.errors}.`,
            ...Object.entries(warnings).map(
              ([t, n]) => `Warnings ${t}: ${(n as number[])[0]} → ${(n as number[])[1]}.`,
            ),
          ];
  // Presentation deduplication only: raw KiCad reports and counts remain intact.
  let duplicates=0;
  const unique = (d: NativeDrc): NativeDrc => {
    const dedupe = (xs: NativeFinding[] | undefined) => {
      const seen = new Set<string>();
      return (xs ?? []).filter(f=>{
        if (!f.items?.length || f.items.some(i=>!i.pos || !(i.uuid || i.description || i.net))) return true;
        const key=JSON.stringify([f.type,f.severity,f.description,f.items.map(i=>[i.uuid ?? i.description ?? i.net,i.pos,i.layer,i.layers]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
        if(seen.has(key)) {if(d === after) duplicates++; return false;}
        seen.add(key); return true;
      });
    };
    return {...d,violations:dedupe(d.violations),unconnected_items:dedupe(d.unconnected_items),schematic_parity:dedupe(d.schematic_parity)};
  };
  const unedited = compareMeasurement(unique(before), unique(after));
  duplicates=0;
  const displayComparison = compareMeasurement(unique(prior?.report ?? before), unique(after));
  const itemCap = 8;
  const lines = [kicadFacts(after, before)[0]!];
  if(duplicates) lines.push(`KiCad lists ${duplicates} of these twice.`);
  let omitted = 0;
  const visible = new Set<NativeFinding>();
  for (const [category, g] of Object.entries(displayComparison)) {
    const mandatory = category === "errors" || category === "unconnected";
    // On the first measurement, all current errors/opens matter, even those inherited
    // from the unedited board. Later calls can count items the agent has already seen.
    const all = mandatory ? [...g.added,...g.uncertain,...g.present] : [...g.added,...g.uncertain];
    const shown = mandatory ? !prior || (category === "unconnected" && all.length <= itemCap) ? all : [...g.added,...g.uncertain] : all.slice(0,itemCap);
    for (const f of shown) {
      visible.add(f);
      lines.push(
        `${nativeFindingLine(f)} (${g.uncertain.includes(f) ? "identity uncertain" : g.present.includes(f) ? prior ? "unchanged since previous" : "present before" : prior ? "new since previous" : "new"})`,
      );
    }
    for (const f of g.gone) lines.push(`Gone: ${nativeFindingLine(f)}`);
    const hidden = all.length - shown.length;
    omitted += hidden;
    if (hidden)
      lines.push(
        mandatory
          ? `${hidden} unchanged ${category === "unconnected" ? "open connections" : "KiCad errors"}; full list: ${record ?? "candidate proof.json"}.`
          : `${hidden} more ${category === "warnings" ? "warnings" : "schematic parity items"} (cap ${itemCap}); full list: ${record ?? "candidate proof.json"}.`,
      );
  }
  if (!valid)
    lines.push("KiCad evidence incomplete; unavailable categories are not measured-empty.");
  return {
    since_previous: sincePrevious,
    since_unedited: {
      counts: {
        before: completeNativeReport(before) ? measurementCounts(before) : null,
        after: valid ? measurementCounts(after) : null,
      },
      comparison: compactComparison(unedited, visible),
      copper: diff ?? null,
      item_cap: itemCap,
      omitted,
      record,
    },
    deltaLines,
    uneditedLines: lines,
  };
}
