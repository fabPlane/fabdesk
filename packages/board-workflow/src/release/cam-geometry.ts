import initGeosJs, { type geos as GeosModule } from "geos-wasm";
import { aperturePrims, parseGerber } from "./gerber";

export type Point = [number, number];

let geosPromise: Promise<GeosModule> | null = null;
export function getGeos(): Promise<GeosModule> {
  return (geosPromise ??= initGeosJs({ noticeHandler: () => {} }));
}

interface EmscriptenFnModule {
  addFunction(fn: (item: number, userdata: number) => void, sig: string): number;
  removeFunction(ptr: number): void;
  setValue(ptr: number, value: number, type: string): void;
}

/**
 * Scoped arena for GEOS WASM geometries, prepared geometries, STRtrees, and scratch buffers.
 * Call `dispose()` in a `finally` block so WASM heap and function-table slots never leak.
 */
export class GeosArena {
  private readonly geoms: number[] = [];
  private readonly preps: number[] = [];
  private readonly trees: number[] = [];
  private readonly dblPtr: number;
  private readonly cbPtr: number;
  private readonly mod: EmscriptenFnModule;
  private queryHits: number[] = [];

  constructor(readonly g: GeosModule) {
    this.mod = g.Module as unknown as EmscriptenFnModule;
    this.dblPtr = g.Module._malloc(8);
    this.cbPtr = this.mod.addFunction((item: number) => {
      this.queryHits.push(item);
    }, "vii");
  }

  static async create(): Promise<GeosArena> {
    return new GeosArena(await getGeos());
  }

  track(geom: number): number {
    if (!geom) throw Error("GEOS returned null geometry");
    this.geoms.push(geom);
    return geom;
  }

  private coordSeq(pts: readonly Point[]): number {
    const n = pts.length;
    const seq = this.g.GEOSCoordSeq_create(n, 2);
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      this.g.GEOSCoordSeq_setXY(seq, i, p[0], p[1]);
    }
    return seq;
  }

  point(x: number, y: number): number {
    return this.track(this.g.GEOSGeom_createPoint(this.coordSeq([[x, y]])));
  }

  line(pts: readonly Point[]): number {
    if (pts.length < 2) throw Error("Line requires at least 2 points");
    return this.track(this.g.GEOSGeom_createLineString(this.coordSeq(pts)));
  }

  rect(minX: number, minY: number, maxX: number, maxY: number): number {
    const ring = this.g.GEOSGeom_createLinearRing(
      this.coordSeq([
        [minX, minY],
        [maxX, minY],
        [maxX, maxY],
        [minX, maxY],
        [minX, minY],
      ]),
    );
    return this.track(this.g.GEOSGeom_createPolygon(ring, 0, 0));
  }

  polygon(rawPts: readonly Point[]): number {
    const pts: Point[] = [];
    for (const p of rawPts) {
      const prev = pts[pts.length - 1];
      if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-9) pts.push(p);
    }
    if (pts.length < 3) return this.track(this.g.GEOSGeom_createEmptyPolygon());
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-9) pts.push(first);
    else pts[pts.length - 1] = first;
    if (pts.length < 4) return this.track(this.g.GEOSGeom_createEmptyPolygon());
    const ring = this.g.GEOSGeom_createLinearRing(this.coordSeq(pts));
    const poly = this.track(this.g.GEOSGeom_createPolygon(ring, 0, 0));
    // KiCad cut-in holes and self-touching zone polygons (> 8 vertices) are made valid by buffer(0),
    // which always returns a clean Polygon/MultiPolygon (never a GeometryCollection with stray lines).
    if (pts.length > 8) {
      return this.buffer(poly, 0, 4);
    }
    return poly;
  }

  circle(x: number, y: number, radius: number, quadSegs = 8): number {
    if (!(radius > 0)) return this.point(x, y);
    const pt = this.point(x, y);
    return this.buffer(pt, radius, quadSegs);
  }

  capsule(a: Point, b: Point, radius: number, quadSegs = 8): number {
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-9) return this.circle(a[0], a[1], radius, quadSegs);
    const ln = this.line([a, b]);
    return radius > 0 ? this.buffer(ln, radius, quadSegs) : ln;
  }

  buffer(geom: number, dist: number, quadSegs = 8): number {
    return this.track(this.g.GEOSBuffer(geom, dist, quadSegs));
  }

  difference(a: number, b: number): number {
    return this.track(this.g.GEOSDifference(a, b));
  }

  unaryUnion(geoms: readonly number[]): number {
    if (!geoms.length) return this.track(this.g.GEOSGeom_createEmptyPolygon());
    if (geoms.length === 1) return geoms[0]!;
    const arrPtr = this.g.Module._malloc(geoms.length * 4);
    try {
      for (let i = 0; i < geoms.length; i++) {
        // GEOSGeom_createCollection takes ownership of its children, so clone them.
        const clone = this.g.GEOSGeom_clone(geoms[i]!);
        this.mod.setValue(arrPtr + i * 4, clone, "i32");
      }
      // 7 = GEOS_GEOMETRYCOLLECTION
      const coll = this.g.GEOSGeom_createCollection(7, arrPtr, geoms.length);
      try {
        return this.track(this.g.GEOSUnaryUnion(coll));
      } finally {
        this.g.GEOSGeom_destroy(coll);
      }
    } finally {
      this.g.Module._free(arrPtr);
    }
  }

  boundary(geom: number): number {
    return this.track(this.g.GEOSBoundary(geom));
  }

  distance(a: number, b: number): number {
    const ok = this.g.GEOSDistance(a, b, this.dblPtr);
    if (!ok) throw Error("GEOSDistance failed");
    return this.g.Module.getValue(this.dblPtr, "double");
  }

  intersects(a: number, b: number): boolean {
    return this.g.GEOSIntersects(a, b) === 1;
  }

  covers(a: number, b: number): boolean {
    return this.g.GEOSCovers(a, b) === 1;
  }

  isEmpty(geom: number): boolean {
    return this.g.GEOSisEmpty(geom) === 1;
  }

  area(geom: number): number {
    const ok = this.g.GEOSArea(geom, this.dblPtr);
    return ok ? this.g.Module.getValue(this.dblPtr, "double") : 0;
  }

  bbox(geom: number): [number, number, number, number] {
    const read = (fn: (g: number, p: number) => number) => {
      fn.call(this.g, geom, this.dblPtr);
      return this.g.Module.getValue(this.dblPtr, "double");
    };
    return [
      read(this.g.GEOSGeom_getXMin),
      read(this.g.GEOSGeom_getYMin),
      read(this.g.GEOSGeom_getXMax),
      read(this.g.GEOSGeom_getYMax),
    ];
  }

  prepare(geom: number) {
    const p = this.g.GEOSPrepare(geom);
    this.preps.push(p);
    return {
      intersects: (other: number) => this.g.GEOSPreparedIntersects(p, other) === 1,
      covers: (other: number) => this.g.GEOSPreparedCovers(p, other) === 1,
      distance: (other: number) => {
        const ok = this.g.GEOSPreparedDistance(p, other, this.dblPtr);
        if (!ok) throw Error("GEOSPreparedDistance failed");
        return this.g.Module.getValue(this.dblPtr, "double");
      },
    };
  }

  strtree(geoms: readonly number[]) {
    const tree = this.g.GEOSSTRtree_create(10);
    this.trees.push(tree);
    for (let i = 0; i < geoms.length; i++) {
      // Store 1-based index so item pointer is never NULL (0).
      this.g.GEOSSTRtree_insert(tree, geoms[i]!, i + 1);
    }
    return {
      queryGeom: (q: number): number[] => {
        this.queryHits = [];
        this.g.GEOSSTRtree_query(tree, q, this.cbPtr, 0);
        return this.queryHits.map((id) => id - 1);
      },
      queryBox: (minX: number, minY: number, maxX: number, maxY: number): number[] => {
        const box = this.rect(minX, minY, maxX, maxY);
        this.queryHits = [];
        this.g.GEOSSTRtree_query(tree, box, this.cbPtr, 0);
        return this.queryHits.map((id) => id - 1);
      },
    };
  }

  /** Recursively explode a MultiPolygon / GeometryCollection into connected component polygons. */
  explode(geom: number): number[] {
    const type = this.g.GEOSGeomTypeId(geom);
    // 6 = MULTIPOLYGON, 7 = GEOMETRYCOLLECTION
    if (type !== 6 && type !== 7) return this.isEmpty(geom) ? [] : [geom];
    const n = this.g.GEOSGetNumGeometries(geom);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const sub = this.g.GEOSGetGeometryN(geom, i);
      if (!sub || this.isEmpty(sub)) continue;
      const cloned = this.track(this.g.GEOSGeom_clone(sub));
      out.push(...this.explode(cloned));
    }
    return out;
  }

  dispose(): void {
    for (const t of this.trees) this.g.GEOSSTRtree_destroy(t);
    for (const p of this.preps) this.g.GEOSPreparedGeom_destroy(p);
    for (const gm of this.geoms) this.g.GEOSGeom_destroy(gm);
    this.trees.length = 0;
    this.preps.length = 0;
    this.geoms.length = 0;
    this.mod.removeFunction(this.cbPtr);
    this.g.Module._free(this.dblPtr);
  }
}

export interface CamCopperItem {
  geom: number;
  net: string;
  pad?: [string, string];
  bbox: [number, number, number, number];
  kind: "flash" | "draw" | "region";
  strokeWidthMm?: number;
  isLarge?: boolean;
}

export interface CamCopperLayer {
  index: number;
  items: CamCopperItem[];
  minTrackWidthMm: number | null;
  hasClear: boolean;
}

/** Tessellate a Gerber G02 (cw) / G03 (ccw) arc in Y-up mm with bounded chord error (<= 0.002 mm). */
export function tessellateArc(a: Point, b: Point, cx: number, cy: number, cw: boolean): Point[] {
  const r = Math.hypot(a[0] - cx, a[1] - cy);
  if (!(r > 1e-7)) return [b];
  const a0 = Math.atan2(a[1] - cy, a[0] - cx);
  const a1 = Math.atan2(b[1] - cy, b[0] - cx);
  const full = Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-6;
  let sweep: number;
  if (full) {
    sweep = 2 * Math.PI;
  } else if (cw) {
    sweep = a0 - a1;
    if (sweep <= 1e-9) sweep += 2 * Math.PI;
  } else {
    sweep = a1 - a0;
    if (sweep <= 1e-9) sweep += 2 * Math.PI;
  }
  const maxStep = 2 * Math.acos(Math.max(-1, 1 - 0.002 / Math.max(r, 0.01)));
  const steps = Math.max(2, Math.min(64, Math.ceil(sweep / Math.max(maxStep, 0.05))));
  const out: Point[] = [];
  for (let i = 1; i < steps; i++) {
    const ang = cw ? a0 - (sweep * i) / steps : a0 + (sweep * i) / steps;
    out.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
  }
  out.push(b);
  return out;
}

export function copperLayer(arena: GeosArena, text: string): CamCopperLayer {
  if (!/M02\*\s*$/.test(text) || !text.includes("%MOMM*%") || !text.includes("%FSLAX"))
    throw Error("Expected complete metric KiCad X2 copper");
  const g = parseGerber(text);
  const index = Number(/^Copper,L(\d+),/.exec(g.fileFunction ?? "")?.[1]);
  if (!index || g.unsupported.length || /%TF\.FilePolarity,Negative/.test(text))
    throw Error("Unsupported copper format or polarity");

  // Guard against adversarial macro programs while allowing all real KiCad aperture macros.
  for (const [, lines] of g.macros) {
    if (lines.length > 64 || lines.some((l) => l.length > 1024))
      throw Error("Unsupported aperture macro");
  }

  const unit = g.unit === "in" ? 25.4 : 1;
  const darkItems: CamCopperItem[] = [];
  let minTrackWidthMm: number | null = null;
  let hasClear = false;

  const addItem = (
    geom: number,
    dark: boolean,
    net: string,
    kind: CamCopperItem["kind"],
    pad?: [string, string],
    strokeWidthMm?: number,
  ) => {
    if (arena.isEmpty(geom)) return;
    if (dark) {
      const bbox = arena.bbox(geom);
      const span = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
      darkItems.push({
        geom,
        net,
        kind,
        bbox,
        ...(span > 10 ? { isLarge: true } : {}),
        ...(pad ? { pad } : {}),
        ...(strokeWidthMm !== undefined ? { strokeWidthMm } : {}),
      });
      return;
    }
    // Clear polarity (LPC): subtract from any preceding dark item whose bbox intersects this clear shape.
    hasClear = true;
    const cb = arena.bbox(geom);
    for (let i = darkItems.length - 1; i >= 0; i--) {
      const it = darkItems[i]!;
      if (
        it.bbox[2] < cb[0] ||
        cb[2] < it.bbox[0] ||
        it.bbox[3] < cb[1] ||
        cb[3] < it.bbox[1]
      )
        continue;
      if (!arena.intersects(it.geom, geom)) continue;
      const next = arena.difference(it.geom, geom);
      darkItems.splice(i, 1);
      for (const piece of arena.explode(next)) {
        const bbox = arena.bbox(piece);
        const span = Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
        darkItems.push({
          ...it,
          geom: piece,
          bbox,
          ...(span > 10 ? { isLarge: true } : { isLarge: false }),
        });
      }
    }
  };

  for (const o of g.objects) {
    const net = o.attrs.net ?? "";
    const pad = o.attrs.pad;
    if (o.kind === "region") {
      const pts: Point[] = [o.start];
      let cur: Point = o.start;
      for (const s of o.segs) {
        const end: Point = [s.x, s.y];
        if ("cx" in s) {
          pts.push(...tessellateArc(cur, end, s.cx, s.cy, s.cw));
        } else {
          pts.push(end);
        }
        cur = end;
      }
      addItem(arena.polygon(pts), o.dark, net, "region", pad);
      continue;
    }

    const ap = g.apertures.get(o.ap);
    if (!ap) throw Error("Missing aperture");

    if (o.kind === "draw") {
      if (ap.kind !== "C" || ap.params.length < 1)
        throw Error("Unsupported noncircular stroke aperture");
      const width = ap.params[0]! * unit;
      const radius = width / 2;
      if (o.dark && width > 0) {
        minTrackWidthMm = minTrackWidthMm === null ? width : Math.min(minTrackWidthMm, width);
      }
      let geom: number;
      if (o.arc) {
        const pts: Point[] = [o.a, ...tessellateArc(o.a, o.b, o.arc.cx, o.arc.cy, o.arc.cw)];
        geom = radius > 0 ? arena.buffer(arena.line(pts), radius, 8) : arena.line(pts);
      } else {
        geom = arena.capsule(o.a, o.b, radius, 8);
      }
      addItem(geom, o.dark, net, "draw", pad, width);
      continue;
    }

    // Flash
    const prims = aperturePrims(ap, g.macros, unit);
    if (!prims.length) continue;
    const primGeoms: number[] = [];
    for (const p of prims) {
      if (p.t === "circle") {
        primGeoms.push(arena.circle(o.x + p.cx, o.y + p.cy, p.r, 16));
      } else if (p.t === "poly") {
        primGeoms.push(
          arena.polygon(p.pts.map(([x, y]): Point => [x + o.x, y + o.y])),
        );
      } else if (p.t === "obround") {
        const r = Math.min(p.w, p.h) / 2;
        const dx = p.w / 2 - r;
        const dy = p.h / 2 - r;
        primGeoms.push(arena.capsule([o.x - dx, o.y - dy], [o.x + dx, o.y + dy], r, 16));
      }
    }
    const flashGeom = primGeoms.length === 1 ? primGeoms[0]! : arena.unaryUnion(primGeoms);
    addItem(flashGeom, o.dark, net, "flash", pad);
  }

  return { index, items: darkItems, minTrackWidthMm, hasClear };
}

/** Legacy-compatible simple shape record used by `readDrills`. */
export interface DrillShape {
  pts: Point[];
  radius: number;
}
export function shape(pts: Point[], radius = 0): DrillShape {
  if (!pts.length || radius < 0 || !Number.isFinite(radius))
    throw Error("Invalid drill geometry");
  return { pts, radius };
}
