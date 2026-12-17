import { readBoard } from "../board";
import { findPairs } from "../net-names";
import { boardParts } from "../review/geometry";
import { isGndNet } from "../review/pinsense";
import { capValue, widthFor } from "../review/checks";
import { kids, type SNode } from "../sexpr";

/** Screening evidence only. Never assign an entire rail's current to a branch as a hard rule. */
export function electricalScreen(root: SNode, amps: Record<string, number> = {}) {
  const board = readBoard(root);
  const parts = boardParts(root).filter((p) => !p.flags.includes("dnp"));
  const nets = new Map<string, typeof board.segments>();
  for (const s of board.segments) {
    if (!nets.has(s.net)) nets.set(s.net, []);
    nets.get(s.net)!.push(s);
  }
  const counts = new Map<string, number>();
  for (const via of board.vias) counts.set(via.net, (counts.get(via.net) ?? 0) + 1);
  const leg = (net: string) => {
    const tracks = nets.get(net) ?? [];
    return {
      net,
      mm: tracks.reduce((sum, s) => sum + Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]), 0),
      vias: counts.get(net) ?? 0,
      layers: [...new Set(tracks.map((s) => s.layer))].sort(),
    };
  };
  const pairs = findPairs(new Set(board.pads.map((p) => p.net).concat([...nets.keys()])))
    .map(([p, n]) => {
      const positive = leg(p),
        negative = leg(n);
      return {
        positive,
        negative,
        deltaMm: Math.abs(positive.mm - negative.mm),
        asymmetric: positive.vias !== negative.vias || positive.layers.join() !== negative.layers.join(),
      };
    })
    .sort((a, b) => Number(b.asymmetric) - Number(a.asymmetric) || b.deltaMm - a.deltaMm);
  const caps = new Map<string, { ref: string; x: number; y: number }[]>();
  for (const p of parts) {
    if (!/^C\d/i.test(p.ref) || !p.pads.some((q) => isGndNet(q.net))) continue;
    const value = capValue(p.value);
    if (value !== null && value > 22.5e-6) continue;
    for (const q of p.pads) {
      if (!q.net || isGndNet(q.net)) continue;
      if (!caps.has(q.net)) caps.set(q.net, []);
      caps.get(q.net)!.push({ ref: p.ref, x: q.x, y: q.y });
    }
  }
  const decoupling = [];
  let comparisons = 0;
  const rails = new Set(Object.keys(amps));
  for (const p of parts) {
    if (!/^U\d/i.test(p.ref)) continue;
    for (const q of p.pads) {
      if (
        !q.net ||
        isGndNet(q.net) ||
        (!rails.has(q.net) && !/(?:^|\/)(?:\+?\d+V\d*|[AD]?V(?:CC|DD|IN|BAT|BUS|SYS)\d*)$/i.test(q.net))
      )
        continue;
      rails.add(q.net);
      let nearest = null;
      for (const c of caps.get(q.net) ?? []) {
        if (++comparisons > 2_000_000) throw Error("Decoupling comparison budget exceeded");
        const mm = Math.hypot(q.x - c.x, q.y - c.y);
        if (!nearest || mm < nearest.mm) nearest = { ref: c.ref, mm };
      }
      decoupling.push({ pin: p.ref + "." + q.n, rail: q.net, nearest });
    }
  }
  decoupling.sort((a, b) => (b.nearest?.mm ?? Infinity) - (a.nearest?.mm ?? Infinity));
  const power = [...rails].map((net) => {
    const tracks = nets.get(net) ?? [];
    const current = Object.hasOwn(amps, net) ? amps[net] : undefined;
    const layers = [...new Set(tracks.map((s) => s.layer))].map((layer) => {
      const narrowest = tracks.filter((s) => s.layer === layer).reduce((a, b) => (a.w < b.w ? a : b));
      const thickness = board.stackup.find((l) => l.name === layer)?.thickness;
      const widthMm =
        current && thickness && thickness > 0
          ? widthFor(current, 20, thickness, "ipc2221", layer !== "F.Cu" && layer !== "B.Cu")
          : null;
      return {
        layer,
        minWidthMm: narrowest.w,
        at: narrowest.a,
        thicknessMm: thickness ?? null,
        fullCurrentWidthMm: widthMm,
      };
    });
    return { net, amps: current ?? null, layers, zones: board.zones.filter((z) => z.net === net).length };
  });
  return {
    scope:
      "Candidate pairs by name, straight segments per net only (series parts split paths). IC-to-grounded-cap pad distance is a proximity proxy. Full-current IPC-2221 width at 20 C rise ignores parallel copper, zones and branch currents. No impedance, thermal or load qualification.",
    omittedArcs: kids(root, "arc").length,
    pairs,
    power,
    decoupling,
  };
}
