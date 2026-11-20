import { z } from "zod/v4";

/** The board's own definition of done: what onboarding derives and the acceptance checks read. */

export interface PowerClass {
  source_class: string;
  track_width: number;
  /** null: no inner-layer width is defined, so inner copper below the class width always fails. */
  inner_track_width: number | null;
  nets: string[];
  current_max_A?: number;
  /** 0: strict inner necks (every inner segment below inner_track_width fails A7, no neck allowance, no tap). */
  inner_neck_allowance_mm?: number;
  basis?: string;
}

export interface PairClass {
  source_class: string;
  track_width: number;
  diff_pair_width: number;
  diff_pair_gap: number;
  layers: string[];
  escape_layers: string[];
  escape_allowance_mm: number;
  inner_stray_mm: number;
  pairs: Array<[string, string]>;
  intra_pair_skew_max_mm: number;
  min_coupled_share: number;
  coupling_applies_from_mm: number;
  neck_min_width_ratio: number;
  neck_max_mm: number;
  basis?: string;
}

export interface ImpedanceClass {
  source_class: string;
  track_width: number;
  nets: string[];
  basis?: string;
}

export type NetClassSpec = Partial<PowerClass> & Partial<PairClass> & Partial<ImpedanceClass>;

export interface TapPad {
  width: number;
  basis: string;
}

export interface PairGuidance {
  limits: { skew_max_mm?: number; coupled_share_min?: number; coupling_applies_from_mm?: number };
  fieldBasis: { skew: string; coupling: string; from: string };
}

export interface Acceptance {
  /** Limits only; these entries never declare pair identity or geometry. */
  pair_guidance?: Record<string, PairGuidance>;
  schema: string;
  status: string;
  purpose: string;
  authority: { circuit: string; mechanical: string; heights: string };
  heights: { F_max_mm: number; B_max_mm: number; basis?: string };
  manufacturing_rules: {
    /** Explicit manufacturing decision; omitted means avoid via-in-pad and fill/cap. */
    via_in_pad?: { allow: boolean; basis: string };
    filled_capped_vias?: { allow: boolean; basis: string };
    adopted: {
      min_track_width: number;
      min_clearance: number;
      default_class: { track_width: number; clearance: number; via_diameter: number; via_drill: number };
    };
    scoped_rules: unknown[];
    basis: string;
    native_project_rules: boolean;
    native_project_rules_basis: string;
  };
  stack_policy: {
    copper_layers: string[];
    /** Layer names, or `{layer: net}` (the toolkit's current form; boardctx takes `set()` of it, i.e. the layers). */
    plane_layers: string[] | Record<string, string>;
    no_track_layers?: string[];
    ground_net: string;
    /** `{ through: ["F.Cu","B.Cu"] }` or `{ blind: [["In1.Cu","In4.Cu"], ...] }`. */
    via_spans: Record<string, string[] | string[][]>;
  };
  net_classes: {
    tap_rule: string;
    /** net -> { "REF.PAD": { width, basis } }; a `_format` key may be present. */
    tap_pads: Record<string, Record<string, TapPad> | string>;
    neck_allowance: string;
    neck_scaling?: { cap_mm: number; ref_width_mm: number; ref_current_A: number };
    /** Net -> expected current in amps (read by the neck rule and the review stage). */
    net_current_A?: Record<string, number>;
    class_clearance: number;
    router_width_rules: { neck_floor_mm: number };
    classes: Record<string, NetClassSpec>;
  };
  /**
   * Courtyard overlaps accepted by name (A2 and the review's drc check): each entry names exactly two footprints in
   * `refs` and records the measured copper/body gaps and the basis; any other overlap still counts.
   */
  courtyard_overlap_exceptions?: Array<{ refs: string[]; [extra: string]: unknown }>;
  /** Names of nets whose value differences are accepted (A4). */
  value_exceptions?: string[];
  automatic_checks?: Record<string, string>;
  /**
   * Last-mile bench settings. `inherited_drc`: DRC classes this board carries on every candidate whatever is routed
   * (e.g. the R1N/C6 carrier's USB-C shell pads give `hole_clearance`); the bench's gate leaves them out of the DRC
   * count and never calls them a new class. Absent or empty: every DRC class counts.
   */
  lastmile?: { inherited_drc?: string[] };
  [extra: string]: unknown;
}

export interface CircuitRequirement {
  components: Array<{ reference: string; value: string | null; pins: Record<string, string> }>;
  basis: string;
}

export interface MechanicalRequirement {
  units: string;
  anchors: Array<{ reference: string; at: [string, string]; rotation: [string]; layer: string; basis?: string | null }>;
  basis: string;
}

export interface HeightsRequirement {
  entries: Array<{ ref: string; height_above_surface_mm?: number | null }>;
  basis: string;
}

export interface Requirements {
  acceptance: Acceptance;
  circuit: CircuitRequirement;
  mechanical: MechanicalRequirement;
  heights: HeightsRequirement;
}

export const REQUIREMENT_FILES = {
  acceptance: "acceptance.json",
  circuit: "circuit.json",
  mechanical: "mechanical.json",
  heights: "heights.json",
} as const;

/** The plane layers of a stack policy, either form (`["In1.Cu"]` or `{"In1.Cu": "GND"}`), as boardctx's `set()`. */
export function planeLayerNames(v: string[] | Record<string, string> | undefined | null): string[] {
  if (!v) return [];
  return Array.isArray(v) ? v : Object.keys(v);
}

// Validate the structures consumed by measurement and rule application. Unknown owner metadata is retained;
// validation does not parse/rewrite files or require descriptive proposal text.
const strings = z.array(z.string());
const number = z.number();
const numeric = z.union([number, z.string().refine(v => v.trim() !== "" && Number.isFinite(Number(v)), "expected a numeric coordinate")]);
const netClass = z.object({
  source_class: z.string().optional(), track_width: number.optional(), inner_track_width: number.nullable().optional(),
  nets: strings.optional(), pairs: z.array(z.tuple([z.string(), z.string()])).optional(),
  layers: strings.optional(), escape_layers: strings.optional(),
  diff_pair_width: number.optional(), diff_pair_gap: number.optional(), escape_allowance_mm: number.optional(),
  inner_stray_mm: number.optional(), intra_pair_skew_max_mm: number.optional(), min_coupled_share: number.optional(),
  coupling_applies_from_mm: number.optional(), neck_min_width_ratio: number.optional(), neck_max_mm: number.optional(),
  current_max_A: number.optional(), inner_neck_allowance_mm: number.optional(),
}).superRefine((c, ctx) => {
  const required = c.pairs?.length
    ? ["track_width", "diff_pair_width", "diff_pair_gap", "layers", "escape_allowance_mm", "inner_stray_mm", "intra_pair_skew_max_mm", "neck_min_width_ratio", "neck_max_mm"] as const
    : c.nets?.length ? ["track_width"] as const : [];
  for (const key of required)
    if (c[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: "required to measure this net class" });
});
const requirementShapes = {
  acceptance: z.object({
    pair_guidance: z.record(z.string(), z.object({
      limits: z.object({skew_max_mm: number.optional(), coupled_share_min: number.optional(), coupling_applies_from_mm: number.optional()}),
      fieldBasis: z.object({skew: z.string(), coupling: z.string(), from: z.string()}),
    })).optional(),
    heights: z.object({ F_max_mm: number, B_max_mm: number }),
    manufacturing_rules: z.object({
      adopted: z.object({ min_track_width: number, min_clearance: number,
        default_class: z.object({ track_width: number, clearance: number, via_diameter: number, via_drill: number }) }),
      scoped_rules: z.array(z.unknown()), native_project_rules: z.boolean(),
      via_in_pad: z.object({ allow: z.boolean(), basis: z.string() }).optional(),
      filled_capped_vias: z.object({ allow: z.boolean(), basis: z.string() }).optional(),
    }),
    stack_policy: z.object({ copper_layers: strings, plane_layers: z.union([strings, z.record(z.string(), z.string())]),
      no_track_layers: strings.optional(), ground_net: z.string(),
      via_spans: z.record(z.string(), z.union([strings, z.array(strings)])) }),
    net_classes: z.object({ classes: z.record(z.string(), netClass),
      neck_allowance: z.string().regex(/[\d.]+ mm/, "expected a neck distance in mm"),
      tap_pads: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.object({ width: number, basis: z.string() }))])),
      class_clearance: number, router_width_rules: z.object({ neck_floor_mm: number }),
      neck_scaling: z.object({ cap_mm: number, ref_width_mm: number, ref_current_A: number }).optional(),
      net_current_A: z.record(z.string(), number).optional(),
    }),
    courtyard_overlap_exceptions: z.array(z.object({ refs: strings })).optional(),
    value_exceptions: strings.optional(), lastmile: z.object({ inherited_drc: strings.optional() }).optional(),
  }),
  circuit: z.object({ components: z.array(z.object({ reference: z.string(), value: z.string().nullable(), pins: z.record(z.string(), z.string()) })) }),
  mechanical: z.object({ anchors: z.array(z.object({ reference: z.string(), at: z.tuple([numeric, numeric]), rotation: z.tuple([numeric]), layer: z.string() })) }),
  heights: z.object({ entries: z.array(z.object({ ref: z.string(), height_above_surface_mm: number.nullable().optional() })) }),
};

/** Shared by reads and keep's preflight; no owner data is changed by validation. */
export function requirementIssues(kind: keyof Requirements, value: unknown): string[] {
  const result = requirementShapes[kind].safeParse(value);
  return result.success ? [] : result.error.issues.map(i => `${i.path.join(".") || "root"}: ${i.message}`);
}
