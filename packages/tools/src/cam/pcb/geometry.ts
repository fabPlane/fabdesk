/**
 * Copper and outline geometry for PCB milling, on GEOS (WebAssembly, shared with the release checks).
 *
 * Isolation paths are offsets of the copper union: the tool centre runs at `cutWidth / 2` from copper,
 * then each further pass steps out by `cutWidth × (1 − overlap)`. GEOS buffers are exact Minkowski sums
 * with round joins, so traces, pads and pours of any shape offset the same way.
 */
import { release } from "@fabdesk/board-workflow";
import type { XY } from "./types";
import { ringArea } from "./inputs";

type Arena = InstanceType<typeof release.GeosArena>;

export type Ring = { pts: XY[]; hole: boolean };

export async function withArena<T>(fn: (arena: Arena) => T | Promise<T>): Promise<T> {
  const arena = await release.GeosArena.create();
  try {
    return await fn(arena);
  } finally {
    arena.dispose();
  }
}

export type CopperGeom = { geom: number; viaPads: Array<{ x: number; y: number; d: number }>; warnings: string[] };

/**
 * Union of the dark copper in a Gerber layer (flashes, draws, arcs, regions; clear polarity subtracts).
 * Coordinates are millimetres in the Gerber frame.
 */
export function copperGeom(arena: Arena, text: string): CopperGeom {
  const g = release.parseGerber(text);
  const warnings: string[] = [];
  if (g.unsupported.length) warnings.push(`Gerber uses unsupported commands (${g.unsupported.join(", ")}); they were skipped.`);
  const unit = g.unit === "in" ? 25.4 : 1;
  const viaPads: CopperGeom["viaPads"] = [];
  let acc: number[] = [];
  let current: number | null = null;
  let noncircular = 0;
  const flush = (): number => {
    const parts = current === null ? acc : [current, ...acc];
    current = arena.unaryUnion(parts);
    acc = [];
    return current;
  };
  const add = (geom: number, dark: boolean) => {
    if (arena.isEmpty(geom)) return;
    if (dark) acc.push(geom);
    else current = arena.difference(flush(), geom);
  };
  for (const o of g.objects) {
    if (o.kind === "region") {
      const pts: XY[] = [o.start];
      let c: XY = o.start;
      for (const s of o.segs) {
        const e: XY = [s.x, s.y];
        if ("cx" in s) pts.push(...(release.tessellateArc(c, e, s.cx, s.cy, s.cw) as XY[]));
        else pts.push(e);
        c = e;
      }
      add(arena.buffer(arena.polygon(pts), 0, 4), o.dark);
      continue;
    }
    const ap = g.apertures.get(o.ap);
    if (!ap) {
      warnings.push(`Aperture D${o.ap} is used but not defined.`);
      continue;
    }
    if (o.kind === "draw") {
      let width = (ap.params[0] ?? 0) * unit;
      if (ap.kind !== "C") {
        // Rectangular or obround strokes are rare; approximate with the smaller side as a round brush.
        width = Math.min(...ap.params.slice(0, 2).map((v) => v * unit));
        noncircular++;
      }
      const pts: XY[] = o.arc ? [o.a, ...(release.tessellateArc(o.a, o.b, o.arc.cx, o.arc.cy, o.arc.cw) as XY[])] : [o.a, o.b];
      const geom =
        pts.length === 2 ? arena.capsule(pts[0]!, pts[1]!, width / 2, 8) : arena.buffer(arena.line(pts), width / 2, 8);
      add(geom, o.dark);
      continue;
    }
    const prims = release.aperturePrims(ap, g.macros, unit);
    const parts: number[] = [];
    for (const p of prims) {
      if (p.t === "circle") parts.push(arena.circle(o.x + p.cx, o.y + p.cy, p.r, 16));
      else if (p.t === "poly") parts.push(arena.polygon(p.pts.map(([px, py]): XY => [px + o.x, py + o.y])));
      else {
        const r = Math.min(p.w, p.h) / 2;
        const dx = p.w / 2 - r;
        const dy = p.h / 2 - r;
        parts.push(arena.capsule([o.x - dx, o.y - dy], [o.x + dx, o.y + dy], r, 16));
      }
    }
    if (!parts.length) continue;
    if (o.dark && ap.fn === "ViaPad" && ap.kind === "C") viaPads.push({ x: o.x, y: o.y, d: (ap.params[0] ?? 0) * unit });
    add(parts.length === 1 ? parts[0]! : arena.unaryUnion(parts), o.dark);
  }
  if (noncircular) warnings.push(`${noncircular} stroke(s) use a non-round aperture; isolation treats them as round with the smaller width.`);
  return { geom: flush(), viaPads, warnings };
}

/** Polygon (with holes) from closed outline loops: the largest loop is the board, loops inside it are cutouts. */
export function boardGeom(arena: Arena, loops: XY[][]): number {
  const sorted = loops.slice().sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)));
  let board = arena.buffer(arena.polygon(sorted[0]!), 0, 4);
  for (const inner of sorted.slice(1)) board = arena.difference(board, arena.buffer(arena.polygon(inner), 0, 4));
  return board;
}

export function bufferGeom(arena: Arena, geom: number, dist: number): number {
  return arena.buffer(geom, dist, 8);
}

/** Every exterior and interior ring of a (multi)polygon, open (last point not repeated). */
export function ringsOf(arena: Arena, geom: number): Ring[] {
  const g = arena.g;
  const out: Ring[] = [];
  const read = (ring: number): XY[] => {
    const seq = g.GEOSGeom_getCoordSeq(ring);
    const sizePtr = g.Module._malloc(4);
    const xPtr = g.Module._malloc(8);
    const yPtr = g.Module._malloc(8);
    try {
      g.GEOSCoordSeq_getSize(seq, sizePtr);
      const n = g.Module.getValue(sizePtr, "i32") as number;
      const pts: XY[] = [];
      for (let i = 0; i < n; i++) {
        g.GEOSCoordSeq_getXY(seq, i, xPtr, yPtr);
        pts.push([g.Module.getValue(xPtr, "double") as number, g.Module.getValue(yPtr, "double") as number]);
      }
      if (pts.length > 1) pts.pop();
      return pts;
    } finally {
      g.Module._free(sizePtr);
      g.Module._free(xPtr);
      g.Module._free(yPtr);
    }
  };
  for (const poly of arena.explode(geom)) {
    if (g.GEOSGeomTypeId(poly) !== 3) continue; // 3 = POLYGON
    const ext = read(g.GEOSGetExteriorRing(poly));
    if (ext.length >= 3) out.push({ pts: ext, hole: false });
    const n = g.GEOSGetNumInteriorRings(poly);
    for (let i = 0; i < n; i++) {
      const inner = read(g.GEOSGetInteriorRingN(poly, i));
      if (inner.length >= 3) out.push({ pts: inner, hole: true });
    }
  }
  return out;
}

export function geomBounds(arena: Arena, geom: number): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (arena.isEmpty(geom)) return null;
  const [minX, minY, maxX, maxY] = arena.bbox(geom);
  return { minX, minY, maxX, maxY };
}

/**
 * Orient a ring for the cut direction. With an M3 (clockwise) spindle, climb milling runs clockwise
 * around material that stays (outer rings of the copper offset) and anticlockwise inside an opening.
 */
export function orientRing(ring: Ring, direction: "climb" | "conventional"): XY[] {
  const wantCw = (direction === "climb") !== ring.hole;
  const cw = ringArea(ring.pts) < 0;
  return cw === wantCw ? ring.pts : ring.pts.slice().reverse();
}

/** Isolation cut width of the tool at a depth: a V-bit widens with depth, an end mill does not. */
export function isolationWidth(
  tool: { kind: "vbit"; angleDeg: number; tipMm: number } | { kind: "endmill"; diameterMm: number },
  depthMm: number,
): number {
  if (tool.kind === "endmill") return tool.diameterMm;
  return tool.tipMm + 2 * depthMm * Math.tan(((tool.angleDeg / 2) * Math.PI) / 180);
}

/** Offsets of each isolation pass from the copper edge to the tool centre. */
export function isolationOffsets(cutWidth: number, passes: number, overlap: number): number[] {
  const step = cutWidth * (1 - overlap);
  return Array.from({ length: passes }, (_, k) => cutWidth / 2 + k * step);
}

/** Map a design point (Gerber frame) into work coordinates for a side. */
export type Placement = {
  /** Design point that lands on work (offsetX, offsetY). */
  originX: number;
  originY: number;
  offsetX: number;
  offsetY: number;
  stockW: number;
  stockH: number;
  flipAxis: "x" | "y";
};

export function placeOnBlank(p: XY, place: Placement, side: "top" | "bottom"): XY {
  const x = p[0] - place.originX + place.offsetX;
  const y = p[1] - place.originY + place.offsetY;
  if (side === "top") return [x, y];
  return mirrorPoint([x, y], place);
}

/** Mirror a work point about the flip axis: the stock's centre line, so the blank lands on itself. */
export function mirrorPoint(p: XY, place: Pick<Placement, "stockW" | "stockH" | "flipAxis">): XY {
  return place.flipAxis === "x" ? [place.stockW - p[0], p[1]] : [p[0], place.stockH - p[1]];
}
