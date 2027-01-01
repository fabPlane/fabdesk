/** 3-axis toolpaths: facing, pocket zigzag, slot, drill/helical, contour with tabs. */
import { slotAsPocket } from "./features";
import type {
  CamHole,
  CamOperation,
  CamPocket,
  CamProfile,
  CamSeg,
  CamSolid,
  CamStock,
  CamTabs,
  CamTool,
  CamToolpath,
} from "./types";

export function workOrigin(stock: CamStock, profile: CamProfile): { x: number; y: number; z: number } {
  if (profile.workZero === "stock_top_center") {
    return {
      x: (stock.xmin + stock.xmax) / 2,
      y: (stock.ymin + stock.ymax) / 2,
      z: stock.zmax,
    };
  }
  if (profile.workZero === "part_origin_top") return { x: 0, y: 0, z: stock.zmax };
  return { x: stock.xmin, y: stock.ymin, z: stock.zmax };
}

/** Convert model mm to work coordinates (work zero at stock top). */
export function toWork(
  x: number,
  y: number,
  z: number,
  origin: { x: number; y: number; z: number },
): { x: number; y: number; z: number } {
  return { x: x - origin.x, y: y - origin.y, z: z - origin.z };
}

export function buildToolpaths(
  solid: CamSolid,
  stock: CamStock,
  profile: CamProfile,
  operations: CamOperation[],
  tools: CamTool[],
): CamToolpath[] {
  const origin = workOrigin(stock, profile);
  const byNum = new Map(tools.map((t) => [t.number, t]));
  const out: CamToolpath[] = [];
  for (const op of operations) {
    const tool = byNum.get(op.toolNumber);
    if (!tool) continue;
    const segs = segsFor(op, solid, stock, profile, tool, origin);
    out.push({
      operationId: op.id,
      toolNumber: tool.number,
      toolDiameterMm: tool.diameterMm,
      segs,
    });
  }
  return out;
}

function segsFor(
  op: CamOperation,
  solid: CamSolid,
  stock: CamStock,
  profile: CamProfile,
  tool: CamTool,
  origin: { x: number; y: number; z: number },
): CamSeg[] {
  const safe = profile.safeZMm;
  if (op.kind === "face") return facePath(stock, solid, tool, op, origin, safe);
  if (op.kind === "pocket") {
    const pocket = solid.pockets.find((p) => op.featureIds.includes(p.id));
    return pocket ? pocketPath(pocket, tool, op, origin, safe) : [];
  }
  if (op.kind === "slot") {
    const slot = solid.slots.find((s) => op.featureIds.includes(s.id));
    return slot ? slotPath(slot, tool, op, origin, safe) : [];
  }
  if (op.kind === "drill" || op.kind === "helical") {
    const holes = solid.holes.filter((h) => op.featureIds.includes(h.id));
    return op.kind === "drill"
      ? drillPath(holes, solid, tool, op, origin, safe)
      : holes.flatMap((h) => helicalPath(h, tool, op, origin, safe));
  }
  if (op.kind === "contour") return contourPath(solid, stock, profile.tabs, tool, op, origin, safe);
  return [];
}

function push(
  segs: CamSeg[],
  motion: CamSeg["motion"],
  x: number,
  y: number,
  z: number,
  origin: { x: number; y: number; z: number },
  feed?: number,
): void {
  const w = toWork(x, y, z, origin);
  segs.push({ motion, x: round4(w.x), y: round4(w.y), z: round4(w.z), ...(feed !== undefined ? { feedMmMin: feed } : {}) });
}

function facePath(
  stock: CamStock,
  solid: CamSolid,
  tool: CamTool,
  op: CamOperation,
  origin: { x: number; y: number; z: number },
  safe: number,
): CamSeg[] {
  const segs: CamSeg[] = [];
  const step = Math.max(0.4, op.speeds.wocMm);
  const r = tool.diameterMm / 2;
  const x0 = stock.xmin + r;
  const x1 = stock.xmax - r;
  const y0 = stock.ymin + r;
  const y1 = stock.ymax - r;
  const zTop = stock.zmax;
  const zBot = solid.topZ;
  const depths = stepped(zTop, zBot, op.speeds.docMm);
  push(segs, "rapid", x0, y0, zTop + safe, origin);
  // Rapid only to just above the surface the previous pass left, then feed down into the new layer.
  let prev = zTop;
  for (const z of depths) {
    push(segs, "rapid", x0, y0, prev + 0.4, origin);
    push(segs, "plunge", x0, y0, z, origin, op.speeds.plungeMmMin);
    let atX = x0;
    for (const [i, ya] of rows(y0, y1, step).entries()) {
      if (i > 0) push(segs, "feed", atX, ya, z, origin, op.speeds.feedMmMin);
      atX = atX === x0 ? x1 : x0;
      push(segs, "feed", atX, ya, z, origin, op.speeds.feedMmMin);
    }
    // Straight up out of the cleared layer before moving back to the start.
    push(segs, "rapid", atX, y1, zTop + 1, origin);
    push(segs, "rapid", x0, y0, zTop + 1, origin);
    prev = z;
  }
  push(segs, "rapid", x0, y0, zTop + safe, origin);
  return segs;
}

function pocketPath(
  pocket: CamPocket,
  tool: CamTool,
  op: CamOperation,
  origin: { x: number; y: number; z: number },
  safe: number,
): CamSeg[] {
  const segs: CamSeg[] = [];
  const r = tool.diameterMm / 2 + 0.05;
  const x0 = pocket.xmin + r;
  const x1 = pocket.xmax - r;
  const y0 = pocket.ymin + r;
  const y1 = pocket.ymax - r;
  if (x1 <= x0 || y1 <= y0) return segs;
  const step = Math.max(0.3, op.speeds.wocMm);
  const floor = pocket.zTop - pocket.depthMm;
  const depths = stepped(pocket.zTop, floor, op.speeds.docMm);
  push(segs, "rapid", x0, y0, pocket.zTop + safe, origin);
  // Rapid only to just above the floor the previous pass left, then feed down into the new layer.
  let prev = pocket.zTop;
  for (const z of depths) {
    push(segs, "rapid", x0, y0, prev + 0.3, origin);
    push(segs, "plunge", x0, y0, z, origin, op.speeds.plungeMmMin);
    prev = z;
    let atX = x0;
    for (const [i, ya] of rows(y0, y1, step).entries()) {
      if (i > 0) push(segs, "feed", atX, ya, z, origin, op.speeds.feedMmMin);
      atX = atX === x0 ? x1 : x0;
      push(segs, "feed", atX, ya, z, origin, op.speeds.feedMmMin);
    }
    push(segs, "rapid", atX, y1, pocket.zTop + 0.5, origin);
    push(segs, "rapid", x0, y0, pocket.zTop + 0.5, origin);
  }
  push(segs, "rapid", x0, y0, pocket.zTop + safe, origin);
  return segs;
}

function slotPath(
  slot: { id: string; x0: number; y0: number; x1: number; y1: number; widthMm: number; zTop: number; depthMm: number },
  tool: CamTool,
  op: CamOperation,
  origin: { x: number; y: number; z: number },
  safe: number,
): CamSeg[] {
  if (tool.diameterMm > slot.widthMm - 0.15) return pocketPath(slotAsPocket(slot), tool, op, origin, safe);
  const segs: CamSeg[] = [];
  const floor = slot.zTop - slot.depthMm;
  const depths = stepped(slot.zTop, floor, op.speeds.docMm);
  const rings = slotRings(slot.widthMm, tool.diameterMm, op.speeds.wocMm);
  const feed = op.speeds.feedMmMin;
  push(segs, "rapid", slot.x0, slot.y0, slot.zTop + safe, origin);
  let prev = slot.zTop;
  for (const z of depths) {
    push(segs, "rapid", slot.x0, slot.y0, prev + 0.3, origin);
    push(segs, "plunge", slot.x0, slot.y0, z, origin, op.speeds.plungeMmMin);
    push(segs, "feed", slot.x1, slot.y1, z, origin, feed);
    push(segs, "feed", slot.x0, slot.y0, z, origin, feed);
    // Widen to the full slot: loops around the centreline, the last one on the finished wall.
    let last: [number, number] = [slot.x0, slot.y0];
    for (const rho of rings) {
      const loop = stadiumLoop(slot, rho);
      for (const [x, y] of loop) push(segs, "feed", x, y, z, origin, feed);
      last = loop[loop.length - 1]!;
    }
    push(segs, "rapid", last[0], last[1], slot.zTop + 0.5, origin);
    push(segs, "rapid", slot.x0, slot.y0, slot.zTop + 0.5, origin);
    prev = z;
  }
  push(segs, "rapid", slot.x0, slot.y0, slot.zTop + safe, origin);
  return segs;
}

/** Offsets of the tool centre from the slot centreline, ending on the wall (half width minus tool radius). */
export function slotRings(widthMm: number, toolMm: number, wocMm: number): number[] {
  const wall = widthMm / 2 - toolMm / 2;
  if (wall <= 1e-4) return [];
  const step = Math.min(Math.max(0.3, wocMm), toolMm * 0.9);
  const n = Math.ceil(wall / step - 1e-9);
  return Array.from({ length: n }, (_, i) => round4((wall * (i + 1)) / n));
}

/**
 * Closed loop at distance rho around the centreline A→B (two straight sides and two half circles),
 * starting and ending at A + rho·normal.
 */
function stadiumLoop(slot: { x0: number; y0: number; x1: number; y1: number }, rho: number): Array<[number, number]> {
  const dx = slot.x1 - slot.x0;
  const dy = slot.y1 - slot.y0;
  const len = Math.hypot(dx, dy);
  const ux = len > 1e-9 ? dx / len : 1;
  const uy = len > 1e-9 ? dy / len : 0;
  const nx = -uy;
  const ny = ux;
  const out: Array<[number, number]> = [[slot.x0 + nx * rho, slot.y0 + ny * rho]];
  const arc = (cx: number, cy: number, a0: number) => {
    for (let i = 1; i <= 16; i++) {
      const a = a0 - (Math.PI * i) / 16;
      out.push([cx + rho * Math.cos(a), cy + rho * Math.sin(a)]);
    }
  };
  const base = Math.atan2(ny, nx);
  out.push([slot.x1 + nx * rho, slot.y1 + ny * rho]);
  arc(slot.x1, slot.y1, base); // round the far end, from +normal to -normal
  out.push([slot.x0 - nx * rho, slot.y0 - ny * rho]);
  arc(slot.x0, slot.y0, base + Math.PI); // round the near end, back to +normal
  return out;
}

function drillPath(
  holes: CamHole[],
  solid: CamSolid,
  tool: CamTool,
  op: CamOperation,
  origin: { x: number; y: number; z: number },
  safe: number,
): CamSeg[] {
  const segs: CamSeg[] = [];
  if (!holes[0]) return segs;
  push(segs, "rapid", holes[0].x, holes[0].y, holes[0].zTop + safe, origin);
  const peck = Math.max(0.8, tool.diameterMm * 0.8);
  for (const h of holes) {
    const floor = h.through ? solid.envelope.zmin - 0.3 : h.zTop - h.depthMm;
    push(segs, "rapid", h.x, h.y, h.zTop + safe, origin);
    const depths = stepped(h.zTop, floor, peck);
    for (const z of depths) {
      push(segs, "rapid", h.x, h.y, h.zTop + 1, origin);
      push(segs, "plunge", h.x, h.y, z, origin, op.speeds.plungeMmMin);
      push(segs, "rapid", h.x, h.y, h.zTop + 1, origin);
    }
    push(segs, "rapid", h.x, h.y, h.zTop + safe, origin);
  }
  return segs;
}

function helicalPath(
  hole: CamHole,
  tool: CamTool,
  op: CamOperation,
  origin: { x: number; y: number; z: number },
  safe: number,
): CamSeg[] {
  const segs: CamSeg[] = [];
  const radius = Math.max(0.2, hole.diameterMm / 2 - tool.diameterMm / 2);
  const floor = hole.zTop - hole.depthMm;
  const pitch = Math.max(0.3, op.speeds.docMm * 0.5);
  push(segs, "rapid", hole.x + radius, hole.y, hole.zTop + safe, origin);
  push(segs, "plunge", hole.x + radius, hole.y, hole.zTop, origin, op.speeds.plungeMmMin);
  let z = hole.zTop;
  let a = 0;
  while (z > floor + 1e-6) {
    a += Math.PI / 8;
    z = Math.max(floor, hole.zTop - (a / (2 * Math.PI)) * pitch);
    push(segs, "feed", hole.x + radius * Math.cos(a), hole.y + radius * Math.sin(a), z, origin, op.speeds.feedMmMin);
  }
  for (let i = 0; i <= 16; i++) {
    const ang = (i / 16) * Math.PI * 2;
    push(segs, "feed", hole.x + radius * Math.cos(ang), hole.y + radius * Math.sin(ang), floor, origin, op.speeds.feedMmMin);
  }
  push(segs, "rapid", hole.x, hole.y, hole.zTop + safe, origin);
  return segs;
}

function contourPath(
  solid: CamSolid,
  stock: CamStock,
  tabs: CamTabs,
  tool: CamTool,
  op: CamOperation,
  origin: { x: number; y: number; z: number },
  safe: number,
): CamSeg[] {
  const segs: CamSeg[] = [];
  const r = tool.diameterMm / 2;
  const pts = offsetOut(solid.outerProfile.points, r);
  if (pts.length < 2) return segs;
  const floor = solid.envelope.zmin;
  const zTop = solid.topZ;
  const depths = stepped(zTop, floor, op.speeds.docMm);
  const tabZ = floor + (tabs.enabled ? tabs.thicknessMm : 0);
  const start = pts[0]!;
  push(segs, "rapid", start[0], start[1], zTop + safe, origin);
  let prev = zTop;
  for (const z of depths) {
    const cuttingZ = tabs.enabled && z < tabZ - 1e-6 ? tabZ : z;
    // Rapid only to just above where the previous lap cut at the start point.
    push(segs, "rapid", start[0], start[1], prev + 0.4, origin);
    push(segs, "plunge", start[0], start[1], cuttingZ, origin, op.speeds.plungeMmMin);
    const loop = [...pts, pts[0]!];
    if (tabs.enabled && z < tabZ - 1e-6) {
      emitWithTabs(segs, loop, tabs, cuttingZ, z, op.speeds.feedMmMin, origin);
    } else {
      for (const p of loop.slice(1)) push(segs, "feed", p[0], p[1], cuttingZ, origin, op.speeds.feedMmMin);
    }
    push(segs, "rapid", start[0], start[1], zTop + 1, origin);
    prev = cuttingZ;
  }
  push(segs, "rapid", start[0], start[1], stock.zmax + safe, origin);
  return segs;
}

function emitWithTabs(
  segs: CamSeg[],
  loop: Array<[number, number]>,
  tabs: CamTabs,
  tabZ: number,
  floorZ: number,
  feed: number,
  origin: { x: number; y: number; z: number },
): void {
  const edges = edgeLengths(loop);
  const total = edges.reduce((a, e) => a + e.len, 0);
  const count = Math.max(2, tabs.count);
  const tabHalf = tabs.widthMm / 2;
  const centres = Array.from({ length: count }, (_, i) => ((i + 0.5) / count) * total);
  let dist = 0;
  for (const e of edges) {
    const samples = Math.max(2, Math.ceil(e.len / 0.4));
    for (let i = 1; i <= samples; i++) {
      const t = i / samples;
      const d = dist + e.len * t;
      const x = e.x0 + (e.x1 - e.x0) * t;
      const y = e.y0 + (e.y1 - e.y0) * t;
      const onTab = centres.some((c) => Math.abs(d - c) <= tabHalf);
      push(segs, "feed", x, y, onTab ? tabZ : floorZ, origin, feed);
    }
    dist += e.len;
  }
}

function edgeLengths(loop: Array<[number, number]>): Array<{ x0: number; y0: number; x1: number; y1: number; len: number }> {
  const out = [];
  for (let i = 0; i < loop.length - 1; i++) {
    const a = loop[i]!;
    const b = loop[i + 1]!;
    out.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1], len: Math.hypot(b[0] - a[0], b[1] - a[1]) });
  }
  return out;
}

/** Outward offset of a convex polyline by cutter radius r (finished wall stays inside). */
export function offsetOut(points: Array<[number, number]>, r: number): Array<[number, number]> {
  const n = points.length;
  if (n < 3) return points.map((p) => [p[0], p[1]] as [number, number]);
  const signed = area(points);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n]!;
    const cur = points[i]!;
    const next = points[(i + 1) % n]!;
    const e1 = unit(cur[0] - prev[0], cur[1] - prev[1]);
    const e2 = unit(next[0] - cur[0], next[1] - cur[1]);
    // CCW (positive area): outward is the right-hand normal (dy, -dx).
    const s = signed >= 0 ? 1 : -1;
    const n1: [number, number] = [e1[1] * s, -e1[0] * s];
    const n2: [number, number] = [e2[1] * s, -e2[0] * s];
    const denom = 1 + n1[0] * n2[0] + n1[1] * n2[1];
    if (Math.abs(denom) < 1e-6) {
      out.push([cur[0] + n1[0] * r, cur[1] + n1[1] * r]);
    } else {
      out.push([cur[0] + ((n1[0] + n2[0]) * r) / denom, cur[1] + ((n1[1] + n2[1]) * r) / denom]);
    }
  }
  return out;
}

function unit(x: number, y: number): [number, number] {
  const l = Math.hypot(x, y) || 1;
  return [x / l, y / l];
}

function area(points: Array<[number, number]>): number {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const q = points[(i + 1) % points.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

/** Evenly spaced zigzag rows from y0 to y1 inclusive, no further apart than step. */
function rows(y0: number, y1: number, step: number): number[] {
  const n = Math.max(1, Math.ceil((y1 - y0) / step - 1e-9));
  return Array.from({ length: n + 1 }, (_, i) => round4(y0 + ((y1 - y0) * i) / n));
}

function stepped(from: number, to: number, doc: number): number[] {
  if (from <= to) return [to];
  const out: number[] = [];
  let z = from - doc;
  while (z > to + 1e-6) {
    out.push(round4(z));
    z -= doc;
  }
  out.push(round4(to));
  return out;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function cycleMinutes(paths: CamToolpath[], rapidMmMin: number): number {
  let min = 0;
  for (const p of paths) {
    let px: number | undefined;
    let py: number | undefined;
    let pz: number | undefined;
    for (const s of p.segs) {
      if (px !== undefined && py !== undefined && pz !== undefined) {
        const dist = Math.hypot(s.x - px, s.y - py, s.z - pz);
        const feed = s.motion === "rapid" ? rapidMmMin : (s.feedMmMin ?? 200);
        min += dist / Math.max(1, feed);
      }
      px = s.x;
      py = s.y;
      pz = s.z;
    }
  }
  return Math.round(min * 1000) / 1000;
}
