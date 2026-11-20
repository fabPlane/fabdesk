/** Preserve pad-to-pad paths independently on partially routed nets. Unconnected stubs have no historical path. */
import { parseBoard, type Board } from "../board";
import { nameCopperNets } from "../layout/text";
import { measureNetPath } from "../lastmile/netpath";
import { kid, kids, parseSexpr } from "../sexpr";
import { arcPoints } from "../silk/shapes";
import type { EditViolation } from "./measurements";
import { recordRepairWidths, widthViolations } from "./repair-width";
import { measureEditPair, pairRegressions, type EditPair } from "./pairs";
import type { EditPlan } from "./plan";
function board(text: string): Board {
  const named = nameCopperNets(text).text,
    b = parseBoard(named);
  for (const arc of kids(parseSexpr(named), "arc")) {
    const p = (k: string): [number, number] => [Number(kid(arc, k)?.[1]), Number(kid(arc, k)?.[2])];
    const points = arcPoints(p("start"), p("mid"), p("end"), 0.0001);
    for (let i = 1; i < points.length; i++)
      b.segments.push({
        a: points[i - 1]!,
        b: points[i]!,
        w: Number(kid(arc, "width")?.[1]),
        layer: String(kid(arc, "layer")?.[1]),
        net: String(kid(arc, "net")?.at(-1)),
      });
  }
  return b;
}
export function connectedPathPreservation(
  before: string,
  after: string,
  nets: ReadonlySet<string>,
  plan: EditPlan,
  pairs: EditPair[] = [],
): EditViolation[] {
  const a = board(before),
    b = board(after),
    out: EditViolation[] = [];
  const unique=<T>(items:T[]):T[]=>[...new Map(items.map(i=>[JSON.stringify(i),i])).values()];
  const histories = new Map<
    string,
    {
      old: Board["segments"];
      next: Board["segments"];
      oldVias: Board["vias"];
      nextVias: Board["vias"];
    }
  >();
  const text = (ss: Board["segments"], vs: Board["vias"] = []) =>
    `(kicad_pcb ${ss.map((s) => `(segment (start ${s.a.join(" ")}) (end ${s.b.join(" ")}) (width ${s.w}) (layer "${s.layer}") (net ${JSON.stringify(s.net)}))`).join(" ")} ${vs.map((v) => `(via (at ${v.x} ${v.y}) (size ${v.size}) (drill 0) (layers "${v.layers[0]}" "${v.layers[1]}") (net ${JSON.stringify(v.net)}))`).join(" ")})`;
  for (const net of nets) {
    const pads = a.pads.filter((p) => p.net === net),
      names = [...new Set(pads.map((p) => `${p.ref}.${p.pad}`))];
    if (!a.segments.some((s) => s.net === net)) continue;
    const covered = new Set<string>();
    for (let i = 0; i < names.length; i++)
      for (let j = i + 1; j < names.length; j++) {
        if (covered.has(names[i]!)) continue;
        const ends = [names[i]!, names[j]!];
        if (pads.filter((p) => ends.includes(`${p.ref}.${p.pad}`)).length !== 2) continue;
        const old = measureNetPath(a, net, a.copperLayers, ends, true);
        if (old.connected_path_mm === null) continue;
        covered.add(names[j]!);
        if (b.pads.filter((p) => p.net === net && ends.includes(`${p.ref}.${p.pad}`)).length !== 2)
          continue; // planned part/pin changes checked by the main contract
        const next = measureNetPath(b, net, b.copperLayers, ends, true);
        const fix = `Fix: board_edit mode proof on the same candidate with connect {net:${JSON.stringify(net)}} or draw the preserved connection, then prove again.`;
        if (next.connected_path_mm === null) {
          out.push({
            kind: "connection",
            subject: ends.join(" / "),
            detail: `Previously connected ${net} path is now open. ${fix}`,
          });
          continue;
        }
        const oldText = text(old.path_segments ?? []),
          nextText = text(next.path_segments ?? []);
        const history = histories.get(net) ?? { old: [], next: [], oldVias: [], nextVias: [] };
        history.old.push(...(old.path_segments ?? []));
        history.next.push(...(next.path_segments ?? []));
        history.oldVias.push(...(old.path_vias ?? []));
        history.nextVias.push(...(next.path_vias ?? []));
        histories.set(net, history);
        if (!plan.allow_narrower?.nets.includes(net))
          for (const v of widthViolations(
            oldText,
            nextText,
            recordRepairWidths(oldText, nextText, [net]),
            0,
          ))
            out.push({
              kind: "width",
              subject: net,
              detail: `Connected path ${ends.join(" / ")} narrowed ${v.old} → ${v.new} mm. ${fix} Or add allow_narrower {nets:[${JSON.stringify(net)}],reason:"measured connection tradeoff"}.`,
            });
        // A member that was already connected keeps its length even when its mate was open.
        const paired = plan.allow_pair_change?.pairs.some((p) => p.includes(net));
        if (
          !paired &&
          pairs.some((p) => p.p === net || p.n === net) &&
          Math.abs(next.connected_path_mm - old.connected_path_mm) > 0.1
        )
          out.push({
            kind: "pair",
            subject: net,
            detail: `Connected path ${ends.join(" / ")} length changed ${old.connected_path_mm} → ${next.connected_path_mm} mm while another connection was open. ${fix} Or declare allow_pair_change with the exact pair and reason.`,
          });
      }
  }
  for (const pair of pairs) {
    const p = histories.get(pair.p),
      n = histories.get(pair.n);
    if (!p || !n) continue;
    if (plan.allow_pair_change?.pairs.some((ns) => ns.includes(pair.p) && ns.includes(pair.n)))
      continue;
    const old = measureEditPair(
        text(unique([...p.old, ...n.old]), unique([...p.oldVias, ...n.oldVias])),
        pair,
      ),
      next = measureEditPair(
        text(unique([...p.next, ...n.next]), unique([...p.nextVias, ...n.nextVias])),
        pair,
      );
    const worse = pairRegressions(old, next);
    if (worse.length)
      out.push({
        kind: "pair",
        subject: `${pair.p} / ${pair.n}`,
        detail: `Preserved connected paths regressed: ${worse.join(", ")}. Fix: board_route action try with pairs/tighten on the edit workspace, or board_edit mode proof with allow_pair_change {pairs:[[${JSON.stringify(pair.p)},${JSON.stringify(pair.n)}]],reason:"measured path tradeoff"}.`,
      });
  }
  return out;
}
