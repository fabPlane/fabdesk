import { expect, test } from "bun:test";
import { planMoves } from "../src/edit/move";

const fp = (ref: string, x: number, shape: string, size = "1.6 1.6") =>
  `(footprint "fixture" (layer "F.Cu") (at ${x} 10) (property "Reference" "${ref}") (pad "1" thru_hole ${shape} (at 0 0) (size ${size}) (drill 0.6) (layers "*.Cu") (net "${ref}")))`;
function swap(shape: string, gap: number, via = false) {
  // Diagonal tangent to the pad's upper-right corner/endcap; independent of USB geometry.
  const radius = shape === "rect" ? 0 : 0.8;
  const corner = shape === "circle" ? 0 : 0.8;
  const d = (radius + 0.1 + gap) / Math.SQRT2;
  const x = 20 + corner + d,
    y = 10 + (shape === "rect" ? 0.8 : 0) + d;
  const item = via
    ? `(via (at ${x} ${y}) (size 0.2) (drill 0.1) (layers "F.Cu" "B.Cu") (net "OTHER"))`
    : `(segment (start ${x - 0.15} ${y + 0.15}) (end ${x + 0.15} ${y - 0.15}) (width 0.2) (layer "B.Cu") (net "OTHER"))`;
  const size = shape === "oval" ? "3.2 1.6" : "1.6 1.6";
  const board = `(kicad_pcb (version 20260101) ${fp("P1", 10, shape, size)} ${fp("P2", 20, shape, size)} ${item})`;
  return planMoves(
    board,
    () => false,
    [
      { ref: "P1", to: [20, 10, 0] },
      { ref: "P2", to: [10, 10, 0] },
    ],
    null,
    [],
  );
}
for (const shape of ["circle", "oval", "rect"])
  for (const via of [false, true]) {
    test(`${shape} ${via ? "via" : "track"} at 0.224 mm survives identical-footprint swap`, () => {
      expect(swap(shape, 0.224, via).led.cut_nets).not.toContain("OTHER");
    });
    test(`${shape} ${via ? "via" : "track"} at 0.15 mm is cut`, () => {
      expect(swap(shape, 0.15, via).led.landing_removed_nets).toContain("OTHER");
    });
  }

import {
  copperGap,
  padShapes,
  itemShapes,
  itemGap,
  moveRoutedItems,
} from "../src/edit/move-geometry";
import { parseSexpr } from "../src/sexpr";
import { moveClearance } from "../src/edit/move-clearance";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("fully rounded square and oval cores do not contain distant copper", () => {
  for (const size of ["1.6 1.6", "3.2 1.6"]) {
    const raw = parseSexpr(
      fp("P", 0, "roundrect", size).replace("(drill 0.6)", "(drill 0.6) (roundrect_rratio 0.5)"),
    );
    const pad = padShapes(raw, "P", 0, 0, 0)[0]!;
    expect(copperGap(pad.shape!, { points: [[30, 30]], radius: 0.1, error: 0 })).toBeGreaterThan(
      30,
    );
  }
});
test("rotated rectangular pad uses rotated edges", () => {
  const raw = parseSexpr(fp("P", 0, "rect", "4 1").replace("(at 0 0)", "(at 0 0 45)"));
  const pad = padShapes(raw, "P", 0, 0, 0)[0]!;
  expect(copperGap(pad.shape!, { points: [[2, 2]], radius: 0.1, error: 0 })).toBeGreaterThan(2);
});
test("curved track follows its sweep rather than two chords", () => {
  const arc = moveRoutedItems(
    '(kicad_pcb (arc (start -1 0) (mid 0 1) (end 1 0) (width 0.2) (layer "F.Cu") (net "A")))',
  )[0]!;
  const via = moveRoutedItems(
    '(kicad_pcb (via (at 0 1.324) (size 0.2) (layers "F.Cu" "B.Cu") (net "B")))',
  )[0]!;
  expect(itemGap(arc, via)).toBeCloseTo(0.124, 5);
});
test("blind via only occupies declared copper span", () => {
  const items = moveRoutedItems(
    '(kicad_pcb (layers (0 "F.Cu" signal) (2 "In1.Cu" signal) (31 "B.Cu" signal)) (via blind (at 1 1) (size 0.5) (layers "In1.Cu" "B.Cu") (net "B")))',
  );
  expect([...items[0]!.layers]).toEqual(["In1.Cu", "B.Cu"]);
});
test("project netclass clearance and custom-rule deferral are explicit", () => {
  const dir = mkdtempSync(join(tmpdir(), "move-clearance-"));
  try {
    writeFileSync(
      join(dir, "board.kicad_pro"),
      JSON.stringify({
        net_settings: {
          classes: [
            { name: "Default", clearance: 0.1 },
            { name: "Wide", clearance: 0.35 },
          ],
          netclass_patterns: [{ pattern: "H*", netclass: "Wide" }],
        },
        board: { design_settings: { rules: { min_clearance: 0.15 } } },
      }),
    );
    expect(moveClearance(dir, "board").clearance("LOW", "H1")).toBe(0.35);
    expect(moveClearance(dir, "board").clearance("LOW", "OTHER")).toBe(0.15);
    writeFileSync(
      join(dir, "board.kicad_dru"),
      '(version 1) (rule "custom" (constraint clearance (min 0.3mm)))',
    );
    const resolved = moveClearance(dir, "board");
    expect(resolved.clearance("LOW", "OTHER")).toBe(-Infinity);
    expect(resolved.clearance.notice).toContain("native KiCad DRC");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real cut explains pad, measured gap and pair-partner handling", () => {
  const r = swap("circle", 0.15);
  expect(r.led.cut_reasons?.join("\n")).toMatch(
    /OTHER: cut segment.*pad P1.1.*edge gap 0.15 mm, clearance 0.2 mm/,
  );
});
test("incomplete net class inherits Default; composite assignments defer to native", () => {
  const dir = mkdtempSync(join(tmpdir(), "move-classes-"));
  try {
    const pro = {
      net_settings: {
        classes: [
          { name: "Default", clearance: 0.1 },
          { name: "WidthOnly", track_width: 0.3 },
        ],
        netclass_assignments: { A: ["WidthOnly"] },
      },
    };
    writeFileSync(join(dir, "b.kicad_pro"), JSON.stringify(pro));
    expect(moveClearance(dir, "b").clearance("A", "B")).toBe(0.1);
    pro.net_settings.netclass_assignments.A.push("Default");
    writeFileSync(join(dir, "b.kicad_pro"), JSON.stringify(pro));
    expect(moveClearance(dir, "b").clearance("A", "B")).toBe(-Infinity);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("carried copper removed for a pad conflict cannot cut a stationary track", () => {
  const board = `(kicad_pcb (version 20260101) ${fp("A", 0, "circle")} ${fp("Q", 21, "circle", "0.2 0.2")}
    (segment (start 0 10) (end 2 10) (width 0.2) (layer "F.Cu") (net "A"))
    (segment (start 21.3 10.3) (end 21.5 10.3) (width 0.2) (layer "F.Cu") (net "B")))`;
  const r = planMoves(board, () => false, [{ ref: "A", to: [20, 10, 0], carry: [] }], null, []);
  expect(r.led.cut_nets).toContain("A");
  expect(r.led.cut_nets).not.toContain("B");
  expect(r.led.copper_moved).toBe(0);
});
test("pair partner is explained and kept when pair copper preservation is requested", () => {
  const board = `(kicad_pcb (version 20260101) ${fp("A", 0, "circle")}
    (segment (start 20 10) (end 22 10) (width 0.2) (layer "F.Cu") (net "P"))
    (segment (start 30 10) (end 32 10) (width 0.2) (layer "F.Cu") (net "N")))`;
  const r = planMoves(
    board,
    () => false,
    [{ ref: "A", to: [20, 10, 0] }],
    null,
    [["P", "N"]],
    true,
  );
  expect(r.led.cut_reasons?.join("\n")).toContain("existing partner copper is kept");
  expect(r.text).toContain('(net "N")');
});
