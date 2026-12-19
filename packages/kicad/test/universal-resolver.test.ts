import { illustration } from "../src/library-illustration";
import { envelope } from "../src/footprint-envelope";
import { parseSexpr, children } from "../src/board-features";
import { test, expect } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSavedBoardModels } from "../src/mechanical";
import { assemblyPreview } from "../src/assembly-preview";
import {
  registration,
  registerPads,
  measuredRegistration,
  validated,
} from "../src/pad-registration";
import { preparePartModels } from "../src/part-catalog";
import { libraryModel } from "../src/library-resolver";
const pads =
  '(pad "A1" smd rect(at 1 2)(size .4 .5))(pad "B2" smd rect(at 1 4.54)(size .4 .5))(pad "B3" smd rect(at -1.54 4.54)(size .4 .5))';
const pcb =
  '(kicad_pcb(footprint "Synthetic:Outline"(layer "F.Cu")(at 10 18 90)(property "Reference" "U2")' +
  pads +
  "))";
const parse = (s = pcb) => readSavedBoardModels(s, true)[0]!;
const layout = registration(
  ["PAD~RECT~20~30~1~1~1~~A1~0", "PAD~RECT~30~30~1~1~1~~B2~0", "PAD~RECT~30~40~1~1~1~~B3~0"],
  { c_origin: "20,30", c_rotation: "0,0,0", z: 0 },
)!;
test("align asymmetric pads once without reapplying board rotation", () => {
  const fp = parse();
  expect(registerPads(fp, layout)).toEqual({ dx: 1, dy: 2, angle: 90 });
  const node = {
    name: "U2",
    origin: { x: 0, y: 0, z: 0 },
    vertices: 3,
    bounds: { minX: 0, minY: 0, minZ: -0.1, maxX: 2.54, maxY: 2.54, maxZ: 0.8 },
    triangles: new Float64Array([0, 0, -0.1, 2.54, 0, -0.1, 2.54, 2.54, -0.1]),
  };
  expect(measuredRegistration(fp, layout, node)).toEqual([1, -2, 0.1, 90]);
  expect(
    measuredRegistration(fp, layout, { ...node, triangles: new Float64Array([0, 0, -0.1]) }),
  ).toBeUndefined();
  for (const s of [
    pcb.replace("B3", "A1"),
    pcb.replace("-1.54", "3.54"),
    pcb.replace("4.54", "4.8"),
    pcb.replace("smd", "thru_hole"),
    pcb.replace("F.Cu", "B.Cu"),
    pcb.replace("(layer", "(attr dnp)(layer"),
  ])
    expect(registerPads(parse(s), layout)).toBeUndefined();
  expect(validated({ ...layout, angle: 45 })).toBeUndefined();
  expect(validated({ ...layout, bottom: Infinity })).toBeUndefined();
  expect(validated({ ...layout, pads: [null, null] })).toBeUndefined();
});
test("envelopes require an actual gap and preserve custom and excluded parts", () => {
  const warning = ["U2: no 3D model is assigned; add the exact part model."];
  const a = assemblyPreview(pcb, warning);
  expect(a.assemblies[0]).toMatchObject({ label: "U2", x: 10, y: 18, angle: 90 });
  expect(a.assemblies[0]?.shapes[0]?.name).toBe("Estimated body");
  expect(assemblyPreview(pcb).assemblies).toHaveLength(0);
  expect(assemblyPreview(pcb, warning, new Set(["U2"])).assemblies).toHaveLength(0);
  for (const s of [
    pcb.replace("F.Cu", "B.Cu"),
    pcb.replace("(layer", "(attr dnp)(layer"),
    pcb.replace("(layer", '(model "user.step")(layer'),
    pcb.replace(pads, ""),
    pcb.replace("Synthetic:Outline", "TestPoint:TestPoint_Pad_D1.5mm"),
  ])
    expect(assemblyPreview(s, warning).assemblies).toHaveLength(0);
  const fab = pcb.replace(
    pads,
    '(fp_rect(start -2 -3)(end 2 3)(layer "F.Fab"))(property "Height" "3mm")',
  );
  expect(assemblyPreview(fab, warning).assemblies[0]?.shapes[0]).toMatchObject({
    width: 4,
    depth: 6,
    height: 3,
  });
});
test("installed library recovery checks pad layout and transform", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cad-test-"));
  try {
    const root = join(dir, "3dmodels");
    await mkdir(join(dir, "footprints", "Synthetic.pretty"), { recursive: true });
    await mkdir(join(root, "Synthetic.3dshapes"), { recursive: true });
    const path = join(root, "Synthetic.3dshapes", "Outline.step");
    await writeFile(path, "fixture");
    await writeFile(
      join(dir, "footprints", "Synthetic.pretty", "Outline.kicad_mod"),
      '(footprint "Outline"' +
        pads +
        '(model "${KICAD9_3DMODEL_DIR}/Synthetic.3dshapes/Outline.step"(offset(xyz 1 2 0))))',
    );
    expect(await libraryModel(parse(), [root])).toMatchObject({
      path,
      placement: [1, 2, 0, 0],
      kind: "Family",
    });
    for (const s of [
      pcb.replace("1 2", "1 9"),
      pcb.replace("Outline", "../Outline"),
      pcb.replace("B3", "A1"),
    ])
      expect(await libraryModel(parse(s), [root])).toBeUndefined();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
test("catalog refusal pauses repeated transfers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cad-test-"));
  try {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response("", { status: 429 });
    };
    const run = () =>
      preparePartModels([{ ...parse(), lcsc: "C1234567" }], dir, { fetch }, () => false);
    expect((await run()).pending).toBe(1);
    expect((await run()).warnings.join(" ")).toContain("catalog paused");
    expect(calls).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("estimated contacts use pad rotation relative to the footprint", () => {
  for (const [degrees, width] of [
    [0, 0.4],
    [90, 0.32],
    [180, 0.4],
  ] as const) {
    const fp = children(
      parseSexpr(pcb.replace("1 2)", "1 2 " + degrees + ")"))[0]!,
      "footprint",
    )[0]!;
    expect(envelope(fp).find((s) => s.name === "Contact")?.width).toBeCloseTo(width);
  }
});

test("padless descriptions get only illustrative CAD, constrained by pitch and mounting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "example-"));
  try {
    const root = join(dir, "3dmodels");
    const lib = "Capacitor_THT";
    const name = "C_Disc_D7mm_W3mm_P7.50mm";
    await mkdir(join(root, lib + ".3dshapes"), { recursive: true });
    const folder = join(dir, "footprints", lib + ".pretty");
    await mkdir(folder, { recursive: true });
    await writeFile(join(root, lib + ".3dshapes", name + ".step"), "fixture");
    await writeFile(
      join(folder, name + ".kicad_mod"),
      '(footprint "' +
        name +
        '"(pad "1" thru_hole circle(at 0 0)(size 1 1))(pad "2" thru_hole circle(at 7.5 0)(size 1 1))(model "${KICAD9_3DMODEL_DIR}/' +
        lib +
        ".3dshapes/" +
        name +
        '.step"))',
    );
    const fp = {
      ...parse(),
      alignmentPads: [],
      footprint: "Generic:Through hole",
      lcsc: "C1234567",
      value: "Ceramic capacitor THT 7.5mm",
    };
    expect(await illustration(fp, [root])).toMatchObject({
      kind: "Illustration",
      placement: [-3.75, 0, 0, 0],
    });
    for (const override of [
      { dnp: true },
      { value: "ceramic capacitor THT 6mm" },
      { value: "Unknown" },
      { alignmentPads: parse().alignmentPads! },
      { excludeBom: true },
    ]) {
      expect(await illustration({ ...fp, ...override }, [root])).toBeUndefined();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("flat lead edges can cross pad centres while the corners lie outside", () => {
  const fp = parse(
    pcb.replace(pads, '(pad "1" smd rect(at -2 0)(size 1 1))(pad "2" smd rect(at 2 0)(size 1 1))'),
  );
  const source = {
    pads: [
      { id: "1", x: -2, y: 0, drilled: false },
      { id: "2", x: 2, y: 0, drilled: false },
    ],
    bottom: 0,
    angle: 0,
  };
  const node = {
    name: "U2",
    origin: { x: 0, y: 0, z: 0 },
    vertices: 6,
    bounds: { minX: -2, maxX: 2, minY: -2, maxY: 2, minZ: 0, maxZ: 1 },
    triangles: new Float64Array([-2, -2, 0, -2, 2, 0, -1, 0, 1, 2, -2, 0, 2, 2, 0, 1, 0, 1]),
  };
  expect(measuredRegistration(fp, source, node)).toBeDefined();
  expect(
    measuredRegistration(fp, source, { ...node, triangles: node.triangles.slice(0, 9) }),
  ).toBeUndefined();
});

test("padless tactile examples require all dimensions before trying an unspecified mount", async () => {
  const dir = await mkdtemp(join(tmpdir(), "example-"));
  try {
    const root = join(dir, "3dmodels");
    const lib = "Button_Switch_THT";
    const name = "SW_PUSH_8mm_H5.5mm";
    await mkdir(join(root, lib + ".3dshapes"), { recursive: true });
    const folder = join(dir, "footprints", lib + ".pretty");
    await mkdir(folder, { recursive: true });
    await writeFile(join(root, lib + ".3dshapes", name + ".step"), "fixture");
    await writeFile(
      join(folder, name + ".kicad_mod"),
      '(footprint "' +
        name +
        '"(pad "1" thru_hole circle(at 0 0)(size 1 1))(pad "2" thru_hole circle(at 7.5 0)(size 1 1))(model "${KICAD9_3DMODEL_DIR}/' +
        lib +
        ".3dshapes/" +
        name +
        '.step"))',
    );
    const fp = {
      ...parse(),
      alignmentPads: [],
      footprint: "Generic:8*8*5.5",
      lcsc: "C1234567",
      value: "Tactile switch",
    };
    expect(await illustration(fp, [root])).toMatchObject({
      kind: "Illustration",
      placement: [-3.75, 0, 0, 0],
    });
    for (const override of [
      { dnp: true },
      { value: "SMD tactile switch" },
      { value: "right angle tactile switch" },
      { footprint: "Generic:8*8" },
      { footprint: "Generic:8*8*5.7" },
      { footprint: "Generic:8*8*5.5-4P" },
      { value: "Unknown" },
      { alignmentPads: parse().alignmentPads! },
      { excludeBom: true },
    ]) {
      expect(await illustration({ ...fp, ...override }, [root])).toBeUndefined();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
