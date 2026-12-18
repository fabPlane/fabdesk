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
  expect(screenDrills(board(header(2).replace("drill 0.8", "drill 0.8 (offset 0.1 0)")), profile).status).toBe("partial");
  expect(screenDrills(board(header(2).replace("drill 0.8", "drill oval 0.8 1.2")), profile).status).toBe("within_limits");
});

test("slotted drills are screened for slot width, annular ring, and capsule hole-to-hole spacing", () => {
  const text = board(`(footprint "USB" (at 10 10) (property "Reference" "J1")
    (pad "SH" thru_hole oval (at 0 0) (size 1.0 1.6) (drill oval 0.5 1.1) (layers "*.Cu"))
    (pad "" np_thru_hole circle (at 1.01 0) (size 0.65 0.65) (drill 0.65) (layers "*.Cu")))`);
  const result = screenDrills(text, profile);
  expect(result.skippedCount).toBe(0);
  expect(result.failedRules).toEqual(["padHoleGapMm"]);
  expect(result.results.find((r) => r.rule === "platedSlotWidthMm")?.minimumMm).toBeCloseTo(0.5);
  expect(result.results.find((r) => r.rule === "padHoleGapMm")?.minimumMm).toBeCloseTo(0.435, 3);
});

test("detect via processing even with no supplier and unnetted NPTH in a transformed footprint", () => {
  const text = board(`(footprint "Switch" (transform (translate 4 4) (rotate 90) (scale 1 1))
 (property "Reference" "SW1")
 (pad "A" smd rect (at 1 0) (size 1 1) (layers "F.Cu"))
 (pad "" np_thru_hole circle (at 2 0) (size 1 1) (drill 1) (layers "*.Cu"))) ${via(4, 3)}`);
  expect(screenDrills(text).viaProcess).toMatchObject({ requireFillCap: 1, missingAttributes: 1 });
  expect(screenDrills(text, profile).failedRules).toEqual(["padHoleGapMm"]);
});

test("through-via drill diameter is independent of ring and spacing limits", () => {
  const text = board(via(0, 0) + via(2, 1).replace("drill 0.3", "drill 0.22") +
    via(4, 2).replace("drill 0.3", "drill 0.24") +
    via(6, 3).replace("(via ", "(via blind ").replace("drill 0.3", "drill 0.1"));
  const measured = screenDrills(text, profile);
  expect(measured.results.find(m => m.rule === "viaDrillMm")).toMatchObject({
    minimumMm: 0.22, limitMm: null, belowLimit: null, worst: [{ x: 2, y: 1 }],
  });
  const custom = { source: "drawing", viaHoleGapMm: 0.2, padHoleGapMm: 0.4,
    platedRingMm: 0.14, viaRingMm: 0.05, viaDrillMm: 0.3 };
  const checked = screenDrills(text, custom);
  expect(checked.failedRules).toEqual(["viaDrillMm"]);
  expect(checked.results.find(m => m.rule === "viaDrillMm")?.belowLimit).toBe(2);
  expect(drillProfile.safeParse({ ...custom, viaDrillMm: 0 }).success).toBe(false);
});

test("partial-stack drill limits are independent and never imply layer-aware spacing coverage", () => {
  const partial = (kind: string, x: number, drill: number) =>
    `(via ${kind} (at ${x} 0) (size 0.45) (drill ${drill}) (layers "F.Cu" "In1.Cu"))`;
  const text = board(via(0, 0) + partial("micro", 1, 0.13) + partial("micro", 2, 0.09) +
    partial("blind", 3, 0.18)).replace('(31 "B.Cu"', '(2 "In1.Cu" signal) (4 "In2.Cu" signal) (31 "B.Cu"');
  const custom = { source: "fabricator", viaHoleGapMm: 0.2, padHoleGapMm: 0.4,
    platedRingMm: 0.14, viaRingMm: 0.05, viaDrillMm: 0.25 };
  const result = screenDrills(text, custom);
  expect(result.status).toBe("partial");
  expect(result.results.find(m => m.rule === "microviaDrillMm")).toMatchObject({
    count: 2, minimumMm: 0.09, limitMm: null, worst: [{ x: 2 }],
  });
  expect(result.results.some(m => m.rule === "viaHoleGapMm")).toBe(false);
  const checked = screenDrills(text, { ...custom, microviaDrillMm: 0.12, blindViaDrillMm: 0.2 });
  expect(checked.failedRules).toEqual(["microviaDrillMm", "blindViaDrillMm"]);
  expect(checked.results.find(m => m.rule === "microviaDrillMm")?.belowLimit).toBe(1);
});
