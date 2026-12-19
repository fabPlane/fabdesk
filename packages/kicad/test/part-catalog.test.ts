import { deflateRawSync } from "node:zlib";
import { expect, test, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSavedBoardModels } from "../src/mechanical";
import { matchesDriver, prepareSpeakers } from "../src/wired-speaker";
import { correctT1633, matchPartModel, preparePartModels } from "../src/part-catalog";
import { cachedModel, downloadModel } from "../src/stock-model-cache";
import { rewriteModelPaths, withModelBoard } from "../src/model-board";
import { assemblyPreview } from "../src/assembly-preview";

const folders: string[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "part-models-"));
  folders.push(root);
  return root;
}
afterEach(async () => {
  for (const root of folders.splice(0)) await rm(root, { recursive: true, force: true });
});
const step = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
const digest = createHash("sha256").update(step).digest("hex");
const fixture = {
  commit: "a".repeat(40),
  path: digest,
  pinned: { digest, url: "https://example.invalid/fixed.step" },
};
const stock = "${KICAD9_3DMODEL_DIR}/RF_Module.3dshapes/ESP32-S3-WROOM-1.step";
const board = `(kicad_pcb
(footprint "RF_Module:ESP32-S3-WROOM-1" (layer "F.Cu")(at 2 3 90)
  (property "Reference" "U1")(property "MPN" "ESP32-S3-WROOM-1-N8")(property "LCSC" "C2913198")
  (model "${stock}" (offset (xyz 0 0 0))))
(footprint "Button_Switch_Keyboard:SW_Cherry_MX_1.00u_PCB" (layer "F.Cu")(at 10 20)
  (property "Reference" "SW2")(property "Value" "CPG151101D05")))`;
const match = (s: string) => matchPartModel(readSavedBoardModels(s)[0]!);
test("MPN, ordering code, footprint and default placement must agree", () => {
  expect(match(board)?.kind).toBe("Manufacturer");
  expect(matchPartModel(readSavedBoardModels(board)[1]!)?.kind).toBe("Family");
  for (const bad of [
    board.replace("C2913198", "C123"),
    board.replace("ESP32-S3-WROOM-1-N8", "OTHER"),
    board.replace("F.Cu", "B.Cu"),
    board.replace("(at 2", "(attr dnp)(at 2"),
    board.replace(stock, "https://example.invalid/custom.step"),
    board.replace(stock, "${KIPRJMOD}/local.step"),
    board.replace("0 0 0", "1 0 0"),
    board.replace("(offset", "(hide yes)(offset"),
    board.replace("(offset", "(rotate (xyz 0 0 90))(offset"),
    board.replace("(offset", "(scale (xyz 1 2 1))(offset"),
    board.replace("(model", '(model "case.step")(model'),
    board.replace("RF_Module:ESP32-S3-WROOM-1", "RF_Module:ESP32-S3-WROOM-1U"),
  ])
    expect(match(bad)).toBeUndefined();
});
test("match the Molex hinged microSD by exact footprint and preserve authored models", async () => {
  const socket = '(kicad_pcb (footprint "Connector_Card:microSD_HC_Molex_47219-2001" ' +
    '(layer "F.Cu")(at 94 14 90)(property "Reference" "J2")(property "Value" "microSD") ' +
    '(model "${KICAD9_3DMODEL_DIR}/Connector_Card.3dshapes/microSD_HC_Molex_47219-2001.step")))';
  const fp = readSavedBoardModels(socket)[0]!;
  const entry = matchPartModel(fp)!;
  expect(entry.provider).toBe("EasyEDA");
  expect(entry.placement).toEqual([0, 0, 0, 180]);
  for (const mpn of ["47219-2001", "472192001", "0472192001"]) {
    expect(matchPartModel({ ...fp, mpn, lcsc: "C5468087" })).toBe(entry);
  }
  expect(matchPartModel({ ...fp, mpn: "OTHER" })).toBeUndefined();
  expect(matchPartModel({ ...fp, lcsc: "C123456" })).toBeUndefined();
  expect(match(socket.replaceAll("47219-2001", "47219-2002"))).toBeUndefined();
  expect(match(socket.replace("(model", '(model "local.step")(model'))).toBeUndefined();
  const root = await directory();
  const calls: string[] = [];
  const fetch = async (url: string) => { calls.push(url); return new Response(step); };
  await preparePartModels([fp], root, { fetch }, () => true);
  expect(calls).toHaveLength(0);
  const local = await preparePartModels([fp], root, { fetch, localOnly: true }, () => false);
  expect(local.pending).toBe(1);
  expect(calls).toHaveLength(0);
  const failed = await preparePartModels([fp], root, { fetch }, () => false);
  expect(calls).toEqual([entry.url]);
  expect(failed.variants.size).toBe(0);
  expect(failed.warnings[0]).toContain("J2");
});
test("local preview never downloads and grouped failures leave no pinned geometry", async () => {
  const root = await directory(),
    fps = readSavedBoardModels(board);
  const calls: string[] = [];
  const fetch = async (url: string, opts: { redirect: string }) => {
    calls.push(url);
    expect(opts.redirect).toBe("error");
    return new Response(step);
  };
  const all = [...fps, { ...fps[1]!, ref: "SW3" }];
  const local = await preparePartModels(all, root, { fetch, localOnly: true }, () => false);
  expect(calls).toHaveLength(0);
  expect(local.pending).toBe(2);
  const failed = await preparePartModels(all, root, { fetch }, () => false);
  expect(calls).toHaveLength(2);
  expect(failed.variants.size).toBe(0);
  expect(failed.warnings).toHaveLength(2);
  const withStock = readSavedBoardModels(
    board.replace(
      '(property "Reference" "SW2")',
      '(property "Reference" "SW2")(model "${KICAD9_3DMODEL_DIR}/Button_Switch_Keyboard.3dshapes/SW_Cherry_MX_1.00u_PCB.step")',
    ),
  );
  const available = await preparePartModels([withStock[1]!], root, { fetch }, () => true);
  expect(available.pending).toBe(0);
  expect(calls).toHaveLength(2);
});
test("pinned STEP downloads reject valid STEP with different bytes, reuse verified objects and detect tampering", async () => {
  const root = await directory();
  await expect(
    downloadModel(fixture, root, { fetch: async () => new Response(step + "\n") }),
  ).rejects.toThrow("checksum");
  expect(cachedModel(fixture, root)).toBeNull();
  const path = await downloadModel(fixture, root, { fetch: async () => new Response(step) });
  expect(path).toBeTruthy();
  expect(cachedModel(fixture, root)).toBe(path);
  expect(
    await downloadModel(fixture, root, {
      fetch: async () => {
        throw Error("offline");
      },
    }),
  ).toBe(path);
  await writeFile(path!, "broken");
  expect(cachedModel(fixture, root)).toBeNull();
});
test("only the disposable copy receives matched transforms and unassigned models", async () => {
  const root = await directory(),
    src = join(root, "board.kicad_pcb");
  await writeFile(src, board);
  const variants = new Map([
    [0, { path: "/models/a.step", declared: stock, placement: [-9, -12.75, 0, 0] as const }],
    [1, { path: "/models/b.step", declared: "", placement: [-2.54, -5.08, 0, 0] as const }],
  ]);
  const converted = rewriteModelPaths(board, () => null, variants);
  const [first, second] = readSavedBoardModels(converted);
  expect(first?.models[0]?.offset).toEqual({ x: -9, y: -12.75, z: 0 });
  expect(first?.placement?.rotationDeg).toBe(90);
  expect(second?.models[0]?.declared).toBe("/models/b.step");
  expect(assemblyPreview(board, [], new Set(["SW2"])).assemblies).toHaveLength(0);
  await withModelBoard(
    src,
    () => null,
    async (file) => {
      expect(file).not.toBe(src);
      expect(await readFile(file, "utf8")).toBe(converted);
    },
    async () => variants,
  );
  expect(await readFile(src, "utf8")).toBe(board);
});
test("look up an uncatalogued explicit MPN once, require exact IDs, reuse offline without guessing a placement", async () => {
  const root = await directory();
  const fp = {
    ...readSavedBoardModels(board)[0]!,
    models: [],
    mpn: "OTHER-123",
    lcsc: "",
    footprint: "Test:Unknown",
    value: "Private board label",
  };
  const calls: string[] = [];
  const fetch = async (url: string, opts: { redirect: string; body?: string }) => {
    calls.push(url);
    expect(opts.redirect).toBe("error");
    if (url.startsWith("https://jlcpcb.com/")) {
      expect(JSON.parse(opts.body!).keyword).toBe(fp.mpn);
      return Response.json({
        data: {
          componentPageInfo: {
            list: [
              { componentCode: "C7777", componentModelEn: fp.mpn },
              { componentCode: "C8888", componentModelEn: "OTHER-1234" },
            ],
          },
        },
      });
    }
    if (url.startsWith("https://easyeda.com/"))
      return Response.json({
        result: {
          dataStr: { head: { c_para: { "Supplier Part": "C7777", "Manufacturer Part": fp.mpn } } },
          packageDetail: {
            dataStr: {
              shape: [
                "SVGNODE~" +
                  JSON.stringify({ attrs: { c_etype: "outline3D", uuid: "b".repeat(32) } }),
              ],
            },
          },
        },
      });
    return new Response(step);
  };
  const fps = [fp, { ...fp, ref: "U2" }];
  const run = (localOnly: boolean) =>
    preparePartModels(fps, root, { fetch, localOnly }, () => false);
  expect((await run(true)).pending).toBe(1);
  expect(calls).toHaveLength(0);
  const out = await run(false);
  expect(calls).toHaveLength(3);
  expect(calls[1]).toContain("C7777/");
  expect(out.warnings[0]).toContain("U1, U2: cached EasyEDA");
  expect(out.variants.size).toBe(0);
  expect((await run(true)).warnings).toEqual(out.warnings);
  const digest=out.warnings[0]!.split("#").at(-1)!;
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  const preview=await preparePartModels([{...fp,manualDigest:digest},{...fp,ref:"U2",manualDigest:"0".repeat(64)}],root,{fetch,localOnly:true},()=>false);
  expect([...preview.variants.keys()]).toEqual([0]);
  expect(preview.warnings.join(" ")).toContain("manual STEP preview");
  expect(calls).toHaveLength(3);
});
test("accessory discovery verifies manufacturer repository objects and rejects ambiguous revisions", async () => {
  const root = await directory(),
    accessories = [{ name: "Adafruit 9999 test", ref: "A1" }];
  const blob = createHash("sha1")
    .update("blob " + step.length + "\0")
    .update(step)
    .digest("hex");
  const item = { type: "blob", path: "9999 Board/9999 Board.step", sha: blob };
  let calls = 0;
  const run = (tree: (typeof item)[]) =>
    preparePartModels(
      [],
      root,
      {
        accessories,
        fetch: async (url) => {
          calls++;
          if (url.startsWith("https://api.github.com/"))
            return Response.json({ sha: "b".repeat(40), truncated: false, tree });
          expect(url).toContain("9999%20Board/9999%20Board.step");
          return new Response(step);
        },
      },
      () => false,
    );
  expect((await run([item, item])).warnings[0]).toContain("no unambiguous STEP");
  expect(calls).toBe(1);
  expect((await run([{ ...item, sha: "0".repeat(40) }])).pending).toBe(1);
  expect((await run([item])).warnings[0]).toContain("cached Adafruit STEP");
});
test("module export adds a separate mesh without replacing the seven-pin socket", () => {
  const pcb =
    '(kicad_pcb (footprint "Connector_PinSocket_2.54mm:PinSocket_1x07_P2.54mm_Vertical" (layer "F.Cu")(at 10 5 90)(property "Reference" "J3")(property "Value" "MAX98357A")(model "PinSocket_1x07_P2.54mm_Vertical.step")))';
  const rewritten = rewriteModelPaths(
    pcb,
    () => null,
    new Map([
      [
        0,
        {
          socket: { x: 10, y: 5, rotationDeg: 90 },
          ref: "J3_MODULE",
          path: "/test.step",
          declared: "",
          placement: [-2.54, 1.27, 10.485, 90] as const,
        },
      ],
    ]),
  );
  expect(readSavedBoardModels(rewritten).map((fp) => fp.ref)).toEqual(["J3", "J3_MODULE"]);
  expect(rewritten).toContain("PinSocket_1x07_P2.54mm_Vertical.step");
  const shapes = assemblyPreview(pcb, [], new Set(["J3_MODULE"])).assemblies[0]!.shapes.map(
    (s) => s.name,
  );
  expect(shapes).toContain("Speaker terminals");
  expect(shapes).not.toContain("MAX98357A");
});

test("manufacturer archives reject unpinned bytes and report transfer stages", async () => {
  const root = await directory(),
    events: string[] = [];
  const fp = {
    ...readSavedBoardModels(board)[0]!,
    models: [],
    value: "Raspberry Pi Pico 2",
    mpn: "",
    lcsc: "",
    footprint: "Module:Pi",
  };
  const result = await preparePartModels(
    [fp],
    root,
    {
      reportModel: (ref, part, provider, stage) => events.push(stage ?? "finished"),
      fetch: async (url, options) => {
        expect(url.startsWith("https://pip-assets.raspberrypi.com/")).toBe(true);
        expect(options.redirect).toBe("error");
        return new Response(step);
      },
    },
    () => false,
  );
  expect(result.pending).toBe(1);
  expect(result.variants.size).toBe(0);
  expect(events).toEqual(["Searching", "Downloading", "finished"]);
});

test("find one orderable identifier locally and search only that token", async () => {
  const root = await directory();
  const part = (fields: string) => readSavedBoardModels(
    '(kicad_pcb (footprint "Test:IC" (layer "F.Cu")(at 1 2)(property "Reference" "U1")' + fields + '))', true,
  )[0]!;
  const queries: string[] = [];
  const fetch = async (_url: string, opts: { body?: string }) => {
    queries.push(JSON.parse(opts.body!).keyword);
    return Response.json({ data: { componentPageInfo: { list: [] } } });
  };
  const run = (fields: string, localOnly = false) =>
    preparePartModels([part(fields)], root, { fetch, localOnly }, () => false);
  await run('(property "Value" "TPS62160DSGR")', true);
  for (const fields of [
    '(descr "Private prototype v2, 5V, 0603")',
    '(property "Description" "TPS62160DSGR or MAX31855KASA+")',
    '(property "Value" "https://example.org/MAX31855KASA+")',
    '(property "Value" "PREV")(property "Description" "PIN 12, TP12, VCC")',
    '(property "Value" "LM358DR")(model "custom.step")',
    '(property "Value" "LM358DR")(attr dnp)',
  ]) await run(fields);
  expect(queries).toEqual([]);
  await run('(property "Value" "TPS62160DSGR")');
  await run('(property "Description" "private notes (MAX31855KASA+) sensor")');
  await run('(descr "Audio IC, MPN: XYZ-1234")');
  await run('(property "MPN" "EXPLICIT-123")(property "Value" "TPS62160DSGR")');
  expect(queries).toEqual(["TPS62160DSGR", "MAX31855KASA+", "XYZ-1234", "EXPLICIT-123"]);
});

test("model identity and placement respect the precise package, mount and explicit overrides", () => {
  const fp = { ...readSavedBoardModels(board)[1]!, value: "PLAY" };
  expect(matchPartModel(fp)?.provider).toBe("KiSwitch MX PCB");
  expect(matchPartModel({ ...fp, mpn: "OTHER" })).toBeUndefined();
  expect(matchPartModel({ ...fp, lcsc: "C12345" })).toBeUndefined();
  const usb = { ...fp, footprint: "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12", value: "USB-C" };
  expect(matchPartModel(usb)?.placement).toEqual([0, -1.05, 0, 180]);
  expect(matchPartModel({ ...usb, footprint: "Connector_USB:Other" })).toBeUndefined();
  const amp = { ...fp, footprint: "Package_DFN_QFN:TQFN-16-1EP_3x3mm_P0.5mm_EP1.23x1.23mm",
    description: "Mono MAX98357AETE+ amplifier" };
  expect(matchPartModel({ ...amp, value: "MAX98357AETE+", description: "LM358DR" })).toBeUndefined();
  expect(matchPartModel(amp)?.kind).toBe("Family");
  expect(matchPartModel(amp)?.placement).toEqual([0, 0, 0.01, 90]);
  expect(matchPartModel({ ...amp, mpn: "MAX98357AEWL+T" })).toBeUndefined();
});

test("wire driver requires a unique marked seat, matching specs and verified CAD", async () => {
  const root = await directory();
  const board = '(kicad_pcb (footprint "Connector_Wire:SolderWire-1x02" (layer "F.Cu")(at 6 8 90)' +
    '(property "Reference" "LS2")(property "Value" "28mm 8R 2W wired"))' +
    '(gr_circle(center 38 20)(end 52 20)(layer "F.SilkS"))' +
    '(gr_text "LS2 28mm 8R"(at 38 36)(layer "F.SilkS")))';
  const calls: string[] = [];
  const fetch = async (url: string) => { calls.push(url); return new Response(step); };
  const warnings: string[] = [];
  const variants = new Map();
  const run = (source: string, localOnly = false) =>
    prepareSpeakers(source, readSavedBoardModels(source), variants, root, { localOnly, fetch }, warnings);
  expect(matchesDriver("Speaker with leads, 2 W 8 Ω 28 mm")).toBe(true);
  for (const value of ["28mm 8R 2W", "28mm 8R 2W peak wired", "28mm 8R 2W JST leads",
    "28mm 8R 2W 1W wired", "128mm 8R 2W wired", "28mm 4R 2W wired"]) expect(matchesDriver(value)).toBe(false);
  for (const source of [board.replace("28mm 8R 2W", "28mm 8R 1W"), board.replace("52 20", "51 20"),
    board.replace("(at 6", "(attr dnp)(at 6"), board.replace("(at 6", '(model "custom.step")(at 6'),
    board.replace("(at 6", '(property "MPN" "OTHER")(at 6')]) expect(await run(source)).toBe(0);
  expect(await run(board, true)).toBe(1);
  expect(calls).toHaveLength(0);
  expect(await run(board)).toBe(1);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("CMS-28588N-L152.zip");
  expect(variants.size).toBe(0);
  expect(warnings[0]).toContain("estimated body");
  expect(assemblyPreview(board).assemblies).toHaveLength(1);
  expect(assemblyPreview(board, [], new Set(["LS2"])).assemblies).toHaveLength(0);
});

test("T1633 corrections cannot apply to other STEP files", () => {
  expect(() => correctT1633(Buffer.from(step))).toThrow("Unexpected T1633 model revision");
});

test("archived CAD stays available offline after decompressing the verified STEP", async () => {
  const root = await directory(), data = deflateRawSync(step);
  const zip = { archive: createHash("sha256").update(data).digest("hex"), offset: 0, length: data.length, digest };
  const model = { commit: fixture.commit, path: digest, discovered: { url: fixture.pinned.url, zip } };
  const file = await downloadModel(model, root, { fetch: async () => new Response(data) });
  expect(file).toBeTruthy();
  expect(cachedModel(model, root)).toBe(file);
  expect(cachedModel({ ...model, discovered: { ...model.discovered, zip: { ...zip, digest: "0".repeat(64) } } }, root)).toBeNull();
});
