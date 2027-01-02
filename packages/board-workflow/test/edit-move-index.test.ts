import { expect, test } from "bun:test";
import { parseSexpr, type SNode } from "../src/index";
import { itemGap, itemMayReach, itemPadGap, itemPadMayReach, moveRoutedItems, padShapes, RoutedItemIndex } from "../src/edit/move-geometry";

/** Deterministic pseudo-random numbers, so a failure repeats. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBoard(r: () => number, n: number): string {
  const at = () => `${(r() * 30).toFixed(3)} ${(r() * 30).toFixed(3)}`;
  let out = `(kicad_pcb (version 20261025) (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (2 "B.Cu" signal))`;
  for (let i = 0; i < n; i++) {
    const net = `(net "N${i % 5}")`;
    const kind = i % 8 === 1 ? 1 : i % 4 === 1 ? 2 : i % 4;
    if (kind === 0) out += `(via (at ${at()}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") ${net})`;
    else if (kind === 1) out += `(arc (start ${at()}) (mid ${at()}) (end ${at()}) (width 0.25) (layer "F.Cu") ${net})`;
    else out += `(segment (start ${at()}) (end ${at()}) (width ${(0.1 + r()).toFixed(2)}) (layer "${kind === 2 ? "F.Cu" : "B.Cu"}") ${net})`;
  }
  // one track far longer than the grid takes
  return `${out}(segment (start -9000 -9000) (end 9000 9000) (width 0.2) (layer "F.Cu") (net "LONG")))`;
}

const part = parseSexpr(`(footprint "x" (at 0 0 0)
  (pad "1" smd rect (at -1 0) (size 0.6 1.1) (layers "F.Cu") (net "N0"))
  (pad "2" smd roundrect (at 1 0 30) (size 1.4 0.7) (roundrect_rratio 0.25) (layers "F.Cu") (net "N1"))
  (pad "3" thru_hole oval (at 0 1.5) (size 0.9 1.8) (drill 0.5) (layers "*.Cu") (net "N2"))
  (pad "4" smd circle (at 0 -1.5) (size 0.8 0.8) (layers "B.Cu") (net "N3"))
  (pad "5" smd custom (at 2 2) (size 0.5 0.5) (layers "F.Cu") (net "N4")))`) as SNode;

test("the item index and the box filter never change which copper is within clearance", () => {
  const r = rng(7);
  let within = 0, skipped = 0;
  for (let b = 0; b < 3; b++) {
    const items = moveRoutedItems(randomBoard(r, 40));
    const index = new RoutedItemIndex(items);
    for (let k = 0; k < 10; k++) {
      const limit = [0, 0.02, 0.2, 1.5, -Infinity][k % 5]!;
      for (const pad of padShapes(part, "U1", r() * 30, r() * 30, r() * 360)) {
        const exact = items.filter((it) => itemPadGap(it, pad) < limit);
        const near = [...index.near(pad, limit)];
        expect(new Set(near).size).toBe(near.length);
        const fast = near.filter((it) => itemPadMayReach(it, pad, limit) && itemPadGap(it, pad) < limit);
        expect(fast.map((it) => it.start).sort((a, c) => a - c)).toEqual(exact.map((it) => it.start).sort((a, c) => a - c));
        within += exact.length;
        skipped += items.length - near.length;
      }
    }
    // arcs flatten to thousands of capsules, so arc against arc is left out of the exact comparison
    const sample = items.filter((it) => it.kind !== "arc").slice(0, 24).concat(items.filter((it) => it.kind === "arc").slice(0, 1));
    for (const a of sample)
      for (const c of sample) if (!(a.kind === "arc" && c.kind === "arc") && !itemMayReach(a, c, 0.2)) expect(itemGap(a, c)).toBeGreaterThan(0.2);
  }
  // the comparison saw real hits, and the index really leaves items out
  expect(within).toBeGreaterThan(50);
  expect(skipped).toBeGreaterThan(1_000);
}, 60_000);

test("a clearance that is not a number falls back to every item", () => {
  const items = moveRoutedItems(randomBoard(rng(1), 12));
  const pad = padShapes(part, "U1", 5, 5, 0)[0]!;
  expect([...new RoutedItemIndex(items).near(pad, NaN)]).toHaveLength(items.length);
  expect([...new RoutedItemIndex(items).near(pad, Infinity)]).toHaveLength(items.length);
});
