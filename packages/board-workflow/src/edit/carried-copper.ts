/** Put the immutable internal copper in its applied pose before comparing new/removed items. */
import { kids, parseSexpr, topLevelSpans } from "../sexpr";
import { netResolver } from "./copper-items";
import { transformItem, rotPt } from "./geom";
import { moveEntries } from "./move-effects";
import type { EditLedger } from "./measurements";
export function carriedCopperBefore(text: string, ledger?: EditLedger): string {
  for (const moves of [ledger?.applied.landing, ledger?.applied.moves]) {
    if (!moves?.internal_nets_moved?.length) continue;
    const root = parseSexpr(text),
      net = netResolver(root);
    for (const name of moves.internal_nets_moved) {
      const fp = kids(root, "footprint").find((fp) => kids(fp, "pad").some((p) => net(p) === name));
      const ref =
        fp &&
        (kids(fp, "property").find((p) => p[1] === "Reference")?.[2] ??
          kids(fp, "fp_text").find((p) => p[1] === "reference")?.[2]);
      const m = moveEntries(moves).find((m) => m.ref === ref);
      if (!m) continue;
      const fx = (x: number, y: number): [number, number] => {
        const [dx, dy] = rotPt(x - m.from[0], y - m.from[1], m.to[2] - m.from[2]);
        return [dx + m.to[0], dy + m.to[1]];
      };
      const spans = ["segment", "arc", "via"]
        .flatMap((k) => topLevelSpans(text, k))
        .sort((a, b) => b.start - a.start);
      for (const span of spans) {
        const raw = text.slice(span.start, span.end);
        if (net(parseSexpr(raw)) === name)
          text = text.slice(0, span.start) + transformItem(raw, fx) + text.slice(span.end);
      }
    }
  }
  return text;
}
