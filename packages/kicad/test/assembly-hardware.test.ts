import { test, expect } from "bun:test";
import { assemblyPreview, assemblySourcingHints } from "../src/assembly-preview";
import { readSavedBoardModels } from "../src/mechanical";
import { rewriteModelPaths } from "../src/model-board";
import { pairedSockets, plugInModels } from "../src/plug-in-models";
import { inferPlacement, indicatorColor } from "../src/model-alignment";

function socket(ref: string, n: number, x: number, y: number, value: string) {
  const pads = Array.from(
    { length: n },
    (_, i) => '(pad "' + (i + 1) + '" thru_hole circle(at 0 ' + i * 2.54 + "))",
  ).join("");
  return (
    '(footprint "Connector_PinSocket_2.54mm:PinSocket_1x' +
    String(n).padStart(2, "0") +
    '_P2.54mm_Vertical"(layer "F.Cu")(at ' +
    x +
    " " +
    y +
    ' 90)(property "Reference" "' +
    ref +
    '")(property "Value" "' +
    value +
    '")' +
    pads +
    ")"
  );
}
const pair = socket("J1", 24, 10, 30, "Teensy 4.1 L") + socket("J2", 24, 10, 14.76, "Teensy 4.1 R");
const amp = socket("J3", 7, 25, 45, "MAX98357A");
const seat =
  '(gr_circle(center 84 20)(end 98.5 20)(layer "F.SilkS"))(gr_text "Speaker"(at 84 20)(layer "F.SilkS"))';
const board = "(kicad_pcb " + pair + amp + seat + ")";
const driver = {
  ref: "LS1",
  kind: "accessory",
  name: "28 mm 8 ohm 2 W speaker with leads",
  qty: 1,
};
test("rotated header pair needs unique and complete rows in alignment", () => {
  const [l, r] = readSavedBoardModels(board, true);
  expect(pairedSockets([l!, r!], l!)).toBe(r!);
  expect(pairedSockets([l!, r!, r!], l!)).toBeUndefined();
  expect(pairedSockets([l!, { ...r!, alignmentPads: [] }], l!)).toBeUndefined();
  expect(
    pairedSockets([l!, { ...r!, placement: { x: 10, y: 15, rotationDeg: 90 } }], l!),
  ).toBeUndefined();
});
test("additional preview nodes leave original sockets in place with no exposed silk labels", async () => {
  const fps = readSavedBoardModels(board, true);
  const variants: import("../src/part-catalog").PartVariants = new Map([
    [
      2,
      {
        provider: "Adafruit",
        kind: "Manufacturer",
        declared: "",
        url: "",
        path: "amp.step",
        socket: fps[2]!.placement!,
        ref: "J3_MODULE",
        placement: [0, 0, 0, 0],
      },
    ],
  ]);
  const result = await plugInModels(
    fps,
    variants,
    "unused",
    {
      localOnly: true,
      fetch: async () => {
        throw Error("unexpected request");
      },
    },
    (name) => name,
    () => true,
  );
  expect(result.pending).toBe(1);
  const copy = rewriteModelPaths(board, () => null, variants);
  expect(readSavedBoardModels(copy).map((p) => p.ref)).toEqual([
    "J1",
    "J2",
    "J3",
    "J3_MODULE",
    "J3_HEADER",
    "J3_TERMINAL",
  ]);
  expect(copy).toContain("(hide yes)");
  expect(copy).toContain("(xyz 0 180 0)");
  expect(copy).toContain("(xyz 12.954 -9.32");
});
test("remove estimates only after mesh confirmation. Keep accessory procurement separate", () => {
  const loaded = new Set([
    "J1_MODULE",
    "J1_HEADER",
    "J2_HEADER",
    "J3_MODULE",
    "J3_HEADER",
    "J3_TERMINAL",
  ]);
  expect(assemblyPreview(board).assemblies).toHaveLength(3);
  const p = assemblyPreview(board, [], loaded, [driver]);
  expect(p.assemblies).toHaveLength(1);
  expect(p.assemblies[0]!.reference).toBe(true);
  expect(p.assemblies[0]!.shapes.filter((s) => s.name === "Mounting ear").map((s) => s.x)).toEqual([
    -16, 16,
  ]);
  expect(p.warnings[0]).toContain("Preview drawing | Candidate");
  expect(assemblySourcingHints(board)).toHaveLength(3);
  loaded.delete("J3_TERMINAL");
  expect(assemblyPreview(board, [], loaded).assemblies).toHaveLength(2);
});
test("ambiguous, incompatible or unspecified drivers retain an explicit estimate", () => {
  for (const list of [
    [],
    [driver, driver],
    [{ ...driver, qty: 2 }],
    [{ ...driver, name: "28 mm 4 ohm 2 W speaker with leads" }],
  ]) {
    const p = assemblyPreview(board, [], new Set(), list);
    expect(p.assemblies.some((a) => a.reference)).toBeFalse();
    expect(p.warnings.some((w) => w.includes("missing for Speaker"))).toBeTrue();
  }
  expect(
    assemblyPreview(board.replace("98.5", "100"), [], new Set(), [driver]).assemblies.some(
      (a) => a.reference,
    ),
  ).toBeFalse();
});
test("only audited LEDs with matched leads can rotate the cathode onto pad one", () => {
  const fp = readSavedBoardModels(
    '(kicad_pcb(footprint "LED_THT:LED_D3.0mm"(layer "F.Cu")(at 5 5 90)(pad "1" thru_hole rect(at 0 0))(pad "2" thru_hole circle(at 2.54 0))))',
    true,
  )[0]!;
  const body = {
    name: "P0",
    origin: { x: 0, y: 0, z: 0 },
    vertices: 24,
    bounds: { minX: -1.95, maxX: 1.54, minY: -1.95, maxY: 1.95, minZ: -7, maxZ: 5.25 },
    triangles: new Float64Array([
      1.02, -0.25, -5, 1.52, 0.25, -5, -1.52, -0.25, -7, -1.02, 0.25, -7,
    ]),
  };
  const digest = "55ebf8356f17fb099e0216625c572f5a45eba87bddc59b096383419225244593";
  expect(inferPlacement(fp, body, "C440403", digest)).toEqual([1.27, -0, 0, 180]);
  expect(indicatorColor("C85161")).toBe("green");
  expect(indicatorColor("C84774")).toBe("red");
  expect(inferPlacement(fp, body, "C85161", digest)).toBeUndefined();
  expect(inferPlacement(fp, body, "C440403", "changed")).toBeUndefined();
  expect(inferPlacement({ ...fp, side: "bottom" }, body, "C440403", digest)).toBeUndefined();
  body.triangles[2] = -8;
  expect(inferPlacement(fp, body, "C440403", digest)).toBeUndefined();
});
