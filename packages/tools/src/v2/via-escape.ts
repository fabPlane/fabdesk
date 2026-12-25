import { randomUUID } from "node:crypto";
import { parseBoard, release } from "@fabdesk/board-workflow";

/** Try a short dogbone along an existing trace. Keep all original traces and
 * reconnect the other face to the old centre. The caller must verify each
 * candidate with zone-refilled KiCad DRC before accepting it. */
export function* viaEscapes(source: string, routed: string) {
  const added = release.newViasInPads(release.classifyVias(source), release.classifyVias(routed));
  if (added.length !== 1) return;
  const via = added[0]!;
  const [start, end] = via.span_;
  const block = routed.slice(start, end);
  if (via.type !== "through" || !via.net || !via.uuid || /\(locked\b/.test(block)) return;
  const board = parseBoard(routed);
  if (board.copperLayers.join(",") !== "F.Cu,B.Cu") return;
  const [x, y] = via.xy;
  const touches = ([a, b]: number[]) => a === x && b === y;
  const stems = board.segments.filter(s => s.net === via.net && (touches(s.a) || touches(s.b)));
  for (const stem of stems) {
    const opposite = stems.find(s => s.layer !== stem.layer);
    if (!opposite) continue;
    const [a, b] = touches(stem.a) ? stem.b : stem.a;
    const length = Math.hypot(a - x, b - y);
    for (const d of [0.6, 0.9, 1.2, 1.5]) {
      if (d >= length) continue;
      const at = [x + (a - x) * d / length, y + (b - y) * d / length].map(n => n.toFixed(6)).join(" ");
      const moved = block.replace(/\(at [-\d.]+ [-\d.]+\)/, `(at ${at})`);
      const link = `(segment (start ${x} ${y}) (end ${at}) (width ${opposite.w}) (layer "${opposite.layer}") (net ${JSON.stringify(via.net)}) (uuid "${randomUUID()}"))`;
      const trial = routed.slice(0, start) + moved + "\n" + link + routed.slice(end);
      if (!release.newViasInPads(release.classifyVias(source), release.classifyVias(trial)).length) yield trial;
    }
  }
}
