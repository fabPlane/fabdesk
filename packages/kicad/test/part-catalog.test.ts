import { expect, test, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSavedBoardModels } from "../src/mechanical";
import { matchPartModel, preparePartModels } from "../src/part-catalog";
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
