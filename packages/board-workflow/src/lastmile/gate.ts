/** Search ranking and descriptive labels only; no label prevents continuation. */
import type { EditMeasurements } from "../edit/measurements";
import { pyRound, type AcceptanceResult } from "../accept";
import type { OperationInputs } from "../operation-input-types";
import { pyDict } from "./geometry";

export interface OpenItem {
  net: string;
  a: [number, number];
  b: [number, number];
}

/** [coupled_share, length_difference_mm, skew_limit_mm, failing] per "P / N". */
export type LegacyPairFigure = [number, number, number, boolean];
export type PairFigure = LegacyPairFigure | import("./pair-facts").PairLengthFigure;

export interface Figures {
  keep?: EditMeasurements;
  keepContext?: { candidate: string; planId: string; scopeNets?: string[] };
  open: number;
  drc: Record<string, number>;
  a7: number;
  a7_mm: number;
  a8: number;
  pairs_todo: number;
  pairs: Record<string, PairFigure>;
}

export interface BoardNets {
  pairs: Array<[string, string]>;
  power: Set<string>;
  /**
   * DRC classes the board carries whatever is routed (`acceptance.lastmile.inherited_drc`); left out of the figures,
   * so they never count against a step. Empty unless the board's requirements name some (the toolkit hard-coded the
   * carrier board's `hole_clearance` for every board).
   */
  inheritedDrc: Set<string>;
}

/** DRC classes a board's requirements declare inherited (`acceptance.lastmile.inherited_drc`); refuses a malformed entry by name. */
export function inheritedDrc(req: OperationInputs): Set<string> {
  const v = req.acceptance.lastmile?.inherited_drc;
  if (v === undefined) return new Set();
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x))
    throw new Error(
      'acceptance.lastmile.inherited_drc must be a list of DRC class names (e.g. ["hole_clearance"])',
    );
  return new Set(v);
}

/** Pair list and power nets from the board's own requirements (every class that lists pairs; classes named PWR*), and its inherited DRC classes. */
export function boardNets(req: OperationInputs): BoardNets {
  const classes = req.acceptance.net_classes.classes;
  return {
    pairs: Object.values(classes).flatMap((c) =>
      (c.pairs ?? []).map((p): [string, string] => [p[0], p[1]]),
    ),
    power: new Set(
      Object.entries(classes)
        .filter(([k]) => k.startsWith("PWR"))
        .flatMap(([, c]) => c.nets ?? []),
    ),
    inheritedDrc: inheritedDrc(req),
  };
}

const sum = (xs: Iterable<number>) => {
  let t = 0;
  for (const x of xs) t += x;
  return t;
};

/**
 * Compared figures of a scored board. An open pair is not a passing pair, and an open power net is not a passing
 * one (eco95: routing a ripped pair after a connector move looked like "A8 worse" 0 -> 2 and vetoed open 47 -> 2).
 */
export function figuresOf(
  acc: AcceptanceResult,
  opens: readonly OpenItem[],
  nets: BoardNets,
): Figures {
  const r = acc.results;
  const openNets = new Set(opens.map((o) => o.net));
  const pairNets = new Set(nets.pairs.flat());
  const a8d = r.A8_pairs;
  const a8 = new Set(Object.keys((a8d["detail"] ?? {}) as object));
  // Advisory measurements must not become lastmile acceptance floors. The edit
  // keep record still measures regressions and offers tune / allow_pair_change.
  const coupling = (a8d["coupling"] ?? {}) as Record<string, { advisory?: boolean; owner_skew_limit?: boolean }>;
  const todo = new Map<string, [string, string]>();
  for (const p of (a8d["pairs_to_reroute"] ?? []) as Array<[string, string]>)
    if (!coupling[p.join(" / ")]?.advisory && (coupling[p.join(" / ")]?.owner_skew_limit !== false || p.some(n => a8.has(n)))) todo.set(p.join("\u0000"), [p[0], p[1]]);
  for (const n of openNets) if (pairNets.has(n)) a8.add(n);
  for (const p of nets.pairs)
    if (openNets.has(p[0]) || openNets.has(p[1])) todo.set(p.join("\u0000"), p);
  const under = (r.A7_widths["undersize_length_mm"] ?? {}) as Record<string, number>;
  const a7 = new Set(Object.keys(under));
  for (const n of openNets) if (nets.power.has(n)) a7.add(n);
  const cp = (a8d["coupling"] ?? {}) as Record<
    string,
    {
      coupled_share: number;
      length_difference_mm: number;
      skew_limit_mm: number;
      uncoupled?: boolean;
      advisory?: boolean;
      owner_skew_limit?: boolean;
      owner_coupling_limit?: boolean;
    }
  >;
  const pairs: Record<string, PairFigure> = {};
  for (const [k, v] of Object.entries(cp))
    if (!v.advisory) pairs[k] = [
      v.coupled_share,
      v.length_difference_mm,
      v.owner_skew_limit === false ? 9e9 : v.skew_limit_mm,
      (v.owner_coupling_limit !== false && Boolean(v.uncoupled)) || a8.has(k.split(" / ")[0]!) || a8.has(k.split(" / ").at(-1)!),
    ];
  const errors = (r.A2_drc["errors"] ?? {}) as Record<string, number>;
  return {
    open: Number(r.A1_connectivity["unconnected"] ?? 0),
    drc: Object.fromEntries(Object.entries(errors).filter(([k]) => !nets.inheritedDrc.has(k))),
    a7: a7.size,
    a7_mm: pyRound(sum(Object.values(under)), 2),
    a8: a8.size,
    pairs_todo: todo.size,
    pairs,
  };
}

export type FigureKey = number[];
export const keyOf = (f: Figures): FigureKey => [f.open, sum(Object.values(f.drc))];

/** Python tuple comparison: -1, 0, 1. */
export function compareKeys(a: FigureKey, b: FigureKey): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0) ? -1 : 1;
  return 0;
}

export interface GateSlack {
  a7_slack?: number;
  a8_slack?: number;
}

/** Label prefix of a result with no fewer open connections / DRC errors than its start. */
export const NOT_FEWER = "not fewer open connections or DRC errors";

/** Measured search labels. Never use these as an authorization veto. */
export function gate(next: Figures, cur: Figures, acc: GateSlack = {}): string[] {
  const why: string[] = [];
  const fresh = Object.keys(next.drc)
    .filter((k) => !(k in cur.drc))
    .sort();
  if (fresh.length) why.push(`new DRC class [${fresh.map((x) => `'${x}'`).join(", ")}]`);
  // measured, in figures: the result does not have fewer open connections / DRC errors than the board it started from
  if (compareKeys(keyOf(next), keyOf(cur)) >= 0)
    why.push(`${NOT_FEWER}: open ${cur.open} → ${next.open}, DRC errors ${sum(Object.values(cur.drc))} → ${sum(Object.values(next.drc))}`);
  return why;
}

function keepCounts(f: Figures): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of f.keep?.violations ?? []) out[v.kind] = (out[v.kind] ?? 0) + 1;
  return out;
}

/** One line of figures (bench status and try output). */
export function figureLine(f: Figures): string {
  const drc = sum(Object.values(f.drc));
  return `open ${f.open}  drc ${drc}${drc ? " " + pyDict(f.drc, String) : ""}`;
}
