import { test, expect } from "bun:test";
import { Document, WebIO } from "@gltf-transform/core";
import { assemblySourcingHints, assemblyPreview, assemblyGlb, assemblySvg } from "../src/assembly-preview";
import { measureGlb } from "../src/mechanical";

function socket(ref: string, value: string, pos: string, extras = "") {
  const id = "PinSocket_1x" + (ref === "J3" ? "07" : "24") + "_P2.54mm_Vertical";
  return `(footprint "Connector:${id}" (layer "F.Cu") ${pos}
 (property "Reference" "${ref}") (property "Value" "${value}")
 (model "stock/${id}.step") ${extras})`;
}
const left = socket("J1", "Teensy 4.1 L", "(at 4 6)");
const right = socket("J2", "Teensy 4.1 R", "(transform (translate 19.24 6) (rotate 0))");
const amp = socket("J3", "MAX98357A", "(at 35 12)");
const seat = '(gr_circle (center 72 20)(end 86 20)(layer "F.SilkS"))';
const legend = '(gr_text "8 OHM" (at 72 20)(layer "F.SilkS"))';
const board = (body: string) => assemblyPreview(`(kicad_pcb (general (thickness 1.2)) ${body})`);
const svg = '<svg data-fabplane-coordinate-system="kicad-pcb-mm-v1"></svg>';

test("stock socket models do not hide missing assemblies", async () => {
  const p = board(right + left + amp + seat + legend);
  expect(p.warnings).toHaveLength(3);
  expect(assemblySourcingHints(`(kicad_pcb ${left + right})`)).toEqual(["Teensy 4.1 (J1/J2)"]);
  expect(p.assemblies.flatMap((a) => a.shapes.map((s) => s.name))).toContain("Micro-USB");
  expect(assemblySvg(svg, p)).toContain("assembly-estimates");
  expect(assemblySvg("<svg/>", p)).toBe("<svg/>");
  const doc = new Document(),
    io = new WebIO();
  doc.createScene().addChild(doc.createNode("original"));
  const bytes = await assemblyGlb(await io.writeBinary(doc), p);
  const assembled = await io.readBinary(bytes);
  const detail = assembled.getRoot().listMeshes();
  expect(detail.length).toBeLessThan(90);
  for (const mesh of detail) {
    for (const primitive of mesh.listPrimitives()) {
      const pos = primitive.getAttribute("POSITION")!;
      expect(pos.getCount()).toBeLessThan(65536);
      expect(pos.getArray()!.every(Number.isFinite)).toBe(true);
      expect(
        primitive
          .getIndices()!
          .getArray()!
          .every((i) => i < pos.getCount()),
      ).toBe(true);
    }
  }
  const nodes = assembled
    .getRoot()
    .listNodes()
    .map((n) => n.getName());
  for (const name of [
    "original",
    "microSD",
    "Micro-USB",
    "MAX98357A",
    "Cone",
    "USB contact",
    "Card rail",
    "Dust cap",
    "Slot",
    "Markings",
  ])
    expect(nodes).toContain(name);
  const bounds = measureGlb(bytes).roots.find((r) => r.name === "Approximate Speaker")?.bounds;
  expect(bounds?.minX).toBeCloseTo(58);
  expect(bounds?.minZ).toBeCloseTo(1.2);
});
test("ignore DNP, custom models, bottom sockets, ambiguous pairs and unrelated silk", async () => {
  for (const body of [
    left,
    left + right + right,
    left + right.replace("19.24", "24"),
    amp.replace("F.Cu", "B.Cu"),
    socket("J3", "MAX98357A", "(at 1 2)", "(attr dnp)"),
    socket("J3", "MAX98357A", "(at 1 2)", '(model "custom.step")'),
    seat,
    legend,
    seat + legend.replace("72", "71"),
    seat + legend + '(footprint "Speaker" (at 72 20)(model "speaker.step"))',
  ]) {
    const p = board(body);
    expect(p.assemblies).toHaveLength(0);
    const bytes = new Uint8Array();
    expect(await assemblyGlb(bytes, p)).toBe(bytes);
    expect(assemblySvg(svg, p)).toBe(svg);
  }
  expect(board(left).warnings[0]).toContain("J1");
});
test("rotated pair uses pin 1 origin and clockwise SVG angles", () => {
  const p = board(
    socket("J1", "Teensy 4.1 L", "(at 10 30 90)") +
      socket("J2", "Teensy 4.1 R", "(at 10 14.76 90)"),
  );
  expect(assemblySvg(svg, p)).toContain("translate(10 30) rotate(-90)");
});

test("round speaker footprint respects diameter, custom models and DNP", () => {
  const fp =
    '(footprint "Audio:Speaker_D28mm" (property "Reference" "LS1") (layer "F.Cu") (at 72 20)';
  const p = board(fp + ")" + seat + legend);
  expect(p.assemblies).toHaveLength(1);
  expect(assemblySourcingHints(`(kicad_pcb ${fp + ")" + seat + legend})`)).toEqual([]);
  expect(p.assemblies[0]?.shapes.find((s) => s.name === "Rim")?.width).toBe(28);
  expect(board(fp + '(model "real.step"))' + seat + legend).assemblies).toHaveLength(0);
  expect(board(fp + "(attr dnp))" + seat + legend).assemblies).toHaveLength(0);
});
