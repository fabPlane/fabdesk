/**
 * Two-layer PCB milling settings and results. Units are millimetres, mm/min and rpm.
 * Coordinates in toolpaths are work coordinates: X0 Y0 is the front-left corner of the stock,
 * Z0 is the copper surface facing the spindle.
 */
import { z } from "zod/v4";

export const PCB_MILL_SCHEMA = 1 as const;

export const PcbIsolationTool = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("vbit"),
    angleDeg: z.number().min(10).max(120).default(30),
    tipMm: z.number().min(0.01).max(1).default(0.1),
  }),
  z.object({
    kind: z.literal("endmill"),
    diameterMm: z.number().min(0.05).max(3.175),
  }),
]);
export type PcbIsolationTool = z.infer<typeof PcbIsolationTool>;

export const PcbMillSettings = z.object({
  isolation: z
    .object({
      tool: PcbIsolationTool.default({ kind: "vbit", angleDeg: 30, tipMm: 0.1 }),
      depthMm: z.number().min(0.02).max(0.5).default(0.1),
      passes: z.number().int().min(1).max(10).default(2),
      /** Fraction of the cut width each further pass overlaps the previous one. */
      overlap: z.number().min(0).max(0.9).default(0.4),
      rpm: z.number().positive().default(12000),
      feedMmMin: z.number().positive().default(300),
      plungeMmMin: z.number().positive().default(100),
      direction: z.enum(["climb", "conventional"]).default("climb"),
    })
    .prefault({}),
  drill: z
    .object({
      /** Drill bits on hand, mm. Holes are grouped by size and each group gets the closest bit. */
      bitsMm: z.array(z.number().positive().max(3.175)).min(1).default([0.6, 0.8, 1.0, 1.1, 1.2, 1.5, 2.0, 3.0]),
      /** Largest oversize accepted when picking a bit (a bit may be up to 0.05 mm under). */
      oversizeToleranceMm: z.number().min(0).max(0.5).default(0.15),
      rpm: z.number().positive().default(10000),
      plungeMmMin: z.number().positive().default(60),
      /** How far past the bottom copper the drill goes. */
      breakthroughMm: z.number().min(0).max(1.5).default(0.3),
    })
    .prefault({}),
  /** End mill for the board cutout and for holes bigger than the largest drill bit. */
  cutout: z
    .object({
      toolDiameterMm: z.number().min(0.5).max(3.175).default(1.5),
      stepdownMm: z.number().min(0.05).max(2).default(0.5),
      rpm: z.number().positive().default(12000),
      feedMmMin: z.number().positive().default(250),
      plungeMmMin: z.number().positive().default(60),
      breakthroughMm: z.number().min(0).max(1.5).default(0.2),
      tabs: z
        .object({
          count: z.number().int().min(0).max(16).default(4),
          widthMm: z.number().min(0.5).max(10).default(2),
          heightMm: z.number().min(0.1).max(3).default(0.6),
        })
        .prefault({}),
    })
    .prefault({}),
  rivets: z
    .object({
      enabled: z.boolean().default(true),
      /** Outer diameter of the rivet barrel. 1.0 mm is a common through-hole rivet for vias. */
      outerDiameterMm: z.number().min(0.3).max(3).default(1.0),
      /** Added to the barrel so the rivet slides in. */
      clearanceMm: z.number().min(0).max(0.5).default(0.1),
      /** Flange (head) diameter; the via pad should be at least this wide. */
      flangeDiameterMm: z.number().min(0.4).max(5).default(1.8),
      /** Plated holes up to this size count as vias when the drill file does not say. */
      viaMaxDrillMm: z.number().min(0.1).max(2).default(0.6),
      /** Rivet component holes as well (usually soldered on both sides instead). */
      includeComponentHoles: z.boolean().default(false),
    })
    .prefault({}),
  registration: z
    .object({
      /** `auto`: registration holes when the board has bottom copper. */
      enabled: z.enum(["auto", "on", "off"]).default("auto"),
      pinDiameterMm: z.number().min(1).max(3.175).default(3.0),
      /** Depth into the spoilboard below the stock. */
      spoilboardDepthMm: z.number().min(1).max(10).default(4),
    })
    .prefault({}),
  /** `x`: turn the board over left-to-right (mirror X). `y`: turn it over front-to-back (mirror Y). */
  flipAxis: z.enum(["x", "y"]).default("x"),
  stock: z
    .object({
      thicknessMm: z.number().min(0.2).max(6).default(1.6),
      /** Copper-clad blank around the board on every side. Registration pins sit in this margin. */
      marginMm: z.number().min(4).max(50).default(10),
    })
    .prefault({}),
  autoLevel: z
    .object({
      /**
       * `controller`: print the grid for Makera Controller's Auto Leveling option (recommended).
       * `in_file`: write an M495 auto-level line at the top of each isolation file. `off`: neither.
       */
      mode: z.enum(["off", "controller", "in_file"]).default("controller"),
      spacingMm: z.number().min(5).max(100).default(15),
      /** Lift between probe points. */
      probeHeightMm: z.number().min(0.5).max(20).default(2),
    })
    .prefault({}),
  /** Hop height between cuts inside one operation. */
  safeZMm: z.number().min(0.5).max(20).default(2),
});
export type PcbMillSettings = z.infer<typeof PcbMillSettings>;
export type PcbMillSettingsInput = z.input<typeof PcbMillSettings>;

type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends { kind: string }
    ? T
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;
/** A partial settings update: every field optional at every level, and no defaults filled in. */
export type PcbMillSettingsPatch = DeepPartial<PcbMillSettingsInput>;

/** Strips defaults and makes every object field optional, so a parse keeps only what was sent. */
function patchSchema(schema: z.ZodType): z.ZodType {
  let s = schema;
  while (s instanceof z.ZodDefault || s instanceof z.ZodPrefault) s = s.unwrap() as z.ZodType;
  if (s instanceof z.ZodObject) {
    const shape = s.shape as Record<string, z.ZodType>;
    return z.object(Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, patchSchema(v).optional()])));
  }
  return s;
}

/**
 * Same fields and bounds as {@link PcbMillSettings}, but nothing is defaulted. Used for tool input so a
 * partial update (for example from the desktop form) merges over a job's saved settings instead of
 * resetting the fields it did not send. The isolation tool and arrays (drill bits) replace whole.
 */
export const PcbMillSettingsPatch = patchSchema(PcbMillSettings) as z.ZodType<PcbMillSettingsPatch>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep-merges `patch` over `base`. Arrays and objects with a `kind` (the isolation tool) are replaced whole. */
export function mergePcbSettings(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base;
  if (!isPlainObject(patch) || !isPlainObject(base) || "kind" in patch) return patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) out[k] = mergePcbSettings(base[k], v);
  return out;
}

/** Saved settings (if any) with a partial update applied, then defaults for whatever is still missing. */
export function resolvePcbSettings(saved: unknown, patch: PcbMillSettingsPatch | undefined): PcbMillSettings {
  const base = PcbMillSettings.safeParse(saved ?? {});
  return PcbMillSettings.parse(mergePcbSettings(base.success ? base.data : {}, patch ?? {}));
}

export type XY = [number, number];

export type PcbHoleKind = "via" | "component" | "mounting" | "registration";

export type PcbHole = {
  x: number;
  y: number;
  /** Diameter in the design. */
  designMm: number;
  /** Diameter that will be cut (rivet holes are enlarged). */
  cutMm: number;
  plated: boolean;
  kind: PcbHoleKind;
  /** Rivet goes in this hole. */
  rivet: boolean;
};

export type PcbSlot = { a: XY; b: XY; widthMm: number };

export type PcbMillOpKind = "registration" | "isolation" | "drill" | "hole_mill" | "cutout";

export type PcbSeg = { motion: "rapid" | "feed" | "plunge"; x: number; y: number; z: number; f?: number };

export type PcbMillOp = {
  id: string;
  kind: PcbMillOpKind;
  title: string;
  side: "top" | "bottom";
  toolNumber: number;
  rpm: number;
  segs: PcbSeg[];
  /** Holes cut by this op (drill and hole_mill). */
  holes?: PcbHole[];
  /** Cutout: the stretches of the outer ring left as tabs. */
  tabs?: XY[][];
};

export type PcbMillTool = {
  number: number;
  name: string;
  kind: "vbit" | "endmill" | "drill";
  diameterMm: number;
  /** Cut width at the isolation depth (V-bits). */
  cutWidthMm?: number;
  use: string[];
};

export type PcbMillFile = {
  name: string;
  title: string;
  side: "top" | "bottom";
  opIds: string[];
  toolNumbers: number[];
  before: string[];
};

export type DrillGroup = {
  /** Requested diameter after rivet sizing. */
  wantMm: number;
  bitMm: number | null;
  method: "drill" | "mill";
  count: number;
  kinds: PcbHoleKind[];
  note?: string;
};
