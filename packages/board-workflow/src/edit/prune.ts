/** Item removal requires native DRC evidence; pure placement cannot establish dangling copper. */
import { parseBoard } from "../board";
import { removeSpans, topLevelSpans, type Span } from "../sexpr";
export function pruneDangling(text: string, _only?: Set<string>): { text: string; pruned: number } {
  return { text, pruned: 0 };
}

/** Delete every item of the given nets that has no pad left on the board (the old net of a re-netted pad). */
export function deletePadless(
  text: string,
  nets: Iterable<string>,
): { text: string; deleted: number; nets: string[] } {
  const withPads = new Set(parseBoard(text).pads.map((p) => p.net));
  const dead = new Set([...nets].filter((n) => n && !withPads.has(n)));
  if (!dead.size) return { text, deleted: 0, nets: [] };
  const spans: Span[] = [];
  for (const kind of ["segment", "via", "arc"])
    for (const s of topLevelSpans(text, kind)) {
      const m = /\(net (?:\d+ )?"([^"]*)"\)/.exec(text.slice(s.start, s.end));
      if (m && dead.has(m[1]!)) spans.push(s);
    }
  return { text: removeSpans(text, spans), deleted: spans.length, nets: [...dead].sort() };
}
