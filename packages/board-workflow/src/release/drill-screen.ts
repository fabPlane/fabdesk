import { z } from "zod/v4";
import { readBoard } from "../board";
import { segmentToSegment } from "../review/geos";
import { kids, kid, num, parseSexpr } from "../sexpr";
import { classifyVias } from "./viaproc";

const mm = z.number().positive().max(100);
export const drillProfile = z.union([
  z.enum(["jlcpcb-2layer-1oz", "jlcpcb-multilayer-1oz"]),
  z.strictObject({
    source: z.string().trim().min(1).max(256),
    platedRingMm: mm,
    viaRingMm: mm,
    viaDrillMm: mm.optional(),
    microviaDrillMm: mm.optional(),
    blindViaDrillMm: mm.optional(),
    platedSlotWidthMm: mm.optional(),
    padHoleGapMm: mm,
    viaHoleGapMm: mm,
  }),
]);
type Profile = z.infer<typeof drillProfile>;
type Limits = Exclude<Profile, string>;
type Rule = Exclude<keyof Limits, "source">;

// Absolute minima, not recommended values. Mixed pad/via pairs use the more
// conservative pad rule. Copper weight is declared by the caller.
function resolve(profile: Profile | undefined, layers: number): Limits | null {
  if (!profile || typeof profile !== "string") return profile ?? null;
  const two = profile === "jlcpcb-2layer-1oz";
  if (two ? layers !== 2 : layers < 4) return null;
  return {
    source: "https://jlcpcb.com/capabilities/pcb-capabilities (2026-12-17)",
    platedRingMm: two ? 0.18 : 0.15,
    viaRingMm: 0.05,
    platedSlotWidthMm: 0.35,
    padHoleGapMm: 0.45,
    viaHoleGapMm: 0.2,
  };
}

interface Hole {
  id: string;
  x: number;
  y: number;
  /** Capsule endpoints for slotted drills (equal to [x, y] for round drills). */
  a: [number, number];
  b: [number, number];
  radius: number;
  /** Half-extent along X from center (radius + half-slot projection), for sweep pruning. */
  halfX: number;
  via: boolean;
}
interface Measurement {
  rule: Rule;
  count: number;
  minimumMm: number;
  limitMm: number | null;
  belowLimit: number | null;
  worst: Hole[];
}
const scope =
  "Nominal via drills by type. Rings and gaps cover centered round and oval/slotted through drills and simple lands. This drill screen excludes copper clearances, return paths and exported CAM.";

export function screenDrills(text: string, profile?: Profile) {
  const root = parseSexpr(text);
  if (root[0] !== "kicad_pcb") throw new Error("Expected a KiCad PCB");
  const board = readBoard(root, { includeAllLands: true });
  const layers = board.copperLayers.length;
  const limits = resolve(profile, layers);
  const measurements = new Map<Rule, Measurement>();
  const holes: Hole[] = [];
  const skipped: string[] = [];
  const measure = (rule: Rule, value: number, ...items: Hole[]) => {
    const limitMm = limits?.[rule] ?? null;
    const previous = measurements.get(rule);
    const belowLimit = limitMm === null ? null : (previous?.belowLimit ?? 0) + Number(value < limitMm - 1e-9);
    const count = (previous?.count ?? 0) + 1;
    if (!previous || value < previous.minimumMm) {
      measurements.set(rule, { rule, count, minimumMm: value, limitMm, belowLimit, worst: items });
    } else {
      previous.belowLimit = belowLimit;
      previous.count = count;
    }
  };
  for (const p of board.pads) {
    const land = p.land!;
    if (land.type !== "thru_hole" && land.type !== "np_thru_hole") continue;
    const id = p.ref + "." + (p.pad || "NPTH");
    if (land.roundDrillMm) {
      const r = land.roundDrillMm / 2;
      const hole: Hole = { id, x: p.x, y: p.y, a: [p.x, p.y], b: [p.x, p.y], radius: r, halfX: r, via: false };
      holes.push(hole);
      if (land.type === "np_thru_hole") continue;
      const width = Math.min(land.width, land.height);
      if (land.customStack || width <= 0 || !["circle", "rect", "roundrect", "oval"].includes(land.shape)) {
        skipped.push(id + " ring");
      } else measure("platedRingMm", width / 2 - hole.radius, hole);
      continue;
    }
    if (land.slotDrill) {
      const { widthMm: sw, heightMm: sh } = land.slotDrill;
      const r = Math.min(sw, sh) / 2;
      const halfSpan = Math.abs(sw - sh) / 2;
      const rad = (land.angle * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const lx = sw >= sh ? halfSpan : 0;
      const ly = sw >= sh ? 0 : halfSpan;
      const dx = lx * c + ly * s;
      const dy = -lx * s + ly * c;
      const hole: Hole = {
        id,
        x: p.x,
        y: p.y,
        a: [p.x - dx, p.y - dy],
        b: [p.x + dx, p.y + dy],
        radius: r,
        halfX: r + Math.abs(dx),
        via: false,
      };
      holes.push(hole);
      if (land.type === "np_thru_hole") continue;
      measure("platedSlotWidthMm", r * 2, hole);
      if (land.customStack || land.width <= 0 || land.height <= 0 || !["rect", "roundrect", "oval"].includes(land.shape)) {
        skipped.push(id + " ring");
      } else {
        const ring = Math.min((land.width - sw) / 2, (land.height - sh) / 2);
        measure("platedRingMm", ring, hole);
      }
      continue;
    }
    skipped.push(id);
  }
  const viaNodes = kids(root, "via");
  board.vias.forEach((v, i) => {
    const node = viaNodes[i]!;
    const radius = num(kid(node, "drill")?.[1]) / 2;
    const id = String(kid(node, "uuid")?.[1] ?? "via " + (i + 1));
    if (radius <= 0) {
      skipped.push(id);
      return;
    }
    const hole: Hole = { id, x: v.x, y: v.y, a: [v.x, v.y], b: [v.x, v.y], radius, halfX: radius, via: true };
    // Diameter is measurable for partial-stack vias. Their ring and spacing
    // require layer-aware checks, so keep them out of the through-hole sweep.
    if (v.kind !== "through") {
      if (v.kind === "micro") measure("microviaDrillMm", radius * 2, hole);
      if (v.kind === "blind" || v.kind === "buried") measure("blindViaDrillMm", radius * 2, hole);
      skipped.push(id + " " + v.kind + " ring/gap");
      return;
    }
    holes.push(hole);
    measure("viaDrillMm", radius * 2, hole);
    if (kid(node, "padstack") || !num(kid(node, "size")?.[1])) skipped.push(id + " ring");
    else measure("viaRingMm", v.size / 2 - radius, hole);
  });
  // Sweep along X. A pair beyond both the running minimum and the limit
  // cannot change either the worst case or the violation count.
  holes.sort((a, b) => a.x - b.x);
  const maxHalfX = holes.reduce((r, h) => Math.max(r, h.halfX), 0);
  let pairs = 0;
  const distanceBound = (rule: Rule) => Math.max(measurements.get(rule)?.minimumMm ?? Infinity, limits?.[rule] ?? 0);
  const hasPad = holes.some((h) => !h.via);
  const hasTwoVias = holes.filter((h) => h.via).length >= 2;
  outer: for (const [i, a] of holes.entries()) {
    for (let j = i + 1; j < holes.length; j++) {
      const b = holes[j]!;
      const bound = Math.max(
        hasPad ? distanceBound("padHoleGapMm") : 0,
        a.via && hasTwoVias ? distanceBound("viaHoleGapMm") : 0,
      );
      if (b.x - a.x > a.halfX + maxHalfX + bound) break;
      if (++pairs > 2_000_000) {
        skipped.push("pair comparison budget reached");
        break outer;
      }
      measure(
        a.via && b.via ? "viaHoleGapMm" : "padHoleGapMm",
        segmentToSegment(a.a, a.b, b.a, b.b) - a.radius - b.radius,
        a,
        b,
      );
    }
  }
  const missingRefs = kids(root, "footprint").length - board.footprints.size;
  if (missingRefs) skipped.push("missing or duplicate footprint references");
  let viaProcess = null;
  if (board.vias.length * board.pads.length <= 2_000_000) {
    try {
      const vias = classifyVias(text);
      if (vias.length === board.vias.length) {
        const needed = vias.filter((v) => v.required_filling);
        viaProcess = {
          requireFillCap: needed.length,
          missingAttributes: needed.filter((v) => !v.native_filling || !v.native_capping).length,
          examples: needed.slice(0, 3).map((v) => ({ xy: v.xy, lands: v.in_component_lands.slice(0, 3) })),
        };
      }
    } catch {
      /* Unsupported pad geometry cannot establish processing requirements. */
    }
  }
  if (!viaProcess) skipped.push("via process unavailable or exceeds inspection budget");
  const results = Array.from(measurements.values());
  const failedRules = results.filter((r) => r.belowLimit).map((r) => r.rule);
  const status =
    profile && !limits
      ? "profile_mismatch"
      : !limits
        ? "unassessed"
        : failedRules.length
          ? "violations"
          : skipped.length
            ? "partial"
            : results.length
              ? "within_limits"
              : "no_measurements";
  return {
    status,
    scope,
    layers,
    profile: profile ?? null,
    limits,
    holes: holes.length,
    failedRules,
    results,
    viaProcess,
    skippedCount: skipped.length,
    skippedExamples: skipped.slice(0, 5),
  };
}
