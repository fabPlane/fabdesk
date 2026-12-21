import { arcPoints } from "./silk/shapes";
import { kids, kid, parseSexpr } from "./sexpr";
import { nameCopperNets } from "./layout/text";
/** KiCad DRC and copper measurements, without requirement judgments. */
import { parseBoard } from "./board";
import type { DrcInput } from "./accept";
import { classesAndPairs, measurePairs } from "./lastmile/pairs";
import type { OperationInputs } from "./operation-input-types";
export function operationScore(
  text: string,
  req: OperationInputs,
  drc: DrcInput,
  openNets: readonly string[] = [],
) {
  const board = parseBoard(text);
  const errors: Record<string, number> = {};
  for (const v of drc.violations)
    if (v.severity === "error") errors[v.rule] = (errors[v.rule] ?? 0) + 1;
  const copper: Record<string, { length_mm: number; segments: number; vias: number }> = {};
  for (const p of board.pads) if (p.net) copper[p.net] ??= { length_mm: 0, segments: 0, vias: 0 };
  for (const s of board.segments) {
    const c = (copper[s.net] ??= { length_mm: 0, segments: 0, vias: 0 });
    c.length_mm += Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]);
    c.segments++;
  }
  for (const v of board.vias) (copper[v.net] ??= { length_mm: 0, segments: 0, vias: 0 }).vias++;
  for (const arc of kids(parseSexpr(nameCopperNets(text).text), "arc")) {
    const net = String(kid(arc, "net")?.at(-1) ?? "");
    const point = (key: string): [number, number] => [
      Number(kid(arc, key)?.[1]),
      Number(kid(arc, key)?.[2]),
    ];
    const pts = arcPoints(point("start"), point("mid"), point("end"), 0.0001);
    const c = (copper[net] ??= { length_mm: 0, segments: 0, vias: 0 });
    for (let i = 1; i < pts.length; i++)
      c.length_mm += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  }
  const pairs = measurePairs(board, classesAndPairs(req), board.copperLayers);
  const affected = new Set(openNets);
  for (const v of drc.violations)
    if (/diff_pair|skew|length/.test(v.rule)) {
      const items = (v as typeof v & { items?: Array<{ description: string }> }).items ?? [];
      for (const item of items) {
        const net = /\[([^\]]+)\]/.exec(item.description)?.[1];
        if (net) affected.add(net);
      }
    }
  const toReroute: Array<[string, string]> = classesAndPairs(req)
    .filter((p) => affected.has(p.p) || affected.has(p.n))
    .map((p) => [p.p, p.n]);
  const detail = Object.fromEntries(
    toReroute.flat().map((n) => [n, { source: "KiCad DRC or unconnected item" }]),
  );
  return {
    source: "KiCad DRC and measured copper",
    summary: {},
    drc,
    copper,
    pairs,
    // Compatibility records for existing repair macros. No fabricated width/pair failures.
    results: {
      A1_connectivity: { unconnected: drc.unconnected },
      A2_drc: { errors },
      A7_widths: { nets_failing: 0, undersize_length_mm: {} },
      A8_pairs: { nets_failing: 0, detail, pairs_to_reroute: toReroute, coupling: {} },
    },
  };
}
