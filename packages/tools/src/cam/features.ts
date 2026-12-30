/**
 * Feature recognition for prismatic 3-axis parts: top face, holes, pockets, slots, outer profile.
 * Sources: explicit CamSolid, cad_build_part features, enclosure.json, STEP text, fixtures.
 */
import { createHash } from "node:crypto";
import { fixtureById } from "./fixtures";
import { CamSolid, type CamBox, type CamHole, type CamPocket, type CamSlot, type CamSolid as CamSolidT } from "./types";
import type { CadFeature } from "../cad-kernel/types";

export function hashSolid(solid: CamSolidT): string {
  return createHash("sha256").update(JSON.stringify(canonicalSolid(solid))).digest("hex");
}

export function canonicalSolid(solid: CamSolidT): CamSolidT {
  return CamSolid.parse(solid);
}

export function recognizeFromCadFeatures(
  id: string,
  name: string,
  features: CadFeature[],
): CamSolidT | null {
  const box = features.find((f): f is Extract<CadFeature, { kind: "box" }> => f.kind === "box");
  if (!box) return null;
  const envelope: CamBox = {
    xmin: 0,
    xmax: box.lengthMm,
    ymin: 0,
    ymax: box.widthMm,
    zmin: 0,
    zmax: box.heightMm,
  };
  const holes: CamHole[] = [];
  let hi = 1;
  for (const f of features) {
    if (f.kind !== "cut_cylinder") continue;
    const through = f.heightMm >= box.heightMm - 0.05;
    holes.push({
      id: `H${hi++}`,
      x: f.xMm,
      y: f.yMm,
      zTop: box.heightMm,
      diameterMm: f.radiusMm * 2,
      depthMm: Math.min(f.heightMm, box.heightMm),
      through,
    });
  }
  return {
    id,
    name,
    source: `cad:${id}`,
    envelope,
    topZ: box.heightMm,
    holes,
    pockets: [],
    slots: [],
    outerProfile: {
      closed: true,
      points: [
        [0, 0],
        [box.lengthMm, 0],
        [box.lengthMm, box.widthMm],
        [0, box.widthMm],
      ],
    },
  };
}

export type EnclosureLike = {
  outer?: { xmin: number; xmax: number; ymin: number; ymax: number; z0?: number; z1?: number };
  params?: { lidMm?: number };
  standoffs?: Array<{ id?: string; x: number; y: number; innerDiameterMm: number }>;
  vents?: Array<{
    id?: string;
    face?: string;
    min: { x: number; y: number; z: number };
    max: { x: number; y: number; z: number };
  }>;
};

/** Treat the enclosure lid as a thin plate with standoff bores and lid vents as pockets. */
export function recognizeEnclosureLid(spec: EnclosureLike, part: "lid" | "base" = "lid"): CamSolidT | null {
  const outer = spec.outer;
  if (!outer) return null;
  const thickness = part === "lid" ? (spec.params?.lidMm ?? 2) : 2;
  const xmin = outer.xmin;
  const xmax = outer.xmax;
  const ymin = outer.ymin;
  const ymax = outer.ymax;
  const holes: CamHole[] = (spec.standoffs ?? []).map((s, i) => ({
    id: s.id ?? `H${i + 1}`,
    x: s.x,
    y: s.y,
    zTop: thickness,
    diameterMm: s.innerDiameterMm,
    depthMm: thickness,
    through: true,
  }));
  const pockets: CamPocket[] = [];
  let pi = 1;
  for (const v of spec.vents ?? []) {
    if (v.face && v.face !== "lid") continue;
    pockets.push({
      id: v.id ?? `V${pi++}`,
      xmin: v.min.x,
      xmax: v.max.x,
      ymin: v.min.y,
      ymax: v.max.y,
      zTop: thickness,
      depthMm: thickness,
    });
  }
  return {
    id: `enclosure-${part}`,
    name: part === "lid" ? "Enclosure lid" : "Enclosure base",
    source: `enclosure:${part}`,
    envelope: { xmin, xmax, ymin, ymax, zmin: 0, zmax: thickness },
    topZ: thickness,
    holes,
    pockets,
    slots: [],
    outerProfile: {
      closed: true,
      points: [
        [xmin, ymin],
        [xmax, ymin],
        [xmax, ymax],
        [xmin, ymax],
      ],
    },
  };
}

const POINT_RE = /CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*([-\d.eE]+)\s*,\s*([-\d.eE]+)\s*,\s*([-\d.eE]+)\s*\)/gi;
const CIRCLE_RE = /CIRCLE\s*\(\s*'[^']*'\s*,\s*#[\d]+\s*,\s*([-\d.eE]+)\s*\)/gi;
const CYL_RE = /CYLINDRICAL_SURFACE\s*\(\s*'[^']*'\s*,\s*#[\d]+\s*,\s*([-\d.eE]+)\s*\)/gi;

/** Bounding box + cylindrical holes from ISO-10303-21 text. Returns null without usable points. */
export function recognizeFromStep(id: string, name: string, step: string): CamSolidT | null {
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  for (const m of step.matchAll(POINT_RE)) {
    xs.push(Number(m[1]));
    ys.push(Number(m[2]));
    zs.push(Number(m[3]));
  }
  if (xs.length < 4) return null;
  const xmin = Math.min(...xs);
  const xmax = Math.max(...xs);
  const ymin = Math.min(...ys);
  const ymax = Math.max(...ys);
  const zmin = Math.min(...zs);
  const zmax = Math.max(...zs);
  if (!(xmax > xmin) || !(ymax > ymin) || !(zmax > zmin)) return null;
  const radii = new Set<number>();
  for (const m of step.matchAll(CIRCLE_RE)) radii.add(round3(Number(m[1])));
  for (const m of step.matchAll(CYL_RE)) radii.add(round3(Number(m[1])));
  const holes: CamHole[] = [];
  let hi = 1;
  // Pair each distinct cylinder radius with XY points that sit on a rounded grid (hole centres).
  const centres = uniqueCentres(xs, ys, 0.05);
  for (const r of [...radii].filter((v) => v > 0.4 && v < Math.min(xmax - xmin, ymax - ymin) / 4)) {
    for (const c of centres) {
      if (nearBoundary(c.x, c.y, xmin, xmax, ymin, ymax, r + 0.2)) continue;
      holes.push({
        id: `H${hi++}`,
        x: c.x,
        y: c.y,
        zTop: zmax,
        diameterMm: r * 2,
        depthMm: zmax - zmin,
        through: true,
      });
    }
  }
  return {
    id,
    name,
    source: `step:${id}`,
    envelope: { xmin, xmax, ymin, ymax, zmin, zmax },
    topZ: zmax,
    holes: dedupeHoles(holes),
    pockets: [],
    slots: [],
    outerProfile: {
      closed: true,
      points: [
        [xmin, ymin],
        [xmax, ymin],
        [xmax, ymax],
        [xmin, ymax],
      ],
    },
  };
}

export function recognizeNamed(ref: string): CamSolidT | null {
  return fixtureById(ref);
}

export function classifyHole(diameterMm: number, largestDrillMm: number): "drill" | "helical" {
  return diameterMm <= largestDrillMm * 1.2 ? "drill" : "helical";
}

export function slotAsPocket(slot: CamSlot): CamPocket {
  const half = slot.widthMm / 2;
  const xmin = Math.min(slot.x0, slot.x1) - half;
  const xmax = Math.max(slot.x0, slot.x1) + half;
  const ymin = Math.min(slot.y0, slot.y1) - half;
  const ymax = Math.max(slot.y0, slot.y1) + half;
  return {
    id: slot.id,
    xmin,
    xmax,
    ymin,
    ymax,
    zTop: slot.zTop,
    depthMm: slot.depthMm,
  };
}

function uniqueCentres(xs: number[], ys: number[], tol: number): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < xs.length; i++) {
    const x = round3(xs[i]!);
    const y = round3(ys[i]!);
    if (out.some((c) => Math.hypot(c.x - x, c.y - y) < tol)) continue;
    out.push({ x, y });
  }
  return out;
}

function nearBoundary(
  x: number,
  y: number,
  xmin: number,
  xmax: number,
  ymin: number,
  ymax: number,
  pad: number,
): boolean {
  return x < xmin + pad || x > xmax - pad || y < ymin + pad || y > ymax - pad;
}

function dedupeHoles(holes: CamHole[]): CamHole[] {
  const out: CamHole[] = [];
  for (const h of holes) {
    if (out.some((o) => Math.hypot(o.x - h.x, o.y - h.y) < 0.2 && Math.abs(o.diameterMm - h.diameterMm) < 0.15))
      continue;
    out.push(h);
  }
  return out;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function remainingHeightGrid(
  solid: CamSolidT,
  stepMm = 0.5,
): { xmin: number; ymin: number; step: number; nx: number; ny: number; height: Float64Array } {
  const e = solid.envelope;
  const nx = Math.max(4, Math.ceil((e.xmax - e.xmin) / stepMm) + 1);
  const ny = Math.max(4, Math.ceil((e.ymax - e.ymin) / stepMm) + 1);
  const height = new Float64Array(nx * ny);
  const stepX = (e.xmax - e.xmin) / (nx - 1);
  const stepY = (e.ymax - e.ymin) / (ny - 1);
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const x = e.xmin + ix * stepX;
      const y = e.ymin + iy * stepY;
      height[iy * nx + ix] = heightAt(solid, x, y);
    }
  }
  return { xmin: e.xmin, ymin: e.ymin, step: stepX, nx, ny, height };
}

/** Final-part Z of the top surface at (x,y). 0 / zmin means air (outside or a through hole). */
export function heightAt(solid: CamSolidT, x: number, y: number): number {
  const e = solid.envelope;
  if (x < e.xmin - 1e-6 || x > e.xmax + 1e-6 || y < e.ymin - 1e-6 || y > e.ymax + 1e-6) return e.zmin;
  for (const h of solid.holes) {
    if (Math.hypot(x - h.x, y - h.y) <= h.diameterMm / 2 + 1e-6) {
      return h.through ? e.zmin - 1 : h.zTop - h.depthMm;
    }
  }
  for (const p of solid.pockets) {
    if (x >= p.xmin && x <= p.xmax && y >= p.ymin && y <= p.ymax) return p.zTop - p.depthMm;
  }
  for (const s of solid.slots) {
    if (inSlot(s, x, y)) return s.zTop - s.depthMm;
  }
  return solid.topZ;
}

function inSlot(s: CamSlot, x: number, y: number): boolean {
  const dx = s.x1 - s.x0;
  const dy = s.y1 - s.y0;
  const len = Math.hypot(dx, dy) || 1;
  const t = ((x - s.x0) * dx + (y - s.y0) * dy) / (len * len);
  if (t < 0 || t > 1) {
    return Math.hypot(x - s.x0, y - s.y0) <= s.widthMm / 2 || Math.hypot(x - s.x1, y - s.y1) <= s.widthMm / 2;
  }
  const px = s.x0 + t * dx;
  const py = s.y0 + t * dy;
  return Math.hypot(x - px, y - py) <= s.widthMm / 2 + 1e-6;
}
