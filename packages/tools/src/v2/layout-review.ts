import {
  boardPadBoxes,
  boardPartBounds,
  padWorldPoint,
  type BoardBox,
  type TrackSnapshot,
  type BoardSnapshot,
  type Point,
  type ComponentSnapshot,
} from "@fabdesk/board-diff";
import { z } from "zod/v4";

export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
export const inside = (p: Point, b: BoardBox) =>
  p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
export function intersects(a: Point, b: Point, box: BoardBox, r = 0) {
  let lo = 0,
    hi = 1;
  for (const [x, y, min, max] of [
    [a.x, b.x, box.minX, box.maxX],
    [a.y, b.y, box.minY, box.maxY],
  ] as const) {
    if (x === y) {
      if (x < min - r || x > max + r) return false;
      continue;
    }
    const u = (min - r - x) / (y - x),
      v = (max + r - x) / (y - x);
    lo = Math.max(lo, Math.min(u, v));
    hi = Math.min(hi, Math.max(u, v));
  }
  return lo <= hi;
}
// Exempt only a terminal segment escaping an actual matching pad. A
// same-net trace passing through the body still counts as a violation.
export function crossesPart(
  track: TrackSnapshot,
  c: ComponentSnapshot,
  box: BoardBox,
  margin = 0,
  pads = boardPadBoxes(c),
) {
  const points = track.points ?? [track.start, track.end];
  if (!points.some((p, i) => i > 0 && intersects(points[i - 1]!, p, box, margin + track.width / 2)))
    return false;
  if (!track.net) return true;
  const exits = pads.some((pad) => {
    if (pad.net !== track.net || (track.layer !== c.layer && !pad.drill)) return false;
    const start = inside(track.start, pad.bounds),
      end = inside(track.end, pad.bounds);
    if (!start && !end) return false;
    const other = start ? track.end : track.start;
    if (inside(other, pad.bounds)) return points.every((p) => inside(p, pad.bounds));
    // The exit must head toward a side of the envelope touched by this pad.
    const b = pad.bounds;
    return (
      (b.minX === box.minX && other.x < box.minX) ||
      (b.maxX === box.maxX && other.x > box.maxX) ||
      (b.minY === box.minY && other.y < box.minY) ||
      (b.maxY === box.maxY && other.y > box.maxY)
    );
  });
  return !exits;
}
export const lintOptions = z.strictObject({
  ground: z.string().min(1).default("GND"),
  returnMm: z.number().positive().default(2),
  traceMm: z.number().positive().default(0.15),
  clearanceMm: z.number().nonnegative().default(0.15),
  fragmentMm: z.number().positive().default(0.2),
  under: z.array(z.string()).max(100).default([]),
  fanout: z.array(z.string()).max(16).default([]),
});
export function centers(c: ComponentSnapshot) {
  return (c.pads ?? []).flatMap((p) =>
    p.x === undefined || p.y === undefined ? [] : [{ ...p, ...padWorldPoint(c, p.x, p.y) }],
  );
}
export function layoutReview(board: BoardSnapshot, opt: z.output<typeof lintOptions>, limit = 100) {
  const { tracks, vias, components } = board;
  const findings: { kind: string; id: string; net?: string; detail?: string }[] = [];
  let count = 0;
  function flag(kind: string, id: string, net?: string, detail?: string) {
    count++;
    if (findings.length < limit)
      findings.push({ kind, id, ...(net ? { net } : {}), ...(detail ? { detail } : {}) });
  }
  const grounds = vias.filter((v) => v.net === opt.ground);
  for (const v of vias)
    if (v.net && v.net !== opt.ground && !grounds.some((g) => distance(g, v) <= opt.returnMm))
      flag("distant-return", v.id, v.net);
  const parts = components.map((c) => ({ c, box: boardPartBounds(c), pads: boardPadBoxes(c) }));
  const fanout: { ref: string; pin: string; from: Point; to: Point }[] = [];
  for (const { c, box } of parts) {
    const plan = opt.fanout.includes(c.ref);
    if (!box || (!plan && (c.pads?.length ?? 0) < 4)) continue;
    const pads = centers(c);
    for (const p of pads) {
      if (!p.net || p.drill) continue;
      const edge = [
        { x: box.minX - opt.traceMm, y: p.y },
        { x: box.maxX + opt.traceMm, y: p.y },
        { x: p.x, y: box.minY - opt.traceMm },
        { x: p.x, y: box.maxY + opt.traceMm },
      ].sort((a, b) => distance(p, a) - distance(p, b));
      const to = edge.find(
        (e) =>
          !parts.some(
            (q) =>
              q.box &&
              intersects(p, e, q.box, opt.clearanceMm + opt.traceMm / 2) &&
              q.pads.some(
                (other) =>
                  (q.c.layer === c.layer || other.drill) &&
                  other.net !== p.net &&
                  intersects(p, e, other.bounds, opt.clearanceMm + opt.traceMm / 2),
              ),
          ),
      );
      if (!to) flag("no-straight-escape", c.ref + "." + p.pin, p.net);
      else if (plan && fanout.length < limit)
        fanout.push({ ref: c.ref, pin: p.pin, from: { x: p.x, y: p.y }, to });
    }
  }
  const under = parts.filter(({ c }) => opt.under.includes(c.ref));
  const groups = new Map<string, typeof tracks>();
  for (const t of tracks) {
    const key = JSON.stringify([t.net, t.layer]);
    const group = groups.get(key) ?? [];
    group.push(t);
    groups.set(key, group);
    for (const { c, box, pads } of under)
      if (box && crossesPart(t, c, box, 0, pads)) flag("under-component", t.id, t.net, c.ref);
  }
  for (const group of groups.values())
    for (const t of group) {
      if (t.points) continue;
      let open = 0;
      for (const [p, end] of [
        [t.start, t.end],
        [t.end, t.start],
      ] as const) {
        const neighbors = group.filter(
          (o) =>
            o !== t &&
            !o.points &&
            intersects(o.start, o.end, { minX: p.x, minY: p.y, maxX: p.x, maxY: p.y }, 0.00001),
        );
        if (
          !neighbors.length &&
          !vias.some((v) => v.net === t.net && distance(v, p) <= v.diameter / 2) &&
          !parts.some(({ c, pads }) =>
            pads.some(
              (pad) =>
                pad.net === t.net && (c.layer === t.layer || pad.drill) && inside(p, pad.bounds),
            ),
          )
        )
          open++;
        if (
          neighbors.length >= 2 ||
          neighbors.some((o) => distance(o.start, p) > 0.00001 && distance(o.end, p) > 0.00001)
        )
          flag("tee", t.id, t.net);
        for (const o of neighbors) {
          const rays = [o.start, o.end].filter((q) => distance(q, p) > 0.00001);
          // Interior contacts are only visited from the branch endpoint.
          if (rays.length === 1 && o.id <= t.id) continue;
          if (rays.some((q) => (q.x - p.x) * (end.x - p.x) + (q.y - p.y) * (end.y - p.y) > 1e-8))
            flag("acute", t.id, t.net, o.id);
        }
      }
      if (open)
        flag(
          open === 2 || distance(t.start, t.end) < opt.fragmentMm ? "fragment" : "stub",
          t.id,
          t.net,
        );
    }
  const bounds = new Map<string, BoardBox>();
  for (const c of components)
    for (const p of centers(c)) {
      if (!p.net) continue;
      const box = bounds.get(p.net) ?? { minX: p.x, maxX: p.x, minY: p.y, maxY: p.y };
      box.minX = Math.min(box.minX, p.x);
      box.maxX = Math.max(box.maxX, p.x);
      box.minY = Math.min(box.minY, p.y);
      box.maxY = Math.max(box.maxY, p.y);
      bounds.set(p.net, box);
    }
  let hpwlMm = 0;
  for (const b of bounds.values()) hpwlMm += b.maxX - b.minX + b.maxY - b.minY;
  return {
    count,
    findings,
    fanout,
    placement: { hpwlMm, metric: "Sum of net bounding-box half perimeters, lower is shorter" },
    scope:
      "Advisory straight segments and pad boxes. Zone contacts, arc continuity, via spans and planes unverified. Escape candidates are independent and unrouted.",
  };
}
