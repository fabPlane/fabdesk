/**
 * Two-layer PCB milling plan: placement on the blank, hole classes and rivet sizing, drill groups and
 * the tool table, registration pins on the flip axis, and toolpaths for isolation, drilling, hole
 * milling and the tabbed cutout. Pure functions apart from GEOS; nothing here touches a machine.
 */
import type { CamMachineProfile } from "@fabdesk/protocol";
import { outlineLoops, readExcellon, ringArea, type ExcellonHole } from "./inputs";
import {
  boardGeom,
  bufferGeom,
  copperGeom,
  geomBounds,
  isolationOffsets,
  isolationWidth,
  orientRing,
  ringsOf,
  placeOnBlank,
  withArena,
  type Placement,
} from "./geometry";
import type {
  DrillGroup,
  PcbHole,
  PcbMillFile,
  PcbMillOp,
  PcbMillSettings,
  PcbMillTool,
  PcbSeg,
  PcbSlot,
  XY,
} from "./types";

export type PcbInputs = {
  name: string;
  top?: string;
  bottom?: string;
  outline: string;
  drills: string[];
};

export type PcbPlan = {
  name: string;
  machine: CamMachineProfile;
  settings: PcbMillSettings;
  placement: Placement;
  board: { widthMm: number; heightMm: number };
  sides: Array<"top" | "bottom">;
  doubleSided: boolean;
  tools: PcbMillTool[];
  ops: PcbMillOp[];
  files: PcbMillFile[];
  holes: PcbHole[];
  slots: PcbSlot[];
  drillGroups: DrillGroup[];
  registration: PcbHole[];
  copper: Partial<Record<"top" | "bottom", XY[][]>>;
  boardRings: XY[][];
  isolation: { cutWidthMm: number; offsetsMm: number[] };
  autoLevel: Partial<Record<"top" | "bottom", { x: number; y: number; w: number; h: number; nx: number; ny: number }>>;
  warnings: string[];
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Hole diameter for a via rivet: barrel plus clearance. */
export function rivetHoleMm(s: PcbMillSettings["rivets"]): number {
  return r3(s.outerDiameterMm + s.clearanceMm);
}

/** Via, component or mounting hole, from the drill file's attributes or, failing that, its size. */
export function classifyHoles(holes: ExcellonHole[], s: PcbMillSettings): PcbHole[] {
  const rivet = rivetHoleMm(s.rivets);
  return holes.map((h) => {
    const kind = h.fn ?? (!h.plated ? "mounting" : h.d <= s.rivets.viaMaxDrillMm + 1e-9 ? "via" : "component");
    const isRivet =
      s.rivets.enabled && h.plated && (kind === "via" || (kind === "component" && s.rivets.includeComponentHoles));
    const cut = isRivet ? Math.max(h.d, rivet) : h.d;
    return { x: h.x, y: h.y, designMm: h.d, cutMm: r3(cut), plated: h.plated, kind, rivet: isRivet };
  });
}

/**
 * Pick a bit for a hole: the closest bit no more than 0.05 mm under and `tol` over. Returns null when
 * no bit fits; such holes are milled with the end mill when they are wide enough.
 */
export function pickBit(wantMm: number, bits: readonly number[], tol: number): number | null {
  let best: number | null = null;
  for (const b of bits) {
    if (b < wantMm - 0.05 - 1e-9 || b > wantMm + tol + 1e-9) continue;
    if (best === null || Math.abs(b - wantMm) < Math.abs(best - wantMm) - 1e-9 || (Math.abs(b - wantMm) <= Math.abs(best - wantMm) + 1e-9 && b > best)) best = b;
  }
  return best;
}

/** Group holes by cut diameter and assign a drill bit or the end mill to each group. */
export function groupDrills(holes: readonly PcbHole[], s: PcbMillSettings): DrillGroup[] {
  const byDia = new Map<number, PcbHole[]>();
  for (const h of holes) {
    const k = Math.round(h.cutMm * 100) / 100;
    byDia.set(k, [...(byDia.get(k) ?? []), h]);
  }
  const endmill = s.cutout.toolDiameterMm;
  return [...byDia.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([wantMm, hs]) => {
      const kinds = [...new Set(hs.map((h) => h.kind))];
      const bit = pickBit(wantMm, s.drill.bitsMm, s.drill.oversizeToleranceMm);
      if (bit !== null) return { wantMm, bitMm: bit, method: "drill" as const, count: hs.length, kinds };
      if (wantMm >= endmill + 0.2) return { wantMm, bitMm: null, method: "mill" as const, count: hs.length, kinds, note: `milled with the ${endmill} mm end mill` };
      const nearest = s.drill.bitsMm.slice().sort((a, b) => Math.abs(a - wantMm) - Math.abs(b - wantMm))[0]!;
      return {
        wantMm,
        bitMm: nearest,
        method: "drill" as const,
        count: hs.length,
        kinds,
        note: `no bit within tolerance; nearest ${nearest} mm used — add a ${wantMm} mm bit to the tool table`,
      };
    });
}

/**
 * Registration pins on the flip axis, so they map onto themselves when the board is turned over.
 * They sit off-centre along the axis so the blank fits the pins only the right way round.
 */
export function registrationHoles(place: Placement, s: PcbMillSettings): PcbHole[] {
  const m = s.stock.marginMm;
  const d = s.registration.pinDiameterMm;
  const near = m * 0.3;
  const far = m * 0.55;
  const pts: XY[] =
    place.flipAxis === "x"
      ? [
          [place.stockW / 2, near],
          [place.stockW / 2, place.stockH - far],
        ]
      : [
          [near, place.stockH / 2],
          [place.stockW - far, place.stockH / 2],
        ];
  return pts.map(([x, y]) => ({ x: r3(x), y: r3(y), designMm: d, cutMm: d, plated: false, kind: "registration" as const, rivet: false }));
}

/** Nearest-neighbour order, starting from `from`. */
export function orderByNearest<T extends { x: number; y: number }>(items: readonly T[], from: XY = [0, 0]): T[] {
  const left = items.slice();
  const out: T[] = [];
  let at = from;
  while (left.length) {
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < left.length; i++) {
      const d = Math.hypot(left[i]!.x - at[0], left[i]!.y - at[1]);
      if (d < bd) {
        bd = d;
        bi = i;
      }
    }
    const next = left.splice(bi, 1)[0]!;
    out.push(next);
    at = [next.x, next.y];
  }
  return out;
}

/**
 * Drill each hole with one plunge, or, with `peck`, in steps that retract to `safeZ` to clear chips and
 * rapid back to 0.2 mm above the last depth (the usual G83 pattern, written out as G0/G1).
 */
export function drillSegs(holes: readonly PcbHole[], depth: number, safeZ: number, plunge: number, peck?: number): PcbSeg[] {
  const segs: PcbSeg[] = [];
  for (const h of orderByNearest(holes)) {
    segs.push({ motion: "rapid", x: h.x, y: h.y, z: safeZ });
    if (peck && depth > peck) {
      for (let d = peck; ; d += peck) {
        const z = -Math.min(depth, d);
        segs.push({ motion: "plunge", x: h.x, y: h.y, z: r3(z), f: plunge });
        segs.push({ motion: "rapid", x: h.x, y: h.y, z: safeZ });
        if (d >= depth) break;
        segs.push({ motion: "rapid", x: h.x, y: h.y, z: r3(z + 0.2) });
      }
      continue;
    }
    segs.push({ motion: "plunge", x: h.x, y: h.y, z: -depth, f: plunge });
    segs.push({ motion: "rapid", x: h.x, y: h.y, z: safeZ });
  }
  return segs;
}

/** Helical bore of a round hole with an end mill: circle of radius R − r, ramped down, then a flat finishing lap. */
export function holeMillSegs(
  holes: readonly PcbHole[],
  toolD: number,
  depth: number,
  stepdown: number,
  safeZ: number,
  feed: number,
  plunge: number,
): PcbSeg[] {
  const segs: PcbSeg[] = [];
  const n = 36;
  for (const h of orderByNearest(holes)) {
    const rr = h.cutMm / 2 - toolD / 2;
    if (rr <= 0.01) continue;
    const laps = Math.max(1, Math.ceil(depth / stepdown));
    segs.push({ motion: "rapid", x: h.x + rr, y: h.y, z: safeZ });
    segs.push({ motion: "plunge", x: h.x + rr, y: h.y, z: 0, f: plunge });
    for (let lap = 0; lap < laps + 1; lap++) {
      for (let i = 1; i <= n; i++) {
        const a = (-2 * Math.PI * i) / n; // clockwise inside a hole = conventional; gentler for small end mills
        const z = lap < laps ? -Math.min(depth, ((lap + i / n) * depth) / laps) : -depth;
        segs.push({ motion: "feed", x: r3(h.x + rr * Math.cos(a)), y: r3(h.y + rr * Math.sin(a)), z: r3(z), f: feed });
      }
    }
    segs.push({ motion: "rapid", x: h.x + rr, y: h.y, z: safeZ });
  }
  return segs;
}

/** Contours cut once at `depth`, rings visited nearest-first, each entered at its closest vertex. */
export function contourSegs(rings: XY[][], depth: number, safeZ: number, feed: number, plunge: number): PcbSeg[] {
  const segs: PcbSeg[] = [];
  const left = rings.filter((r) => r.length >= 3).map((r) => r.slice());
  let at: XY = [0, 0];
  while (left.length) {
    let bi = 0;
    let bj = 0;
    let bd = Infinity;
    for (let i = 0; i < left.length; i++) {
      const ring = left[i]!;
      for (let j = 0; j < ring.length; j++) {
        const d = Math.hypot(ring[j]![0] - at[0], ring[j]![1] - at[1]);
        if (d < bd) {
          bd = d;
          bi = i;
          bj = j;
        }
      }
    }
    const ring = left.splice(bi, 1)[0]!;
    const rot = [...ring.slice(bj), ...ring.slice(0, bj)];
    const start = rot[0]!;
    segs.push({ motion: "rapid", x: r3(start[0]), y: r3(start[1]), z: safeZ });
    segs.push({ motion: "plunge", x: r3(start[0]), y: r3(start[1]), z: -depth, f: plunge });
    for (const p of [...rot.slice(1), start]) segs.push({ motion: "feed", x: r3(p[0]), y: r3(p[1]), z: -depth, f: feed });
    segs.push({ motion: "rapid", x: r3(start[0]), y: r3(start[1]), z: safeZ });
    at = start;
  }
  return segs;
}

/** Tab intervals along a closed ring: `count` tabs evenly by length, each `width` long (centre positions in mm). */
export function tabIntervals(perimeter: number, count: number, width: number): Array<[number, number]> {
  if (count <= 0 || perimeter <= width * count * 2) return [];
  return Array.from({ length: count }, (_, k) => {
    const c = ((k + 0.5) * perimeter) / count;
    return [c - width / 2, c + width / 2] as [number, number];
  });
}

/** The stretches of a closed ring covered by tab intervals (distances along the ring). */
export function ringSpans(ring: readonly XY[], intervals: ReadonlyArray<[number, number]>): XY[][] {
  const pts = [...ring, ring[0]!];
  const at = (t: number): XY => {
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (acc + len >= t) {
        const u = len ? (t - acc) / len : 0;
        return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
      }
      acc += len;
    }
    return pts[pts.length - 1]!;
  };
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]));
  return intervals.map(([t0, t1]) => {
    const inner = pts.filter((_, i) => cum[i]! > t0 && cum[i]! < t1);
    return [at(t0), ...inner, at(t1)];
  });
}

/**
 * Board cutout: stepdown laps around each ring; on outer rings, laps below the tab top lift over the tabs.
 * Rings are already offset by the tool radius and oriented.
 */
export function cutoutSegs(
  rings: Array<{ pts: XY[]; outer: boolean }>,
  opts: { depth: number; stepdown: number; safeZ: number; feed: number; plunge: number; tabTopZ: number; tabCount: number; tabWidth: number },
): PcbSeg[] {
  const segs: PcbSeg[] = [];
  // Inner cutouts first, so the board is still held when the outer ring frees it.
  const ordered = [...rings.filter((r) => !r.outer), ...rings.filter((r) => r.outer)];
  for (const ring of ordered) {
    const pts = [...ring.pts, ring.pts[0]!];
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]));
    const perimeter = cum[cum.length - 1]!;
    const tabs = ring.outer ? tabIntervals(perimeter, opts.tabCount, opts.tabWidth) : [];
    const laps = Math.max(1, Math.ceil(opts.depth / opts.stepdown));
    const start = pts[0]!;
    segs.push({ motion: "rapid", x: r3(start[0]), y: r3(start[1]), z: opts.safeZ });
    // Ring vertices plus the tab boundaries, as distances along the ring.
    const stations: Array<{ s: number; p: XY }> = [];
    const bounds = tabs.flatMap(([t0, t1]) => [t0, t1]);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const s0 = cum[i - 1]!;
      const s1 = cum[i]!;
      for (const t of bounds.filter((t) => t > s0 && t < s1).sort((p, q) => p - q)) {
        const u = (t - s0) / (s1 - s0);
        stations.push({ s: t, p: [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u] });
      }
      stations.push({ s: s1, p: b });
    }
    const inTab = (s: number) => tabs.some(([t0, t1]) => s > t0 && s < t1);
    for (let lap = 1; lap <= laps; lap++) {
      const z = -Math.min(opts.depth, lap * opts.stepdown);
      const lift = tabs.length > 0 && z < opts.tabTopZ;
      segs.push({ motion: "plunge", x: r3(start[0]), y: r3(start[1]), z: r3(z), f: opts.plunge });
      let prevS = 0;
      let prevP: XY = start;
      let curZ = z;
      for (const st of stations) {
        const segZ = lift && inTab((prevS + st.s) / 2) ? opts.tabTopZ : z;
        if (segZ !== curZ) {
          segs.push({ motion: segZ > curZ ? "feed" : "plunge", x: r3(prevP[0]), y: r3(prevP[1]), z: r3(segZ), f: opts.plunge });
          curZ = segZ;
        }
        segs.push({ motion: "feed", x: r3(st.p[0]), y: r3(st.p[1]), z: r3(curZ), f: opts.feed });
        prevS = st.s;
        prevP = st.p;
      }
    }
    segs.push({ motion: "rapid", x: r3(start[0]), y: r3(start[1]), z: opts.safeZ });
  }
  return segs;
}

function clampRpm(rpm: number, m: CamMachineProfile, what: string, warnings: string[]): number {
  const c = Math.min(m.spindleRpm.max, Math.max(m.spindleRpm.min, rpm));
  if (c !== rpm) warnings.push(`${what} spindle speed ${rpm} rpm is outside the ${m.label} range ${m.spindleRpm.min}–${m.spindleRpm.max}; using ${c} rpm.`);
  return c;
}

function clampFeed(feed: number, m: CamMachineProfile, what: string, warnings: string[]): number {
  if (feed <= m.maxCutFeedMmMin) return feed;
  warnings.push(`${what} feed ${feed} mm/min is above fabPlane's ${m.maxCutFeedMmMin} mm/min cap for the ${m.label}; using the cap.`);
  return m.maxCutFeedMmMin;
}

export async function planPcbJob(inputs: PcbInputs, settings: PcbMillSettings, machine: CamMachineProfile): Promise<PcbPlan> {
  const s = settings;
  const warnings: string[] = [];
  if (!inputs.top && !inputs.bottom) throw new Error("No copper layer found: need a top (F.Cu) or bottom (B.Cu) Gerber.");
  const { loops, open } = outlineLoops(inputs.outline);
  if (!loops.length) throw new Error("The board outline Gerber has no closed outline.");
  if (open) warnings.push(`${open} outline piece(s) do not close and were ignored.`);

  return withArena(async (arena) => {
    const board = boardGeom(arena, loops);
    const bb = geomBounds(arena, board)!;
    const bw = bb.maxX - bb.minX;
    const bh = bb.maxY - bb.minY;
    const m = s.stock.marginMm;
    const place: Placement = {
      originX: bb.minX,
      originY: bb.minY,
      offsetX: m,
      offsetY: m,
      stockW: r3(bw + 2 * m),
      stockH: r3(bh + 2 * m),
      flipAxis: s.flipAxis,
    };
    if (place.stockW > machine.workAreaMm.x || place.stockH > machine.workAreaMm.y) {
      throw new Error(
        `Blank ${place.stockW} × ${place.stockH} mm (board plus ${m} mm margin) does not fit the ${machine.label} work area ${machine.workAreaMm.x} × ${machine.workAreaMm.y} mm.`,
      );
    }
    const sides: Array<"top" | "bottom"> = [...(inputs.top ? (["top"] as const) : []), ...(inputs.bottom ? (["bottom"] as const) : [])];
    const doubleSided = sides.length === 2;
    const drillSide = sides[0]!;
    const lastSide = sides[sides.length - 1]!;

    // Holes and slots from every drill file.
    const rawHoles: ExcellonHole[] = [];
    const rawSlots: PcbSlot[] = [];
    for (const d of inputs.drills) {
      const ex = readExcellon(d);
      rawHoles.push(...ex.holes);
      rawSlots.push(...ex.slots);
      warnings.push(...ex.warnings);
    }
    const toW = (p: XY, side: "top" | "bottom") => placeOnBlank(p, place, side);
    const designHoles = classifyHoles(rawHoles, s);
    const holes = designHoles.map((h) => {
      const [x, y] = toW([h.x, h.y], drillSide);
      return { ...h, x: r3(x), y: r3(y) };
    });
    const slots = rawSlots.map((sl) => ({ ...sl, a: toW(sl.a, drillSide), b: toW(sl.b, drillSide) }));
    if (slots.length) warnings.push(`${slots.length} slot(s) in the drill file are not milled in this version; cut them by hand or add round holes.`);

    // Copper, isolation rings and rivet/pad checks.
    const cutWidth = isolationWidth(s.isolation.tool, s.isolation.depthMm);
    const offsets = isolationOffsets(cutWidth, s.isolation.passes, s.isolation.overlap);
    const copper: PcbPlan["copper"] = {};
    const isoRings: Partial<Record<"top" | "bottom", XY[][]>> = {};
    for (const side of sides) {
      const cg = copperGeom(arena, side === "top" ? inputs.top! : inputs.bottom!);
      warnings.push(...cg.warnings.map((w) => `${side}: ${w}`));
      copper[side] = ringsOf(arena, cg.geom).map((r) => r.pts.map((p) => toW(p, side)));
      const rings: XY[][] = [];
      for (const d of offsets) {
        for (const ring of ringsOf(arena, bufferGeom(arena, cg.geom, d))) {
          const pts = ring.pts.map((p) => toW(p, side));
          rings.push(orientRing({ pts, hole: ring.hole }, s.isolation.direction));
        }
      }
      isoRings[side] = rings;
      if (side === "top" && s.rivets.enabled) {
        const viaHoles = designHoles.filter((h) => h.rivet && h.kind === "via");
        let small = 0;
        let cutThrough = 0;
        for (const h of viaHoles) {
          const pad = cg.viaPads.find((p) => Math.hypot(p.x - h.x, p.y - h.y) < 0.01);
          if (!pad) continue;
          if (pad.d <= h.cutMm) cutThrough++;
          else if (pad.d < s.rivets.flangeDiameterMm) small++;
        }
        if (cutThrough)
          warnings.push(
            `${cutThrough} via pad(s) are no wider than the ${rivetHoleMm(s.rivets)} mm rivet hole, so drilling removes their copper ring. Make via pads at least ${s.rivets.flangeDiameterMm} mm (the rivet flange) for riveting.`,
          );
        if (small) warnings.push(`${small} via pad(s) are narrower than the ${s.rivets.flangeDiameterMm} mm rivet flange; the flange will overhang the pad.`);
      }
    }

    // Tool table.
    const tools: PcbMillTool[] = [];
    const isoTool = s.isolation.tool;
    tools.push({
      number: 1,
      name: isoTool.kind === "vbit" ? `${isoTool.angleDeg}° V-bit, ${isoTool.tipMm} mm tip` : `${isoTool.diameterMm} mm end mill`,
      kind: isoTool.kind,
      diameterMm: isoTool.kind === "vbit" ? isoTool.tipMm : isoTool.diameterMm,
      cutWidthMm: r3(cutWidth),
      use: ["isolation"],
    });
    const registration = doubleSided && s.registration.enabled !== "off" ? registrationHoles(place, s) : s.registration.enabled === "on" ? registrationHoles(place, s) : [];
    const drillGroups = groupDrills(holes, s);
    const regGroups = groupDrills(registration, s);
    const bits = [...new Set([...drillGroups, ...regGroups].filter((g) => g.method === "drill").map((g) => g.bitMm!))].sort((a, b) => a - b);
    for (const b of bits) tools.push({ number: tools.length + 1, name: `${b} mm drill`, kind: "drill", diameterMm: b, use: [] });
    const endmillNo = tools.length + 1;
    tools.push({ number: endmillNo, name: `${s.cutout.toolDiameterMm} mm end mill (cutout)`, kind: "endmill", diameterMm: s.cutout.toolDiameterMm, use: ["cutout"] });
    const bitTool = (b: number) => tools.find((t) => t.kind === "drill" && t.diameterMm === b)!;
    const throughDepth = r3(s.stock.thicknessMm + s.drill.breakthroughMm);
    const regDepth = r3(s.stock.thicknessMm + s.registration.spoilboardDepthMm);

    const iso = { rpm: clampRpm(s.isolation.rpm, machine, "Isolation", warnings), feed: clampFeed(s.isolation.feedMmMin, machine, "Isolation", warnings) };
    const drl = { rpm: clampRpm(s.drill.rpm, machine, "Drilling", warnings), plunge: clampFeed(s.drill.plungeMmMin, machine, "Drill plunge", warnings) };
    const cut = { rpm: clampRpm(s.cutout.rpm, machine, "Cutout", warnings), feed: clampFeed(s.cutout.feedMmMin, machine, "Cutout", warnings) };

    const ops: PcbMillOp[] = [];
    const holeOps = (list: PcbHole[], groups: DrillGroup[], prefix: string, depth: number, side: "top" | "bottom", label: string) => {
      for (const g of groups) {
        const hs = list.filter((h) => Math.round(h.cutMm * 100) / 100 === g.wantMm);
        if (!hs.length) continue;
        const what = label || describeKinds(g.kinds);
        if (g.method === "drill") {
          const t = bitTool(g.bitMm!);
          t.use.push(`${what} ${g.wantMm} mm`);
          ops.push({
            id: `${prefix}-${g.wantMm}`,
            kind: prefix === "reg" ? "registration" : "drill",
            title: `Drill ${hs.length} × ${g.wantMm} mm ${what} (T${t.number} ${t.diameterMm} mm)`,
            side,
            toolNumber: t.number,
            rpm: drl.rpm,
            segs: drillSegs(hs, depth, s.safeZMm, drl.plunge, prefix === "reg" ? 1.5 : undefined),
            holes: hs,
          });
        } else {
          tools.find((t) => t.number === endmillNo)!.use.push(`${what} ${g.wantMm} mm (milled)`);
          ops.push({
            id: `${prefix}-mill-${g.wantMm}`,
            kind: prefix === "reg" ? "registration" : "hole_mill",
            title: `Mill ${hs.length} × ${g.wantMm} mm ${what} (T${endmillNo})`,
            side,
            toolNumber: endmillNo,
            rpm: cut.rpm,
            segs: holeMillSegs(hs, s.cutout.toolDiameterMm, depth, s.cutout.stepdownMm, s.safeZMm, cut.feed, s.cutout.plungeMmMin),
            holes: hs,
          });
        }
      }
    };

    const tight = designHoles.filter((h) => h.rivet && h.designMm >= s.rivets.outerDiameterMm);
    if (tight.length)
      warnings.push(`${tight.length} riveted hole(s) are already ${s.rivets.outerDiameterMm} mm or wider in the design; they are drilled at design size, so use a larger rivet for them.`);
    holeOps(registration, regGroups, "reg", regDepth, drillSide, "registration pin holes");
    for (const side of sides) {
      ops.push({
        id: `iso-${side}`,
        kind: "isolation",
        title: `Isolate ${side} copper: ${s.isolation.passes} pass(es), ${r3(cutWidth)} mm wide at ${s.isolation.depthMm} mm deep`,
        side,
        toolNumber: 1,
        rpm: iso.rpm,
        segs: contourSegs(isoRings[side] ?? [], s.isolation.depthMm, s.safeZMm, iso.feed, s.isolation.plungeMmMin),
      });
    }
    holeOps(holes, drillGroups, "drill", throughDepth, drillSide, "");

    // Cutout on the last side (after the flip on a double-sided board).
    const tr = s.cutout.toolDiameterMm / 2;
    const cutRings = ringsOf(arena, bufferGeom(arena, board, tr)).map((r) => {
      const pts = r.pts.map((p) => toW(p, lastSide));
      return { pts: orientRing({ pts, hole: r.hole }, "climb"), outer: !r.hole };
    });
    const cutDepth = r3(s.stock.thicknessMm + s.cutout.breakthroughMm);
    const tabWidthPath = s.cutout.tabs.widthMm + s.cutout.toolDiameterMm;
    const tabs = cutRings
      .filter((r) => r.outer)
      .flatMap((r) => {
        let per = 0;
        for (let i = 0; i < r.pts.length; i++) per += Math.hypot(r.pts[(i + 1) % r.pts.length]![0] - r.pts[i]![0], r.pts[(i + 1) % r.pts.length]![1] - r.pts[i]![1]);
        return ringSpans(r.pts, tabIntervals(per, s.cutout.tabs.count, tabWidthPath));
      });
    ops.push({
      id: "cutout",
      kind: "cutout",
      title: `Cut out the board with ${s.cutout.tabs.count} tab(s) (T${endmillNo}, ${Math.ceil(cutDepth / s.cutout.stepdownMm)} laps)`,
      side: lastSide,
      toolNumber: endmillNo,
      rpm: cut.rpm,
      segs: cutoutSegs(cutRings, {
        depth: cutDepth,
        stepdown: s.cutout.stepdownMm,
        safeZ: s.safeZMm,
        feed: cut.feed,
        plunge: s.cutout.plungeMmMin,
        tabTopZ: r3(-(s.stock.thicknessMm - s.cutout.tabs.heightMm)),
        tabCount: s.cutout.tabs.count,
        tabWidth: tabWidthPath,
      }),
      tabs,
    });

    // Pin clearance from the cutout and the blank edge.
    for (const pin of registration) {
      const edge = Math.min(pin.x, pin.y, place.stockW - pin.x, place.stockH - pin.y) - pin.cutMm / 2;
      const toBoard = Math.min(
        ...[...(copper[drillSide] ?? []).flat(), ...cutRings.flatMap((r) => r.pts)].map((p) => Math.hypot(p[0] - pin.x, p[1] - pin.y)),
      ) - pin.cutMm / 2 - tr;
      if (edge < 1) warnings.push(`Registration pin at (${pin.x}, ${pin.y}) is ${r3(edge)} mm from the blank edge; raise the stock margin.`);
      if (toBoard < 1) warnings.push(`Registration pin at (${pin.x}, ${pin.y}) is ${r3(toBoard)} mm from the cutout or copper; raise the stock margin.`);
    }
    for (const g of [...drillGroups, ...regGroups]) if (g.note && g.method === "drill") warnings.push(`Holes ${g.wantMm} mm: ${g.note}.`);

    // Auto-level area per side: the isolation cuts' bounding box.
    const autoLevel: PcbPlan["autoLevel"] = {};
    for (const side of sides) {
      const pts = (isoRings[side] ?? []).flat();
      if (!pts.length) continue;
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const x = Math.max(0, Math.min(...xs));
      const y = Math.max(0, Math.min(...ys));
      const w = Math.min(place.stockW, Math.max(...xs)) - x;
      const h = Math.min(place.stockH, Math.max(...ys)) - y;
      const n = (len: number) => Math.min(9, Math.max(2, Math.ceil(len / s.autoLevel.spacingMm) + 1));
      autoLevel[side] = { x: r3(x), y: r3(y), w: r3(w), h: r3(h), nx: n(w), ny: n(h) };
    }

    // Job files, in the order they run.
    const files: PcbMillFile[] = [];
    const file = (name: string, title: string, side: "top" | "bottom", opIds: string[], before: string[]) => {
      const live = opIds.filter((id) => ops.some((o) => o.id === id && o.segs.length));
      if (!live.length) return;
      const toolNumbers = [...new Set(live.map((id) => ops.find((o) => o.id === id)!.toolNumber))];
      files.push({ name: `${String(files.length).padStart(2, "0")}-${name}.nc`, title, side, opIds: live, toolNumbers, before });
    };
    const flipText =
      s.flipAxis === "x"
        ? `Turn the board over left-to-right (about the line X = ${r3(place.stockW / 2)} mm) and seat it on the pins.`
        : `Turn the board over front-to-back (about the line Y = ${r3(place.stockH / 2)} mm) and seat it on the pins.`;
    file("registration", "Registration pin holes (through the blank into the spoilboard)", drillSide, ops.filter((o) => o.kind === "registration").map((o) => o.id), [
      "Fix the copper-clad blank on a flat spoilboard. Set X0 Y0 at the blank's front-left corner and Z0 on the copper top.",
    ]);
    file(`${sides[0]}-isolation`, `${cap(sides[0]!)} copper isolation`, sides[0]!, [`iso-${sides[0]}`], files.length ? [] : ["Fix the copper-clad blank. Set X0 Y0 at its front-left corner and Z0 on the copper top."]);
    file("drill", "Drill and mill holes (vias sized for rivets)", drillSide, ops.filter((o) => o.kind === "drill" || o.kind === "hole_mill").map((o) => o.id), []);
    if (doubleSided) {
      file("bottom-isolation", "Bottom copper isolation (mirrored)", "bottom", ["iso-bottom"], [
        "Lift the board off. Push the registration pins into the spoilboard holes.",
        flipText,
        "Keep the same X0 Y0. Probe Z0 again on the new copper top.",
      ]);
    }
    file("cutout", "Board cutout with tabs", lastSide, ["cutout"], []);

    return {
      name: inputs.name,
      machine,
      settings: s,
      placement: place,
      board: { widthMm: r3(bw), heightMm: r3(bh) },
      sides,
      doubleSided,
      tools,
      ops,
      files,
      holes,
      slots,
      drillGroups,
      registration,
      copper,
      boardRings: ringsOf(arena, board).map((r) => r.pts.map((p) => toW(p, "top"))),
      isolation: { cutWidthMm: r3(cutWidth), offsetsMm: offsets.map(r3) },
      autoLevel,
      warnings,
    };
  });
}

function describeKinds(kinds: readonly string[]): string {
  const names = kinds.map((k) => (k === "via" ? "via (rivet)" : k === "component" ? "component" : k === "mounting" ? "mounting" : k));
  return names.join(" + ") + " holes";
}

function cap(s: string): string {
  return s.slice(0, 1).toUpperCase() + s.slice(1);
}

export { ringArea };
