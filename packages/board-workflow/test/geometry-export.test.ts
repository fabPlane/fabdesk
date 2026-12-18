import { test, expect } from "bun:test";
import { boardGeometry } from "../src/geometry-export";
import { polyArea } from "../src/silk/shapes";

const pcb = `(kicad_pcb
 (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal))
 (net 1 "GND")
 (gr_rect (start 0 0) (end 30 30) (layer "Edge.Cuts"))
 (gr_circle (center 5 5) (end 7 5) (layer "Edge.Cuts"))
 (footprint "X" (layer "B.Cu") (transform (translate 10 20) (rotate 90))
   (property "Reference" "U1")
   (fp_rect (start 0 0) (end 4 2) (layer "B.CrtYd"))
   (pad "1" thru_hole oval (at 2 1 90) (size 4 2) (drill oval 2 1 (offset 0.5 0))
     (layers "*.Cu") (net 1) (uuid "pad-1"))
   (pad "2" smd roundrect (at 0 0 45) (size 2 1) (roundrect_rratio 0.2) (layers "B.Cu") (net "1"))
   (pad "" np_thru_hole circle (at 0 0) (size 1 1) (drill 1) (layers "*.Cu")))
 (via blind (at 1 2) (layers "In2.Cu" "F.Cu") (size 1) (drill 0.5) (net 1))
 (segment (start 1 2) (end 4 2) (width 0.4) (layer "F.Cu") (net 1))
 (arc (start 1 0) (mid 0 1) (end -1 0) (width 0.4) (layer "In2.Cu") (net 1))
 (zone (net 1) (layers "F.Cu" "B.Cu")
   (polygon (pts (xy 0 0) (xy 5 0) (xy 5 5) (xy 0 5)))
   (filled_polygon (layer "B.Cu") (pts (xy 1 1) (xy 3 1) (xy 3 3) (xy 1 3)))))`;

type Feature = ReturnType<typeof boardGeometry>["features"][number];
function bounds(f: Feature) {
  const xs = f.geometry.coordinates[0]!.map((p) => p[0]),
    ys = f.geometry.coordinates[0]!.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map((x) =>
    Number(x.toFixed(5)),
  );
}
const area = (f: Feature) => f.geometry.coordinates.reduce((sum, r) => sum + polyArea(r), 0);

test("geometry uses board mm, drill anchors, absolute pad angles, nested cutouts and stack order", () => {
  const g = boardGeometry(pcb);
  expect(g.warnings).toEqual([]);
  const get = (kind: string) => g.features.find((f) => f.properties.kind === kind)!;
  expect(g.type).toBe("FeatureCollection");
  for (const f of g.features)
    for (const ring of f.geometry.coordinates) expect(ring[0]).toEqual(ring.at(-1)!);
  expect(get("outline").geometry.coordinates.length).toBe(2);
  expect(area(get("outline"))).toBeCloseTo(900 - 4 * Math.PI, 1);
  expect(bounds(get("courtyard"))).toEqual([10, 16, 12, 20]);
  expect(bounds(get("pad"))).toEqual([10, 15.5, 12, 19.5]);
  expect(bounds(get("drill"))).toEqual([10.5, 17, 11.5, 19]);
  expect(get("pad").properties).toMatchObject({
    ref: "U1",
    pad: "1",
    net: "GND",
    layers: g.copperLayers,
    uuid: "pad-1",
  });
  expect(get("via").properties.layers).toEqual(["F.Cu", "In1.Cu", "In2.Cu"]);
  expect(g.features.filter((f) => f.properties.kind === "pad")).toHaveLength(2);
  expect(g.features.some((f) => f.properties.plated === false)).toBe(true);
  expect(area(get("segment"))).toBeCloseTo(3 * 0.4 + Math.PI * 0.04, 2);
  expect(area(get("arc"))).toBeCloseTo(Math.PI * 0.44, 2);
  expect(area(get("zoneBoundary"))).toBe(25);
  expect(area(get("zoneFill"))).toBe(4);
  expect(get("zoneFill").properties.layers).toEqual(["B.Cu"]);
});
test("selection unions pads with literal numeric net names and warns for unsupported pads", () => {
  const g = boardGeometry(pcb, { pads: ["U1.1"], nets: ["1"] });
  expect(g.features.map((f) => f.properties.kind)).toEqual(["drill", "pad", "pad"]);
  expect(area(g.features.at(-1)!)).toBeCloseTo(2 - (4 - Math.PI) * 0.04, 2);
  const bad = boardGeometry(pcb.replace("smd roundrect", "smd custom"), { pads: ["U1.2"] });
  expect(bad.features).toHaveLength(0);
  expect(bad.warnings[0]?.source.pad).toBe("2");
});
test("incomplete contours are reported and never become a rectangular estimate", () => {
  const g = boardGeometry('(kicad_pcb (gr_line (start 1 1) (end 4 4) (layer "Edge.Cuts")))');
  expect(g.features).toHaveLength(0);
  expect(g.warnings[0]?.reason).toContain("open contour");
});
test("wildcard zone layers expand against the copper stack", () => {
  const g = boardGeometry(pcb.replace('(layers "F.Cu" "B.Cu")', '(layers "*.Cu")'));
  expect(g.features.find((f) => f.properties.kind === "zoneBoundary")?.properties.layers).toEqual([
    "F.Cu",
    "In1.Cu",
    "In2.Cu",
    "B.Cu",
  ]);
  const fb = boardGeometry(pcb.replace('(layers "F.Cu" "B.Cu")', '(layers "F&B.Cu")'));
  expect(fb.features.find((f) => f.properties.kind === "zoneBoundary")?.properties.layers).toEqual([
    "F.Cu",
    "B.Cu",
  ]);
});
