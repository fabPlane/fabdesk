import { parseBoard } from "./board";
/** Operation inputs from native files. The compatibility OperationInputs shape is never persisted.
 * Class assignments are reported in full; conflicting settings are left unresolved for KiCad.
 */
import { isGroundNet, readEditProjectFacts } from "./edit/project-facts";
import type { OperationInputs, NetClassSpec } from "./operation-input-types";
import type { NetClass } from "./project";
import { kid, kids, type SNode } from "./sexpr";

export const NO_PROJECT_TARGET = "no skew / length limit set in this project; give target_mm";
export interface OperationOverrides {
  width?: number;
  nets?: string[];
  min_thickness?: number;
  layers?: string[];
  fixed?: string[];
  pairs?: Array<{ p: string; n: string; width?: number | undefined; gap?: number | undefined }>;
  target_mm?: number;
}

export async function readProjectInputs(
  dir: string,
  pcb?: string,
  overrides: OperationOverrides = {},
) {
  const facts = await readEditProjectFacts(dir, pcb);
  const fallback = facts.settings.classes.find((c) => c.name === "Default");
  const perNet = Object.fromEntries(
    Object.entries(facts.netClasses).map(([net, names]) => {
      const classes = names.length
        ? names
            .map((n) => facts.settings.classes.find((c) => c.name === n))
            .filter((c): c is NetClass => !!c)
        : fallback
          ? [fallback]
          : [];
      const settings: Partial<NetClass> = {};
      const sources: Record<string, string> = {};
      for (const key of [
        "track_width",
        "clearance",
        "diff_pair_width",
        "diff_pair_gap",
        "diff_pair_via_gap",
        "via_diameter",
        "via_drill",
      ] as const) {
        const values = classes.map((c) => c[key] ?? fallback?.[key]);
        if (values.length && values.every((v) => v !== undefined && v === values[0])) {
          settings[key] = values[0]!;
          sources[key] = [...new Set(classes.map(c => c[key] !== undefined ? c.name : "Default"))].join(", ");
        }
      }
      return [net, { classes: names.length ? names : ["Default"], settings, sources }];
    }),
  );
  const constraints = facts.customRules.rules
    .flatMap((rule) =>
      kids(rule, "constraint").map((expression) => ({
        rule: String(rule[1]),
        condition: kid(rule, "condition")?.[1],
        layer: kid(rule, "layer")?.[1],
        expression,
      })),
    )
    .filter((c) =>
      ["skew", "length", "diff_pair_gap", "diff_pair_uncoupled", "uncoupled"].includes(
        String(c.expression[1]),
      ),
    );
  // Only global or simple exact-net predicates can be used without evaluating KiCad's expression language.
  const targetFor = (p: string, n: string) => {
    if (overrides.target_mm !== undefined) return overrides.target_mm;
    let target: number | undefined;
    for (const c of constraints) {
      if (c.expression[1] !== "skew") continue;
      const applies =
        c.layer !== undefined
          ? undefined
          : c.condition === undefined
            ? true
            : exactPairCondition(String(c.condition), p, n);
      if (applies === false) continue;
      // Later matching rules override earlier ones. Unknown applicability may override too.
      target = applies === undefined ? undefined : literalMm(kid(c.expression, "max")?.[1])[0];
    }
    return target;
  };
  const layers = overrides.layers ?? facts.copperLayers;
  // Tracks stay off plane layers unless the caller names the layers itself; the ground net is the plane's, else the pad net
  // named like ground with the most pads, else "GND" (what every reader assumed before).
  const planeLayers = overrides.layers ? [] : facts.planeLayers.map((p) => p.layer).filter((l) => layers.includes(l));
  const groundLike = isGroundNet;
  const planeGround = facts.planeLayers.map((p) => p.net).find((n): n is string => !!n && groundLike(n));
  const padGround = Object.keys(facts.netClasses).filter(groundLike)
    .sort((a, b) => (facts.padCounts[b] ?? 0) - (facts.padCounts[a] ?? 0) || a.localeCompare(b))[0];
  const groundNet = planeGround ?? padGround ?? "GND";
  const classes: Record<string, NetClassSpec> = {};
  for (const [net, row] of Object.entries(perNet))
    classes[`net:${net}`] = { ...row.settings, nets: [net], source_class: row.classes.join(", ") };
  const pairs: NonNullable<OperationOverrides["pairs"]> =
    overrides.pairs ?? facts.pairCandidates.map(([p, n]) => ({ p, n }));
  const unresolved: string[] = [];
  for (const pair of pairs) {
    const a = perNet[pair.p]?.settings,
      b = perNet[pair.n]?.settings;
    const w =
      pair.width ?? (a?.diff_pair_width === b?.diff_pair_width ? a?.diff_pair_width : undefined);
    const gap = pair.gap ?? (a?.diff_pair_gap === b?.diff_pair_gap ? a?.diff_pair_gap : undefined);
    if (w === undefined || gap === undefined) {
      unresolved.push(
        `${pair.p} / ${pair.n}: give pair width/gap (project classes unset or ambiguous)`,
      );
      continue;
    }
    const target = targetFor(pair.p, pair.n);
    const source = (key: string) => [...new Set([perNet[pair.p]?.sources[key], perNet[pair.n]?.sources[key]].filter((s): s is string => !!s))].join(", ");
    const widthSource = pair.width !== undefined ? "explicit argument" : `net class ${source("diff_pair_width")}`;
    const gapSource = pair.gap !== undefined ? "explicit argument" : `net class ${source("diff_pair_gap")}`;
    classes[`pair:${pair.p}`] = {
      source_class: [...new Set([source("diff_pair_width"), source("diff_pair_gap")].filter(Boolean))].join(", "),
      basis: widthSource === gapSource ? widthSource : `width from ${widthSource}; gap from ${gapSource}`,
      pairs: [[pair.p, pair.n]],
      diff_pair_width: w,
      diff_pair_gap: gap,
      // pairs route on the signal layers: plane layers stay closed unless the caller named the layers
      layers: layers.filter((l) => !planeLayers.includes(l)),
      ...(target !== undefined ? { intra_pair_skew_max_mm: target } : {}),
    };
  }
  if (overrides.width !== undefined) {
    if (!overrides.nets?.length) throw new Error("width needs explicit nets");
    for (const net of overrides.nets)
      classes[`net:${net}`] = {
        ...classes[`net:${net}`],
        nets: [net],
        track_width: overrides.width,
      };
  }
  const lockedFootprints = [...new Set([...facts.lockedFootprints, ...(overrides.fixed ?? [])])];
  // Legacy fields not needed by an operation stay absent. In particular no heights, manufacturing minima or targets are invented.
  const operations = {
    acceptance: {
      schema: "KiCad project inputs",
      status: "native",
      purpose: "operation inputs",
      authority: {},
      heights: {},
      manufacturing_rules: {
        native_project_rules: true,
        adopted: {
          min_track_width: facts.settings.minTrackWidth,
          min_clearance: facts.settings.minClearance,
          default_class: fallback ?? {},
        },
        scoped_rules: [],
      },
      stack_policy: {
        copper_layers: layers,
        plane_layers: planeLayers,
        no_track_layers: planeLayers,
        ground_net: groundNet,
        via_spans: {},
      },
      net_classes: {
        classes,
        tap_pads: {},
        class_clearance: fallback?.clearance ?? facts.settings.minClearance,
        router_width_rules: {},
        neck_allowance: "0 mm",
      },
    },
  } as unknown as OperationInputs;
  return { ...facts, lockedFootprints, perNet, constraints, unresolved, operations, targetFor };
}
function literalMm(value: SNode[number] | undefined): number[] {
  if (typeof value !== "string" && typeof value !== "number") return [];
  const m = /^([+]?(?:\d+(?:\.\d*)?|\.\d+))\s*(mm|mil|in)?$/.exec(String(value));
  return m ? [Number(m[1]) * (m[2] === "mil" ? 0.0254 : m[2] === "in" ? 25.4 : 1)] : [];
}
function exactPairCondition(condition: string, p: string, n: string) {
  const m = /^\s*A\.NetName\s*==\s*'([^']+)'\s*$/.exec(condition);
  return m && !/[*?\[]/.test(m[1]!) ? m[1] === p || m[1] === n : undefined;
}
export async function readOperationInputs(
  dir: string,
  pcb?: string,
  overrides?: OperationOverrides,
): Promise<OperationInputs> {
  return (await readProjectInputs(dir, pcb, overrides)).operations;
}

export function nativeFixed(text: string, pattern = "(?!)"): RegExp {
  const explicit = new RegExp(pattern);
  const refs = [...parseBoard(text).footprints.values()]
    .filter((f) => f.locked || explicit.test(f.ref))
    .map((f) => f.ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(refs.length ? `^(?:${refs.join("|")})$` : "(?!)");
}
