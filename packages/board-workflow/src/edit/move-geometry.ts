/** Copper distances for move landings. Boxes are never evidence for a destructive cut. */
import { kid, kids, num, parseSexpr, type SNode } from "../sexpr";
import { fpRot, rotPt, routedItems, type Pt, type RoutedItem } from "./geom";

export interface CopperShape {
  points: Pt[]; // convex core, swept by radius (circle/capsule/rounded rectangle)
  radius: number;
  error: number;
}
export interface LandingPad {
  ref: string;
  name: string;
  net: string;
  layers: Set<string>;
  shape: CopperShape | null;
  nativeClearance: boolean;
}
const distance = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const cross = (a: Pt, b: Pt, c: Pt) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
function pointSegment(p: Pt, a: Pt, b: Pt) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const t = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)),
  );
  return distance(p, [a[0] + t * dx, a[1] + t * dy]);
}
function segmentDistance(a: Pt, b: Pt, c: Pt, d: Pt) {
  const u = cross(a, b, c),
    v = cross(a, b, d),
    w = cross(c, d, a),
    z = cross(c, d, b);
  if (((u < 0 && v > 0) || (u > 0 && v < 0)) && ((w < 0 && z > 0) || (w > 0 && z < 0))) return 0;
  return Math.min(
    pointSegment(a, c, d),
    pointSegment(b, c, d),
    pointSegment(c, a, b),
    pointSegment(d, a, b),
  );
}
function edges(p: Pt[]): Array<[Pt, Pt]> {
  if (p.length === 1) return [[p[0]!, p[0]!]];
  if (p.length === 2) return [[p[0]!, p[1]!]];
  return p.map((q, i) => [q, p[(i + 1) % p.length]!] as [Pt, Pt]);
}
function inside(p: Pt, poly: Pt[]) {
  if (
    poly.length < 3 ||
    Math.abs(edges(poly).reduce((a, [p, q]) => a + p[0] * q[1] - q[0] * p[1], 0)) < 1e-12
  )
    return false;
  const signs = edges(poly).map(([a, b]) => cross(a, b, p));
  return signs.every((s) => s >= 0) || signs.every((s) => s <= 0);
}
export function copperGap(a: CopperShape, b: CopperShape): number {
  if (a.points.some((p) => inside(p, b.points)) || b.points.some((p) => inside(p, a.points)))
    return -a.radius - b.radius;
  let d = Infinity;
  for (const [p, q] of edges(a.points))
    for (const [r, s] of edges(b.points)) d = Math.min(d, segmentDistance(p, q, r, s));
  // Upper bound: curved tracks are flattened to <= 1 nm; never cut a legally clear item.
  return d - a.radius - b.radius + a.error + b.error;
}
export function padShapes(fp: SNode, ref: string, x: number, y: number, rot: number): LandingPad[] {
  return kids(fp, "pad").map((p) => {
    const at = kid(p, "at")!,
      size = kid(p, "size")!;
    const [dx, dy] = rotPt(num(at[1]), num(at[2]), rot);
    const angle = num(at[3]) + rot - fpRot(fp);
    const w = num(size[1]) / 2,
      h = num(size[2]) / 2;
    const type = String(p[3]);
    let radius = 0,
      points: Pt[] = [];
    if (type === "circle") {
      radius = w;
      points = [[0, 0]];
    } else if (type === "oval") {
      radius = Math.min(w, h);
      points =
        w >= h
          ? [
              [-(w - radius), 0],
              [w - radius, 0],
            ]
          : [
              [0, -(h - radius)],
              [0, h - radius],
            ];
    } else if (type === "rect" || type === "roundrect") {
      radius =
        type === "roundrect"
          ? Math.min(w, h) * 2 * num(kid(p, "roundrect_rratio")?.[1] ?? "0.25")
          : 0;
      points = [
        [-w + radius, -h + radius],
        [w - radius, -h + radius],
        [w - radius, h - radius],
        [-w + radius, h - radius],
      ];
    }
    const net = kid(p, "net");
    return {
      ref,
      nativeClearance: !!kid(p, "clearance") || !!kid(fp, "clearance") || p[2] === "np_thru_hole",
      name: String(p[1]),
      net: net ? String(net[net.length - 1]) : "",
      layers: new Set(
        (kid(p, "layers")?.slice(1) ?? []).map(String).filter((l) => l.endsWith(".Cu")),
      ),
      shape: points.length
        ? {
            points: points.map((q) => {
              const [a, b] = rotPt(q[0], q[1], angle);
              return [x + dx + a, y + dy + b];
            }),
            radius,
            error: 0,
          }
        : null,
    };
  });
}
export const sharedLayers = (a: Set<string>, b: Set<string>) =>
  a.has("*") || b.has("*") || a.has("*.Cu") || b.has("*.Cu") || [...a].some((l) => b.has(l));
export function itemShape(it: RoutedItem): CopperShape {
  if (it.kind !== "arc" || it.pts.length !== 3) return { points: it.pts, radius: it.hw, error: 0 };
  // An arc is a polyline, not a filled polygon. itemShapes below returns its capsules.
  throw new Error("Use itemShapes for arcs");
}
export function itemShapes(it: RoutedItem): CopperShape[] {
  if (it.kind !== "arc" || it.pts.length !== 3) return [itemShape(it)];
  const [a, b, c] = it.pts as [Pt, Pt, Pt];
  const det = 2 * cross(a, b, c);
  if (Math.abs(det) < 1e-12) return [{ points: [a, c], radius: it.hw, error: 0 }];
  const aa = a[0] * a[0] + a[1] * a[1],
    bb = b[0] * b[0] + b[1] * b[1],
    cc = c[0] * c[0] + c[1] * c[1];
  const o: Pt = [
    (aa * (b[1] - c[1]) + bb * (c[1] - a[1]) + cc * (a[1] - b[1])) / det,
    (aa * (c[0] - b[0]) + bb * (a[0] - c[0]) + cc * (b[0] - a[0])) / det,
  ];
  const r = distance(a, o),
    start = Math.atan2(a[1] - o[1], a[0] - o[0]);
  const tau = 2 * Math.PI,
    mod = (n: number) => ((n % tau) + tau) % tau;
  const end = mod(Math.atan2(c[1] - o[1], c[0] - o[0]) - start),
    mid = mod(Math.atan2(b[1] - o[1], b[0] - o[0]) - start);
  const sweep = mid <= end ? end : end - tau;
  const count = Math.max(
    1,
    Math.ceil(Math.abs(sweep) / (2 * Math.acos(Math.max(-1, 1 - 1e-6 / r)))),
  );
  const points = Array.from(
    { length: count + 1 },
    (_, i) =>
      [
        o[0] + r * Math.cos(start + (sweep * i) / count),
        o[1] + r * Math.sin(start + (sweep * i) / count),
      ] as Pt,
  );
  return points.slice(1).map((q, i) => ({ points: [points[i]!, q], radius: it.hw, error: 1e-6 }));
}
export function itemPadGap(it: RoutedItem, pad: LandingPad) {
  let gap = Infinity;
  if (pad.shape)
    for (const shape of itemShapes(it)) gap = Math.min(gap, copperGap(shape, pad.shape));
  return gap;
}
export function itemGap(a: RoutedItem, b: RoutedItem) {
  let gap = Infinity;
  for (const p of itemShapes(a))
    for (const q of itemShapes(b)) gap = Math.min(gap, copperGap(p, q));
  return gap;
}

type Extent = [minX: number, minY: number, maxX: number, maxY: number];
/** The box around every shape grown by its radius, so it contains the copper. */
function extentOf(shapes: CopperShape[]): Extent {
  const e: Extent = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of shapes)
    for (const [x, y] of s.points) {
      e[0] = Math.min(e[0], x - s.radius);
      e[1] = Math.min(e[1], y - s.radius);
      e[2] = Math.max(e[2], x + s.radius);
      e[3] = Math.max(e[3], y + s.radius);
    }
  return e;
}
// Keyed by object: items and pads are never edited in place, and the entries go when the plan does.
const itemExtents = new WeakMap<RoutedItem, Extent>();
const padExtents = new WeakMap<LandingPad, Extent | null>();
function itemExtent(it: RoutedItem): Extent {
  let e = itemExtents.get(it);
  if (!e) itemExtents.set(it, (e = extentOf(itemShapes(it))));
  return e;
}
function padExtent(pad: LandingPad): Extent | null {
  let e = padExtents.get(pad);
  if (e === undefined) padExtents.set(pad, (e = pad.shape ? extentOf([pad.shape]) : null));
  return e;
}
/**
 * True when the boxes alone prove the copper is more than `limit` apart. Boxes contain the copper, so the distance
 * between them never exceeds the real gap. Boxes that touch prove nothing: the exact gap still decides, and a box is
 * never evidence for a cut.
 */
function provablyApart(a: Extent, b: Extent, limit: number): boolean {
  const d = Math.hypot(Math.max(a[0] - b[2], b[0] - a[2], 0), Math.max(a[1] - b[3], b[1] - a[3], 0));
  return d > 0 && d - 1e-6 > limit; // 1e-6 mm: rounding slack, on the side of running the exact check
}
/** False only when `itemPadGap(it, pad)` is certainly above `limit`. Run the exact gap when it is true. */
export function itemPadMayReach(it: RoutedItem, pad: LandingPad, limit: number): boolean {
  const p = padExtent(pad);
  return p !== null && !provablyApart(itemExtent(it), p, limit);
}
/** False only when `itemGap(a, b)` is certainly above `limit`. */
export function itemMayReach(a: RoutedItem, b: RoutedItem, limit: number): boolean {
  return !provablyApart(itemExtent(a), itemExtent(b), limit);
}

const CELL_MM = 2;
const MAX_CELLS = 4096;
/**
 * Routed items by where they are, for a search that tests thousands of poses against one board. `near` returns every
 * item whose box comes within `reach` of the pad's box (and some that do not); callers still run the exact gap.
 */
export class RoutedItemIndex {
  private readonly cells = new Map<string, RoutedItem[]>();
  /** Items too long for the grid, or without finite coordinates: returned by every query. */
  private readonly always: RoutedItem[] = [];
  constructor(private readonly items: readonly RoutedItem[]) {
    for (const it of items) {
      const span = this.span(itemExtent(it), 0);
      if (!span) this.always.push(it);
      else
        for (let x = span[0]; x <= span[2]; x++)
          for (let y = span[1]; y <= span[3]; y++) {
            const k = `${x},${y}`;
            const cell = this.cells.get(k);
            if (cell) cell.push(it);
            else this.cells.set(k, [it]);
          }
    }
  }
  /** Cells a box grown by `reach` covers, or null when it cannot use the grid. */
  private span(e: Extent, reach: number): Extent | null {
    const c = [e[0] - reach, e[1] - reach, e[2] + reach, e[3] + reach].map((v) => Math.floor(v / CELL_MM)) as Extent;
    if (!c.every(Number.isFinite) || (c[2] - c[0] + 1) * (c[3] - c[1] + 1) > MAX_CELLS) return null;
    return c;
  }
  near(pad: LandingPad, reach: number): Iterable<RoutedItem> {
    const e = padExtent(pad);
    if (!e) return []; // no shape: its gap is Infinity
    const span = this.span(e, Math.max(0, reach) + 1e-6);
    if (!span) return this.items;
    const found = new Set(this.always);
    for (let x = span[0]; x <= span[2]; x++)
      for (let y = span[1]; y <= span[3]; y++) for (const it of this.cells.get(`${x},${y}`) ?? []) found.add(it);
    return found;
  }
}

/** Via copper spans its declared layer range, including intervening inner copper layers. */
export function moveRoutedItems(text: string): RoutedItem[] {
  const root = parseSexpr(text);
  const stack = (kid(root, "layers")?.slice(1) ?? [])
    .filter(Array.isArray)
    .map((n) => String(n[1]))
    .filter((n) => n.endsWith(".Cu"));
  if (!stack.length) stack.push("F.Cu", "B.Cu");
  return routedItems(text).map((it) => {
    if (it.kind !== "via") return it;
    const layers =
      kid(parseSexpr(text.slice(it.start, it.end)), "layers")
        ?.slice(1)
        .map(String) ?? [];
    const a = stack.indexOf(layers[0] ?? ""),
      b = stack.indexOf(layers[layers.length - 1] ?? "");
    return {
      ...it,
      layers: new Set(a >= 0 && b >= 0 ? stack.slice(Math.min(a, b), Math.max(a, b) + 1) : layers),
    };
  });
}
