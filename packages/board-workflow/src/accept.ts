/** Legacy acceptance record types only, plus shared numeric/operation helpers. No product A checks. */
import type { OperationRules } from "./operation-input-types";
import { planeLayerNames } from "./operation-input-types";
export const CHECK_NAMES = {
  A1: "connectivity",
  A2: "drc",
  A3: "parity",
  A4: "circuit",
  A5: "anchors",
  A6: "stack",
  A7: "widths",
  A8: "pairs",
  A9: "heights",
} as const;
export type CheckCode = keyof typeof CHECK_NAMES;
export const CHECK_KEYS = [
  "A1_connectivity",
  "A2_drc",
  "A3_parity",
  "A4_circuit",
  "A5_anchors",
  "A6_stack",
  "A7_widths",
  "A8_pairs",
  "A9_heights",
] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];

export interface DrcFinding {
  rule: string;
  severity: string;
  description: string;
  items?: Array<{ description: string }>;
}

/** What the checks need from a KiCad DRC run (a `DrcReport` from @fabdesk/kicad fits). */
export interface DrcInput {
  violations: DrcFinding[];
  unconnected: number;
  parity: number;
}

export type Verdict = { pass: boolean; [field: string]: unknown };
export type AcceptanceResults = Record<CheckKey, Verdict>;

export interface AcceptanceResult {
  board: string;
  summary: Record<CheckKey, boolean>;
  results: AcceptanceResults;
  names: typeof CHECK_NAMES;
}

/** Python's round(x, nd): correctly rounded decimal, ties to even. */
export function pyRound(x: number, nd: number): number {
  // toFixed rounds the exact binary value correctly; only an exact tie needs Python's half-even.
  const exact = x.toFixed(Math.min(100, nd + 40));
  const frac = exact.slice(exact.indexOf(".") + 1 + nd);
  if (/^50*$/.test(frac)) {
    const down = Number(exact.slice(0, exact.indexOf(".") + 1 + nd));
    // the last kept digit (for nd = 0 the one before the point)
    const at = nd === 0 ? exact.indexOf(".") - 1 : exact.indexOf(".") + nd;
    const last = Number(exact[at]);
    return last % 2 === 0 ? down : Number((down + Math.sign(x) * 10 ** -nd).toFixed(nd));
  }
  return Number(x.toFixed(nd));
}

export interface ProfileView {
  ground: string;
  planes: Set<string>;
  copper: string[];
  spans: Map<string, string>;
  valueExceptions: Set<string>;
}

/** The board's stack and exceptions as its acceptance declares them (a plain two-layer board when it says nothing). */
export function profile(acc: OperationRules): ProfileView {
  const sp = acc.stack_policy ?? ({} as OperationRules["stack_policy"]);
  const spans = new Map<string, string>();
  const declared = sp.via_spans ?? { through: ["F.Cu", "B.Cu"] };
  for (const [kind, pairs] of Object.entries(declared)) {
    const list: string[][] = pairs.length && typeof pairs[0] === "string" ? [pairs as string[]] : (pairs as string[][]);
    for (const pr of list) spans.set(pr.join("|"), kind);
  }
  return {
    ground: sp.ground_net ?? "GND",
    planes: new Set(planeLayerNames(sp.plane_layers)),
    copper: sp.copper_layers ?? ["F.Cu", "B.Cu"],
    spans,
    valueExceptions: new Set(acc.value_exceptions ?? []),
  };
}

export type AcceptCode = CheckCode;

/** The protocol's per-check result (`AcceptResult` in @fabdesk/protocol): status, the figures the verdict rests on, evidence lines. */
export interface AcceptResult {
  code: AcceptCode;
  status: "pass" | "fail" | "na" | "error";
  figures: Record<string, number | string | boolean>;
  evidence: string[];
}

export { undersizeSegments } from "./copper-widths";
