import { test, expect } from "bun:test";
import { Document, WebIO } from "@gltf-transform/core";
import {
  assemblySourcingHints,
  assemblyPreview,
  assemblyGlb,
  assemblySvg,
} from "../src/assembly-preview";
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

test("switch estimates respect native export results, placement and component visibility", async () => {
  const stock = "Button_Switch_Keyboard:SW_Cherry_MX_1.00u_PCB";
  const path =
    "$" + "{KICAD9_3DMODEL_DIR}/Button_Switch_Keyboard.3dshapes/SW_Cherry_MX_1.00u_PCB.step";
  const source = `(kicad_pcb (footprint "${stock}" (layer "F.Cu") (at 12.54 4.92)
    (property "Reference" "SW1") (model "${path}" (offset (xyz 0 0 0)))))`;
  const warning = ["Could not add 3D model for SW1."];
  expect(assemblyPreview(source).assemblies).toHaveLength(0);
  const p = assemblyPreview(source, warning);
  expect(p.assemblies).toHaveLength(1);
  expect(p.assemblies[0]?.shapes.find((x) => x.name === "Stem")).toMatchObject({
    x: -2.54,
    y: 5.08,
  });
  expect(assemblySourcingHints(source)).toEqual([]);
  for (const alt of [
    source.replace("F.Cu", "B.Cu"),
    source.replace(path, "my.step"),
    source.replace("(offset", "(hide yes)(offset"),
    source.replace("0 0 0", "1 0 0"),
    source.replace("(model", "(attr dnp)(model"),
    source.replace("SW1", "SW2"),
  ])
    expect(assemblyPreview(alt, warning).assemblies).toHaveLength(0);
  const usb = board(
    '(footprint "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12" (at 15 4 180) (property "Reference" "J1") (layer "F.Cu"))',
  );
  expect(usb.assemblies[0]).toMatchObject({ angle: 180, label: "J1" });
  expect(usb.assemblies[0]?.shapes.some((x) => x.name === "Tongue")).toBe(true);
  const tact = board(
    '(footprint "Button_Switch_SMD:SW_Push_1P1T_XKB_TS-1187A" (at 1 1) (property "Reference" "SW2") (layer "F.Cu"))',
  );
  expect(tact.assemblies[0]?.shapes.some((x) => x.name === "Button")).toBe(true);
});

test("offset driver labels locate the speaker independently of its wire terminals", () => {
  const driver = { kind: "accessory", name: "28 mm 8 ohm 2 W speaker with leads", qty: 1, ref: "LS2" };
  const pad = '(footprint "Connector_Wire:SolderWire-1x02" (at 8 5)(layer "F.Cu")' +
    '(property "Reference" "LS2")(property "Value" "28mm 8R 2W wired"))';
  const label = '(gr_text "LS2    28 mm    8R" (at 40 36)(layer "F.SilkS"))';
  const rim = '(gr_circle(center 40 20)(end 54 20)(layer "F.SilkS"))';
  const preview = (s: string) => assemblyPreview("(kicad_pcb " + s + ")", [], undefined, [driver]);
  const spaced = label.replace("LS2    28 mm    8R", "L S 2 / 8 R / 2 W").replace("40 36", "40 38.7");
  const artwork = rim.replace("40 20", "90 20").replace("54 20", "104 20");
  expect(preview(pad + spaced + rim + artwork).assemblies[0]).toMatchObject({ x: 40, y: 20 });
  expect(preview(pad + spaced.replace("8 R", "4 R") + rim).assemblies).toHaveLength(0);
  expect(preview(pad + spaced.replace("2 W", "3 W") + rim).assemblies).toHaveLength(0);
  const scene = preview(pad + label + rim);
  expect(scene.assemblies).toHaveLength(1);
  expect(scene.assemblies[0]).toMatchObject({ label: "Speaker (LS2)", x: 40, y: 20 });
  expect(scene.warnings.join(" ")).toContain("Speaker placement inferred for LS2");
  expect(scene.warnings.join(" ")).not.toContain("placement missing");
  expect(board(pad + label + rim).assemblies).toHaveLength(1);
  expect(preview(label + rim).assemblies).toHaveLength(1);
  for (const s of [pad, pad + label, pad + rim, pad + label + rim + rim,
    pad + label + rim.replace("F.SilkS", "Edge.Cuts"), pad + label.replace("36", "80") + rim,
    pad + label.replace("LS2", "LS3") + rim, pad + label + rim.replace("54", "53"),
    pad.replace("28mm", "40mm") + label + rim, pad.replace("(at", '(model "custom.step")(at') + label + rim,
    pad.replace("(at", "(attr dnp)(at") + label + rim]) {
    expect(preview(s).assemblies).toHaveLength(0);
    expect(preview(s).warnings.join(" ")).toContain("Speaker placement missing");
  }
});

test("one matching speaker and one unlabelled silk grille yield a reference driver", () => {
  const driver = { kind: "accessory", name: "28 mm 8 ohm 2 W speaker with leads", qty: 1, ref: "LS1" };
  const grille = (x: number) => `(gr_circle(center ${x} 20)(end ${x+14.5} 20)(layer "F.SilkS"))` +
    [-8,-4,0,4,8].map(dx => `(gr_line(start ${x+dx} 12)(end ${x+dx} 28)(layer "F.SilkS"))`).join("");
  const preview = (s: string, accessory = driver) => assemblyPreview(`(kicad_pcb ${s})`, [], undefined, [accessory]);
  expect(preview(grille(50)).assemblies[0]).toMatchObject({ label: "Speaker LS1", reference: true, x: 50, y: 20 });
  expect(board(grille(50)).assemblies).toHaveLength(0);
  for (const s of ["", seat, grille(50)+grille(90), grille(50).replaceAll("F.SilkS","B.SilkS")]) {
    expect(preview(s).assemblies).toHaveLength(0);
    expect(preview(s).warnings.join(" ")).toContain("Speaker placement missing for LS1");
  }
  expect(preview(grille(50), {...driver, qty: 2}).assemblies).toHaveLength(0);
  expect(preview(grille(50), {...driver, name: "40 mm speaker"}).assemblies).toHaveLength(0);
});

test("a speaker overlay preserves the native model roots and their independent transforms", async () => {
  const doc = new Document(), io = new WebIO();
  const parent = doc.createNode().setTranslation([.01,0,0]);
  const module = doc.createNode("J1_MODULE").setTranslation([.02,0,0]);
  parent.addChild(module);
  doc.createScene().addChild(parent);
  const preview = assemblyPreview(`(kicad_pcb ${left + right + seat + legend})`, [], new Set(["J1_MODULE", "J1_HEADER", "J2_HEADER"]));
  const bytes = await assemblyGlb(await io.writeBinary(doc), preview);
  const roots = measureGlb(bytes).roots;
  expect(roots.find(n => n.name === "J1_MODULE")?.origin.x).toBeCloseTo(30);
  expect(roots.find(n => n.name === "Approximate Speaker")?.origin.x).toBeCloseTo(72);
  const nodes = (await io.readBinary(bytes)).getRoot().listNodes();
  expect(nodes.find(n => n.getName() === "J1_MODULE")?.getExtras()["fabplaneMate"]).toBe("J2");
});
