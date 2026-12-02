/** Edit-only pair identity and pre-edit copper measurements. No impedance claim. */
import { recordedPairGuidance, resolvePairLimits, type PairLimits } from "../pair-limits";
export type { PairLimits } from "../pair-limits";
import { partDefinitions } from "./meaning";
import { arcPoints } from "../silk/shapes";
import { parseSexpr, kids, kid } from "../sexpr";
import { nameCopperNets } from "../layout/text";
import { signalLayers } from "../layout/plan";
import { parseBoard, type Board, type Segment } from "../board";
import { findPairs } from "../net-names";

import type { OperationInputs } from "../operation-input-types";
import { measurePairs, type PairSpec } from "../lastmile/pairs";
import { pyRound } from "../accept";
export interface EditPair extends PairSpec {
  /** Track/arc layers measured before the edit; vias do not authorize tracking on plane layers. */
  layers?: string[];
  /** Resolved owner limits or advisory guidance, never inferred from copper. */
  limits?: PairLimits;
  limits_basis?: string;
  limits_field_basis?: { skew: string; coupling: string; from: string };
  limits_derived?: boolean;
  rule_class?: string;
  source: "requirements" | "native netclass" | "native diff-pair rule" | "name and topology";
  dimensions: "pre-edit copper" | "requirements" | "unavailable";
  baseline: PairNumbers;
}
/** Short assessment for both refused and explicitly accepted regressions. */
export function pairAssessment(pair: EditPair, a: PairNumbers, b: PairNumbers): string {
  const f = (v: number) => Number(v.toFixed(2));
  const resolved = resolvePairLimits(pair.p, pair.n, pair.limits && !pair.limits_derived ? {
    ...(pair.limits.skew_max_mm !== undefined ? { intra_pair_skew_max_mm: pair.limits.skew_max_mm } : {}),
    ...(pair.limits.coupled_share_min !== undefined ? { min_coupled_share: pair.limits.coupled_share_min } : {}),
    ...(pair.limits.coupling_applies_from_mm !== undefined ? { coupling_applies_from_mm: pair.limits.coupling_applies_from_mm } : {}),
  } : undefined, pair.limits && pair.limits_derived ? {limits:pair.limits, fieldBasis:pair.limits_field_basis ?? {skew:pair.limits_basis ?? "recorded guidance", coupling:"recorded guidance", from:"recorded guidance"}} : undefined);
  const limits = resolved.limits;
  const basis = pair.limits_field_basis ?? resolved.fieldBasis;
  const skew = limits?.skew_max_mm;
  const share = limits?.coupled_share_min;
  const from = limits?.coupling_applies_from_mm ?? 0;
  const applicable = Math.max(b.p, b.n) >= from;
  const worse = pairRegressions(a, b);
  const rows: string[] = [];
  const status = (v: number) => skew === undefined ? "" : ` (max ${skew} mm, ${basis.skew}${basis.skew !== "owner requirements" ? "; advisory" : ""}, ${pyRound(v, 2) > skew ? "over limit" : "within limit"})`;
  if (worse.includes("skew")) {
    rows.push(`skew ${f(a.skew)} → ${f(b.skew)} mm${status(b.skew)}`);
    if (a.a8_skew !== undefined && b.a8_skew !== undefined &&
      (Math.abs(a.a8_skew - a.skew) > .005 || Math.abs(b.a8_skew - b.skew) > .005))
      rows.push(`A8 skew (straight segments only) ${f(a.a8_skew)} → ${f(b.a8_skew)} mm${status(b.a8_skew)}`);
  }
  if (worse.includes("coupled share")) {
    rows.push(`coupled share ${f(a.coupled)} → ${f(b.coupled)}${share === undefined ? "" : ` (min ${share} from ${from} mm, ${basis.coupling}, ${!applicable ? "limit not applicable at this length" : b.coupled < share ? "over limit (below minimum)" : "within limit"})`}`);
  }
  if (worse.includes("via imbalance")) {
    rows.push(`via imbalance ${a.imbalance} → ${b.imbalance}`);
    rows.push("via balance: measured only");
  }
  return rows.join("; ");
}
export interface PairNumbers {
  skew: number;
  /** A8 currently excludes circular tracks; report both when that changes the result. */
  a8_skew?: number;
  /** Unrounded straight-segment difference, as used by tighten skewPass. */
  straight_skew?: number;
  imbalance: number;
  coupled: number;
  p: number;
  n: number;
  viasP: number;
  viasN: number;
}
/** Edit supply tokens: split CamelCase without treating VGA VIN1 as a supply. */
export const EDIT_POWER_CLASS =
  /(?:^|[^a-z0-9])(?:pwr|power|supply|vbat|vbatt|bat|batt|vin|vbus|[ap]?gnd|ground|rail|vcc|vdd|vout|motor|led|spk|v[+-]|\d+v\d*)(?=$|[^a-z0-9])/i;
export const editPowerName = (name: string) =>
  EDIT_POWER_CLASS.test(name.replace(/([a-z])([A-Z])/g, "$1_$2"));
const length = (s: Segment) => Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]);
/** Measure dimensions from same-layer nearby parallel copper. This never decides identity.
 * Parallelism uses one degree to accommodate file rounding on nominal 45-degree tracks. */
function dimensions(b: ReturnType<typeof pairBoard>, p: string, n: string) {
  const ps = b.segments.filter((s) => s.net === p),
    ns = b.segments.filter((s) => s.net === n);
  const bins = new Map<string, { w: number; gap: number; length: number }>();
  for (const s of ps)
    for (const t of ns) {
      if (s.layer !== t.layer || s.w <= 0 || t.w <= 0) continue;
      const a = [s.b[0] - s.a[0], s.b[1] - s.a[1]],
        c = [t.b[0] - t.a[0], t.b[1] - t.a[1]],
        l = length(s),
        m = length(t);
      if (!l || !m || Math.abs(a[0]! * c[0]! + a[1]! * c[1]!) < Math.cos(Math.PI / 180) * l * m)
        continue;
      const proj = (q: number[]) => ((q[0]! - s.a[0]) * a[0]! + (q[1]! - s.a[1]) * a[1]!) / l;
      const overlap = Math.max(
        0,
        Math.min(l, Math.max(proj(t.a), proj(t.b))) - Math.max(0, Math.min(proj(t.a), proj(t.b))),
      );
      const d = Math.abs(a[0]! * (t.a[1] - s.a[1]) - a[1]! * (t.a[0] - s.a[0])) / l,
        w = Math.max(s.w, t.w),
        gap = d - (s.w + t.w) / 2;
      if (gap <= 0 || d > 4 * w || overlap <= 0) continue;
      const key = `${w.toFixed(6)}:${gap.toFixed(3)}`,
        v = bins.get(key) ?? { w, gap: Math.round(gap * 1000) / 1000, length: 0 };
      v.length += overlap;
      bins.set(key, v);
    }
  return [...bins.values()].sort((a, b) => b.length - a.length)[0];
}
export function measureEditPair(text: string, p: PairSpec): PairNumbers {
  return measurePairBoard(pairBoard(text), p);
}
function measurePairBoard(b: ReturnType<typeof pairBoard>, p: PairSpec): PairNumbers {
  const m = measurePairs(b, [p], b.copperLayers)[`${p.p} / ${p.n}`]!;
  const viasP = b.vias.filter((v) => v.net === p.p).length,
    viasN = b.vias.filter((v) => v.net === p.n).length;
  const straightSkew = Math.abs(
    b.straightSegments.filter((s) => s.net === p.p).reduce((sum, s) => sum + length(s), 0) -
    b.straightSegments.filter((s) => s.net === p.n).reduce((sum, s) => sum + length(s), 0),
  );
  return {
    skew: Math.abs(m.p_mm - m.n_mm),
    a8_skew: pyRound(straightSkew, 2),
    straight_skew: straightSkew,
    imbalance: Math.abs(viasP - viasN),
    coupled: m.coupled_share,
    p: m.p_mm,
    n: m.n_mm,
    viasP,
    viasN,
  };
}
/** Track layers only, including arcs; read the immutable board when hydrating old edit ledgers. */
function copperLayersOfPair(b: ReturnType<typeof pairBoard>, pair: Pick<EditPair, "p" | "n">): string[] {
  const used = new Set(b.segments.filter(s => s.net === pair.p || s.net === pair.n).map(s => s.layer));
  return [...new Set([...b.copperLayers, ...used])].filter(l => used.has(l));
}
export function pairCopperLayers(text: string, pair: Pick<EditPair, "p" | "n">): string[] {
  return copperLayersOfPair(pairBoard(text), pair);
}
export function identifyEditPairs(text: string, req?: OperationInputs): EditPair[] {
  return identifyBoardPairs(pairBoard(text), req, partDefinitions(text));
}
/** Shared identity filters for onboarding, A8 and edit checks. */
export function identifyBoardPairs(
  board: Board,
  req?: OperationInputs,
  parts: ReadonlyMap<string, {library: string; value: unknown; pins: Record<string, string[]>}> = new Map([...board.footprints].map(([ref, f]) => [ref, {library:f.lib, value:f.value, pins:Object.fromEntries(Object.entries(f.pins).map(([k,v])=>[k,[v]]))}])),
  // A8 already measured declared pairs; it supplies only the remaining name
  // candidates to avoid repeating owner geometry and pair measurements.
  namePairCandidates?: Array<[string, string]>,
): EditPair[] {
  const b = { ...board, straightSegments: "straightSegments" in board ? (board as ReturnType<typeof pairBoard>).straightSegments : board.segments },
    declared = Object.entries(namePairCandidates ? {} : req?.acceptance.net_classes.classes ?? {}).flatMap(([name, c]) =>
      (c.pairs ?? []).map(([p, n]) => ({
        p,
        n,
        source: "requirements" as const,
        class: name,
        widthMm: c.diff_pair_width,
        gapMm: c.diff_pair_gap,
      })),
    );
  const names = namePairCandidates ?? findPairs(new Set([...b.segments.map((s) => s.net), ...b.pads.map((p) => p.net)]));
  const candidates = [
    ...declared,
    ...names.map(([p, n]) => ({ p, n, source: "name and topology" as const })),
  ];
  const powerNet = (net: string) =>
    editPowerName(net) ||
    Object.entries(req?.acceptance.net_classes.classes ?? {}).some(
      ([name, c]) => editPowerName(name) && (c.nets ?? []).includes(net),
    );
  const seen = new Set<string>(),
    out: EditPair[] = [];
  for (const c of candidates) {
    const key = JSON.stringify([c.p, c.n].sort());
    if (seen.has(key)) continue;
    if (c.source !== "requirements" && (powerNet(c.p) || powerNet(c.n))) continue;
    const measured = dimensions(b, c.p, c.n);
    if (c.source === "name and topology") {
      const refs = (net: string) => new Set(b.pads.filter((p) => p.net === net).map((p) => p.ref));
      const p = refs(c.p),
        n = refs(c.n);
      if (p.size < 2 || p.size !== n.size) continue;
      // Common endpoints anchor the position of identical per-leg components.
      // Match their pin roles and the other endpoint topology as well as library/value.
      const twins = (ref: string, leg: string) => {
        const part = parts.get(ref);
        if (!part) return "";
        // Position is the net incidence: equal numbers of pads on this leg and
        // equal remaining terminal count. Passive twins may reverse pin numbers.
        return JSON.stringify([
          part.library,
          part.value,
          Object.values(part.pins)
            .flat()
            .filter((net) => net === leg).length,
          Object.values(part.pins)
            .flat()
            .filter((net) => net !== leg).length,
        ]);
      };
      const pending = [...n].filter((ref) => !p.has(ref)).map((ref) => twins(ref, c.n));
      let matched = true;
      for (const ref of [...p].filter((ref) => !n.has(ref))) {
        const index = pending.indexOf(twins(ref, c.p));
        if (index < 0) {
          matched = false;
          break;
        }
        pending.splice(index, 1);
      }
      if (!matched || pending.length) continue;
    }
    const explicit = c as { widthMm?: number; gapMm?: number };
    const d = explicit.widthMm !== undefined && explicit.gapMm !== undefined ? {w:explicit.widthMm,gap:explicit.gapMm} : measured ?? {w:0,gap:0};
    const minimum = (net: string) => {
      const widths = b.segments.filter((s) => s.net === net && s.w > 0).map((s) => s.w);
      return widths.length ? Math.min(...widths) : 0;
    };
    const pairWidth = d.w;
    const spec: PairSpec = {
      p: c.p,
      n: c.n,
      class:
        c.source === "requirements" &&
        (req?.acceptance.net_classes.classes[(c as { class: string }).class]?.pairs?.length ??
          0) === 1
          ? (c as { class: string }).class
          : `edit_pair_${out.length}`,
      w: pairWidth,
      gap: d.gap,
      neck_w: pairWidth,
      reach: (pairWidth + d.gap) * 1.25,
    };
    const rule = c.source === "requirements"
      ? req?.acceptance.net_classes.classes[(c as { class: string }).class]
      : undefined;
    const resolved = resolvePairLimits(c.p, c.n, rule, recordedPairGuidance(req,c.p,c.n));
    out.push({
      ...spec,
      layers: copperLayersOfPair(b, spec),
      limits: resolved.limits,
      limits_basis: resolved.basis,
      limits_field_basis: resolved.fieldBasis,
      limits_derived: !rule,
      ...(c.source === "requirements" ? { rule_class: (c as { class: string }).class } : {}),
      source: c.source as EditPair["source"],
      dimensions: measured
        ? "pre-edit copper"
        : d.w > 0 && d.gap >= 0
          ? "requirements"
          : "unavailable",
      baseline: measurePairBoard(b, spec),
    });
    seen.add(key);
  }
  return out;
}
export const pairScope = (nets: string[], pairs: readonly EditPair[]) =>
  [
    ...new Set([
      ...nets,
      ...pairs.filter((p) => nets.includes(p.p) || nets.includes(p.n)).flatMap((p) => [p.p, p.n]),
    ]),
  ].sort();
/** Skew is total planar routed length difference, including stubs, excluding via barrels.
 * Via balance measures imbalance only: equal extra vias on both halves do not change it.
 * 0.1mm length tolerance; coupling is rounded to hundredths by measurePairs.
 * One hundredth permits its rounding boundary. Via counts are exact. */
export function pairRegressions(a: PairNumbers, b: PairNumbers): string[] {
  return [
    ...(b.skew > a.skew + 0.100001 ? ["skew"] : []),
    ...(b.imbalance > a.imbalance ? ["via imbalance"] : []),
    ...(b.coupled < a.coupled - 0.010001 ? ["coupled share"] : []),
  ];
}
export function pairRoutingOverlay(req: OperationInputs, pairs: readonly EditPair[], padLayers: Record<string, string[]> = {}): OperationInputs {
  const copy = structuredClone(req);
  for (const p of pairs) {
    if (p.w <= 0 || p.gap < 0) {
      for (const c of Object.values(copy.acceptance.net_classes.classes))
        if (c.pairs)
          c.pairs = c.pairs.filter(([a, b]) => !([p.p, p.n].includes(a) && [p.p, p.n].includes(b)));
      continue;
    }
    const inherited = (req.acceptance.schema === "KiCad project inputs" ? Object.values(req.acceptance.net_classes.classes).find(c=>c.pairs?.some(([a,b])=>a===p.p && b===p.n)) : undefined) ?? req.acceptance.net_classes.classes[p.rule_class ?? p.class];
    if (p.rule_class && p.rule_class !== p.class) {
      const original = copy.acceptance.net_classes.classes[p.rule_class];
      if (original)
        original.pairs = (original.pairs ?? []).filter(
          ([a, b]) => !([p.p, p.n].includes(a) && [p.p, p.n].includes(b)),
        );
    }
    const inferredLayers = [...new Set([...(p.layers ?? []), ...(padLayers[p.p] ?? []), ...(padLayers[p.n] ?? [])])];
    const ownerLayers = inherited && ((inherited.layers?.length ?? 0) + (inherited.escape_layers?.length ?? 0) > 0);
    copy.acceptance.net_classes.classes[p.class] = {
      ...inherited,
      pairs: [[p.p, p.n]],
      diff_pair_width: inherited?.diff_pair_width ?? p.w,
      diff_pair_gap: inherited?.diff_pair_gap ?? p.gap,
      // Only owner policy restricts layers. Measured history is a preference and must
      // include today's terminal layers after a footprint move or side swap.
      layers: ownerLayers ? [...(inherited.layers ?? [])] : req.acceptance.schema === "KiCad project inputs" ? signalLayers(req.acceptance) : inferredLayers.length ? inferredLayers : signalLayers(req.acceptance),
    };
  }
  return copy;
}
/** Include circular tracks in identity, dimensions and total length metrics. */
function pairBoard(text: string) {
  const normalized = nameCopperNets(text).text,
    b = parseBoard(normalized);
  const straightSegments = [...b.segments];
  for (const raw of kids(parseSexpr(normalized), "arc")) {
    const pt = (k: string): [number, number] => [
      Number(kid(raw, k)?.[1]),
      Number(kid(raw, k)?.[2]),
    ];
    const path = arcPoints(pt("start"), pt("mid"), pt("end"), 0.0001),
      net = String(kid(raw, "net")?.at(-1) ?? "");
    for (let i = 1; i < path.length; i++)
      b.segments.push({
        a: path[i - 1]!,
        b: path[i]!,
        w: Number(kid(raw, "width")?.[1]),
        layer: String(kid(raw, "layer")?.[1] ?? kid(raw, "layers")?.[1]),
        net,
      });
  }
  return { ...b, straightSegments };
}
