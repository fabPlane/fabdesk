import { expect, test } from "bun:test";
import { drillProfile, screenDrills } from "../src/release/drill-screen";

const board = (body: string) => `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) ${body})`;
const header = (diameter: number) => `(footprint "Header" (at 10 10 90) (property "Reference" "P3")
  (pad "1" thru_hole oval (at 1 0) (size ${diameter} 2) (drill 0.8) (layers "*.Cu")))`;
const via = (x: number, y: number) => `(via (at ${x} ${y}) (size 0.4) (drill 0.3) (layers "F.Cu" "B.Cu"))`;
const profile = "jlcpcb-2layer-1oz";

test("a rotated header and nearby via independently violate land and drill rules", () => {
  const result = screenDrills(board(header(1.1) + via(10.9, 9)), profile);
  expect(result.failedRules).toEqual(["platedRingMm", "padHoleGapMm"]);
  const gap = result.results.find((r) => r.rule === "padHoleGapMm")!;
  expect(gap.minimumMm).toBeCloseTo(0.35);
  expect(gap.worst[0]).toMatchObject({ id: "P3.1", x: 10, y: 9 });
  expect(screenDrills(board(header(1.16) + via(11, 9)), profile).status).toBe("within_limits");
});

test("separate via spacing, equality and custom limits", () => {
  const text = board(via(0, 0) + via(0.5, 0) + via(1, 0));
  expect(screenDrills(text, profile).failedRules).toEqual([]);
  const custom = { source: "fixture", viaHoleGapMm: 0.21, padHoleGapMm: 0.42, platedRingMm: 0.14, viaRingMm: 0.05 };
  const result = screenDrills(text, custom);
  expect(result.results.find((r) => r.rule === "viaHoleGapMm")?.belowLimit).toBe(2);
  expect(drillProfile.safeParse({ ...custom, source: " " }).success).toBe(false);
  expect(drillProfile.safeParse({ ...custom, viaRingMm: 0 }).success).toBe(false);
});

test("unknown, incompatible and inapplicable limits never pass", () => {
  const text = board(header(1));
  expect(screenDrills(text).status).toBe("unassessed");
  expect(screenDrills(text).results[0]?.belowLimit).toBeNull();
  expect(screenDrills(text, "jlcpcb-multilayer-1oz").status).toBe("profile_mismatch");
  expect(screenDrills(board(""), profile).status).toBe("no_measurements");
  expect(screenDrills(board(header(2).replace("drill 0.8", "drill oval 0.8 1.2")), profile).status).toBe("partial");
});

test("detect via processing even with no supplier and unnetted NPTH in a transformed footprint", () => {
  const text = board(`(footprint "Switch" (transform (translate 4 4) (rotate 90) (scale 1 1))
 (property "Reference" "SW1")
 (pad "A" smd rect (at 1 0) (size 1 1) (layers "F.Cu"))
 (pad "" np_thru_hole circle (at 2 0) (size 1 1) (drill 1) (layers "*.Cu"))) ${via(4, 3)}`);
  expect(screenDrills(text).viaProcess).toMatchObject({ requireFillCap: 1, missingAttributes: 1 });
  expect(screenDrills(text, profile).failedRules).toEqual(["padHoleGapMm"]);
});
