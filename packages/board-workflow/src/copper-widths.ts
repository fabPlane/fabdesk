import { padOnLayer, viaSpan, type Pad, type Segment, type Via } from "./board";
import type { OperationRules, TapPad, NetClassSpec } from "./operation-input-types";
type Pt = [number, number];
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const length = (s: Segment) => dist(s.a, s.b);

/** Python's round(x, nd): correctly rounded decimal, ties to even. */
export function pyRound(x: number, nd: number): number {
  // toFixed rounds the exact binary value correctly; only an exact tie needs Python's half-even.
  const exact = x.toFixed(Math.min(100, nd + 40));
  const frac = exact.slice(exact.indexOf(".") + 1 + nd);
  if (/^50*$/.test(frac)) {
    const down = Number(exact.slice(0, exact.indexOf(".") + 1 + nd));
    // the last kept digit (for nd = 0 the one before the point)
    const at = nd === 0 ? exact.indexOf(".") - 1 : exact.indexOf(".") + nd;
    const last = Number(exact[at]);
    return last % 2 === 0 ? down : Number((down + Math.sign(x) * 10 ** -nd).toFixed(nd));
  }
  return Number(x.toFixed(nd));
}

function segDist(p: Pt, a: Pt, b: Pt): number {
  const L2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  const u = L2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / L2));
  return Math.hypot(p[0] - a[0] - u * (b[0] - a[0]), p[1] - a[1] - u * (b[1] - a[1]));
}

function nearPad(p: Pt, net: string, padsByNet: Map<string, Pad[]>, extra = 1.0): boolean {
  return (padsByNet.get(net) ?? []).some((q) => dist(p, [q.x, q.y]) <= q.r + extra);
}

type El = { k: "s"; v: Segment } | { k: "v"; v: Via & { lo: number; hi: number } } | { k: "p"; v: Pad };

/**
 * True when removing segment `s` cuts off a part of the net whose pads are all tap pads allowed at
 * this width: the segment then carries only tap current. Copper joins by touching (pad extent as a
 * circle, which can only add joins, so the test errs towards "not a tap").
 */
function tapBranch(
  s: Segment,
  net: string,
  segs: Segment[],
  vias: Via[],
  padsByNet: Map<string, Pad[]>,
  taps: Record<string, Record<string, TapPad>>,
  stack: readonly string[],
): boolean {
  const tp = taps[net];
  if (!tp || !Object.keys(tp).length) return false;
  const el: El[] = [
    ...segs.filter((t) => t.net === net && t !== s).map((v): El => ({ k: "s", v })),
    ...vias
      .filter((v) => v.net === net)
      .map((v): El => {
        const [a, b] = viaSpan(v, stack);
        return { k: "v", v: { ...v, lo: stack.indexOf(a), hi: stack.indexOf(b) } };
      }),
    ...(padsByNet.get(net) ?? []).map((v): El => ({ k: "p", v })),
  ];
  const parent = el.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const touch = (x: El, y: El): boolean => {
    // order as the toolkit: pad < segment < via by tuple compare of kind letters ('p' < 's' < 'v')
    let a = x, b = y;
    if (a.k > b.k) [a, b] = [b, a];
    if (a.k === "s" && b.k === "s") {
      const u = a.v, w = b.v;
      return (
        u.layer === w.layer &&
        Math.min(segDist(u.a, w.a, w.b), segDist(u.b, w.a, w.b), segDist(w.a, u.a, u.b), segDist(w.b, u.a, u.b)) <=
          (u.w + w.w) / 2 - 1e-4
      );
    }
    if (a.k === "s" && b.k === "v") {
      const idx = stack.indexOf(a.v.layer);
      return b.v.lo <= idx && idx <= b.v.hi && segDist([b.v.x, b.v.y], a.v.a, a.v.b) <= b.v.size / 2;
    }
    if (a.k === "p" && b.k === "s")
      return padOnLayer(a.v, b.v.layer) && segDist([a.v.x, a.v.y], b.v.a, b.v.b) <= Math.max(a.v.r, 0.15) + b.v.w / 2;
    if (a.k === "p" && b.k === "v") return Math.hypot(a.v.x - b.v.x, a.v.y - b.v.y) <= Math.max(a.v.r, 0.15) + b.v.size / 2;
    if (a.k === "v" && b.k === "v") return Math.hypot(a.v.x - b.v.x, a.v.y - b.v.y) <= (a.v.size + b.v.size) / 2 - 1e-4;
    return false;
  };
  for (let i = 0; i < el.length; i++)
    for (let j = i + 1; j < el.length; j++) if (find(i) !== find(j) && touch(el[i]!, el[j]!)) parent[find(i)] = find(j);
  const sides: Set<number>[] = [];
  for (const end of [s.a, s.b]) {
    const stub: El = { k: "s", v: { a: end, b: end, w: s.w, layer: s.layer, net } };
    const set = new Set<number>();
    for (let i = 0; i < el.length; i++) if (touch(stub, el[i]!)) set.add(find(i));
    sides.push(set);
  }
  const [s0, s1] = sides as [Set<number>, Set<number>];
  if (!s0.size || !s1.size || [...s0].some((i) => s1.has(i))) return false; // dangling, or a loop
  for (const side of sides) {
    const got: string[] = [];
    el.forEach((e, i) => {
      if (e.k === "p" && side.has(find(i))) got.push(`${e.v.ref}.${e.v.pad}`);
    });
    if (got.length && got.every((g) => tp[g] !== undefined && s.w + 1e-6 >= tp[g]!.width)) return true;
  }
  return false;
}

type PwrClass = NetClassSpec;

function* undersize(
  segs: Segment[],
  classes: Record<string, PwrClass>,
  neck: number,
  padsByNet: Map<string, Pad[]>,
  vias: Via[],
  taps: Record<string, Record<string, TapPad>>,
  scaling: OperationRules["net_classes"]["neck_scaling"],
  currents: Record<string, number> | undefined,
  stack: readonly string[],
): Generator<[string, Segment]> {
  for (const [name, c] of Object.entries(classes)) {
    if (!name.startsWith("PWR_")) continue;
    for (const net of c.nets ?? []) {
      const amps = currents?.[net] ?? (c.current_max_A || 3.0);
      for (const s of segs.filter((x) => x.net === net)) {
        const inner = s.layer !== "F.Cu" && s.layer !== "B.Cu";
        const need = inner ? (c.inner_track_width ?? Infinity) || Infinity : c.track_width!;
        if (s.w + 1e-6 >= need) continue;
        // inner_neck_allowance_mm 0: strict inner necks, every under-width inner segment fails (no neck, no tap)
        if (inner && (c.inner_neck_allowance_mm === 0 || (c.inner_neck_allowance_mm as unknown) === false)) {
          yield [net, s];
          continue;
        }
        if (!(inner && (c.inner_track_width ?? null) === null)) {
          if (scaling) {
            const allow = Math.min(scaling.cap_mm, neck * (s.w / scaling.ref_width_mm) * (scaling.ref_current_A / amps));
            if ((padsByNet.get(net) ?? []).some((q) => dist(s.a, [q.x, q.y]) <= q.r + allow && dist(s.b, [q.x, q.y]) <= q.r + allow)) continue;
          } else if (length(s) <= neck && (nearPad(s.a, net, padsByNet, neck) || nearPad(s.b, net, padsByNet, neck))) continue;
          if (Object.keys(taps).length && tapBranch(s, net, segs, vias, padsByNet, taps, stack)) continue;
        }
        yield [net, s];
      }
    }
  }
}

/** Power-class segments below their class width that are neither a neck nor a tap (A7's failing copper). */
export function undersizeSegments(segs: Segment[], vias: Via[], pads: Pad[], acc: OperationRules, stack: readonly string[]): Array<[string, Segment]> {
  const padsByNet = new Map<string, Pad[]>();
  for (const p of pads) (padsByNet.get(p.net) ?? padsByNet.set(p.net, []).get(p.net)!).push(p);
  const nc = acc.net_classes;
  const neck = Number(/([\d.]+) mm/.exec(nc.neck_allowance)![1]);
  const taps: Record<string, Record<string, TapPad>> = {};
  for (const [n, d] of Object.entries(nc.tap_pads ?? {})) if (!n.startsWith("_") && typeof d === "object") taps[n] = d as Record<string, TapPad>;
  return [...undersize(segs, nc.classes as Record<string, PwrClass>, neck, padsByNet, vias, taps, nc.neck_scaling, nc.net_current_A, stack)];
}

