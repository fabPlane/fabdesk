import type { Board } from "../board";
import { findPairs } from "../net-names";
import { isGndNet } from "../review/pinsense";
import { copperLayer, geometryBudget, near, shape, type Copper, type Point } from "./cam-geometry";
import { readDrills } from "./cam-drill";

export interface PlotSet {
  copper: string[];
  plated: string;
  nonplated: string;
}
export function auditPlots(board: Board, files: PlotSet, jlc = false) {
  const layers = files.copper.map(copperLayer).sort((a, b) => a.index - b.index);
  if (
    !layers.length ||
    layers.length !== board.copperLayers.length ||
    layers.some((l, i) => l.index !== i + 1)
  )
    throw Error("Missing or duplicate copper layers");
  const distance = geometryBudget();
  const parent = new Map<Copper, Copper>();
  function root(a: Copper): Copper {
    let b = a;
    while (parent.has(b)) b = parent.get(b)!;
    if (a !== b) parent.set(a, b);
    return b;
  }
  function join(a: Copper, b: Copper) {
    const x = root(a),
      y = root(b);
    if (x !== y) parent.set(x, y);
  }
  let budget = 12_000_000;
  function guard() {
    if (--budget < 0) throw Error("Readback comparison budget exceeded");
  }
  // Connectivity is derived from shape contacts, never X2 net labels.
  const plated = readDrills(files.plated),
    npth = readDrills(files.nonplated);
  for (const { items } of layers) {
    items.sort((a, b) => a.left - b.left);
    for (const [i, a] of items.entries()) {
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j]!;
        if (b.left > a.right) break;
        guard();
        if (near(a, b) && root(a) !== root(b) && distance(a, b) <= 1e-7) join(a, b);
      }
    }
    for (const hole of plated)
      for (const item of items) {
        guard();
        if (near(hole, item) && distance(hole, item) <= 1e-7) join(hole, item);
      }
  }
  const intended = new Map<string, Set<Copper>>();
  const labels = new Map<Copper, Set<string>>();
  const missing: string[] = [];
  const padHoles = new Set<Copper>();
  function drillAt(holes: Copper[], probe: Copper) {
    return holes.find((h) => {
      guard();
      return near(h, probe) && distance(h, probe) <= 1e-7;
    });
  }
  for (const via of board.vias) {
    if (via.kind !== "through")
      throw Error("Blind and buried vias require a separate stack-aware check");
    if (!drillAt(plated, shape([[via.x, -via.y]])))
      missing.push("via drill @ " + via.x + "," + -via.y);
  }
  let probes = 0;
  for (const p of board.pads) {
    const id = p.ref + "." + p.pad;
    const net = p.net || "isolated:" + id;
    const probe = shape([[p.x, -p.y]]);
    if (p.land?.type === "np_thru_hole") {
      if (!drillAt(npth, probe)) missing.push(id + " NPTH");
      continue;
    }
    const through = p.land?.type === "thru_hole";
    if (through) {
      const hit = drillAt(plated, probe);
      if (hit) padHoles.add(hit);
      else missing.push(id + " drill");
    }
    for (const [i, l] of layers.entries()) {
      if (
        through
          ? i !== 0 && i !== layers.length - 1
          : !p.layers.includes(board.copperLayers[i]!) && !p.layers.includes("*.Cu")
      )
        continue;
      probes++;
      const item = l.items.find((c) => {
        guard();
        return near(probe, c) && distance(probe, c) <= 1e-7;
      });
      if (!item) {
        missing.push(id + " L" + l.index);
        continue;
      }
      const group = root(item);
      if (!intended.has(net)) intended.set(net, new Set());
      intended.get(net)!.add(group);
      if (!labels.has(group)) labels.set(group, new Set());
      labels.get(group)!.add(net);
    }
  }
  if (!probes) throw Error("No copper pad probes");
  const opens = [...intended].filter(([, s]) => s.size > 1).map(([n]) => n);
  const shorts = [...labels.values()].filter((s) => s.size > 1).map((s) => [...s].slice(0, 8));
  const gaps = new Map<
    string,
    {
      rule: string;
      limitMm: number | null;
      minimumMm: number;
      below: number | null;
      xy: Point;
      layer: number;
      other: string;
    }
  >();
  for (const h of [...plated, ...npth]) {
    const kind = padHoles.has(h) ? "component" : npth.includes(h) ? "npth" : "via";
    const own = labels.get(root(h));
    for (const inner of [false, true]) {
      let worst = Infinity,
        layer = 0,
        other = "";
      for (const l of layers) {
        if (inner !== (l.index > 1 && l.index < layers.length)) continue;
        for (const c of l.items) {
          guard();
          if (!near(h, c, Math.min(1, worst)) || root(h) === root(c)) continue;
          const nets = labels.get(root(c));
          if (own?.size === 1 && nets?.size === 1 && own.has([...nets][0]!)) continue;
          const d = distance(h, c);
          if (d < worst) {
            worst = d;
            layer = l.index;
            other = nets?.values().next().value ?? c.net;
          }
        }
      }
      if (worst > 1) continue;
      const rule = kind + (inner ? "Inner" : "Outer");
      const limitMm = jlc ? (kind === "component" ? (inner ? 0.3 : 0.28) : 0.2) : null;
      const prev = gaps.get(rule);
      const below =
        limitMm === null ? null : (prev?.below ?? 0) + Number(worst < limitMm - 0.000001);
      if (!prev || prev.minimumMm > worst)
        gaps.set(rule, { rule, limitMm, minimumMm: worst, below, xy: h.pts[0]!, layer, other });
      else prev.below = below;
    }
  }
  interface Span {
    net: string;
    under: string;
    layer: number;
    xy: Point;
    mm: number;
  }
  const spans = new Map<string, Span>();
  let samples = 0;
  const pairs = findPairs(new Set([...board.segments, ...board.pads].map((s) => s.net)));
  const nets = new Set(pairs.flat());
  for (const s of board.segments) {
    if (!nets.has(s.net)) continue;
    const adj = s.layer === "F.Cu" ? layers[1] : s.layer === "B.Cu" ? layers.at(-2) : null;
    if (!adj) continue;
    const len = Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]);
    const n = Math.ceil(len / 0.05);
    for (let i = 0; i < n; i++) {
      if (++samples > 100000) throw Error("Reference sampling budget exceeded");
      const t = (i + 0.5) / n;
      const xy: Point = [s.a[0] + t * (s.b[0] - s.a[0]), -s.a[1] - t * (s.b[1] - s.a[1])];
      const probe = shape([xy]);
      const hit = adj.items.find((c) => {
        guard();
        return near(c, probe) && distance(c, probe) <= 0;
      });
      const under = hit ? (labels.get(root(hit))?.values().next().value ?? hit.net) : "";
      if (isGndNet(under) || under === s.net) continue;
      const key = JSON.stringify([s.net, under, adj.index]);
      const prev = spans.get(key);
      if (prev) prev.mm += len / n;
      else spans.set(key, { net: s.net, under: under || "gap", layer: adj.index, xy, mm: len / n });
    }
  }
  return {
    scope:
      "Geometric contact before drill subtraction. Gerber XY mm (Y up). Hole gaps within 1 mm. Adjacent copper sampled every ≤0.05 mm on outer pair segments; via escapes can produce gaps.",
    samples,
    probes,
    missingCount: missing.length,
    missing: missing.slice(0, 15),
    opens,
    shorts,
    holes: plated.length + npth.length,
    gaps: [...gaps.values()],
    referenceExceptions: [...spans.values()].sort((a, b) => b.mm - a.mm),
  };
}
