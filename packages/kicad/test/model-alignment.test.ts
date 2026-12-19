import { expect, test } from "bun:test";
import { inferPlacement } from "../src/model-alignment";
import { readSavedBoardModels, type GlbRootNode } from "../src/mechanical";
import { vendorArchive, vendorArchives } from "../src/vendor-archives";

function footprint(name: string, pads: number[][], kind = "smd") {
  return readSavedBoardModels(
    `(kicad_pcb(footprint "${name}"(layer "F.Cu")(at 20 15 90)(property "Reference" "U1")${pads.map(([n, x, y]) => `(pad "${n}" ${kind} rect(at ${x} ${y}))`).join("")}))`,
    true,
  )[0]!;
}
function model(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): GlbRootNode {
  return {
    name: "P0",
    origin: { x: 0, y: 0, z: 0 },
    vertices: 24,
    bounds: { minX, minY, minZ, maxX, maxY, maxZ },
  };
}
test("seat a vertical STEP capacitor on horizontal pads without reapplying the board angle", () => {
  const fp = footprint("Capacitor_SMD:C_1210_3225Metric", [
    [1, 0, 2],
    [2, 3, 2],
  ]);
  const node = model(0, 0, -1.25, 2.5, 3.2, 1.25);
  expect(inferPlacement(fp, node, "C123")).toEqual([3.1, -0.75, 1.25, 90]);
  expect(inferPlacement({ ...fp, side: "bottom" }, node, "")).toBeUndefined();
  expect(
    inferPlacement({ ...fp, footprint: "LED_SMD:LED_1210_3225Metric" }, node, ""),
  ).toBeUndefined();
  expect(inferPlacement(fp, model(0, 0, 0, 2, 1.25, 1), "")).toBeUndefined();
});
test("pin tips must register to each paired switch hole", () => {
  const fp = footprint(
    "Button_Switch_THT:SW_PUSH_6mm",
    [
      [1, 0, 0],
      [1, 6.5, 0],
      [2, 0, 4.5],
      [2, 6.5, 4.5],
    ],
    "thru_hole",
  );
  const node = model(-3, -4, -3.5, 3, 4, 4.9);
  node.triangles = new Float64Array([
    -2.25, -3.25, -3.5, -2.25, 3.25, -3.5, 2.25, -3.25, -3.5, 2.25, 3.25, -3.5,
  ]);
  expect(inferPlacement(fp, node, "")).toEqual([3.25, -2.25, 0, 90]);
  node.triangles[0] = -1.85;
  expect(inferPlacement(fp, node, "")).toBeUndefined();
});
test("missing socket leads and pitch errors reject alignment", () => {
  const fp = footprint(
    "Connector_PinSocket_2.54mm:PinSocket_1x03_P2.54mm_Vertical",
    [
      [1, 0, 0],
      [2, 0, 2.54],
      [3, 0, 5.08],
    ],
    "thru_hole",
  );
  const node = model(-3.81, -1.2, -3.2, 3.81, 1.2, 8.5);
  node.triangles = new Float64Array([-2.54, 0, -3.2, 0, 0, -3.2, 2.54, 0, -3.2]);
  expect(inferPlacement(fp, node, "")).toEqual([0, -2.54, 0, 90]);
  node.triangles = node.triangles.slice(0, 6);
  expect(inferPlacement(fp, node, "")).toBeUndefined();
});
test("check numbered rows and USB end before accepting a manufacturer module", () => {
  const pads = Array.from({ length: 14 }, (_, i) => [
    i + 1,
    i < 7 ? 0 : 15.24,
    (i < 7 ? i : 13 - i) * 2.54,
  ]);
  const node = model(-8.75, -11.5, 0, 8.75, 10.5, 4.4);
  const fp = footprint("Module:XIAO", pads);
  expect(inferPlacement(fp, node, "Seeed Studio XIAO RP2040")).toEqual([7.62, -7.62, 0, 0]);
  expect(inferPlacement(fp, node, "XIAO RP2040 Sense")).toBeUndefined();
  fp.alignmentPads![7]!.x += 0.25;
  expect(inferPlacement(fp, node, "XIAO RP2040")).toBeUndefined();
  expect(vendorArchive("Raspberry Pi Pico 2 W")).toBeUndefined();
  expect(
    vendorArchives.every(
      (a) => /^[a-f0-9]{64}$/.test(a.digest) && /^[a-f0-9]{64}$/.test(a.archive),
    ),
  ).toBe(true);
});
