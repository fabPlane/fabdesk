import type { SavedFootprint, GlbRootNode } from "./mechanical";
import type { PartVariant } from "./part-catalog";

// Supplier package coordinates are in 10 mil units. Keep the pad-to-body
// relation, not the supplier's absolute drawing origin or raw metadata.
type Pad = { id: string; x: number; y: number; drilled: boolean };
export type Registration = { alternate?: string; pads: Pad[]; angle: number; bottom: number };

export function registration(
  shapes: string[],
  attrs: Record<string, unknown>,
): Registration | undefined {
  const [cx, cy] = String(attrs.c_origin).split(",").map(Number);
  const [rx, ry, angle] = String(attrs.c_rotation).split(",").map(Number);
  if (rx !== 0 || ry !== 0 || angle === undefined || !Number.isFinite(angle) || angle % 90) return;
  const pads: Pad[] = [];
  for (const shape of shapes) {
    if (!shape.startsWith("PAD~")) continue;
    const f = shape.split("~");
    if (!f[8]) continue;
    pads.push({
      id: f[8].trim(),
      x: (Number(f[2]) - cx!) * 0.254,
      y: (Number(f[3]) - cy!) * 0.254,
      drilled: Number(f[9]) > 0,
    });
    if (pads.length > 512) return;
  }
  // Some supplier drawings retain an obsolete global document origin.
  // Recover relative geometry only for a compact, finite translated group.
  // The later registration still requires matching pin IDs and STEP contacts.
  if (pads.length >= 2 && pads.every((p) => Math.hypot(p.x, p.y) > 250)) {
    for (const axis of ["x", "y"] as const) {
      const coords = pads.map((p) => p[axis]),
        lo = Math.min(...coords),
        hi = Math.max(...coords);
      if (!Number.isFinite(lo + hi) || hi - lo > 100 || Math.max(Math.abs(lo), Math.abs(hi)) > 5000)
        return;
      for (const p of pads) p[axis] -= (lo + hi) / 2;
    }
  }
  return validated({ pads, angle, bottom: Number(attrs.z) * 0.254 });
}

// Also validate disk receipts before allowing numbers to reach KiCad.
export function validated(raw: unknown): Registration | undefined {
  const r = raw as Registration;
  if (
    !r ||
    (r.alternate !== undefined && !/^C[1-9]\d{2,10}$/.test(r.alternate)) ||
    !Number.isFinite(r.angle) ||
    r.angle % 90 ||
    Math.abs(r.angle) > 360 ||
    !Number.isFinite(r.bottom) ||
    Math.abs(r.bottom) > 25 ||
    !Array.isArray(r.pads) ||
    r.pads.length < 2 ||
    r.pads.length > 512
  )
    return;
  if (
    r.pads.some(
      (p) =>
        !p ||
        typeof p.id !== "string" ||
        !/^[\w+-]{1,24}$/.test(p.id) ||
        typeof p.drilled !== "boolean" ||
        !Number.isFinite(p.x) ||
        !Number.isFinite(p.y) ||
        Math.max(Math.abs(p.x), Math.abs(p.y)) > 250,
    )
  )
    return;
  return r;
}

const turn = (x: number, y: number, q: number): [number, number] =>
  q === 0 ? [x, y] : q === 1 ? [-y, x] : q === 2 ? [-x, -y] : [y, -x];

// Lead extensions can vary between two package drawings. Only permit
// additional displacement within the long axis of an elongated land.
function insideLand(
  p: { width?: number; depth?: number; angle?: number },
  x: number,
  y: number,
  rotation: number,
) {
  const a = (((p.angle ?? 0) - rotation) * Math.PI) / 180;
  const u = Math.abs(x * Math.cos(a) - y * Math.sin(a)),
    v = Math.abs(x * Math.sin(a) + y * Math.cos(a));
  const w = p.width ?? 0,
    d = p.depth ?? 0;
  return w > 1.5 * d
    ? u <= Math.min(0.23, 0.4 * w) && v < 0.04
    : d > 1.5 * w && v <= Math.min(0.23, 0.4 * d) && u < 0.04;
}
// Require a unique rigid registration of the entire numbered pattern.
// No scaling, mirroring, bounding-box-only guesses or pin-order inference.
export function registerPads(fp: SavedFootprint, source: Registration) {
  if (fp.dnp || fp.side !== "top" || !validated(source)) return;
  const local = fp.alignmentPads?.filter((p) => p.id ?? p.n);
  if (
    !local ||
    local.length !== source.pads.length ||
    local.some(
      (p) =>
        !Number.isFinite(p.x) || !Number.isFinite(p.y) || !["smd", "thru_hole"].includes(p.kind),
    )
  )
    return;
  const padId = (p: (typeof local)[number]) => p.id ?? String(p.n);
  if (new Set(local.map(padId)).size < 2) return;
  const n = local.length;
  const mx = local.reduce((v, p) => v + p.x, 0) / n,
    my = local.reduce((v, p) => v + p.y, 0) / n;
  const sx = source.pads.reduce((v, p) => v + p.x, 0) / n,
    sy = source.pads.reduce((v, p) => v + p.y, 0) / n;
  const matches = [];
  for (let q = 0; q < 4; q++) {
    const [u, v] = turn(sx, sy, q);
    const dx = mx - u,
      dy = my - v;
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 250) continue;
    const used = new Set<number>();
    const ok = source.pads.every((p) => {
      const [x, y] = turn(p.x, p.y, q);
      const i = local.findIndex(
        (t, j) =>
          !used.has(j) &&
          padId(t) === p.id &&
          (t.kind === "thru_hole") === p.drilled &&
          (Math.hypot(x + dx - t.x, y + dy - t.y) <= 0.075 ||
            (source.alternate &&
              n >= 8 &&
              t.kind === "smd" &&
              insideLand(t, x + dx - t.x, y + dy - t.y, fp.placement?.rotationDeg ?? 0))),
      );
      if (i < 0) return false;
      used.add(i);
      return true;
    });
    if (ok) matches.push({ dx, dy, angle: q * 90 - source.angle });
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function measuredRegistration(
  fp: SavedFootprint,
  source: Registration,
  node: GlbRootNode,
): PartVariant["placement"] | undefined {
  const b = node.bounds,
    match = registerPads(fp, source);
  if (!match || !b || !node.vertices) return;
  const drilled = source.pads.some((p) => p.drilled);
  const bottom = drilled ? source.bottom : 0;
  const height = b.maxZ - b.minZ;
  const span = (axis: "x" | "y") =>
    Math.max(...source.pads.map((p) => p[axis])) - Math.min(...source.pads.map((p) => p[axis]));
  const width = b.maxX - b.minX,
    depth = b.maxY - b.minY;
  const body = Math.max(width, depth),
    pattern = Math.max(span("x"), span("y"));
  if (
    ![height, width, depth, pattern].every((v) => Number.isFinite(v) && v > 0.03) ||
    height > 150 ||
    height + bottom <= 0.05 ||
    body > 250 ||
    body > 8 * pattern + 5 ||
    body < pattern * 0.42 ||
    (drilled && (bottom > 0.05 || bottom < -15))
  )
    return;
  const dz = node.origin.z - b.minZ + bottom;
  if (!Number.isFinite(dz) || Math.abs(dz) > 100) return;
  // Supplier origins can be stale or offset from the actual solid. Check
  // the low vertices against the local pad pattern, in board mm. Never
  // change the orientation to rescue a mirrored or mismatched model.
  if (!node.triangles?.length) return;
  const pads = fp.alignmentPads!.filter(
    (p) => (p.id ?? p.n) && (!drilled || p.kind === "thru_hole"),
  );
  if (!pads.length) return;
  const q = (((match.angle / 90) % 4) + 4) % 4;
  const low = new Map<string, [number, number]>();
  for (let i = 0; i < node.triangles.length; i += 3) {
    const z = node.triangles[i + 2]! - b.minZ;
    if (z > (drilled ? Math.max(0.12, -bottom * 0.45) : 0.075)) continue;
    const xy = turn(node.triangles[i]! - node.origin.x, node.triangles[i + 1]! - node.origin.y, q);
    low.set(xy.map((n) => Math.round(n * 50)).join(","), xy);
    if (low.size > 12000) return;
  }
  const vertices = [...low.values()];
  // Long flat leads and exposed tabs can have no tessellation vertices near
  // their centre. Sample short intervals on actual contact-plane edges.
  const edges: [number, number][] = [];
  if (!drilled) {
    const t = node.triangles;
    for (let i = 0; i + 8 < t.length && edges.length < 24000; i += 9)
      for (let j = 0; j < 3; j++) {
        const a = i + 3 * j,
          b = i + 3 * ((j + 1) % 3);
        if (t[a + 2]! > node.bounds!.minZ + 0.075 || t[b + 2]! > node.bounds!.minZ + 0.075)
          continue;
        const vx = t[b]! - t[a]!,
          vy = t[b + 1]! - t[a + 1]!;
        const steps = Math.min(64, Math.ceil(Math.hypot(vx, vy) / 0.2));
        for (let s = 1; s < steps; s++)
          edges.push(
            turn(
              t[a]! - node.origin.x + (vx * s) / steps,
              t[a + 1]! - node.origin.y + (vy * s) / steps,
              q,
            ),
          );
      }
  }
  if (!vertices.length || vertices.length * pads.length > 800000) return;
  const mid = (xs: number[]) => (Math.max(...xs) + Math.min(...xs)) / 2;
  const cx = mid(pads.map((p) => p.x)),
    cy = mid(pads.map((p) => p.y));
  const centre = turn(
    (b.minX + b.maxX) / 2 - node.origin.x,
    (b.minY + b.maxY) / 2 - node.origin.y,
    q,
  );
  const extentCentre = (axis: "x" | "y") => {
    const spans = pads.map((p) => {
      const angle = (((p.angle ?? 0) - (fp.placement?.rotationDeg ?? 0)) * Math.PI) / 180;
      const w = (p.width ?? 0) / 2,
        h = (p.depth ?? 0) / 2;
      const half =
        Math.abs(Math.cos(angle)) * (axis === "x" ? w : h) +
        Math.abs(Math.sin(angle)) * (axis === "x" ? h : w);
      return [p[axis] - half, p[axis] + half] as const;
    });
    return (Math.min(...spans.map((s) => s[0])) + Math.max(...spans.map((s) => s[1]))) / 2;
  };
  const candidates = [
    [match.dx, match.dy],
    [cx - mid(vertices.map((t) => t[0])), cy - mid(vertices.map((t) => t[1]))],
    [cx - centre[0], cy - centre[1]],
  ] as const;
  for (const [dx, dy] of source.alternate ? [] : candidates) {
    if (Math.abs(dx) > 250 || Math.abs(dy) > 250) continue;
    if (
      !pads.every((p) => {
        const radius = Math.min(
          drilled ? 0.7 : 1.5,
          Math.max(0.15, Math.hypot(p.width ?? 0, p.depth ?? 0) * 0.57),
        );
        return vertices.some(([x, y]) => Math.hypot(x + dx - p.x, y + dy - p.y) <= radius);
      })
    )
      continue;
    return [dx, -dy, dz, match.angle];
  }
  // Require measured contact inside every pad in its own orientation.
  if (drilled || !edges.length || edges.length * pads.length > 1500000) return;
  for (const [dx, dy] of [
    ...candidates,
    [extentCentre("x") - centre[0], extentCentre("y") - centre[1]] as const,
  ]) {
    if (Math.abs(dx) > 250 || Math.abs(dy) > 250) continue;
    if (
      pads.every((p) => {
        const a = (((p.angle ?? 0) - (fp.placement?.rotationDeg ?? 0)) * Math.PI) / 180;
        const c = Math.cos(a),
          s = Math.sin(a);
        const hit = ([x, y]: [number, number]) => {
          const u = x + dx - p.x,
            v = y + dy - p.y;
          return (
            Math.abs(c * u - s * v) < (p.width ?? 0) * 0.49 &&
            Math.abs(s * u + c * v) < (p.depth ?? 0) * 0.49
          );
        };
        return vertices.some(hit) || edges.some(hit);
      })
    )
      return [dx, -dy, dz, match.angle];
  }
}
