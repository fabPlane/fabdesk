import { arcLength } from "./arc-length";
import { nameCopperNets } from "../layout/text";
import { kids, kid, parseSexpr } from "../sexpr";
import { arcPoints } from "../silk/shapes";
/** Shared total-track facts for routing candidates and edit proofs. No acceptance policy. */
import { parseBoard } from "../board";
import { measurePairPaths, type PairPath } from "./netpath";
import { changedCopperNets } from "../layout/text";
import type { OperationInputs } from "../operation-input-types";
import { readProjectInputs, type OperationOverrides } from "../project-inputs";

export interface PairLengthFigure {
  p_mm: number | null;
  n_mm: number | null;
  difference_mm: number | null;
  limit_mm: number | null;
  limit_source: "project rule" | "target_mm" | "none set";
  paths: PairPath;
  pad_to_pad: PadPathFigure;
}
export interface PadPathFigure {
  difference_mm: number | null;
  p_mm: number | null;
  n_mm: number | null;
  reason?: string;
}
export interface PairLengthChange {
  pair: [string, string];
  task_start?: number | null | "not connected";
  before: [number | null, number | null];
  after: [number | null, number | null];
  difference: [number | null, number | null];
  pad_to_pad?: { before?: PadPathFigure; after?: PadPathFigure };
}
const rounded = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);
export function pairLengthFigures(
  text: string,
  pairs: ReadonlyArray<{ p: string; n: string }>,
  limit: (p: string, n: string) => number | undefined = () => undefined,
  source: "project rule" | "target_mm" = "project rule",
): Record<string, PairLengthFigure> {
  const normalized = nameCopperNets(text).text;
  const board = parseBoard(normalized);
  const totals = new Map<string, number>();
  for (const s of board.segments)
    totals.set(s.net, (totals.get(s.net) ?? 0) + Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]));
  for (const arc of kids(parseSexpr(normalized), "arc")) {
    const pt = (k: string): [number, number] => [
      Number(kid(arc, k)?.[1]),
      Number(kid(arc, k)?.[2]),
    ];
    const net = String(kid(arc, "net")?.at(-1) ?? "");
    totals.set(net, (totals.get(net) ?? 0) + arcLength(pt("start"), pt("mid"), pt("end")));
    const path = arcPoints(pt("start"), pt("mid"), pt("end"), 0.0001);
    for (let i = 1; i < path.length; i++)
      board.segments.push({
        a: path[i - 1]!,
        b: path[i]!,
        w: Number(kid(arc, "width")?.[1]),
        layer: String(kid(arc, "layer")?.[1]),
        net: String(kid(arc, "net")?.at(-1) ?? ""),
      });
  }
  return Object.fromEntries(
    measurePairPaths(board, pairs, board.copperLayers).map((path, i) => {
      const pair = pairs[i]!,
        max = limit(pair.p, pair.n);
      const branches = [path.p, path.n].flatMap((m) =>
        "error" in m ? [] : m.branches.filter((b) => b.branch_mm !== 0),
      );
      const comparable = path.comparable && branches.length === 0;
      const pad_to_pad: PadPathFigure = {
        p_mm:
          comparable && "connected_path_mm" in path.p ? rounded(path.p.connected_path_mm) : null,
        n_mm:
          comparable && "connected_path_mm" in path.n ? rounded(path.n.connected_path_mm) : null,
        difference_mm: comparable ? rounded(path.mismatch_mm) : null,
        ...(!comparable
          ? {
              reason: branches.length
                ? "branches " +
                  branches
                    .map(
                      (b) =>
                        `${b.pad} ${b.branch_mm === null ? "unconnected" : b.branch_mm.toFixed(1) + " mm"}`,
                    )
                    .join(" / ")
                : "disconnected paths or different terminal footprints",
            }
          : {}),
      };
      const p = totals.get(pair.p) ?? 0,
        n = totals.get(pair.n) ?? 0;
      return [
        path.pair,
        {
          p_mm: rounded(p),
          n_mm: rounded(n),
          difference_mm: rounded(Math.abs(p - n)),
          limit_mm: max ?? null,
          limit_source: max === undefined ? "none set" : source,
          paths: path,
          pad_to_pad,
        },
      ];
    }),
  );
}
export async function projectPairFigures(
  dir: string,
  pcb: string,
  text: string,
  overrides: OperationOverrides = {},
  req?: OperationInputs,
) {
  const facts = await readProjectInputs(dir, pcb, overrides);
  const pairs = new Map(facts.pairCandidates.map(([p, n]) => [`${p} / ${n}`, { p, n }]));
  for (const c of Object.values(req?.acceptance.net_classes.classes ?? {}))
    for (const [p, n] of c.pairs ?? []) pairs.set(`${p} / ${n}`, { p, n });
  for (const p of overrides.pairs ?? []) pairs.set(`${p.p} / ${p.n}`, p);
  return pairLengthFigures(
    text,
    [...pairs.values()],
    facts.targetFor,
    overrides.target_mm === undefined ? "project rule" : "target_mm",
  );
}
export function pairLengthChanges(
  beforeText: string,
  afterText: string,
  before: Record<string, PairLengthFigure>,
  after: Record<string, PairLengthFigure>,
): PairLengthChange[] {
  const touched = new Set(changedCopperNets(beforeText, afterText));
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort(
      (a, b) =>
        Number(b.split(" / ").some((n) => touched.has(n))) -
        Number(a.split(" / ").some((n) => touched.has(n))),
    )
    .flatMap((key) => {
      const b = before[key],
        a = after[key];
      const pair = key.split(" / ") as [string, string];
      if (
        !pair.some((n) => touched.has(n)) &&
        JSON.stringify([b?.p_mm, b?.n_mm, b?.difference_mm]) ===
          JSON.stringify([a?.p_mm, a?.n_mm, a?.difference_mm])
      )
        return [];
      return [
        {
          pair,
          before: [b?.p_mm ?? null, b?.n_mm ?? null],
          after: [a?.p_mm ?? null, a?.n_mm ?? null],
          difference: [b?.difference_mm ?? null, a?.difference_mm ?? null],
          pad_to_pad: {
            ...(b ? { before: b.pad_to_pad } : {}),
            ...(a ? { after: a.pad_to_pad } : {}),
          },
        },
      ];
    });
}
export const PAIR_LENGTH_BASIS =
  "Length basis: total track length (KiCad skew basis), tracks + arcs.";
export function pairLengthLines(changes: readonly PairLengthChange[], basis = true, previous?: readonly PairLengthChange[]): string[] {
  const f = (n: number | null) => (n === null ? "unavailable" : String(n));
  return [
    ...(basis && changes.length ? [PAIR_LENGTH_BASIS] : []),
    ...changes.map((p) => {
      const prev = previous?.find(x=>x.pair.join()===p.pair.join());
      const stages = [p.before, ...(prev ? [prev.after] : []), p.after];
      const disconnected = (v: readonly (number|null)[]) => v.some(n=>n===0);
      const differences = [p.difference[0], ...(prev ? [prev.difference[1]] : []), p.difference[1]];
      const diff = differences.map((n,i)=>disconnected(stages[i]!) ? "not connected" : f(n)).join(" → ");
      const path = p.pad_to_pad?.after;
      const paths = [p.pad_to_pad?.before, ...(prev ? [prev.pad_to_pad?.after] : []), path];
      const extra = path
        ? path.difference_mm === null
          ? `; pad-to-pad not comparable: ${path.reason}`
          : `; pad-to-pad length difference ${paths.map(x=>f(x?.difference_mm ?? null)).join(" → ")} mm (P ${f(path.p_mm)}, N ${f(path.n_mm)})`
        : "";
      const taskStart = p.task_start !== undefined ? `; task start length difference ${p.task_start === null ? "unavailable" : p.task_start} mm` : "";
      return `Pair ${p.pair.join(" / ")} ${previous ? prev ? "before edit → previous → now: " : "before edit → now: " : ""}length difference ${diff} mm (${p.pair.map((net,i)=>`${net} ${stages.map(v=>v[i]===0 ? "not connected (0 mm copper)" : f(v[i] ?? null)).join(" → ")}`).join(", ")})${extra}${taskStart}`;
    }),
  ];
}
