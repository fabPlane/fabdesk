import { expect, test } from "bun:test";
import { CoreClient } from "./CoreClient";
import { CoreHttpError } from "./CoreClient";
import { sha256Blob } from "./pcb-preview-revision";
import { loadProgressiveBoardModel } from "./progressive-board-model";

test.each([
  ['resolver', '(footprint "Unseen:New")'],
  ['candidate', '(footprint "Connector_Wire:SolderWire-1x02")'],
  ['inferred', '(footprint "IC:QFN" (property "Value" "MAX98357AETE+"))'],
  ['wired speaker', '(gr_text "LS1 28 mm 8R")'],
  ['microSD', '(footprint "Connector_Card:microSD_HC_Molex_47219-2001")'],
  ['LED', '(model "${KICAD9_3DMODEL_DIR}/LED_THT.3dshapes/LED_D5.0mm.step")'],
  ['switch', '(footprint "Button_Switch_Keyboard:SW_Cherry_MX_1.00u_PCB")'],
  ['discovery', '(property "Value" "Adafruit 3006")'],
  ['catalog', '(property "MPN" "ESP32-S3-WROOM-1-N8")'],
  ['socket', '(property "Value" "Teensy 4.1 L")'],
  ['speaker', '(gr_text "8 OHM" (at 2 3))'],
])("a legacy %s preview is refreshed once and reused offline", async (kind, source) => {
  const pcb = new Blob([source!]);
  const hash = await sha256Blob(pcb);
  let glb = new Blob(["old"]);
  const receipt = { contract: "fabplane.board-model-revision.v1", source: "board.kicad_pcb", sourceSha256: hash,
    artifact: "renders/board.glb", artifactSha256: await sha256Blob(glb), generatedAt: new Date().toISOString(), dependencies: "unverified", ledLensVersion: kind === "LED" ? undefined : 1, assemblyPreviewVersion: kind === "resolver" ? 12 : kind === "candidate" ? 11 : kind === "inferred" ? 10 : kind === "wired speaker" ? 9 : kind === "microSD" ? 8 : kind === "discovery" ? 4 : kind === "catalog" ? 3 : kind === "switch" ? 2 : kind === "socket" ? 1 : undefined };
  const client = {
    readFile: async () => JSON.stringify(receipt),
    readFileBlob: async (_id: string, path: string) => path.endsWith(".glb") ? glb : pcb,
  } as unknown as CoreClient;
  let exports = 0;
  const open = () => loadProgressiveBoardModel(client, "p", hash, undefined, async options => {
    expect(options).toEqual({ localModelsOnly: true });
    exports++;
    glb = new Blob(["colored"]);
    receipt.artifactSha256 = await sha256Blob(glb);
    receipt.ledLensVersion = 1;
    receipt.assemblyPreviewVersion = 15;
  }, () => {}, () => false);
  expect(await (await open()).blob.text()).toBe("colored");
  expect(await (await open()).blob.text()).toBe("colored");
  expect(exports).toBe(1);
});

test("a verified local preview is delivered before blocked downloads, and an offline reopening reads it directly", async () => {
  const source = new Blob(["board"]), hash = await sha256Blob(source);
  let model: Blob | undefined;
  let receipt: Record<string, unknown> | undefined;
  const save = async (bytes: string, pending: number) => {
    model = new Blob([bytes]);
    receipt = { contract: "fabplane.board-model-revision.v1", source: "board.kicad_pcb", artifact: "renders/board.glb",
      sourceSha256: hash, artifactSha256: await sha256Blob(model), generatedAt: new Date().toISOString(), dependencies: "unverified",
      ...(pending ? { pendingModels: pending } : {}) };
  };
  const client = {
    readFile: async () => { if (!receipt) throw new CoreHttpError(404, "receipt", "missing"); return JSON.stringify(receipt); },
    readFileBlob: async (_id: string, path: string) => path.endsWith(".glb") ? model! : source,
  } as unknown as CoreClient;
  let resume!: () => void, started!: () => void;
  const gate = new Promise<void>(r => { resume = r; }), enriching = new Promise<void>(r => { started = r; });
  const stages: string[] = [];
  const completed = loadProgressiveBoardModel(client, "p", hash, undefined, async options => {
    if (options.localModelsOnly) { stages.push("local export"); await save("local", 2); return; }
    expect(options.completeLocalPreview).toBe(String(receipt!.artifactSha256));
    stages.push("download"); started(); await gate; await save("assembled", 0);
  }, model => { expect(model.pendingModels).toBe(2); stages.push("visible"); }, () => true);
  await enriching;
  expect(stages).toEqual(["local export", "visible", "download"]);
  const offline = await loadProgressiveBoardModel(client, "p", hash, undefined, async () => { throw Error("unexpected export"); }, () => {}, () => false);
  expect(await offline.blob.text()).toBe("local");
  resume();
  expect(await (await completed).blob.text()).toBe("assembled");
  const warm = await loadProgressiveBoardModel(client, "p", hash, undefined, async () => { throw Error("unexpected export"); }, () => {}, () => false);
  expect(await warm.blob.text()).toBe("assembled");
});

test("preview GLBs retain the downloaded bytes when the native blob reader fails",async()=>{
  const bytes = new Uint8Array([103,108,84,70,0,255]);
  const client = new CoreClient({ baseUrl:"http://localhost", token:"", fetch:async()=>{
    const response = new Response(bytes,{headers:{"content-length":String(bytes.length),"content-type":"model/gltf-binary"}});
    response.blob = async()=>{throw new TypeError("Failed to fetch")};
    return response;
  }});
  const model = await client.readFileBlob("p","renders/board.glb");
  expect(model.type).toBe("model/gltf-binary");
  expect(new Uint8Array(await model.arrayBuffer())).toEqual(bytes);
  await expect(client.readFileBlob("p","other.bin")).rejects.toThrow("Failed to fetch");
});
