import { test, expect } from "bun:test";
import { manufacturerDrawing, centreDrawing, drawingURL } from "../src/manufacturer-drawing";
import { reelOptions, sameDrawingSize } from "../src/reel-variants";
import { registration, registerPads } from "../src/pad-registration";
import { readSavedBoardModels } from "../src/mechanical";
import { catalogAsset } from "../src/part-discovery";
import { alignCandidates, alignmentKey } from "../src/model-alignment";

const fp = readSavedBoardModels(
  '(kicad_pcb(footprint "Vendor:SMD,8x6mm"(layer "F.Cu")(at 10 10)(property "Reference" "L2")))',
  true,
)[0]!;
const code = "C987654321",
  mpn = "EXAMPLE-123";
const row = { componentCode: code, componentModelEn: mpn, componentBrandEn: "Traco Power" };
test("manufacturer identity, dimensions and download path must agree", async () => {
  const page =
    '<h1>EXAMPLE-123</h1><a href="/product-assets-field/accessory/42/3d-drawing">' +
    ["Length", "Width", "Height"]
      .map((k, i) => "<th>" + k + "</th><td>" + [8, 6, 3][i] + " mm</td>")
      .join("");
  const link = '<a href="/media/987/download?attachment" title="example_123_3d_drawing.stp">';
  const find = (text: string) =>
    manufacturerDrawing(code, mpn, [row], async (url) =>
      url.endsWith("3d-drawing") ? text : page,
    );
  expect(await find(link)).toEqual({
    url: "https://www.tracopower.com/media/987/download?attachment",
    registration: [8, 6, 3],
  });
  for (const bad of [
    link.replace("123", "234"),
    link.replace("/media", "//untrusted.invalid/media"),
    link + link.replace("987", "444"),
  ])
    expect(await find(bad)).toBeUndefined();
  expect(drawingURL("https://www.tracopower.com.invalid/media/987/download?attachment")).toBe(
    false,
  );
  expect(
    await manufacturerDrawing(code, mpn, [row, row], async () => {
      throw Error("unexpected fetch");
    }),
  ).toBeUndefined();
  const node = {
    name: "P1",
    vertices: 12,
    origin: { x: 0, y: 0, z: 0 },
    bounds: { minX: -4, maxX: 4, minY: -3, maxY: 0, minZ: -3, maxZ: 3 },
  };
  expect(centreDrawing(fp, [8, 6, 3], node)?.tiltX).toBe(-90);
  expect(
    centreDrawing(fp, [8, 6, 3], { ...node, bounds: { ...node.bounds, maxZ: 100 } }),
  ).toBeUndefined();
  expect(centreDrawing(fp, [6, 8, 3], node)).toBeUndefined();
});
test("only a matching manufacturer, package and model size qualify for alternate reel search", () => {
  const a = { ...row, componentModelEn: "SAMPLE-RL", componentSpecificationEn: "QFN-24(4x5)" };
  const b = {
    ...a,
    componentModelEn: "SAMPLE-R2",
    componentCode: "C998877",
    componentSpecificationEn: "QFN-24_5x4mm",
  };
  expect(
    reelOptions(
      [
        a,
        b,
        { ...b, componentBrandEn: "other" },
        { ...b, componentSpecificationEn: "QFN-16(4x5)" },
        { ...b, componentModelEn: "SAMPLEX-R2" },
      ],
      code,
      a.componentModelEn,
      "SAMPLE",
    ),
  ).toEqual([b]);
  const shape = [
    "SVGNODE~" +
      JSON.stringify({ attrs: { c_etype: "outline3D", title: "QFN-24_L4.0-W5.0-H1.1" } }),
  ];
  expect(sameDrawingSize(shape, b.componentSpecificationEn)).toBe(true);
  expect(sameDrawingSize(shape, "QFN-24(5x5)")).toBe(false);
});
test("translated description requires a matching catalog row and numbered pads", async () => {
  const detail = {
    result: {
      dataStr: {
        head: { c_para: { "Manufacturer Part": "Translated name", "Supplier Part": code } },
      },
      packageDetail: {
        dataStr: {
          shape: [
            "PAD~RECT~10~10~1~1~1~~1~0",
            "PAD~RECT~14~10~1~1~1~~2~0",
            "SVGNODE~" +
              JSON.stringify({
                attrs: {
                  c_etype: "outline3D",
                  uuid: "a".repeat(32),
                  c_origin: "10,10",
                  c_rotation: "0,0,0",
                  z: 0,
                },
              }),
          ],
        },
      },
    },
  };
  const fetch = async (url: string) =>
    Response.json(
      url.includes("easyeda.com")
        ? detail
        : { data: { componentPageInfo: { list: [{ ...row, componentModelEn: "Example part" }] } } },
    );
  expect((await catalogAsset(code, "Example part", { fetch }))?.registration?.pads.length).toBe(2);
  expect(await catalogAsset(code, "Different part", { fetch })).toBeUndefined();
  expect(await catalogAsset(code, mpn, { fetch })).toBeUndefined();
});
test("translated global origin preserves relative spacing and fails on an outlier", () => {
  const attrs = { c_origin: "0,0", c_rotation: "0,0,0", z: 0 };
  const parts = ["PAD~RECT~4010~3000~1~1~1~~1~0", "PAD~RECT~4020~3000~1~1~1~~2~0"];
  const reg = registration(parts, attrs)!;
  expect(reg.pads[0]!.x).toBeCloseTo(-1.27);
  expect(registration([...parts, "PAD~RECT~8000~3000~1~1~1~~3~0"], attrs)).toBeUndefined();
  expect(registerPads(fp, reg)).toBeUndefined();
});
test("initial preview skips cold probes and alignment cache keys include the local geometry", async () => {
  const cli = { path: "must-not-run", version: "1" };
  const candidate = {
    index: 0,
    file: "b".repeat(64) + ".step",
    provider: "Example",
    url: "",
    id: "example",
  };
  expect((await alignCandidates(cli, [fp], [candidate], undefined, true)).size).toBe(0);
  expect(alignmentKey(cli, fp, candidate)).not.toBe(
    alignmentKey(cli, { ...fp, side: "bottom" }, candidate),
  );
  expect(alignmentKey(cli, fp, candidate)).not.toBe(
    alignmentKey({ ...cli, version: "2" }, fp, candidate),
  );
  expect(alignmentKey(cli, fp, { ...candidate, file: "user.step" })).toBeUndefined();
});
