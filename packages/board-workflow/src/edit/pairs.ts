import { buildCopperGraph, type CopperNode } from "../copper-graph";
import { padCopper, routeCopper } from "./prune-copper";
import { parseSexpr, kids } from "../sexpr";
import { nameCopperNets } from "../layout/text";
/** Edit-only pair identity and pre-edit copper measurements. No impedance claim. */
import { parseBoard, type Segment } from "../board";
import { findPairs, POWER_CLASS } from "../onboard";
import { projectPairs, type PairDefinition } from "../native-pairs";
import type { Requirements } from "../requirements";
import { measurePairs, type PairSpec } from "../lastmile/pairs";
export interface EditPair extends PairSpec {
  source: "requirements" | "native netclass" | "native diff-pair rule" | "measured copper";
  dimensions: "pre-edit copper" | "requirements" | "native rule" | "unavailable";
  baseline: PairNumbers;
}
export interface PairNumbers {
  skew: number;
  imbalance: number;
  coupled: number;
  p: number;
  n: number;
  viasP: number;
  viasN: number;
}
const length = (s: Segment) => Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]);
/** Parallel run at least twenty trace widths, separation <= four widths. The aspect
 * ratio excludes pad escapes and isolated crossings; dimensions are length weighted.
 * Parallelism uses 1 degree, allowing file rounding on nominal 45 degree tracks. */
function dimensions(text: string, p: string, n: string) {
  const b = parseBoard(nameCopperNets(text).text),
    ps = b.segments.filter((s) => s.net === p),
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
        w = s.w,
        gap = d - (s.w + t.w) / 2;
      if (gap <= 0 || d > 4 * w || overlap <= 0) continue;
      const key = `${w.toFixed(6)}:${gap.toFixed(3)}`,
        v = bins.get(key) ?? { w, gap: Math.round(gap * 1000) / 1000, length: 0 };
      v.length += overlap;
      bins.set(key, v);
    }
  return [...bins.values()]
    .filter((d) => d.length >= 20 * d.w)
    .sort((a, b) => b.length - a.length)[0];
}
export function measureEditPair(text: string, p: PairSpec): PairNumbers {
  const normalized = nameCopperNets(text).text;
  const b = parseBoard(normalized);
  // The shared board model lists straight segments only. Include sampled circular
  // copper here so an arc cannot disappear from an edit's length/coupling proof.
  for (const raw of kids(parseSexpr(normalized), "arc")) {
    const copper = routeCopper(raw, b.copperLayers);
    if (copper.net !== p.p && copper.net !== p.n) continue;
    const center = copper.shape.centerline;
    if (!center) continue;
    for (let i = 1; i < center.path.length; i++) {
      const a = center.path[i - 1]!,
        end = center.path[i]!;
      b.segments.push({
        a: [a.x, a.y],
        b: [end.x, end.y],
        w: center.width,
        layer: copper.layers[0]!,
        net: copper.net,
      });
    }
  }
  const m = measurePairs(b, [p], b.copperLayers)[`${p.p} / ${p.n}`]!;
  const viasP = b.vias.filter((v) => v.net === p.p).length,
    viasN = b.vias.filter((v) => v.net === p.n).length;
  return {
    skew: Math.abs(m.p_mm - m.n_mm),
    imbalance: Math.abs(viasP - viasN),
    coupled: m.coupled_share,
    p: m.p_mm,
    n: m.n_mm,
    viasP,
    viasN,
  };
}
export function identifyEditPairs(
  text: string,
  req?: Requirements,
  native: PairDefinition[] = [],
): EditPair[] {
  const b = parseBoard(nameCopperNets(text).text),
    declared = Object.entries(req?.acceptance.net_classes.classes ?? {}).flatMap(([name, c]) =>
      (c.pairs ?? []).map(([p, n]) => ({
        p,
        n,
        source: "requirements" as const,
        class: name,
        widthMm: c.diff_pair_width,
        gapMm: c.diff_pair_gap,
      })),
    );
  const names = findPairs(new Set([...b.segments.map((s) => s.net), ...b.pads.map((p) => p.net)]));
  const candidates = [
    ...declared,
    ...native.filter((p) => p.source !== "identified by name"),
    ...names.map(([p, n]) => ({ p, n, source: "measured copper" as const })),
  ];
  const seen = new Set<string>(),
    out: EditPair[] = [];
  for (const c of candidates) {
    const key = JSON.stringify([c.p, c.n]);
    if (seen.has(key)) continue;
    if (c.source === "measured copper" && (POWER_CLASS.test(c.p) || POWER_CLASS.test(c.n)))
      continue;
    const measured = dimensions(text, c.p, c.n);
    if (!measured && c.source === "measured copper") continue;
    const explicit = c as PairDefinition;
    const d = measured ?? { w: explicit.widthMm ?? 0, gap: explicit.gapMm ?? 0 };
    const spec: PairSpec = {
      p: c.p,
      n: c.n,
      class: `edit_pair_${out.length}`,
      w: d.w,
      gap: d.gap,
      neck_w: d.w,
      reach: (d.w + d.gap) * 1.25,
    };
    out.push({
      ...spec,
      source: c.source as EditPair["source"],
      dimensions: measured
        ? "pre-edit copper"
        : d.w > 0
          ? c.source === "requirements"
            ? "requirements"
            : "native rule"
          : "unavailable",
      baseline: measureEditPair(text, spec),
    });
    seen.add(key);
  }
  return out;
}
export async function loadEditPairs(
  dir: string,
  text: string,
  req: Requirements,
  stem = "board",
): Promise<EditPair[]> {
  const b = parseBoard(nameCopperNets(text).text);
  return identifyEditPairs(
    text,
    req,
    await projectPairs(
      dir,
      { nets: [...new Set(b.pads.map((p) => p.net).concat(b.segments.map((s) => s.net)))] },
      [],
      stem,
    ),
  );
}
export const pairScope = (nets: string[], pairs: readonly EditPair[]) =>
  [
    ...new Set([
      ...nets,
      ...pairs.filter((p) => nets.includes(p.p) || nets.includes(p.n)).flatMap((p) => [p.p, p.n]),
    ]),
  ].sort();
/** 0.1mm skew (~0.7ps FR4); coupling is rounded to hundredths by measurePairs.
 * One hundredth permits its rounding boundary. Via counts are exact. */
export function pairRegressions(a: PairNumbers, b: PairNumbers): string[] {
  return [
    ...(b.skew > a.skew + 0.100001 ? ["skew"] : []),
    ...(b.imbalance > a.imbalance ? ["via imbalance"] : []),
    ...(b.coupled < a.coupled - 0.010001 ? ["coupled share"] : []),
  ];
}
export function pairRoutingOverlay(req: Requirements, pairs: readonly EditPair[]): Requirements {
  const copy = structuredClone(req);
  for (const p of pairs)
    copy.acceptance.net_classes.classes[p.class] = {
      pairs: [[p.p, p.n]],
      diff_pair_width: p.w,
      diff_pair_gap: p.gap,
    };
  return copy;
}
/** Read edit metadata only; an overlay is never a persisted requirement. */
export async function editRoutingPairs(dir: string): Promise<EditPair[]> {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  try {
    const ledger = JSON.parse(await readFile(join(dir, "edit.json"), "utf8"));
    return (ledger.scope?.pairs ?? []).filter(
      (p: EditPair) =>
        (ledger.scope?.nets ?? []).includes(p.p) || (ledger.scope?.nets ?? []).includes(p.n),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** A baseline is complete only when every pad is joined by verified copper.
 * Unknown zone outlines never prove continuity. */
export function completePairCopper(text: string, pair: PairSpec): boolean {
  const normalized = nameCopperNets(text).text,
    b = parseBoard(normalized),
    root = parseSexpr(normalized),
    nodes: CopperNode<string>[] = [];
  const nets = new Set([pair.p, pair.n]);
  for (const [i, c] of padCopper(normalized, b.copperLayers).entries())
    if (nets.has(c.net)) nodes.push({ id: `pad:${i}`, net: c.net, kind: "pad", copper: [c] });
  for (const kind of ["segment", "arc", "via"] as const)
    for (const [i, raw] of kids(root, kind).entries()) {
      const c = routeCopper(raw, b.copperLayers);
      if (nets.has(c.net))
        nodes.push({
          id: `${kind}:${i}`,
          net: c.net,
          kind: kind === "segment" ? "track" : kind,
          copper: [c],
        });
    }
  const graph = buildCopperGraph(nodes, 0.000001);
  return [pair.p, pair.n].every((net) => {
    const pads = nodes.filter((n) => n.net === net && n.kind === "pad");
    if (pads.length < 2) return false;
    const found = new Set([pads[0]!.id]),
      queue = [pads[0]!.id];
    for (const id of queue)
      for (const next of graph.sureEdges.get(id) ?? [])
        if (!found.has(next)) {
          found.add(next);
          queue.push(next);
        }
    return pads.every((p) => found.has(p.id));
  });
}
