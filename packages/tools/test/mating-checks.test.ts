import { expect, test } from "bun:test";
import { drawing, inspectMating, matingLines } from "../src/v2/mating-checks";

const target = drawing.parse({
  ref: "P1",
  side: "F.Cu",
  toleranceMm: 0.01,
  pads: [
    { pad: "A", x: 22, y: 30, axisDeg: 90 },
    { pad: "B", x: 20, y: 26, axisDeg: 0 },
    { pad: "C", x: 19, y: 31, axisDeg: 0 },
  ],
});
const pcb = `(kicad_pcb (footprint "part" (layer "F.Cu") (at 20 30 90)
 (property "Reference" "P1")
 (pad "A" smd rect (at 0 2 -90) (size 2 1) (layers "F.Cu"))
 (pad "B" smd oval (at 4 0 90) (size 1 2) (layers "F.Cu"))
 (pad "C" smd roundrect (at -1 -1 180) (size 2 1) (layers "F.Cu"))))`;
const read = (text: string, q = target) => inspectMating(text, [q])[0]!;
test("pad angles are absolute and the long dimension can be either local axis", () => {
  expect(read(pcb).status).toBe("match");
  expect(read(pcb.replace("2 -90", "2 89.95")).status).toBe("match");
  const wrong = read(pcb.replace("2 -90", "2 0"));
  expect(wrong.status).toBe("mismatch");
  expect(wrong.centerFit).toBeUndefined();
  expect(matingLines([wrong]).join(" ")).toContain("long axis 0.000° expected 90°");
  expect(
    read(pcb.replace("2 -90", "2 0"), { ...target, toleranceDeg: 0 }).contacts?.[0]?.errorMm,
  ).toBeCloseTo(0);
});
test("recover a rigid board pose and reject targets requiring reflection or distortion", () => {
  const displaced = pcb.replace(
    "(at 20 30 90)",
    "(transform (translate 3 4) (rotate -45) (scale 1 1))",
  );
  const row = read(displaced);
  expect(row.status).toBe("mismatch");
  expect(row.centerFit?.x).toBeCloseTo(20);
  expect(row.centerFit?.y).toBeCloseTo(30);
  expect(row.centerFit?.rotation).toBeCloseTo(90);
  for (const pads of [
    target.pads.slice(0, 1),
    target.pads.map((p) => ({ ...p, x: 40 - p.x })),
    target.pads.map((p) => ({ ...p, y: p.y * 2 })),
  ]) {
    expect(read(displaced, { ...target, pads }).centerFit).toBeUndefined();
  }
  const back = pcb.replaceAll("F.Cu", "B.Cu");
  expect(read(back).status).toBe("mismatch");
  expect(read(back, { ...target, side: "B.Cu" }).status).toBe("match");
});
test("ambiguous references, axes and missing coordinates stay unknown", () => {
  for (const s of [
    pcb.replace('"C"', '"B"'),
    pcb.replace("rect ", "custom "),
    pcb.replace("2 1)", "2 2)"),
    pcb.replace("2 -90", "2 bad"),
    pcb.replace("at 0", "at NaN"),
  ]) {
    expect(read(s).status).toBe("unknown");
  }
  expect(read(pcb, { ...target, pads: [...target.pads, target.pads[0]!] }).status).toBe("unknown");
});

test("offer a placement only for verified axes and distinguish a proven impossible drawing", () => {
  const shifted = pcb.replace("20 30 90", "10 12 90");
  const row = read(shifted);
  expect(row.placement?.position.x).toBeCloseTo(20);
  expect(matingLines([row]).join(" ")).toContain("pcb_place");
  expect(read(shifted.replace("2 -90", "2 0")).placement).toBeUndefined();
  const reflected = read(shifted, { ...target, pads: target.pads.map(p => ({ ...p, x: 40 - p.x })) });
  expect(reflected.incompatible?.rmsMm).toBeGreaterThan(target.toleranceMm);
  expect(matingLines([reflected]).join(" ")).toContain("No rigid fit");
  expect(read(shifted, { ...target, pads: target.pads.slice(0, 1) }).incompatible).toBeUndefined();
});
