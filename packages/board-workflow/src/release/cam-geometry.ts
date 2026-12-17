import { aperturePrims, parseGerber } from "./gerber";

export type Point = [number, number];
// A disk, round-ended stroke, or closed polygon including KiCad's cut-in holes.
export interface Copper {
  pts: Point[];
  radius: number;
  net: string;
  left: number;
  right: number;
  bottom: number;
  top: number;
}
export function shape(pts: Point[], radius = 0, net = ""): Copper {
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity;
  for (const [x, y] of pts) {
    left = Math.min(left, x - radius);
    right = Math.max(right, x + radius);
    bottom = Math.min(bottom, y - radius);
    top = Math.max(top, y + radius);
  }
  if (!Number.isFinite(left + right + bottom + top) || radius < 0)
    throw Error("Invalid copper geometry");
  return { pts, radius, net, left, right, bottom, top };
}

export function copperLayer(text: string) {
  if (!/M02\*\s*$/.test(text) || !text.includes("%MOMM*%") || !text.includes("%FSLAX"))
    throw Error("Expected complete metric KiCad X2 copper");
  const g = parseGerber(text);
  const index = Number(/^Copper,L(\d+),/.exec(g.fileFunction ?? "")?.[1]);
  if (
    !index ||
    g.unsupported.length ||
    g.objects.some((o) => !o.dark) ||
    /%TF.FilePolarity,Negative/.test(text)
  )
    throw Error("Unsupported copper format or polarity");
  // Do not evaluate arbitrary macro programs. KiCad RoundRect only uses
  // a four-corner polygon, circles and strokes with fixed vertex counts.
  for (const [name, lines] of g.macros) {
    if (
      !/^RoundRect/.test(name) ||
      lines.length > 32 ||
      lines.some((l) => l.length > 512 || !/^(?:0(?: |$)|4,1,4,|(?:1|20|21),1,)/.test(l))
    )
      throw Error("Unsupported aperture macro");
  }
  if (g.objects.length > 100000) throw Error("Too many CAM objects");
  const items: Copper[] = [];
  for (const o of g.objects) {
    if (items.length > 150000) throw Error("Too many CAM primitives");
    const net = o.attrs.net ?? "";
    if (o.kind === "region") {
      if (o.segs.some((s) => "cx" in s)) throw Error("Curved region");
      const pts: Point[] = [o.start, ...o.segs.map((s): Point => [s.x, s.y])];
      items.push(shape(pts, 0, net));
      continue;
    }
    const ap = g.apertures.get(o.ap);
    if (!ap) throw Error("Missing aperture");
    if (o.kind === "draw") {
      if (o.arc || ap.kind !== "C" || ap.params.length !== 1) throw Error("Unsupported arc or noncircular stroke");
      items.push(shape([o.a, o.b], ap.params[0]! / 2, net));
      continue;
    }
    if (
      (ap.kind === "macro" && !/^RoundRect/.test(ap.macro ?? "")) ||
      ap.kind === "P" ||
      ((ap.kind === "O" || ap.kind === "R") && ap.params.length !== 2) ||
      (ap.kind === "C" && ap.params.length !== 1)
    )
      throw Error("Unsupported flash aperture");
    const prims = aperturePrims(ap, g.macros, 1);
    if (!prims.length) throw Error("Empty aperture");
    for (const p of prims) {
      if (p.t === "circle") items.push(shape([[o.x + p.cx, o.y + p.cy]], p.r, net));
      if (p.t === "poly")
        items.push(
          shape(
            p.pts.map(([x, y]) => [x + o.x, y + o.y]),
            0,
            net,
          ),
        );
      if (p.t === "obround") {
        const r = Math.min(p.w, p.h) / 2,
          dx = p.w / 2 - r,
          dy = p.h / 2 - r;
        items.push(
          shape(
            [
              [o.x - dx, o.y - dy],
              [o.x + dx, o.y + dy],
            ],
            r,
            net,
          ),
        );
      }
    }
  }
  return { index, items };
}

function project([x, y]: Point, [a, b]: Point, [c, d]: Point) {
  const u = c - a,
    v = d - b;
  const t = Math.max(0, Math.min(1, ((x - a) * u + (y - b) * v) / (u * u + v * v || 1)));
  return Math.hypot(x - a - t * u, y - b - t * v);
}
function cross(a: Point, b: Point, c: Point) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
function inside([x, y]: Point, pts: Point[]) {
  if (pts.length < 3) return false;
  let hit = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[j]!,
      b = pts[i]!;
    if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0])
      hit = !hit;
  }
  return hit;
}
export function near(a: Copper, b: Copper, gap = 0) {
  return (
    a.left <= b.right + gap &&
    b.left <= a.right + gap &&
    a.bottom <= b.top + gap &&
    b.bottom <= a.top + gap
  );
}
// Shared operation budget for all polygon tests in one readback.
export function geometryBudget() {
  let remaining = 50_000_000;
  return function distance(a: Copper, b: Copper) {
    const A = a.pts,
      B = b.pts;
    if ((remaining -= A.length * B.length) < 0) throw Error("Copper geometry budget exceeded");
    const r = a.radius + b.radius;
    if (inside(A[0]!, B) || inside(B[0]!, A)) return -r;
    let best = Infinity;
    for (let i = 0; i < (A.length === 2 ? 1 : A.length); i++) {
      const u = A[i]!,
        v = A[(i + 1) % A.length]!;
      for (let j = 0; j < (B.length === 2 ? 1 : B.length); j++) {
        const p = B[j]!,
          q = B[(j + 1) % B.length]!;
        if (
          Math.max(u[0], v[0]) + best < Math.min(p[0], q[0]) ||
          Math.max(p[0], q[0]) + best < Math.min(u[0], v[0]) ||
          Math.max(u[1], v[1]) + best < Math.min(p[1], q[1]) ||
          Math.max(p[1], q[1]) + best < Math.min(u[1], v[1])
        )
          continue;
        if (cross(u, v, p) * cross(u, v, q) < 0 && cross(p, q, u) * cross(p, q, v) < 0) return -r;
        best = Math.min(
          best,
          project(u, p, q),
          project(v, p, q),
          project(p, u, v),
          project(q, u, v),
        );
      }
    }
    return best - r;
  };
}
